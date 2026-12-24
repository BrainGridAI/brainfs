import { createHash } from "node:crypto";
import { BrainFs, BrainFsSdkError } from "@braingrid/brainfs";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "../../../../tests/integration/helpers/postgres-container.js";

let db: TestDatabase;
beforeAll(async () => {
  db = await startTestPostgresContainer();
});
afterAll(async () => {
  await dropTestDatabase(db);
});

const actors = ["A", "B"] as const;
type Actor = (typeof actors)[number];
type Result = "ok" | "cas_conflict";
const schedules = ["AABB", "ABAB", "ABBA", "BAAB", "BABA", "BBAA"] as const;
type Schedule = (typeof schedules)[number] | "parallel";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

// Each actor reads outside a turn, then attempts ONE increment with a receipt.
// First occurrence = read, second = try to commit. No automatic retries.
async function exercise(schedule: Schedule, omitPrecondition = false) {
  const workspaceId = `kernos-${schedule}-${omitPrecondition}`;
  const open = () => BrainFs.open({ workspaceId, databaseUrl: db.url });
  const [observer, a, b] = await Promise.all([open(), open(), open()]);
  const clients = { A: a, B: b };
  await observer.writeFile("count", "0");
  const seen = new Map<Actor, string>();
  const results = new Map<Actor, Result>();

  async function step(actor: Actor) {
    const client = clients[actor];
    const old = seen.get(actor);
    if (old === undefined) {
      seen.set(actor, await client.readText("count"));
      return;
    }
    const turn = client.beginTurn({ sessionId: actor, turnId: "inc" });
    // Mutation models a wrapper losing the digest between read and beginTurn.
    await turn.writeFile(
      "count",
      String(Number(old) + 1),
      omitPrecondition ? {} : { expectedHash: hash(old) },
    );
    await turn.writeFile(`receipt-${actor}`, actor, { expectedHash: null });
    try {
      await turn.commit("increment");
      results.set(actor, "ok");
    } catch (error) {
      if (!(error instanceof BrainFsSdkError) || error.code !== "cas_conflict") throw error;
      results.set(actor, error.code);
    }
  }

  if (schedule === "parallel") {
    await Promise.all(actors.map(step));
    await Promise.all(actors.map(step));
  } else {
    for (const actor of schedule) await step(actor as Actor);
  }
  return {
    reads: actors.map((actor) => seen.get(actor)),
    outcomes: actors.map((actor) => results.get(actor)),
    count: await observer.readText("count"),
    paths: (await observer.listFiles()).map((file) => file.path).sort(),
    revisions: (await observer.fileHistory("count", 10)).length,
  };
}

// Independent sequential specification. For simultaneous commits, either
// serial order is legal. The reads in that case both completed before either write.
function model(order: string) {
  let count = 0;
  const read = new Map<string, number>();
  const accepted = new Set<string>();
  for (const actor of order) {
    if (!read.has(actor)) read.set(actor, count);
    else if (read.get(actor) === count) {
      count++;
      accepted.add(actor);
    }
  }
  return {
    reads: actors.map((actor) => String(read.get(actor))),
    outcomes: actors.map((actor) => (accepted.has(actor) ? "ok" : "cas_conflict")),
    count: String(count),
    paths: ["count", ...Array.from(accepted, (actor) => `receipt-${actor}`)].sort(),
    revisions: count + 1,
  };
}

it.each(schedules)("matches the two-writer model for %s", async (schedule) => {
  expect(await exercise(schedule)).toEqual(model(schedule));
});

it("allows either winner when commits overlap, with no losing receipt", async () => {
  expect([model("ABAB"), model("ABBA")]).toContainEqual(await exercise("parallel"));
});

it("detects the lost increment when a wrapper drops expectedHash", async () => {
  const actual = await exercise("ABAB", true);
  expect(actual).toMatchObject({
    reads: ["0", "0"],
    outcomes: ["ok", "ok"],
    count: "1",
    paths: ["count", "receipt-A", "receipt-B"],
  });
  expect(actual).not.toEqual(model("ABAB"));
});

it("rolls back a late SQL error, then applies the same request exactly once", async () => {
  const workspaceId = "kernos-fault";
  const open = () => BrainFs.open({ workspaceId, databaseUrl: db.url });
  const client = await open();
  await client.writeFile("left", "before");
  async function submit() {
    const turn = (await open()).beginTurn({ sessionId: "A", turnId: "pair" });
    await turn.writeFile("left", "after", { expectedHash: hash("before") });
    await turn.writeFile("right", "new", { expectedHash: null });
    return turn.commit("publish pair");
  }

  const sql = new pg.Client({ connectionString: db.url });
  await sql.connect();
  try {
    // This clone belongs to this file. No other test is active. Compare even
    // global blob rows to catch a staged blob or reference count left behind.
    async function snapshot() {
      const state = [];
      for (const table of [
        "fs_workspaces",
        "fs_files",
        "fs_commits",
        "fs_commit_changes",
        "fs_workspace_blobs",
        "fs_blobs",
      ]) {
        state.push((await sql.query(`SELECT to_jsonb(t)::text FROM ${table} t ORDER BY 1`)).rows);
      }
      return state;
    }
    const before = await snapshot();
    await sql.query(`
      CREATE FUNCTION fail_pair() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF (SELECT count(*) FROM fs_files WHERE workspace_id = NEW.workspace_id) = 2 THEN
          RAISE EXCEPTION 'research fault at head update';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER fail_pair BEFORE UPDATE OF head_commit_id ON fs_workspaces
        FOR EACH ROW WHEN (NEW.workspace_id = 'kernos-fault') EXECUTE FUNCTION fail_pair();
    `);
    await expect(submit()).rejects.toThrow(/research fault at head update/);
    expect(await snapshot()).toEqual(before);
    await sql.query("DROP TRIGGER fail_pair ON fs_workspaces; DROP FUNCTION fail_pair()");
    const first = await submit();
    expect(first.idempotent).toBe(false);
    const committed = await snapshot();
    expect(await submit()).toMatchObject({ idempotent: true, commitId: first.commitId });
    expect(await snapshot()).toEqual(committed);
    const reader = await open();
    expect(await reader.readText("left")).toBe("after");
    expect(await reader.readText("right")).toBe("new");
  } finally {
    await sql.end();
  }
});

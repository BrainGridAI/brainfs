import { createHash } from "node:crypto";
import { BrainFs, type BrainFsDbAdapter, BrainFsSdkError } from "@braingrid/brainfs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fsckWorkspace } from "./helpers/fsck.js";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-44: two writers in every order, eight parallel agents, renames that conflict on either
// end, and replays after a lost reply. Each scenario has its own workspace (`kernos-<scenario>`)
// in this file's own database, so no earlier scenario turns a first submission into a replay.

let db: TestDatabase;
let pool: pg.Pool;

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const codeOf = (err: unknown): string => {
  if (err instanceof BrainFsSdkError) return err.code;
  throw err;
};

function poolAdapter(p: pg.Pool, afterCommit?: () => void): BrainFsDbAdapter {
  return {
    query: async (sql: string, params?: unknown[]) => {
      const res = params && params.length > 0 ? await p.query(sql, params) : await p.query(sql);
      if (afterCommit && /app_(stage_and_)?commit_fs_turn/.test(sql)) afterCommit();
      // A multi-statement DDL string returns one result per statement.
      const last = Array.isArray(res) ? res[res.length - 1] : res;
      return { rows: (last?.rows ?? []) as Record<string, unknown>[] };
    },
  };
}

/** Every row of the 6 tables that a commit writes, in a fixed order. */
async function snapshot(): Promise<string[][]> {
  const state: string[][] = [];
  for (const table of [
    "fs_workspaces",
    "fs_files",
    "fs_commits",
    "fs_commit_changes",
    "fs_workspace_blobs",
    "fs_blobs",
  ]) {
    const rows = await pool.query(`SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY 1`);
    state.push(rows.rows.map((r) => String(r.row)));
  }
  return state;
}

function expectClean(workspaceId: string): void {
  expect(fsckWorkspace(db.url, workspaceId)).toEqual([]);
}

beforeAll(async () => {
  db = await startTestPostgresContainer();
  pool = new pg.Pool({ connectionString: db.url, max: 20 });
  pool.on("error", () => {});
  await BrainFs.open({ workspaceId: "bootstrap-turn-orders", databaseUrl: db.url, migrate: true });
});

afterAll(async () => {
  await pool?.end();
  await dropTestDatabase(db);
});

// -------------------------------------------------------------------------------------------
// R3 Two writers, every order (Astra's two-writer case)

const actors = ["A", "B"] as const;
type Actor = (typeof actors)[number];
const ORDERS = ["AABB", "ABAB", "ABBA", "BAAB", "BABA", "BBAA"] as const;

interface Outcome {
  reads: Array<string | undefined>;
  outcomes: Array<string | undefined>;
  count: string;
  paths: string[];
  /** RR2 FND23: the bytes of each writer's receipt, or undefined when it has none. */
  receipts: Array<string | undefined>;
  revisions: number;
}

/**
 * Each writer reads "count" outside a turn, then commits ONE increment with `expectedHash` of
 * what it read and a receipt with `expectedHash` null. The first step of a writer is its read,
 * the second its commit. No retries.
 */
async function exercise(
  workspaceId: string,
  order: string | "parallel",
  dropExpectedHash = false,
): Promise<Outcome> {
  const open = () => BrainFs.open({ workspaceId, databaseUrl: db.url });
  const [observer, a, b] = await Promise.all([open(), open(), open()]);
  const clients = { A: a, B: b };
  await observer.writeFile("count", "0");
  const seen = new Map<Actor, string>();
  const results = new Map<Actor, string>();

  async function step(actor: Actor) {
    const old = seen.get(actor);
    if (old === undefined) {
      seen.set(actor, await clients[actor].readText("count"));
      return;
    }
    const turn = clients[actor].beginTurn({ sessionId: actor, turnId: "inc" });
    // The control: a wrapper that loses the digest between the read and the turn.
    await turn.writeFile(
      "count",
      String(Number(old) + 1),
      dropExpectedHash ? {} : { expectedHash: hash(old) },
    );
    await turn.writeFile(`receipt-${actor}`, actor, { expectedHash: null });
    results.set(actor, await turn.commit("increment").then(() => "ok", codeOf));
  }

  if (order === "parallel") {
    await Promise.all(actors.map(step));
    await Promise.all(actors.map(step));
  } else {
    for (const actor of order) await step(actor as Actor);
  }
  return {
    reads: actors.map((actor) => seen.get(actor)),
    outcomes: actors.map((actor) => results.get(actor)),
    count: await observer.readText("count"),
    paths: (await observer.listFiles()).map((f) => f.path).sort(),
    receipts: await Promise.all(
      // RR3 FND30: only not_found means no receipt; any other error fails the case.
      actors.map((actor) =>
        observer.readText(`receipt-${actor}`).then(
          (text) => text,
          (err: unknown) => {
            if (codeOf(err) === "not_found") return undefined;
            throw err;
          },
        ),
      ),
    ),
    revisions: (await observer.fileHistory("count", 10)).length,
  };
}

/** The serial model: a commit is accepted only when its read is still current. */
function serialModel(order: string): Outcome {
  let count = 0;
  const read = new Map<string, number>();
  const accepted = new Set<string>();
  for (const actor of order) {
    if (!read.has(actor)) read.set(actor, count);
    else if (read.get(actor) === count) {
      count += 1;
      accepted.add(actor);
    }
  }
  return {
    reads: actors.map((actor) => String(read.get(actor))),
    outcomes: actors.map((actor) => (accepted.has(actor) ? "ok" : "cas_conflict")),
    count: String(count),
    paths: ["count", ...Array.from(accepted, (actor) => `receipt-${actor}`)].sort(),
    receipts: actors.map((actor) => (accepted.has(actor) ? actor : undefined)),
    revisions: count + 1,
  };
}

describe("BFS-44 R3 two writers, every order", { timeout: 120_000 }, () => {
  ORDERS.forEach((order, i) => {
    it(`BFS-44 AC5.${i + 1}: two writers in the order ${order} give the serial model`, async () => {
      const ws = `kernos-ac5-${order}`;
      expect(await exercise(ws, order)).toEqual(serialModel(order));
      expectClean(ws);
    });
  });

  // RR2 FND23: each accepted writer's receipt holds the bytes that writer sent.
  it("BFS-44 AC5 receipts: in every order, each accepted writer's receipt holds its own bytes", async () => {
    for (const order of ORDERS) {
      const ws = `kernos-ac5-receipts-${order}`;
      const { receipts, outcomes } = await exercise(ws, order);
      expect(receipts, order).toEqual(
        actors.map((actor, i) => (outcomes[i] === "ok" ? actor : undefined)),
      );
      expect(receipts, order).toEqual(serialModel(order).receipts);
      // RR3 FND31: these workspaces end with fsck too.
      expectClean(ws);
    }
  });

  it("BFS-44 AC5.7: control: a wrapper that drops expectedHash loses an increment in ABAB, and the model sees it", async () => {
    const actual = await exercise("kernos-ac5-control", "ABAB", true);
    expect(actual).toMatchObject({
      reads: ["0", "0"],
      outcomes: ["ok", "ok"],
      count: "1",
      paths: ["count", "receipt-A", "receipt-B"],
    });
    expect(actual).not.toEqual(serialModel("ABAB"));
    // The lost increment is a protocol misuse, not damage: fsck stays clean.
    expectClean("kernos-ac5-control");
  });

  it("BFS-44 AC6: two parallel commits on their own handles give one serial result", async () => {
    const actual = await exercise("kernos-ac6", "parallel");
    expect([serialModel("ABAB"), serialModel("ABBA")]).toContainEqual(actual);
  });

  it("BFS-44 AC7: eight parallel agents lose no acknowledged increment", async () => {
    const ws = "kernos-ac7";
    const AGENTS = 8;
    const ROUNDS = 6;
    const fs = await BrainFs.open({ workspaceId: ws, databaseUrl: db.url });
    const init = fs.beginTurn({ sessionId: "init", turnId: "init" });
    await init.writeFile("counter.txt", "0");
    await init.commit("init");
    const perRound: Array<{ ok: number; refused: number; other: string[] }> = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      const tally = { ok: 0, refused: 0, other: [] as string[] };
      await Promise.all(
        Array.from({ length: AGENTS }, async (_, agent) => {
          const turn = fs.beginTurn({ sessionId: `agent-${agent}`, turnId: `r${round}-a${agent}` });
          const seen = Number((await turn.readFile("counter.txt")).toString("utf8"));
          await turn.writeFile("counter.txt", String(seen + 1));
          const code = await turn.commit(`increment to ${seen + 1}`).then(() => "ok", codeOf);
          if (code === "ok") tally.ok += 1;
          else if (code === "cas_conflict") tally.refused += 1;
          else tally.other.push(code);
        }),
      );
      perRound.push(tally);
    }
    const acknowledged = perRound.reduce((n, r) => n + r.ok, 0);
    const refused = perRound.reduce((n, r) => n + r.refused, 0);
    process.stdout.write(`[FV] counter: ${acknowledged} acknowledged, ${refused} refused\n`);
    for (const r of perRound) {
      expect(r.ok).toBeGreaterThanOrEqual(1);
      expect(r.other).toEqual([]);
      expect(r.ok + r.refused).toBe(AGENTS);
    }
    expect(refused).toBeGreaterThanOrEqual(1);
    expect(Number((await fs.readFile("counter.txt")).toString("utf8"))).toBe(acknowledged);
    expectClean(ws);
  });
});

// -------------------------------------------------------------------------------------------
// R4 Rename checks both ends

async function readOrNothing(fs: BrainFs, path: string): Promise<string> {
  return fs.readText(path).then(
    (t) => t,
    (err: unknown) => {
      if (codeOf(err) === "not_found") return "nothing";
      throw err;
    },
  );
}

describe("BFS-44 R4 a rename checks both ends", { timeout: 60_000 }, () => {
  const rows: ReadonlyArray<{
    copy: boolean;
    change: string;
    run: (fs: BrainFs) => Promise<void>;
    code: string;
    state: [string, string];
  }> = [
    {
      copy: false,
      change: '"x" = "changed"',
      run: (fs) => write(fs, "x", "changed"),
      code: "cas_conflict",
      state: ["changed", "two"],
    },
    {
      copy: false,
      change: '"y" = "changed"',
      run: (fs) => write(fs, "y", "changed"),
      code: "cas_conflict",
      state: ["one", "changed"],
    },
    {
      copy: false,
      change: 'a delete of "x"',
      run: (fs) => remove(fs, "x"),
      code: "not_found",
      state: ["nothing", "two"],
    },
    {
      copy: true,
      change: '"x" = "changed"',
      run: (fs) => write(fs, "x", "changed"),
      code: "cas_conflict",
      state: ["changed", "two"],
    },
    {
      copy: true,
      change: '"y" = "changed"',
      run: (fs) => write(fs, "y", "changed"),
      code: "cas_conflict",
      state: ["one", "changed"],
    },
    {
      copy: true,
      change: 'a delete of "x"',
      run: (fs) => remove(fs, "x"),
      code: "not_found",
      state: ["nothing", "two"],
    },
    {
      copy: false,
      change: 'a delete of "y"',
      run: (fs) => remove(fs, "y"),
      code: "cas_conflict",
      state: ["one", "nothing"],
    },
    {
      copy: true,
      change: 'a delete of "y"',
      run: (fs) => remove(fs, "y"),
      code: "cas_conflict",
      state: ["one", "nothing"],
    },
  ];

  let turnNo = 0;
  async function write(fs: BrainFs, path: string, text: string): Promise<void> {
    turnNo += 1;
    const t = fs.beginTurn({ sessionId: "t2", turnId: `w${turnNo}` });
    await t.writeFile(path, text);
    await t.commit(`write ${path}`);
  }
  async function remove(fs: BrainFs, path: string): Promise<void> {
    turnNo += 1;
    const t = fs.beginTurn({ sessionId: "t2", turnId: `d${turnNo}` });
    await t.deleteFile(path);
    await t.commit(`delete ${path}`);
  }

  rows.forEach((row, i) => {
    it(`BFS-44 AC8.${i + 1}: a rename with copySource ${row.copy} after ${row.change} is refused with ${row.code}`, async () => {
      const ws = `kernos-ac8-${i + 1}`;
      const fs = await BrainFs.open({ workspaceId: ws, databaseUrl: db.url });
      const seed = fs.beginTurn({ sessionId: "seed", turnId: "seed" });
      await seed.writeFile("x", "one");
      await seed.writeFile("y", "two");
      await seed.commit("seed");

      const t1 = fs.beginTurn({ sessionId: "t1", turnId: "t1" });
      expect(await t1.readText("x")).toBe("one");
      await t1.renameFile("x", "y", { copySource: row.copy, expectedTargetHash: hash("two") });
      await row.run(fs);
      expect(await t1.commit("rename x to y").then(() => "ok", codeOf)).toBe(row.code);
      expect([await readOrNothing(fs, "x"), await readOrNothing(fs, "y")]).toEqual(row.state);
    });
  });

  it("BFS-44 AC28: a source changed and restored is no conflict", async () => {
    const ws = "kernos-ac28";
    const fs = await BrainFs.open({ workspaceId: ws, databaseUrl: db.url });
    const seed = fs.beginTurn({ sessionId: "seed", turnId: "seed" });
    await seed.writeFile("x", "one");
    await seed.commit("seed");
    const t1 = fs.beginTurn({ sessionId: "t1", turnId: "t1" });
    expect(await t1.readText("x")).toBe("one");
    await t1.renameFile("x", "y");
    await write(fs, "x", "two");
    await write(fs, "x", "one");
    expect(await t1.commit("rename x to y").then(() => "ok", codeOf)).toBe("ok");
    expect([await readOrNothing(fs, "x"), await readOrNothing(fs, "y")]).toEqual([
      "nothing",
      "one",
    ]);
  });

  [false, true].forEach((copy, i) => {
    it(`BFS-44 AC25.${i + 1}: a rename with copySource ${copy} to a path that must be absent is refused when another turn creates it`, async () => {
      const ws = `kernos-ac25-${i + 1}`;
      const fs = await BrainFs.open({ workspaceId: ws, databaseUrl: db.url });
      const seed = fs.beginTurn({ sessionId: "seed", turnId: "seed" });
      await seed.writeFile("x", "one");
      await seed.commit("seed");
      const t1 = fs.beginTurn({ sessionId: "t1", turnId: "t1" });
      expect(await t1.readText("x")).toBe("one");
      await t1.renameFile("x", "y", { copySource: copy, expectedTargetHash: null });
      await write(fs, "y", "new");
      expect(await t1.commit("rename x to y").then(() => "ok", codeOf)).toBe("cas_conflict");
      expect([await readOrNothing(fs, "x"), await readOrNothing(fs, "y")]).toEqual(["one", "new"]);
    });
  });
});

// -------------------------------------------------------------------------------------------
// R5 A dropped reply, then the exact replay

describe("BFS-44 R5 a dropped reply, then the exact replay", { timeout: 60_000 }, () => {
  async function submitPair(fs: BrainFs, opts: { message?: string; left?: string } = {}) {
    const turn = fs.beginTurn({ sessionId: "A", turnId: "pair" });
    await turn.writeFile("left", opts.left ?? "after", { expectedHash: hash("before") });
    await turn.writeFile("right", "new", { expectedHash: null });
    return turn.commit(opts.message ?? "publish pair");
  }

  async function seedLeft(workspaceId: string): Promise<void> {
    const fs = await BrainFs.open({ workspaceId, databaseUrl: db.url });
    await fs.writeFile("left", "before");
  }

  it("BFS-44 AC9: a late SQL error rolls back, and the replay applies once", async () => {
    const ws = "kernos-fault";
    await seedLeft(ws);
    const open = () => BrainFs.open({ workspaceId: ws, databaseUrl: db.url });
    const before = await snapshot();
    await pool.query(`
      CREATE FUNCTION fail_pair() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF (SELECT count(*) FROM fs_files WHERE workspace_id = NEW.workspace_id) = 2 THEN
          RAISE EXCEPTION 'bfs-44 fault at head update';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER fail_pair BEFORE UPDATE OF head_commit_id ON fs_workspaces
        FOR EACH ROW WHEN (NEW.workspace_id = 'kernos-fault') EXECUTE FUNCTION fail_pair();
    `);
    try {
      await expect(submitPair(await open())).rejects.toThrow(/bfs-44 fault at head update/);
      expect(await snapshot()).toEqual(before);
    } finally {
      await pool.query(
        "DROP TRIGGER IF EXISTS fail_pair ON fs_workspaces; DROP FUNCTION IF EXISTS fail_pair()",
      );
    }
    const first = await submitPair(await open());
    expect(first.idempotent).toBe(false);
    const committed = await snapshot();
    const third = await submitPair(await open());
    expect(third).toMatchObject({ idempotent: true, commitId: first.commitId });
    expect(await snapshot()).toEqual(committed);
    const reader = await open();
    expect(await reader.readText("left")).toBe("after");
    expect(await reader.readText("right")).toBe("new");
  });

  /** Commits the pair through a handle that loses the reply, then lets session B commit. */
  async function lostReply(ws: string) {
    await seedLeft(ws);
    const live = await BrainFs.open({ workspaceId: ws, databaseUrl: db.url });
    const historyBefore = {
      left: (await live.fileHistory("left")).length,
      right: (await live.fileHistory("right")).length,
    };
    let dropReply = true;
    const lossy = await BrainFs.open({
      workspaceId: ws,
      dbAdapter: poolAdapter(pool, () => {
        if (dropReply) {
          dropReply = false;
          throw new Error("bfs-44: the reply was lost after the commit ran");
        }
      }),
    });
    await expect(submitPair(lossy)).rejects.toThrow(/the reply was lost/);
    const landed = await pool.query(
      "SELECT commit_id FROM fs_commits WHERE workspace_id = $1 AND session_id = 'A' AND turn_id = 'pair'",
      [ws],
    );
    expect(landed.rows).toHaveLength(1);
    const other = live.beginTurn({ sessionId: "B", turnId: "other" });
    await other.writeFile("other", "x");
    await other.commit("other");
    return { live, historyBefore, landedId: Number(landed.rows[0]?.commit_id) };
  }

  it("BFS-44 AC10: the commit lands and the reply is lost; the replay on a new handle returns the landed commit", async () => {
    const ws = "kernos-lost-reply";
    const { live, historyBefore, landedId } = await lostReply(ws);
    const replay = await submitPair(await BrainFs.open({ workspaceId: ws, databaseUrl: db.url }));
    const stat = await live.stat();
    expect(replay).toMatchObject({
      idempotent: true,
      commitId: landedId,
      headCommitId: stat.headCommitId,
      usedBytes: stat.usedBytes,
    });
    expect((await live.fileHistory("left")).length).toBe(historyBefore.left + 1);
    expect((await live.fileHistory("right")).length).toBe(historyBefore.right + 1);
  });

  // RR2 FND22: the reply alone cannot show that the replay wrote nothing.
  it("BFS-44 AC10 rows: the replay after a lost reply changes no row and no stat", async () => {
    const ws = "kernos-lost-reply-rows";
    const { live } = await lostReply(ws);
    const beforeReplay = await snapshot();
    const stat = await live.stat();
    const replay = await submitPair(await BrainFs.open({ workspaceId: ws, databaseUrl: db.url }));
    expect(await snapshot()).toEqual(beforeReplay);
    expect(await live.stat()).toEqual(stat);
    expect(replay).toMatchObject({
      idempotent: true,
      headCommitId: stat.headCommitId,
      usedBytes: stat.usedBytes,
    });
  });

  const changed: ReadonlyArray<{ label: string; opts: { message?: string; left?: string } }> = [
    { label: 'the message "publish again"', opts: { message: "publish again" } },
    { label: '"left" = "other" and the same message', opts: { left: "other" } },
  ];
  changed.forEach((c, i) => {
    it(`BFS-44 AC26.${i + 1}: a retry with ${c.label} is refused with invalid_argument and changes no row`, async () => {
      const ws = `kernos-ac26-${i + 1}`;
      await seedLeft(ws);
      const first = await submitPair(await BrainFs.open({ workspaceId: ws, databaseUrl: db.url }));
      expect(first.idempotent).toBe(false);
      const committed = await snapshot();
      const retry = submitPair(
        await BrainFs.open({ workspaceId: ws, databaseUrl: db.url }),
        c.opts,
      );
      expect(await retry.then(() => "ok", codeOf)).toBe("invalid_argument");
      expect(await snapshot()).toEqual(committed);
    });
  });

  it("BFS-44 AC22: two identical submissions at the same time apply once", async () => {
    const ws = "kernos-ac22";
    await seedLeft(ws);
    const [h1, h2] = await Promise.all([
      BrainFs.open({ workspaceId: ws, databaseUrl: db.url }),
      BrainFs.open({ workspaceId: ws, databaseUrl: db.url }),
    ]);
    const before = (await h1.fileHistory("left")).length;
    const results = await Promise.all([submitPair(h1), submitPair(h2)]);
    expect(results[0]?.commitId).toBe(results[1]?.commitId);
    expect(results.map((r) => r.idempotent).sort()).toEqual([false, true]);
    expect((await h1.fileHistory("left")).length).toBe(before + 1);
    expect((await h1.fileHistory("right")).length).toBe(1);
  });
});

import { BrainFs, type BrainFsDbAdapter, BrainFsSdkError } from "@braingrid/brainfs";
import * as fc from "fast-check";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkProperty,
  describeFailure,
  type Op,
  opsArb,
  QUOTA_BYTES,
  readFvConfig,
  runAgainstModel,
  ServerModel,
  sha256Hex,
  TurnModel,
} from "../support/commit-model.js";
import { fsckWorkspace } from "./helpers/fsck.js";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-44: the commit protocol on the Postgres stores, compared with the in-memory store. Every
// scenario runs against this file's own database on the run's shared test Postgres server.

const FV = readFvConfig();

let testDb: TestDatabase;
let databaseUrl = "";
let pool: pg.Pool;

function poolAdapter(p: pg.Pool): BrainFsDbAdapter {
  return {
    query: async (sql: string, params?: unknown[]) => {
      const res = params && params.length > 0 ? await p.query(sql, params) : await p.query(sql);
      // A multi-statement DDL string returns one result per statement.
      const last = Array.isArray(res) ? res[res.length - 1] : res;
      return { rows: (last?.rows ?? []) as Record<string, unknown>[] };
    },
  };
}

async function refusalCode(
  fs: BrainFs,
  turnId: string,
  writes: ReadonlyArray<readonly [string, number]>,
): Promise<string> {
  const turn = fs.beginTurn({ sessionId: "s1", turnId });
  for (const [path, size] of writes) {
    await turn.writeFile(path, Buffer.alloc(size, path[0] ?? "x"));
  }
  let caught: unknown;
  try {
    await turn.commit("refused commit");
  } catch (err) {
    caught = err;
  }
  expect(caught, `${turnId}: the commit must be refused`).toBeInstanceOf(BrainFsSdkError);
  return (caught as BrainFsSdkError).code;
}

describe("BFS-44 the Postgres commit protocol", () => {
  beforeAll(async () => {
    testDb = await startTestPostgresContainer();
    databaseUrl = testDb.url;
    pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
    await BrainFs.open({ workspaceId: "bootstrap-commit-model", databaseUrl, migrate: true });
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(testDb);
  });

  const cases: ReadonlyArray<{
    label: string;
    writes: ReadonlyArray<readonly [string, number]>;
    code: string;
  }> = [
    {
      label: '"a/b" 9 bytes, "a" 26 bytes, "d" 30 bytes',
      writes: [
        ["a/b", 9],
        ["a", 26],
        ["d", 30],
      ],
      code: "quota_exceeded",
    },
    {
      label: '"a/b" 9 bytes, "a" 26 bytes',
      writes: [
        ["a/b", 9],
        ["a", 26],
      ],
      code: "invalid_argument",
    },
  ];

  let workspaceNo = 0;
  async function modelRuns(kind: "dbAdapter" | "databaseUrl", seed: number, numRuns: number) {
    const started = Date.now();
    const stats = new Map<string, number>();
    const prop = fc.asyncProperty(opsArb, async (ops: Op[]) => {
      workspaceNo += 1;
      const workspaceId = `kernos-model-${kind}-${workspaceNo}`;
      const fs =
        kind === "dbAdapter"
          ? await BrainFs.open({ workspaceId, dbAdapter: poolAdapter(pool), maxBytes: QUOTA_BYTES })
          : await BrainFs.open({ workspaceId, databaseUrl, maxBytes: QUOTA_BYTES });
      await runAgainstModel(fs, ops, {
        audit: async () => fsckWorkspace(databaseUrl, workspaceId),
        stats,
      });
    });
    const details = await checkProperty(prop, { seed, numRuns });
    const ms = Date.now() - started;
    const reached = [...stats].sort().map(([k, n]) => `${k}=${n}`);
    process.stdout.write(
      `[FV] ${kind}: ${details.numRuns} runs, ${ms} ms\n[FV]   ${reached.join(", ")}\n`,
    );
    expect(details.failed, details.failed ? describeFailure(details) : "").toBe(false);
  }

  it(`BFS-44 AC2.1: the dbAdapter store agrees with the model (seed ${FV.seed}, ${FV.runs.dbAdapter} runs)`, async () => {
    await modelRuns("dbAdapter", FV.seed, FV.runs.dbAdapter);
  }, 600_000);

  it(`BFS-44 AC2.2: the databaseUrl store agrees with the model (seed ${FV.seed}, ${FV.runs.databaseUrl} runs)`, async () => {
    await modelRuns("databaseUrl", FV.seed, FV.runs.databaseUrl);
  }, 600_000);

  it("BFS-44 AC3: a checkpoint stays visible after a refused final commit", async () => {
    const ws = "kernos-ac3";
    const fs = await BrainFs.open({ workspaceId: ws, dbAdapter: poolAdapter(pool) });
    const server = new ServerModel(1 << 20);
    const t1 = fs.beginTurn({ sessionId: "s0", turnId: "t1" });
    const m1 = new TurnModel(server, "s0", "t1");
    await t1.writeFile("a", "1111");
    m1.write("a", "1111", null);
    expect(await t1.checkpoint(true)).not.toBeNull();
    expect(m1.checkpoint()?.code).toBe("ok");

    const t2 = fs.beginTurn({ sessionId: "s1", turnId: "t2" });
    const m2 = new TurnModel(server, "s1", "t2");
    expect((await t2.readFile("a")).toString()).toBe("1111");
    expect(m2.read("a")).toEqual({ code: "ok", bytes: "1111" });
    await t2.writeFile("a", "22222");
    m2.write("a", "22222", null);
    await t2.commit("t2");
    expect(m2.commit().code).toBe("ok");

    await t1.writeFile("a", "333");
    m1.write("a", "333", null);
    const code = await t1.commit("t1").then(
      () => "ok",
      (err: unknown) => (err as BrainFsSdkError).code,
    );
    expect({ store: code, model: m1.commit().code }).toEqual({
      store: "cas_conflict",
      model: "cas_conflict",
    });
    const reader = await BrainFs.open({ workspaceId: ws, dbAdapter: poolAdapter(pool) });
    expect((await reader.readFile("a")).toString()).toBe("22222");
    expect(server.files.get("a")?.content).toBe("22222");
  });

  (["s0", "s1"] as const).forEach((session, i) => {
    const want = session === "s0" ? "path_claimed" : "cas_conflict";
    it(`BFS-44 AC4.${i + 1}: a turn of ${session} that read a stale "a" under a claim of s1 is refused with ${want}`, async () => {
      const ws = `kernos-ac4-${i + 1}`;
      const fs = await BrainFs.open({ workspaceId: ws, dbAdapter: poolAdapter(pool) });
      const server = new ServerModel(1 << 20);
      const seed = fs.beginTurn({ sessionId: "seed", turnId: "seed" });
      const ms = new TurnModel(server, "seed", "seed");
      await seed.writeFile("a", "one");
      ms.write("a", "one", null);
      await seed.commit("seed");
      ms.commit();

      const t1 = fs.beginTurn({ sessionId: session, turnId: "t1" });
      const m1 = new TurnModel(server, session, "t1");
      await t1.readFile("a");
      m1.read("a");

      const w = fs.beginTurn({ sessionId: "s1", turnId: "w" });
      const mw = new TurnModel(server, "s1", "w");
      await w.writeFile("a", "two");
      mw.write("a", "two", null);
      await w.commit("w");
      mw.commit();
      await fs.claimPaths("s1", ["a*"], 3600);
      server.claim("s1", "a*");

      await t1.writeFile("a", "three");
      m1.write("a", "three", null);
      const code = await t1.commit("t1").then(
        () => "ok",
        (err: unknown) => (err as BrainFsSdkError).code,
      );
      expect({ store: code, model: m1.commit().code }).toEqual({ store: want, model: want });
      expect(server.sha("a")).toBe(sha256Hex("two"));
    });
  });

  cases.forEach((c, i) => {
    it(`BFS-44 AC18.${i + 1}: ${c.label} is refused with ${c.code} by dbAdapter and in-memory`, async () => {
      const ws = `kernos-ac18-${i + 1}`;
      const db = await BrainFs.open({
        workspaceId: ws,
        dbAdapter: poolAdapter(pool),
        maxBytes: 64,
      });
      const mem = await BrainFs.open({ workspaceId: ws, maxBytes: 64 });
      const dbCode = await refusalCode(db, `${ws}-db`, c.writes);
      const memCode = await refusalCode(mem, `${ws}-mem`, c.writes);
      expect({ dbAdapter: dbCode, inMemory: memCode }).toEqual({
        dbAdapter: c.code,
        inMemory: c.code,
      });
    });
  });
});

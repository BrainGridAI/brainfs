import { BrainFs, type BrainFsDbAdapter, BrainFsSdkError } from "@braingrid/brainfs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-44: the commit protocol on the Postgres stores, compared with the in-memory store. Every
// scenario runs against this file's own database on the run's shared test Postgres server.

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

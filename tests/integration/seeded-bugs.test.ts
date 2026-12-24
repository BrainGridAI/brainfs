import { BrainFs, type BrainFsDbAdapter } from "@braingrid/brainfs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkProperty,
  ModelMismatch,
  type Op,
  PRELUDE_LENGTH,
  QUOTA_BYTES,
  readFvConfig,
  runAgainstModel,
  showOp,
} from "../support/commit-model.js";
import { fsckWorkspace } from "./helpers/fsck.js";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";
import { activeDefinition, MUTANTS, mutantSql, type SqlMutant } from "./helpers/sql-mutants.js";

// BFS-44 R6: every seeded bug in the commit SQL is found. Each seeded bug runs the model property
// on the dbAdapter store of its own database, with the seed of the model test and at most 400
// runs (FV_RUNS does not change this limit). A seeded bug is FOUND only when the property fails
// with a model difference (an fsck failure at the end of a run counts) and the shrunk
// counterexample passes on the pristine SQL. Any other error is an error of the harness.

const FV = readFvConfig();
const MUTANT_RUNS = 400;
/** Seeded bugs that run at the same time, each on its own database. */
const PARALLEL = 6;
const MAX_SHRUNK_OPS = 8;

function poolAdapter(p: pg.Pool): BrainFsDbAdapter {
  return {
    query: async (sql: string, params?: unknown[]) => {
      const res = params && params.length > 0 ? await p.query(sql, params) : await p.query(sql);
      const last = Array.isArray(res) ? res[res.length - 1] : res;
      return { rows: (last?.rows ?? []) as Record<string, unknown>[] };
    },
  };
}

interface Bench {
  db: TestDatabase;
  pool: pg.Pool;
  close(): Promise<void>;
}

async function openBench(mutant?: SqlMutant): Promise<Bench> {
  const db = await startTestPostgresContainer();
  const pool = new pg.Pool({ connectionString: db.url, max: 6 });
  pool.on("error", () => {});
  const close = async () => {
    await pool.end().catch(() => undefined);
    await dropTestDatabase(db);
  };
  try {
    if (mutant) {
      const overloads = await pool.query(
        "SELECT count(*)::int AS n FROM pg_proc WHERE proname = $1",
        [mutant.fn],
      );
      if (overloads.rows[0]?.n !== 1) {
        throw new Error(
          `${mutant.id}: ${mutant.fn} has ${overloads.rows[0]?.n} overloads, expected 1`,
        );
      }
      await pool.query(mutantSql(mutant));
    }
  } catch (err) {
    await close();
    throw err;
  }
  return { db, pool, close };
}

let workspaceNo = 0;
async function runOnBench(bench: Bench, ops: Op[]): Promise<void> {
  workspaceNo += 1;
  const workspaceId = `kernos-seeded-${workspaceNo}`;
  const fs = await BrainFs.open({
    workspaceId,
    dbAdapter: poolAdapter(bench.pool),
    maxBytes: QUOTA_BYTES,
  });
  await runAgainstModel(fs, ops, { audit: async () => fsckWorkspace(bench.db.url, workspaceId) });
}

interface Verdict {
  id: string;
  found: boolean;
  run: number;
  shrinks: number;
  ops: Op[];
  why: string;
  ms: number;
  pristinePasses: boolean;
  harnessError: string | null;
}

async function hunt(mutant: SqlMutant, pristine: Bench): Promise<Verdict> {
  const started = Date.now();
  const bench = await openBench(mutant);
  try {
    const details = await checkProperty((ops: Op[]) => runOnBench(bench, ops), {
      seed: FV.seed,
      numRuns: MUTANT_RUNS,
    });
    const failure = details.errorInstance;
    // RR1 FND6 and FND11: a harness error in any run or shrink attempt voids the verdict.
    const harnessError = !details.failed
      ? null
      : !(failure instanceof ModelMismatch)
        ? String(failure)
        : (details.harnessErrors[0] ?? null);
    const opsRun = failure instanceof ModelMismatch ? failure.opsRun : undefined;
    const ops = (details.counterexample?.[0] ?? []).slice(0, opsRun);
    let pristinePasses = false;
    if (details.failed && harnessError === null) {
      pristinePasses = await runOnBench(pristine, ops).then(
        () => true,
        () => false,
      );
    }
    return {
      id: mutant.id,
      found: details.failed && harnessError === null && pristinePasses,
      run: details.numRuns,
      shrinks: details.numShrinks,
      ops,
      why: failure instanceof Error ? (failure.message.split("\n")[0] ?? "") : "",
      ms: Date.now() - started,
      pristinePasses,
      harnessError,
    };
  } finally {
    await bench.close();
  }
}

describe("BFS-44 R6 every seeded bug is found", () => {
  let pristine: Bench;
  const verdicts = new Map<string, Verdict>();

  beforeAll(async () => {
    pristine = await openBench();
  });

  afterAll(async () => {
    await pristine?.close();
  });

  it("BFS-44 AC11.1: the list holds 15 to 20 distinct seeded bugs, at least 10 in app_commit_fs_turn_impl, each with one edit site", () => {
    expect(MUTANTS.length).toBeGreaterThanOrEqual(15);
    expect(MUTANTS.length).toBeLessThanOrEqual(20);
    expect(new Set(MUTANTS.map((m) => m.id)).size).toBe(MUTANTS.length);
    expect(new Set(MUTANTS.map((m) => `${m.fn}\u0000${m.find}`)).size).toBe(MUTANTS.length);
    expect(MUTANTS.filter((m) => m.fn === "app_commit_fs_turn_impl").length).toBeGreaterThanOrEqual(
      10,
    );
    for (const fn of new Set(MUTANTS.map((m) => m.fn)))
      expect(activeDefinition(fn).text).toContain(fn);
  });

  it(`BFS-44 AC11.2: each seeded bug is found within ${MUTANT_RUNS} runs (seed ${FV.seed}) and shrunk to at most ${MAX_SHRUNK_OPS} operations`, async () => {
    const queue = [...MUTANTS];
    await Promise.all(
      Array.from({ length: PARALLEL }, async () => {
        for (let m = queue.shift(); m; m = queue.shift())
          verdicts.set(m.id, await hunt(m, pristine));
      }),
    );
    const lines: string[] = [];
    for (const m of MUTANTS) {
      const v = verdicts.get(m.id);
      if (!v) continue;
      lines.push(
        `[FV] ${v.id}: ${v.found ? "FOUND" : "MISSED"} at run ${v.run}, ${v.shrinks} shrinks, ${v.ms} ms`,
        `[FV]   bug: ${m.breaks}`,
        `[FV]   shortest counterexample (${v.ops.length} operations, ${Math.max(0, v.ops.length - PRELUDE_LENGTH)} after the prelude): ${v.ops.map(showOp).join("; ")}`,
        `[FV]   ${v.harnessError ?? v.why}`,
      );
    }
    process.stdout.write(`${lines.join("\n")}\n`);
    const missed = MUTANTS.filter((m) => !verdicts.get(m.id)?.found).map((m) => {
      const v = verdicts.get(m.id);
      return `${m.id}: ${v?.harnessError ? `harness error ${v.harnessError}` : v?.pristinePasses === false && v.run < MUTANT_RUNS ? "the counterexample fails on the pristine SQL too" : "not found"}`;
    });
    expect(missed, "every seeded bug is found").toEqual([]);
    for (const m of MUTANTS) {
      const v = verdicts.get(m.id);
      // RR1 FND5: the limit counts the whole counterexample, the 4-operation prelude included.
      expect(v?.ops.length ?? 0, `${m.id} shrinks`).toBeLessThanOrEqual(MAX_SHRUNK_OPS);
    }
  }, 900_000);
});

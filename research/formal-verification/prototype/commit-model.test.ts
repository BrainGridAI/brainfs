import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Op, opsArb, QUOTA_BYTES, runAgainstModel, showOp } from "./commit-model.js";
import { fsck } from "./fsck.js";
import { type Bench, openBench, openWorkspace, type StoreKind } from "./harness.js";
import { MUTANTS } from "./sql-mutants.js";

// Model-based test of the turn and commit protocol (fast-check) on the real Postgres stores.
//   1. The real commit function agrees with the model on every random run.
//   2. Each seeded bug in the commit function is found, and shrunk to a short counterexample.

const SEED = Number(process.env.FV_SEED ?? 20261224);
const RUNS = Number(process.env.FV_RUNS ?? 150);
const MUTANT_RUNS = Number(process.env.FV_MUTANT_RUNS ?? 400);

let workspaceNo = 0;

function property(bench: Bench | null, kind: StoreKind) {
  return fc.asyncProperty(opsArb, async (ops: Op[]) => {
    workspaceNo += 1;
    const workspaceId = `kernos-model-${workspaceNo}`;
    const fs = await openWorkspace(bench, kind, workspaceId, QUOTA_BYTES);
    await runAgainstModel(fs, ops, async () => (bench ? fsck(bench.pool, workspaceId) : []), {
      pathRuleFirst: kind === "memory",
    });
  });
}

/** Runs a property and returns the run details: a failure is a result here, not a throw. */
async function check<T>(
  prop: fc.IAsyncProperty<T>,
  params: fc.Parameters<T>,
): Promise<fc.RunDetails<T>> {
  let details: fc.RunDetails<T> | undefined;
  const plugin: fc.Plugin<T> = () => ({
    onAllRunsComplete: (d) => {
      details = d;
    },
  });
  await fc.assert(prop, { ...params, plugins: [plugin] }).catch(() => undefined);
  if (!details) throw new Error("fast-check reported no run details");
  return details;
}

describe("FV prototype A: model-based test of the commit protocol", () => {
  let pristine: Bench;

  beforeAll(async () => {
    pristine = await openBench();
  });

  afterAll(async () => {
    await pristine?.close();
  });

  it(`the real commit function agrees with the model (dbAdapter store, ${RUNS} runs)`, async () => {
    await fc.assert(property(pristine, "dbAdapter"), { seed: SEED, numRuns: RUNS });
  });

  it("the real commit function agrees with the model (databaseUrl store, 40 runs)", async () => {
    await fc.assert(property(pristine, "databaseUrl"), { seed: SEED + 1, numRuns: 40 });
  });

  it(`the in-memory store agrees with the model (${RUNS} runs)`, async () => {
    await fc.assert(property(null, "memory"), { seed: SEED + 2, numRuns: RUNS });
  });

  // Found by the run above before the model knew of it (seed 5, run 363, 15 shrinks). It is a
  // real difference between two brainfs stores, pinned here as it is today.
  it("FINDING F1: the two stores name a different error for one refused commit", async () => {
    const codes: Record<string, string> = {};
    for (const kind of ["dbAdapter", "memory"] as const) {
      const fs = await openWorkspace(pristine, kind, "kernos-finding-f1", QUOTA_BYTES);
      const turn = fs.beginTurn({ sessionId: "s1", turnId: "t1" });
      await turn.writeFile("a/b", "x".repeat(9));
      await turn.writeFile("a", "x".repeat(26)); // "a" is now a file and a directory
      await turn.writeFile("d", "x".repeat(30)); // 65 bytes in all, over the 64-byte quota
      codes[kind] = await turn.commit("both rules broken").then(
        () => "ok",
        (err: { code?: string }) => String(err.code),
      );
    }
    process.stdout.write(`[FV] F1: Postgres ${codes.dbAdapter}, in-memory ${codes.memory}\n`);
    expect(codes).toEqual({ dbAdapter: "quota_exceeded", memory: "invalid_argument" });
  });

  for (const mutant of MUTANTS) {
    it(`finds the seeded bug ${mutant.id}`, async () => {
      const bench = await openBench(mutant);
      try {
        const started = Date.now();
        const result = await check(property(bench, "dbAdapter"), {
          seed: SEED,
          numRuns: MUTANT_RUNS,
        });
        // The operations up to the failing one: the shrinker can leave later ones in the list.
        const failure = result.errorInstance as { opsRun?: number; message?: string } | null;
        const ops = ((result.counterexample?.[0] ?? []) as Op[]).slice(0, failure?.opsRun);
        // The report quotes this line.
        process.stdout.write(
          `[FV] ${mutant.id}: ${result.failed ? "FOUND" : "MISSED"} at run ${result.numRuns}, ` +
            `${result.numShrinks} shrinks, ${Date.now() - started} ms\n` +
            `[FV]   bug: ${mutant.breaks}\n` +
            `[FV]   shortest counterexample: ${ops.map(showOp).join("; ")}\n` +
            `[FV]   ${String(failure?.message ?? "").split("\n")[0]}\n`,
        );
        expect(result.failed, `the model test missed ${mutant.id}`).toBe(true);
        expect(ops.length).toBeLessThanOrEqual(8);
      } finally {
        await bench.close();
      }
    });
  }
});

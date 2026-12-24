import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BrainFs, BrainFsSdkError } from "@braingrid/brainfs";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  checkProperty,
  DEFAULT_SEED,
  describeFailure,
  K1_RUNS,
  type Op,
  opsArb,
  QUOTA_BYTES,
  readFvConfig,
  runAgainstModel,
} from "../support/commit-model.js";

// BFS-44: the commit protocol on the in-memory store. The Postgres runs of the same model are in
// tests/integration/commit-model.test.ts and tests/integration/commit-model-rls.test.ts.

const FV = readFvConfig();
const REPO_ROOT = resolve(import.meta.dirname, "../..");

const bytes = (n: number, fill: string): Buffer => Buffer.alloc(n, fill);

async function refusalCode(
  workspaceId: string,
  writes: ReadonlyArray<readonly [string, number]>,
): Promise<string> {
  const fs = await BrainFs.open({ workspaceId, maxBytes: 64 });
  const turn = fs.beginTurn({ sessionId: "s1", turnId: `${workspaceId}-t1` });
  for (const [path, size] of writes) {
    await turn.writeFile(path, bytes(size, path[0] ?? "x"));
  }
  let caught: unknown;
  try {
    await turn.commit("refused commit");
  } catch (err) {
    caught = err;
  }
  expect(caught, "the commit must be refused").toBeInstanceOf(BrainFsSdkError);
  return (caught as BrainFsSdkError).code;
}

describe("BFS-44 the in-memory commit protocol", () => {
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
    { label: '"d" 65 bytes', writes: [["d", 65]], code: "quota_exceeded" },
  ];

  cases.forEach((c, i) => {
    it(`BFS-44 AC17.${i + 1}: ${c.label} is refused with ${c.code}`, async () => {
      expect(await refusalCode(`kernos-ac17-${i + 1}`, c.writes)).toBe(c.code);
    });
  });
});

describe("BFS-44 the model of the turn protocol on the in-memory store", () => {
  let workspaceNo = 0;

  it(`BFS-44 AC1: the in-memory store agrees with the model (seed ${FV.seed}, ${FV.runs.memory} runs)`, async () => {
    const started = Date.now();
    const prop = fc.asyncProperty(opsArb, async (ops: Op[]) => {
      workspaceNo += 1;
      const fs = await BrainFs.open({
        workspaceId: `kernos-model-${workspaceNo}`,
        maxBytes: QUOTA_BYTES,
      });
      await runAgainstModel(fs, ops);
    });
    const details = await checkProperty(prop, { seed: FV.seed, numRuns: FV.runs.memory });
    const ms = Date.now() - started;
    process.stdout.write(`[FV] in-memory: ${details.numRuns} runs, ${ms} ms\n`);
    expect(details.failed, details.failed ? describeFailure(details) : "").toBe(false);
    expect(ms).toBeLessThan(30_000);
  }, 60_000);

  // FINDING F2, found by AC1 (seed 1) and fixed in this change: the in-memory store checked the
  // claims of each mutation just before its hash, and Postgres checks every claim first.
  it("BFS-44 AC1.1: FINDING F2: a commit that is claimed and stale is refused with path_claimed", async () => {
    const fs = await BrainFs.open({ workspaceId: "kernos-finding-f2" });
    const seed = fs.beginTurn({ sessionId: "s2", turnId: "seed" });
    await seed.writeFile("a", "pppppppp");
    await seed.writeFile("c", "qqqqqqqq");
    await seed.commit("seed");
    const t0 = fs.beginTurn({ sessionId: "s0", turnId: "t0" });
    await t0.writeFile("c", "x");
    const t1 = fs.beginTurn({ sessionId: "s1", turnId: "t1" });
    await t1.renameFile("a", "c");
    await t1.commit("rename a onto c");
    await fs.claimPaths("s2", ["c"], 3600);
    await t0.writeFile("a", "x");
    let caught: unknown;
    try {
      await t0.commit("stale and claimed");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BrainFsSdkError);
    expect((caught as BrainFsSdkError).code).toBe("path_claimed");
  });

  const envCases: ReadonlyArray<{
    label: string;
    env: Record<string, string>;
    seed?: number;
    runs?: number;
    error?: string;
  }> = [
    { label: "FV_SEED and FV_RUNS unset", env: {}, seed: DEFAULT_SEED },
    { label: "FV_SEED 7 and FV_RUNS 12", env: { FV_SEED: "7", FV_RUNS: "12" }, seed: 7, runs: 12 },
    {
      label: "FV_SEED 0x10",
      env: { FV_SEED: "0x10" },
      error: "FV_SEED must be a positive integer",
    },
    { label: "FV_RUNS -3", env: { FV_RUNS: "-3" }, error: "FV_RUNS must be a positive integer" },
  ];
  envCases.forEach((c, i) => {
    it(`BFS-44 AC19.${i + 1}: ${c.label}`, () => {
      if (c.error) {
        expect(() => readFvConfig(c.env)).toThrow(c.error);
        return;
      }
      const cfg = readFvConfig(c.env);
      expect(cfg.seed).toBe(c.seed);
      const runs = c.runs;
      expect(cfg.runs).toEqual(
        runs === undefined
          ? K1_RUNS
          : { memory: runs, dbAdapter: runs, databaseUrl: runs, rls: runs },
      );
    });
  });

  it("BFS-44 AC20: fast-check is an exact root dev dependency and the npm package does not name it", () => {
    const fields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
    const root = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"));
    const pkg = JSON.parse(
      readFileSync(resolve(REPO_ROOT, "packages/brainfs/package.json"), "utf8"),
    );
    expect(root.devDependencies?.["fast-check"]).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+$/);
    for (const field of fields) {
      if (field !== "devDependencies") expect(root[field]?.["fast-check"]).toBeUndefined();
      expect(pkg[field]?.["fast-check"]).toBeUndefined();
    }
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
  });
});

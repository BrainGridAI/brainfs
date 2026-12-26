import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  BrainFs,
  BrainFsSdkError,
  type BrainFsTurn,
  type CommitTurnOutcome,
} from "@braingrid/brainfs";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  checkProperty,
  describeFailure,
  judgeFind,
  ModelMismatch,
  type ModelRunDetails,
  type Op,
  prelude,
  QUOTA_BYTES,
  readFvConfig,
  runAgainstModel,
} from "../../packages/brainfs/dist/testing/model.js";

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
    const prop = async (ops: Op[]) => {
      workspaceNo += 1;
      const fs = await BrainFs.open({
        workspaceId: `kernos-model-${workspaceNo}`,
        maxBytes: QUOTA_BYTES,
      });
      await runAgainstModel(fs, ops);
    };
    const details = await checkProperty(fc, prop, { seed: FV.seed, numRuns: FV.runs.memory });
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

  // RR1 FND9: a final commit with no changes folds the change rows of its checkpoint into
  // itself, so a turn that began after the checkpoint and deletes the same path is stale.
  it("BFS-44 AC1.2: a checkpoint folded into an empty final commit makes a later delete stale", async () => {
    const fs = await BrainFs.open({ workspaceId: "kernos-rr1-fnd9", maxBytes: QUOTA_BYTES });
    const ops: Op[] = [
      ...prelude(false),
      { kind: "write", session: 0, path: "e", content: "x", expect: "none" },
      { kind: "checkpoint", session: 0 },
      { kind: "delete", session: 1, path: "e" },
      { kind: "commit", session: 0 },
      { kind: "commit", session: 1 },
    ];
    await runAgainstModel(fs, ops);
  });

  // RR1 FND10 and FND13: the runner reads every file after every operation, not only after a
  // commit, and a content mismatch names both sides.
  it("BFS-44 AC1.3: wrong bytes after a claim are found, with the model's and the store's bytes", async () => {
    const real = await BrainFs.open({ workspaceId: "kernos-rr1-fnd10", maxBytes: QUOTA_BYTES });
    let claimed = false;
    const fs = new Proxy(real, {
      get(target, prop) {
        if (prop === "claimPaths") {
          return async (...args: Parameters<BrainFs["claimPaths"]>) => {
            const out = await target.claimPaths(...args);
            claimed = true;
            return out;
          };
        }
        if (prop === "readFiles") {
          return async (paths: string[]) => {
            const out = await target.readFiles(paths);
            return out.map((b, i) => (claimed && paths[i] === "c" ? Buffer.from("bad") : b));
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const ops: Op[] = [...prelude(false), { kind: "claim", session: 1, pattern: "c" }];
    await expect(runAgainstModel(fs, ops)).rejects.toThrow(
      'content of c: the model has "qqqqqqqq", the store has "bad"',
    );
  });

  // RR1 FND11: a harness error stays recorded when a shrink attempt ends on a ModelMismatch.
  it("BFS-44 AC1.4: a harness error in the first run is kept after shrinking", async () => {
    let calls = 0;
    const details = await checkProperty(
      fc,
      async () => {
        calls += 1;
        if (calls === 1) throw new Error("harness");
        throw new ModelMismatch("different", 1);
      },
      { seed: 123, numRuns: 5 },
    );
    expect(details.failed).toBe(true);
    expect(details.errorInstance).toBeInstanceOf(ModelMismatch);
    expect(details.harnessErrors).toEqual(["Error: harness"]);
    expect(describeFailure(details)).toContain("harness error: Error: harness");
  });

  // A store whose turn replies pass through `alter`, to prove the runner reads every field.
  async function alteredStore(
    workspaceId: string,
    alter: (what: "checkpoint" | "commit", out: CommitTurnOutcome) => CommitTurnOutcome,
  ): Promise<BrainFs> {
    const real = await BrainFs.open({ workspaceId, maxBytes: QUOTA_BYTES });
    const wrapTurn = (turn: BrainFsTurn) =>
      new Proxy(turn, {
        get(target, prop) {
          if (prop === "checkpoint") {
            return async (force?: boolean) => {
              const out = await target.checkpoint(force);
              return out === null ? null : alter("checkpoint", out);
            };
          }
          if (prop === "commit") {
            return async (message?: string) => alter("commit", await target.commit(message));
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    return new Proxy(real, {
      get(target, prop) {
        if (prop === "beginTurn") {
          return (...args: Parameters<BrainFs["beginTurn"]>) => wrapTurn(target.beginTurn(...args));
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  // RR2 FND20: a checkpoint reply that says idempotent when it is not is a difference.
  it("BFS-44 AC1.5: a checkpoint reply with a wrong idempotent flag is found", async () => {
    const fs = await alteredStore("kernos-rr2-fnd20", (what, out) =>
      what === "checkpoint" ? { ...out, idempotent: true } : out,
    );
    const ops: Op[] = [
      ...prelude(false),
      { kind: "write", session: 0, path: "e", content: "x", expect: "none" },
      { kind: "checkpoint", session: 0 },
    ];
    await expect(runAgainstModel(fs, ops)).rejects.toThrow(/checkpoint: the model gives ok/);
  });

  // RR2 FND21: two commits that return one commit id are a difference.
  it("BFS-44 AC1.6: two commits with the same commit id are found", async () => {
    let first: number | null = null;
    const fs = await alteredStore("kernos-rr2-fnd21", (_what, out) => {
      first ??= out.commitId;
      return { ...out, commitId: first, headCommitId: first };
    });
    const ops: Op[] = [
      ...prelude(false),
      { kind: "write", session: 0, path: "e", content: "x", expect: "none" },
      { kind: "commit", session: 0 },
    ];
    await expect(runAgainstModel(fs, ops)).rejects.toThrow(/returned commit id .*, not a new one/);
  });

  // RR2 FND19: an error of the pristine replay is a harness error, not a refuted find.
  it("BFS-44 AC1.7: a seeded-bug verdict names an error of the pristine replay as a harness error", async () => {
    const ops = prelude(false);
    const details = {
      failed: true,
      errorInstance: new ModelMismatch("different", ops.length),
      counterexample: [ops],
      harnessErrors: [],
    } as unknown as ModelRunDetails;
    const broken = await judgeFind(details, async () => {
      throw new Error("connection terminated");
    });
    expect(broken).toMatchObject({
      found: false,
      harnessError: "pristine replay: Error: connection terminated",
    });
    const refuted = await judgeFind(details, async () => {
      throw new ModelMismatch("also on pristine", 1);
    });
    expect(refuted).toMatchObject({ found: false, harnessError: null, pristinePasses: false });
    expect(await judgeFind(details, async () => {})).toMatchObject({ found: true });
  });

  // RR1 FND21: a checkpoint that returns the id of an earlier commit is found too.
  it("BFS-44 AC1.6 checkpoint: a checkpoint with the commit id of an earlier commit is found", async () => {
    let first: number | null = null;
    const fs = await alteredStore("kernos-rr3-fnd21", (what, out) => {
      first ??= out.commitId;
      return what === "checkpoint" ? { ...out, commitId: first, headCommitId: first } : out;
    });
    const ops: Op[] = [
      ...prelude(false),
      { kind: "write", session: 0, path: "e", content: "x", expect: "none" },
      { kind: "checkpoint", session: 0 },
    ];
    await expect(runAgainstModel(fs, ops)).rejects.toThrow(/returned commit id .*, not a new one/);
  });

  // RR3 FND28: a commit id, head or parent that the model's ids do not map to is found.
  it("BFS-44 AC1.8: a wrong commit id, head or parent is found", async () => {
    const ops: Op[] = [...prelude(false)];
    const wrongId = await alteredStore("kernos-rr3-fnd28-id", (_w, out) => ({
      ...out,
      commitId: 999,
      headCommitId: 999,
    }));
    await expect(runAgainstModel(wrongId, ops)).rejects.toThrow(
      /headCommitId: the model's head maps to 999, the store has/,
    );
    const wrongParent = await alteredStore("kernos-rr3-fnd28-parent", (_w, out) => ({
      ...out,
      parentCommitId: 999,
    }));
    await expect(runAgainstModel(wrongParent, ops)).rejects.toThrow(/returned parent 999/);
  });

  // RR3 FND29: two claims that come back with one id are found.
  it("BFS-44 AC1.9: two claims with the same claim id are found", async () => {
    const real = await BrainFs.open({ workspaceId: "kernos-rr3-fnd29", maxBytes: QUOTA_BYTES });
    const fs = new Proxy(real, {
      get(target, prop) {
        if (prop === "claimPaths") {
          return async (...args: Parameters<BrainFs["claimPaths"]>) =>
            (await target.claimPaths(...args)).map((c) => ({ ...c, claimId: "same" }));
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const ops: Op[] = [
      ...prelude(false),
      { kind: "claim", session: 0, pattern: "a*" },
      { kind: "claim", session: 0, pattern: "c" },
    ];
    await expect(runAgainstModel(fs, ops)).rejects.toThrow(
      /claim id same was already given to an earlier claim/,
    );
  });

  // RR3 FND27: docs/sdk.md says a checkpointed path the turn does not change again is not
  // checked by the final commit; the store and the model agree.
  it("BFS-44 AC1.10: a checkpointed path the turn leaves alone is not checked at the final commit", async () => {
    const fs = await BrainFs.open({ workspaceId: "kernos-rr3-fnd27", maxBytes: QUOTA_BYTES });
    const t1 = fs.beginTurn({ sessionId: "s1", turnId: "t1" });
    await t1.writeFile("a", "one");
    await t1.checkpoint(true);
    const t2 = fs.beginTurn({ sessionId: "s2", turnId: "t2" });
    await t2.writeFile("a", "two");
    await t2.commit("t2");
    await t1.writeFile("b", "bee");
    await t1.commit("t1");
    expect(await fs.readText("a")).toBe("two");
    expect(await fs.readText("b")).toBe("bee");
    await runAgainstModel(
      await BrainFs.open({ workspaceId: "kernos-rr3-fnd27-model", maxBytes: QUOTA_BYTES }),
      [
        ...prelude(false),
        { kind: "write", session: 0, path: "e", content: "x", expect: "none" },
        { kind: "checkpoint", session: 0 },
        { kind: "write", session: 1, path: "e", content: "y", expect: "none" },
        { kind: "commit", session: 1 },
        { kind: "write", session: 0, path: "c", content: "z", expect: "none" },
        { kind: "commit", session: 0 },
      ],
    );
  });

  const envCases: ReadonlyArray<{
    label: string;
    env: Record<string, string>;
    seed?: number;
    runs?: number;
    error?: string;
  }> = [
    { label: "FV_SEED and FV_RUNS unset", env: {}, seed: 20261224 },
    { label: "FV_SEED 7 and FV_RUNS 12", env: { FV_SEED: "7", FV_RUNS: "12" }, seed: 7, runs: 12 },
    {
      label: "FV_SEED 0x10",
      env: { FV_SEED: "0x10" },
      error: "FV_SEED must be a positive integer",
    },
    { label: "FV_RUNS -3", env: { FV_RUNS: "-3" }, error: "FV_RUNS must be a positive integer" },
  ];

  // RR1 FND12: an empty value is a mistake, not an unset variable.
  it("BFS-44 AC19 FND12: an empty FV_SEED or FV_RUNS fails", () => {
    expect(() => readFvConfig({ FV_SEED: "" })).toThrow(
      'FV_SEED must be a positive integer, got ""',
    );
    expect(() => readFvConfig({ FV_RUNS: "" })).toThrow(
      'FV_RUNS must be a positive integer, got ""',
    );
  });
  envCases.forEach((c, i) => {
    it(`BFS-44 AC19.${i + 1}: ${c.label}`, () => {
      if (c.error) {
        expect(() => readFvConfig(c.env)).toThrow(c.error);
        return;
      }
      const cfg = readFvConfig(c.env);
      expect(cfg.seed).toBe(c.seed);
      const runs = c.runs;
      // RR3 FND32: the plan's numbers, written out, so a changed constant fails here.
      expect(cfg.runs).toEqual(
        runs === undefined
          ? { memory: 150, dbAdapter: 150, databaseUrl: 40, rls: 40 }
          : { memory: runs, dbAdapter: runs, databaseUrl: runs, rls: runs },
      );
    });
  });

  // BFS-51 R11: the npm package names fast-check as an optional peer only.
  it("BFS-44 AC20: fast-check is an exact root dev dependency and an optional peer of the npm package only", () => {
    const fields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
    const root = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"));
    const pkg = JSON.parse(
      readFileSync(resolve(REPO_ROOT, "packages/brainfs/package.json"), "utf8"),
    );
    expect(root.devDependencies?.["fast-check"]).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+$/);
    for (const field of fields) {
      if (field !== "devDependencies") expect(root[field]?.["fast-check"]).toBeUndefined();
      if (field !== "peerDependencies") expect(pkg[field]?.["fast-check"]).toBeUndefined();
    }
    expect(pkg.peerDependencies?.["fast-check"]).toBeDefined();
    expect(pkg.peerDependenciesMeta?.["fast-check"]).toEqual({ optional: true });
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
  });
});

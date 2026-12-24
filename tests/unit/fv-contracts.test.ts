import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

// BFS-44: contracts of the verification work that need no database.

/** Every name a value exposes: own keys and the methods of its prototype chain. */
function namesOf(value: unknown): string[] {
  const names = new Set<string>();
  let obj: unknown = value;
  while (obj && obj !== Object.prototype && obj !== Function.prototype) {
    for (const k of Object.getOwnPropertyNames(obj)) names.add(k);
    obj = Object.getPrototypeOf(obj);
  }
  return [...names];
}

describe("BFS-44 fsck stays off the npm package (R9)", { timeout: 30_000 }, () => {
  it("BFS-44 AC15: the npm package has no fsck", async () => {
    const core = await import("@braingrid/brainfs");
    const ai = await import("@braingrid/brainfs/ai");
    const gateway = await import("@braingrid/brainfs/gateway");
    const names: string[] = [];
    for (const mod of [core, ai, gateway] as Record<string, unknown>[]) {
      for (const [key, value] of Object.entries(mod)) {
        names.push(key);
        if (typeof value === "function") names.push(...namesOf(value), ...namesOf(value.prototype));
      }
    }
    // The classes a caller holds: BrainFs and the turn it returns.
    names.push(...namesOf(core.BrainFs), ...namesOf(core.BrainFs.prototype));
    const fs = await core.BrainFs.open({ workspaceId: "kernos" });
    names.push(...namesOf(fs), ...namesOf(fs.beginTurn({ sessionId: "s", turnId: "t" })));
    expect(names.length).toBeGreaterThan(20);
    expect(names.filter((n) => n.toLowerCase().includes("fsck"))).toEqual([]);
  });
});

// The test files this change adds, other than this one.
const NEW_TEST_FILES = [
  "tests/support/commit-model.ts",
  "tests/unit/commit-model.test.ts",
  "tests/integration/commit-model.test.ts",
  "tests/integration/commit-model-rls.test.ts",
  "tests/integration/fsck.test.ts",
  "tests/integration/helpers/fsck.ts",
  "tests/integration/turn-orders.test.ts",
  "tests/integration/seeded-bugs.test.ts",
  "tests/integration/helpers/sql-mutants.ts",
];
/** The files that run the model: each takes its seed and runs from the one reader. */
const MODEL_TEST_FILES = [
  "tests/unit/commit-model.test.ts",
  "tests/integration/commit-model.test.ts",
  "tests/integration/commit-model-rls.test.ts",
  "tests/integration/seeded-bugs.test.ts",
];

describe("BFS-44 the added tests are deterministic (R12)", { timeout: 30_000 }, () => {
  it("BFS-44 AC24: no added test retries, and each model test file reads FV_SEED and FV_RUNS through the one reader", () => {
    const retry = [/retry\s*:/, /\.retry\(/];
    for (const rel of ["vitest.config.ts", ...NEW_TEST_FILES]) {
      const file = resolve(REPO_ROOT, rel);
      expect(existsSync(file), `${rel} exists`).toBe(true);
      const text = readFileSync(file, "utf8");
      for (const rx of retry) expect(rx.test(text), `${rel} matches ${rx}`).toBe(false);
    }
    for (const rel of MODEL_TEST_FILES) {
      const text = readFileSync(resolve(REPO_ROOT, rel), "utf8");
      expect(text, `${rel} calls readFvConfig`).toMatch(/const FV = readFvConfig\(\);/);
      expect(text, `${rel} reads no FV_ variable itself`).not.toMatch(
        /process\.env\.FV_|env\[["']FV_/,
      );
    }
  });
});

// RR1 FND8: the request digest of a commit includes its message (store.rs), so the docs say a
// replay needs the same message; AC26.1 proves the refusal.
describe("BFS-44 the replay rule in docs/sdk.md", { timeout: 30_000 }, () => {
  it("BFS-44 AC26 docs: a replay needs the same changes and the same commit message", () => {
    const sdk = readFileSync(resolve(REPO_ROOT, "docs/sdk.md"), "utf8");
    const line = sdk.split("\n").find((l) => l.startsWith("A dropped reply is safe to retry."));
    expect(line).toContain("the same changes and the same commit message");
    expect(line).toContain("A retry with other changes or another message fails with");
  });
});

// RR1 FND7 and FND14: every describe block of these files states its own timeout.
describe("BFS-44 the added test files bound their own time", { timeout: 30_000 }, () => {
  it("BFS-44 AC24 timeouts: each describe of fsck.test.ts and fv-contracts.test.ts sets a timeout", () => {
    for (const rel of ["tests/integration/fsck.test.ts", "tests/unit/fv-contracts.test.ts"]) {
      const text = readFileSync(resolve(REPO_ROOT, rel), "utf8");
      const blocks = text.split("\n").filter((l) => /^\s*describe\(/.test(l));
      expect(blocks.length, `${rel} has describe blocks`).toBeGreaterThan(0);
      for (const b of blocks) expect(b, rel).toMatch(/\{ timeout: [0-9_]+ \}, \(\) => \{$/);
    }
  });
});

// RR1 FND5: the shrink limit of a seeded bug counts the whole counterexample, prelude included.
describe("BFS-44 the shrink limit of the seeded bugs", { timeout: 30_000 }, () => {
  it("BFS-44 AC11 shrink: the limit and the report use every operation of the counterexample", () => {
    const text = readFileSync(resolve(REPO_ROOT, "tests/integration/seeded-bugs.test.ts"), "utf8");
    expect(text).not.toMatch(/ops\.slice\(PRELUDE_LENGTH\)/);
    expect(text).toMatch(/expect\(v\?\.ops\.length \?\? 0, `\$\{m\.id\} shrinks`\)/);
    expect(text).toMatch(/\$\{v\.ops\.map\(showOp\)\.join\("; "\)\}/);
  });
});

// RR3 FND25 and FND26: helpers of the Postgres tests that need no database.
describe("BFS-44 the fsck and SQL helpers", { timeout: 30_000 }, () => {
  it("BFS-44 AC16 helper: an fsck exit that disagrees with its report is an error", async () => {
    const { brokenLines } = await import("../integration/helpers/fsck.js");
    const report = (ok: boolean, broken: { id: string; rule: string; rows: [] }[]) => ({
      workspaceId: "kernos",
      ok,
      checked: [],
      broken,
    });
    const run = (status: number, r: ReturnType<typeof report>) => ({
      status,
      stdout: "",
      stderr: "",
      report: r,
    });
    expect(brokenLines("kernos", run(0, report(true, [])))).toEqual([]);
    // RR4 FND25: a report whose ok flag alone disagrees is an error too.
    expect(() => brokenLines("kernos", run(0, report(false, [])))).toThrow(
      /exited 0 with ok false and 0 broken/,
    );
    expect(() =>
      brokenLines("kernos", run(1, report(true, [{ id: "I1", rule: "r", rows: [] }]))),
    ).toThrow(/exited 1 with ok true and 1 broken/);
    expect(() => brokenLines("kernos", run(1, report(false, [])))).toThrow(
      /exited 1 with ok false and 0 broken/,
    );
    expect(() =>
      brokenLines("kernos", run(0, report(true, [{ id: "I1", rule: "r", rows: [] }]))),
    ).toThrow(/exited 0/);
    expect(
      brokenLines("kernos", run(1, report(false, [{ id: "I1", rule: "r", rows: [] }]))),
    ).toHaveLength(1);
  });

  it("BFS-44 AC11 definition: seeded bugs edit the installed definition, never migration text", () => {
    const text = readFileSync(
      resolve(REPO_ROOT, "tests/integration/helpers/sql-mutants.ts"),
      "utf8",
    );
    expect(text).toContain("pg_get_functiondef(oid)");
    expect(text).not.toMatch(/readFileSync|readdirSync|"migrations"/);
    const bugs = readFileSync(resolve(REPO_ROOT, "tests/integration/seeded-bugs.test.ts"), "utf8");
    expect(bugs).toMatch(/mutantSql\(mutant, definition\)/);
  });
});

// RR5 FND35: fsck.test.ts drops only the empty database it created.
describe("BFS-44 the fsck test cleans up only what it made", { timeout: 30_000 }, () => {
  it("BFS-44 AC23 cleanup: the empty database is dropped only after this file created it", () => {
    const text = readFileSync(resolve(REPO_ROOT, "tests/integration/fsck.test.ts"), "utf8");
    const create = text.indexOf("await sql(`CREATE DATABASE ${ident(emptyDbName)}`");
    expect(create).toBeGreaterThan(0);
    expect(text.indexOf("created = true;", create)).toBeGreaterThan(create);
    expect(text).toContain("if (shared && created) {");
    expect(text).toMatch(/brainfs_fsck_empty_\$\{process\.pid\}_\$\{randomBytes\(6\)/);
  });
});

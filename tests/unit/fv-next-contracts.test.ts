import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { FV_NEXT } from "../support/fv-next-counts.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const read = (rel: string) => readFileSync(resolve(REPO_ROOT, rel), "utf8");

// BFS-51: contracts of the Next-list verification work that need no database.

/** K7: the guarantees that docs/guarantees.md must hold, one row each. */
const K7 = ["P1", "P2", "P3", "P4", "P5", "P6", "P7", "P8", "P9", "P11", "P13", "P14"];

/** A link to a test file followed by a scenario id, in a cell of the guarantee table. */
const PROOF = /\[`(tests\/[^`]+\.test\.ts)`\]\(\.\.\/\1\) `(BFS-\d+ AC[0-9]+(?:\.[0-9a-z]+)?)`/g;

/** The `it` and `test` titles of a file, as written (a template keeps its `${...}` parts). */
function testTitles(source: string): string[] {
  const titles: string[] = [];
  const call =
    /\b(?:it|test)(?:\.(?:each\([^)]*\)|skip|only|runIf\([^)]*\)|skipIf\([^)]*\)))?\(\s*(["'`])/g;
  for (const m of source.matchAll(call)) {
    const quote = m[1] as string;
    const start = (m.index ?? 0) + m[0].length;
    let end = start;
    while (end < source.length && source[end] !== quote) {
      end += source[end] === "\\" ? 2 : 1;
    }
    titles.push(source.slice(start, end));
  }
  return titles;
}

/** A title proves `id` when it starts with it as a whole id and is not a FINDING test. */
function proves(title: string, id: string): boolean {
  if (!title.startsWith(id)) return false;
  const next = title.charAt(id.length);
  if (next !== "" && next !== ":" && next !== " " && next !== ".") return false;
  return !/\bFINDING\b/.test(title);
}

describe("BFS-51 R12 the guarantees page", () => {
  it("BFS-51 AC24: every guarantee on docs/guarantees.md links a test that proves it", () => {
    const page = read("docs/guarantees.md");
    const rows = page.split("\n").filter((l) => /^\| P\d+ \|/.test(l));
    const ids = rows.map((r) => r.split("|")[1]?.trim());
    expect(ids).toEqual(K7);
    for (const row of rows) {
      const id = row.split("|")[1]?.trim();
      const proofs = [...row.matchAll(PROOF)];
      expect(proofs.length, `${id} links a test`).toBeGreaterThan(0);
      for (const [, file, scenario] of proofs) {
        const rel = file as string;
        expect(existsSync(resolve(REPO_ROOT, rel)), `${id}: ${rel} exists`).toBe(true);
        const titles = testTitles(read(rel));
        expect(
          titles.some((t) => proves(t, scenario as string)),
          `${id}: ${rel} has a test titled ${scenario} that is not a FINDING test`,
        ).toBe(true);
      }
    }
  });

  it("BFS-51 AC24 reader: a FINDING test, a longer id or a missing title proves nothing", () => {
    expect(proves("BFS-44 AC7: eight parallel agents", "BFS-44 AC7")).toBe(true);
    expect(proves("BFS-51 AC17.3: a schedule", "BFS-51 AC17")).toBe(true);
    expect(proves("BFS-44 AC70: another", "BFS-44 AC7")).toBe(false);
    expect(proves("BFS-51 AC5 FINDING other-users: EACCES", "BFS-51 AC5")).toBe(false);
    expect(proves("BFS-44 AC1.1: FINDING F2: refused", "BFS-44 AC1.1")).toBe(false);
    // A template title keeps its placeholder text.
    const n = ["$", "{n}"].join("");
    const src = [
      'it("BFS-1 AC1: one", () => {});',
      `it.each(xs)(\`BFS-1 AC2.${n}: two\`, () => {});`,
      "test.skipIf(x)('BFS-1 AC3: three', () => {});",
    ].join("\n");
    expect(testTitles(src)).toEqual(["BFS-1 AC1: one", `BFS-1 AC2.${n}: two`, "BFS-1 AC3: three"]);
  });
});

/** K2: the test files that run a counted runner, with the count names each one uses. */
const COUNTED: Record<string, (keyof typeof FV_NEXT)[]> = {
  "tests/integration/fault-runs.test.ts": ["faultRuns", "faultMaxOps", "seed"],
  "tests/integration/sql-twins.test.ts": ["twinCases", "twinPairs", "seed"],
  "tests/integration/posix.test.ts": ["fsxSeeds"],
  "tests/integration/mount-schedules.test.ts": ["schedules", "scheduleMaxEvents", "seed"],
  "tests/integration/testing-subpath.test.ts": ["testingRuns", "seed"],
};
/** The Rust files of the proptest properties (AC14). */
const PROPERTY_FILES = [
  "crates/brainfs-core/src/claims.rs",
  "crates/brainfs-core/src/vfs.rs",
  "crates/brainfs-gateway/src/token.rs",
];
/** A run count written as a number instead of read from FV_NEXT. */
const COUNT_LITERAL =
  /\b(?:numRuns|runs|cases|runCount|schedules|seeds?|maxOps|maxEvents|length)\s*:\s*\d|\b20261224\b/;

describe("BFS-51 R13 the run counts are pinned and executed", () => {
  it("BFS-51 AC25: each counted runner reads its count from fv-next-counts.ts and asserts the runs it made", () => {
    for (const [rel, names] of Object.entries(COUNTED)) {
      const src = read(rel);
      expect(src, `${rel} imports FV_NEXT`).toMatch(
        /import \{ FV_NEXT \} from "\.\.\/support\/fv-next-counts\.js";/,
      );
      for (const name of names) {
        expect(src, `${rel} reads FV_NEXT.${name}`).toContain(`FV_NEXT.${name}`);
      }
      const literal = src.split("\n").find((l) => COUNT_LITERAL.test(l));
      expect(literal, `${rel} writes a run count as a number`).toBeUndefined();
      expect(src, `${rel} asserts the executed runs against FV_NEXT`).toMatch(
        /\.(?:toBe|toHaveLength)\(FV_NEXT\.(?:[a-zA-Z]+)(?:\.length)?\)/,
      );
    }
    for (const rel of PROPERTY_FILES) {
      const src = read(rel);
      const consts = [...src.matchAll(/const PROPERTY_CASES: u32 = (\d+);/g)];
      expect(consts.length, `${rel} holds one PROPERTY_CASES`).toBe(1);
      expect(Number(consts[0]?.[1]), `${rel} PROPERTY_CASES`).toBe(FV_NEXT.propertyCases);
      expect(src, `${rel} runs PROPERTY_CASES cases`).toContain("cases: PROPERTY_CASES");
    }
  });

  it("BFS-51 AC25 reader: a written run count is found", () => {
    expect(COUNT_LITERAL.test("fc.assert(p, { numRuns: 60 })")).toBe(true);
    expect(COUNT_LITERAL.test("runModel({ open, runs: 20 })")).toBe(true);
    expect(COUNT_LITERAL.test("const seed = 20261224;")).toBe(true);
    expect(COUNT_LITERAL.test("runModel({ open, runs: FV_NEXT.testingRuns })")).toBe(false);
  });
});

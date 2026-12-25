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

/**
 * The source with each comment blanked out and the text of each string kept, so that a call in
 * a comment is gone and the offsets stay. A `//` or `/*` inside a string is not a comment.
 */
function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i] as string;
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
    } else if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== c) {
        j += source[j] === "\\" ? 2 : 1;
      }
      out += source.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/** The index just past the `)` that closes the `(` at `open`, skipping strings. */
function closeParen(source: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < source.length) {
    const c = source[i] as string;
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== c) {
        j += source[j] === "\\" ? 2 : 1;
      }
      i = j + 1;
      continue;
    }
    if (c === "(") depth += 1;
    if (c === ")") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return source.length;
}

/** The [start, end) range of each string literal of comment-free code, quotes included. */
function stringRanges(code: string): [number, number][] {
  const ranges: [number, number][] = [];
  let i = 0;
  while (i < code.length) {
    const c = code[i] as string;
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < code.length && code[j] !== c) {
        j += code[j] === "\\" ? 2 : 1;
      }
      ranges.push([i, j + 1]);
      i = j + 1;
    } else {
      i += 1;
    }
  }
  return ranges;
}

/** The index past the last of the `(...)` groups after `from`, as in `.skip.each(x)(y, f)`. */
function closeGroups(code: string, from: number): number {
  let pos = from;
  for (;;) {
    let next = pos;
    while (/\s/.test(code[next] ?? "")) next += 1;
    const each = /^\.each\b/.exec(code.slice(next));
    if (each) next += each[0].length;
    while (/\s/.test(code[next] ?? "")) next += 1;
    if (code[next] !== "(") return pos;
    pos = closeParen(code, next);
  }
}

/**
 * The `it` and `test` calls that run: the title as written (a template keeps its `${...}`
 * parts) and the range of the call. A call in a comment or a string, a `.skip` or `.todo`
 * call, and a call inside `describe.skip` or `describe.todo` (also with `.each`) prove nothing;
 * a conditional skip (`skipIf`, `runIf`) still runs.
 */
function testCalls(source: string): { title: string; body: [number, number] }[] {
  const code = stripComments(source);
  const strings = stringRanges(code);
  const inString = (at: number) => strings.some(([a, b]) => at > a && at < b);
  const skipped: [number, number][] = [];
  for (const m of code.matchAll(/\bdescribe\.(?:skip|todo)\b/g)) {
    const at = m.index ?? 0;
    if (inString(at)) continue;
    skipped.push([at, closeGroups(code, at + m[0].length)]);
  }
  const calls: { title: string; body: [number, number] }[] = [];
  const call =
    /(?<![.\w$])(?:it|test)(?:\.(?:each\([^)]*\)|only|runIf\([^)]*\)|skipIf\([^)]*\)))?\(\s*(["'`])/g;
  for (const m of code.matchAll(call)) {
    const at = m.index ?? 0;
    if (inString(at) || skipped.some(([a, b]) => at > a && at < b)) continue;
    const quote = m[1] as string;
    const start = at + m[0].length;
    let end = start;
    while (end < code.length && code[end] !== quote) {
      end += code[end] === "\\" ? 2 : 1;
    }
    const open = at + m[0].lastIndexOf("(");
    calls.push({ title: code.slice(start, end), body: [open, closeParen(code, open)] });
  }
  return calls;
}

function testTitles(source: string): string[] {
  return testCalls(source).map((c) => c.title);
}

/** The text of every running test call, comments blanked: where an executed count may sit. */
function runningTestCode(source: string): string {
  const code = stripComments(source);
  // RR3 FND112: the text of a string is no assertion: each string keeps its quotes only.
  let blanked = code;
  for (const [a, b] of stringRanges(code)) {
    blanked = blanked.slice(0, a + 1) + " ".repeat(Math.max(0, b - a - 2)) + blanked.slice(b - 1);
  }
  return testCalls(source)
    .map(({ body: [a, b] }) => blanked.slice(a, b))
    .join("\n");
}

/** Rust source with its comments blanked: a commented line configures nothing. */
function stripRustComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i] as string;
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
    } else if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else if (c === '"') {
      let j = i + 1;
      while (j < source.length && source[j] !== '"') j += source[j] === "\\" ? 2 : 1;
      out += source.slice(i, j + 1);
      i = j + 1;
    } else if (c === "'" && (next === "\\" || source[i + 2] === "'")) {
      // A char literal such as '"' or '\''; a lifetime such as 'a has no closing quote.
      const end = source.indexOf("'", i + (next === "\\" ? 3 : 2));
      out += source.slice(i, end + 1);
      i = end + 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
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

  it("BFS-51 AC24 reader: a test in a comment, a skipped test and a skipped describe prove nothing", () => {
    const src = [
      '// it("BFS-1 AC1: removed", () => {});',
      '/* it("BFS-1 AC2: in a block comment", () => {}); */',
      'it.skip("BFS-1 AC3: skipped", () => {});',
      'it.todo("BFS-1 AC4: todo");',
      'describe.skip("off", () => { it("BFS-1 AC5: in a skipped describe", () => {}); });',
      'const url = "https://example.test/x"; it("BFS-1 AC6: runs", () => {});',
      'describe.skipIf(!on)("gated", () => { it("BFS-1 AC7: gated", () => {}); });',
      'describe.skip.each([1])("each off", () => { it("BFS-1 AC8: skipped each", () => {}); });',
      `const sample = 'it("BFS-1 AC9: in a string", () => {})';`,
      "const tpl = `test('BFS-1 AC10: in a template', () => {})`;",
    ].join("\n");
    expect(testTitles(src)).toEqual(["BFS-1 AC6: runs", "BFS-1 AC7: gated"]);
  });

  it("BFS-51 AC25 reader: an executed count in a skipped test or outside a test counts nothing", () => {
    const src = [
      'it.skip("count", () => expect(ran).toBe(FV_NEXT.fsxSeeds.length));',
      "expect(top).toBe(FV_NEXT.schedules);",
      'it("runs", () => { expect(all).toHaveLength(FV_NEXT.twinCases); });',
    ].join("\n");
    const code = runningTestCode(src);
    expect(code).not.toContain("expect(ran).toBe(FV_NEXT.fsxSeeds.length)");
    expect(code).not.toContain("expect(top).toBe(FV_NEXT.schedules)");
    expect(code).toContain("expect(all).toHaveLength(FV_NEXT.twinCases)");
    // RR3 FND112, FND105: an assertion in a string, and a method named test, count nothing.
    const quoted = runningTestCode(
      'it("x", () => { const s = "expect(n).toBe(FV_NEXT.schedules)"; });',
    );
    expect(quoted).not.toContain("expect(n).toBe(FV_NEXT.schedules)");
    expect(testTitles('re.test("BFS-1 AC1: a regex call"); obj.it("BFS-1 AC2: a method")')).toEqual(
      [],
    );
    const rust = "const PROPERTY_CASES: u32 = 256;\n  cases: 1, // cases: PROPERTY_CASES\n";
    expect(stripRustComments(rust)).not.toContain("cases: PROPERTY_CASES");
    expect(stripRustComments('let s = "http://x"; cases: PROPERTY_CASES')).toContain(
      "cases: PROPERTY_CASES",
    );
  });
});

/** K2: the counts, as the plan gives them. FV_NEXT must hold exactly these. */
const K2 = {
  seed: 20261224,
  faultRuns: 60,
  faultMaxOps: 12,
  twinCases: 100,
  twinPairs: 3,
  propertyCases: 256,
  fsxSeeds: [20261224, 20261225, 20261226],
  schedules: 20,
  scheduleMaxEvents: 6,
  testingRuns: 20,
};

/**
 * K2: the test files that run a counted runner, the count names each one uses, and the
 * assertion that checks the runs it made against its count.
 */
const COUNTED: Record<string, { names: (keyof typeof FV_NEXT)[]; executed: string[] }> = {
  "tests/integration/fault-runs.test.ts": {
    names: ["faultRuns", "faultMaxOps", "seed"],
    executed: ["expect(details.numRuns).toBe(FV_NEXT.faultRuns)"],
  },
  "tests/integration/sql-twins.test.ts": {
    names: ["twinCases", "twinPairs", "seed"],
    executed: [
      "expect(compared).toBe(FV_NEXT.twinCases)",
      "expect(stored).toBe(FV_NEXT.twinCases)",
      "expect(PAIRS).toHaveLength(FV_NEXT.twinPairs)",
    ],
  },
  "tests/integration/posix.test.ts": {
    names: ["fsxSeeds"],
    executed: ["expect(ran).toBe(FV_NEXT.fsxSeeds.length)"],
  },
  "tests/integration/mount-schedules.test.ts": {
    names: ["schedules", "scheduleMaxEvents", "seed"],
    executed: ["expect(executed).toBe(FV_NEXT.schedules)"],
  },
  "tests/integration/testing-subpath.test.ts": {
    names: ["testingRuns", "seed"],
    executed: [
      "expect(report.runs).toBe(FV_NEXT.testingRuns)",
      "expect(report.workspaceIds).toHaveLength(FV_NEXT.testingRuns)",
    ],
  },
  "tests/unit/testing-subpath.test.ts": {
    names: ["testingRuns", "seed"],
    executed: ["expect(runs).toHaveLength(FV_NEXT.testingRuns)"],
  },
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
    expect(FV_NEXT, "fv-next-counts.ts holds the counts of K2").toEqual(K2);
    for (const [rel, { names, executed }] of Object.entries(COUNTED)) {
      const src = read(rel);
      const code = stripComments(src);
      expect(src, `${rel} imports FV_NEXT`).toMatch(
        /import \{ FV_NEXT \} from "\.\.\/support\/fv-next-counts\.js";/,
      );
      for (const name of names) {
        expect(code, `${rel} reads FV_NEXT.${name}`).toContain(`FV_NEXT.${name}`);
      }
      const literal = src.split("\n").find((l) => COUNT_LITERAL.test(l));
      expect(literal, `${rel} writes a run count as a number`).toBeUndefined();
      // RR2 FND89: the assertion counts only in a test that runs.
      const running = runningTestCode(src);
      for (const assertion of executed) {
        expect(running, `${rel} asserts its executed runs: ${assertion}`).toContain(assertion);
      }
    }
    for (const rel of PROPERTY_FILES) {
      const src = stripRustComments(read(rel));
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

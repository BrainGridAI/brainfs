// BFS-51 R13: the source scans of the guard tests. A call or an assertion in a comment or a
// string proves nothing; tests/unit/source-scan.test.ts runs each scan on known-bad input.

/**
 * The source with each comment blanked out and the text of each string kept, so that a call in
 * a comment is gone and the offsets stay. A `//` or `/*` inside a string is not a comment.
 */
export function stripComments(source: string): string {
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
export function closeParen(source: string, open: number): number {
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
export function stringRanges(code: string): [number, number][] {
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
export function closeGroups(code: string, from: number): number {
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
export function testCalls(source: string): { title: string; body: [number, number] }[] {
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

export function testTitles(source: string): string[] {
  return testCalls(source).map((c) => c.title);
}

/** The text of every running test call, comments blanked: where an executed count may sit. */
export function runningTestCode(source: string): string {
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
export function stripRustComments(source: string): string {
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

/**
 * Comment-free Rust with the text of each string literal blanked, quotes and offsets kept: a
 * plain "..." string and a raw r"...", r#"..."# string.
 */
export function blankRustStrings(code: string): string {
  return code
    .replace(
      /\br(#*)"([\s\S]*?)"\1/g,
      (_m, h: string, s: string) => `r${h}"${s.replace(/[^\n]/g, " ")}"${h}`,
    )
    .replace(/"(?:[^"\\]|\\[\s\S])*"/g, (m) => `"${" ".repeat(m.length - 2)}"`);
}

/** The text from `fn <name>(` to the brace that closes its body, or undefined. */
function rustFnBody(code: string, name: string): string | undefined {
  const start = code.search(new RegExp(`\\bfn\\s+${name}\\s*\\(`));
  if (start < 0) return undefined;
  const open = code.indexOf("{", start);
  if (open < 0) return undefined;
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}" && --depth === 0) return code.slice(start, i + 1);
  }
  return undefined;
}

/**
 * RR4 FND118: what keeps the proptest properties of one Rust file off K2: a config that is not
 * the live code (comments are stripped first), or a `proptest!` block that does not apply it.
 */
export function propertyConfigProblems(source: string, cases: number, seed: number): string[] {
  const code = blankRustStrings(stripRustComments(source));
  const problems: string[] = [];
  if (!code.includes(`const PROPERTY_CASES: u32 = ${cases};`)) problems.push("PROPERTY_CASES");
  // RR5 FND119: the settings count only inside the body of `fn config()`, and the text of a
  // string is blanked, so a pin elsewhere in the file configures nothing.
  const config = rustFnBody(code, "config");
  if (config === undefined) problems.push("no fn config()");
  const body = config ?? "";
  if (!/\bcases:\s*PROPERTY_CASES\s*,/.test(body)) problems.push("cases");
  if (!new RegExp(`\\brng_seed:\\s*RngSeed::Fixed\\(${seed}\\)\\s*,`).test(body))
    problems.push("seed");
  if (!/\bfailure_persistence:\s*None\s*,/.test(body)) problems.push("failure_persistence");
  const blocks = [...code.matchAll(/\bproptest!\s*\{\s*([^\n]*)/g)];
  if (blocks.length === 0) problems.push("no proptest! block");
  for (const b of blocks) {
    if (!/^#!\[proptest_config\(config\(\)\)\]/.test((b[1] ?? "").trim())) {
      problems.push("a proptest! block without #![proptest_config(config())]");
    }
  }
  return problems;
}

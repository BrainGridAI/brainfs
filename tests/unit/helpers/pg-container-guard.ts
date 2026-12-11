// BFS-36 R1: the literal form of a Postgres container start that the AC1 guard refuses.

import ts from "typescript";

/**
 * Docker global options that take a value as the next argument. Every other global option before
 * the command is a flag.
 */
const VALUE_OPTIONS = new Set([
  "--config",
  "-c",
  "--context",
  "-H",
  "--host",
  "-l",
  "--log-level",
  "--tlscacert",
  "--tlscert",
  "--tlskey",
]);

/**
 * True when an argument list starts a container of the Postgres image: only global options and
 * "container" come before "run", and a later argument is a literal that names the image. An
 * argument that is no single string literal is null.
 */
function startsContainer(args: Array<string | null>): boolean {
  let i = 0;
  for (;;) {
    const arg = args[i];
    if (typeof arg !== "string" || !arg.startsWith("-")) break;
    i += VALUE_OPTIONS.has(arg) ? 2 : 1;
  }
  if (args[i] === "container") i += 1;
  if (args[i] !== "run") return false;
  return args.slice(i + 1).some((arg) => arg?.includes("pgvector/pgvector") ?? false);
}

/** TypeScript: the compiler's own parser, so comments, regex literals and strings are exact. */
function tsStartsContainer(src: string): boolean {
  const file = ts.createSourceFile(
    "guard.ts",
    src,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isArrayLiteralExpression(node)) {
      const args = node.elements.map((e) =>
        ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) ? e.text : null,
      );
      if (startsContainer(args)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

type Token =
  | { kind: "string"; value: string }
  | { kind: "punct"; value: string }
  | { kind: "code" };

/**
 * Rust: splits source into strings, brackets, commas and other code, and drops comments. Rust has
 * no regex literal; a raw string may hold quotes, and a single quote is a char literal or a
 * lifetime.
 */
function rustTokens(src: string): Token[] {
  const out: Token[] = [];
  const patterns: RegExp[] = [
    /\/\/[^\n\r]*/y, // line comment
    /\/\*[\s\S]*?\*\//y, // block comment (Rust nests them; a test file holds none nested)
    /b?r(#*)"([\s\S]*?)"\1/y, // raw string
    /b?"((?:\\[\s\S]|[^"\\])*)"/y, // string
    /b?'(\\.[^'\n]{0,8}|[^'\\\n])'/y, // char literal
  ];
  let i = 0;
  scan: while (i < src.length) {
    for (const [n, re] of patterns.entries()) {
      re.lastIndex = i;
      const m = re.exec(src);
      if (!m) continue;
      i = re.lastIndex;
      if (n === 2) out.push({ kind: "string", value: m[2] ?? "" });
      else if (n >= 3) out.push({ kind: "string", value: m[1] ?? "" });
      continue scan;
    }
    const c = src[i] as string;
    if ("[](){},".includes(c)) out.push({ kind: "punct", value: c });
    else if (!/\s/.test(c)) out.push({ kind: "code" });
    i += 1;
  }
  return out;
}

function rustStartsContainer(src: string): boolean {
  const stack: Array<{ open: string; elements: Token[][] }> = [];
  for (const token of rustTokens(src)) {
    const top = stack[stack.length - 1];
    if (token.kind === "punct" && "[({".includes(token.value)) {
      top?.elements[top.elements.length - 1]?.push({ kind: "code" });
      stack.push({ open: token.value, elements: [[]] });
    } else if (token.kind === "punct" && "])}".includes(token.value)) {
      const group = stack.pop();
      if (group?.open !== "[") continue;
      const args = group.elements
        .filter((e) => e.length > 0)
        .map((e) => {
          const [only] = e;
          return e.length === 1 && only?.kind === "string" ? only.value : null;
        });
      if (startsContainer(args)) return true;
    } else if (token.kind === "punct" && token.value === ",") {
      top?.elements.push([]);
    } else {
      top?.elements[top.elements.length - 1]?.push(token);
    }
  }
  return false;
}

/** True when the source holds a literal argument list that starts a Postgres container. */
export function startsPgContainer(src: string, language: "ts" | "rs" = "ts"): boolean {
  return language === "rs" ? rustStartsContainer(src) : tsStartsContainer(src);
}

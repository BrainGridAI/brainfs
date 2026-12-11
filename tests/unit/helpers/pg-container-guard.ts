// BFS-36 R1: the literal form of a Postgres container start that the AC1 guard refuses.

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

type Token =
  | { kind: "string"; value: string }
  | { kind: "punct"; value: string }
  | { kind: "code" };

/**
 * Splits TypeScript or Rust source into strings, brackets, commas and other code. Comments are
 * dropped, so a comment never hides or joins an argument.
 */
function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i] as string;
    const next = src[i + 1];
    if (c === "/" && next === "/") {
      const end = src.indexOf("\n", i);
      i = end < 0 ? src.length : end + 1;
    } else if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
    } else if (c === '"' || c === "`" || c === "'") {
      // A single quote is a Rust char literal; Biome writes every TypeScript string with double
      // quotes. A lifetime such as 'a is no literal and stays code.
      const re =
        c === "'"
          ? /'(\\.[^'\n]{0,8}|[^'\\\n])'/y
          : c === '"'
            ? /"((?:\\.|[^"\\])*)"/y
            : /`((?:\\.|[^`\\])*)`/y;
      re.lastIndex = i;
      const m = re.exec(src);
      if (m) {
        out.push({ kind: "string", value: m[1] ?? "" });
        i = re.lastIndex;
      } else {
        out.push({ kind: "code" });
        i += 1;
      }
    } else if ("[](){},".includes(c)) {
      out.push({ kind: "punct", value: c });
      i += 1;
    } else if (/\s/.test(c)) {
      i += 1;
    } else {
      out.push({ kind: "code" });
      i += 1;
    }
  }
  return out;
}

/** The string value of an argument that is one literal, else null. */
function literal(element: Token[]): string | null {
  const [only] = element;
  return element.length === 1 && only?.kind === "string" ? only.value : null;
}

/**
 * True when the argument list starts a container of the Postgres image: only global options and
 * "container" come before "run", and a later argument is a literal that names the image.
 */
function startsContainer(elements: Token[][]): boolean {
  let i = 0;
  for (;;) {
    const arg = literal(elements[i] ?? []);
    if (arg === null || !arg.startsWith("-")) break;
    i += VALUE_OPTIONS.has(arg) ? 2 : 1;
  }
  if (literal(elements[i] ?? []) === "container") i += 1;
  if (literal(elements[i] ?? []) !== "run") return false;
  return elements.slice(i + 1).some((e) => literal(e)?.includes("pgvector/pgvector") ?? false);
}

/** True when the source holds a literal argument list that starts a Postgres container. */
export function startsPgContainer(src: string): boolean {
  // Each open bracket of any kind; only a square bracket is an argument list.
  const stack: Array<{ open: string; elements: Token[][] }> = [];
  for (const token of tokenize(src)) {
    const top = stack[stack.length - 1];
    if (token.kind === "punct" && "[({".includes(token.value)) {
      top?.elements[top.elements.length - 1]?.push({ kind: "code" });
      stack.push({ open: token.value, elements: [[]] });
    } else if (token.kind === "punct" && "])}".includes(token.value)) {
      const group = stack.pop();
      if (group?.open === "[" && startsContainer(group.elements.filter((e) => e.length > 0))) {
        return true;
      }
    } else if (token.kind === "punct" && token.value === ",") {
      top?.elements.push([]);
    } else {
      top?.elements[top.elements.length - 1]?.push(token);
    }
  }
  return false;
}

#!/usr/bin/env node
/**
 * The changelog commands. `CHANGELOG.md` and `docs/changelog.md` are RENDERED from the typed
 * entries in `changelog/entries/` and the releases in `changelog/releases.json`; nobody edits
 * them by hand. See `changelog/README.md`.
 *
 *   pnpm changelog generate                     write the index, then both markdown files
 *   pnpm changelog check                        fail on a hand edit, a bad entry or a bad release
 *   pnpm changelog preview                      print the changelog with `## Unreleased`
 *   pnpm changelog release <version> [--date YYYY-MM-DD]
 *                                               list every unlisted entry under a new release
 *   node scripts/changelog.mjs check-release v<version>
 *                                               the release workflow's tag check
 *
 * The markdown files list released versions only. An entry no release lists is left out, so a
 * pull request that adds an entry changes neither file, and two such pull requests never
 * conflict. `tests/unit/changelog.test.ts` runs `checkRepo` on the checkout, so the CI checks
 * and the kit check run fail a hand edit.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import module from "node:module";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateChangelogIndex, parseEntryFileName, ROOT } from "./gen-changelog-index.mjs";

export const GENERATE_HINT =
  "add an entry file in changelog/entries/ and run pnpm changelog generate";

/** The markdown files the render writes, by the `file` option of `buildChangelogMd`. */
export const RENDERED = /** @type {const} */ ({ docs: "docs/changelog.md", root: "CHANGELOG.md" });

/** K4: the base names of a hand-kept changelog, with no extension or a text one. */
const CHANGELOG_NAME_RE =
  /^(changelog|changes|history|news|releases|release-notes|release_notes|releasenotes)(\.(md|mdx|markdown|txt|rst|adoc))?$/i;
const INDEX_FILE = "changelog/index.generated.ts";
const SATISFIES = "} satisfies ChangelogEntry;";
const WALK_SKIP = new Set([".git", "node_modules", "target", "dist", ".context", "coverage"]);

/** K7: a tracker id of the Radial workspace. Customer text never names one; `SHA-256` is fine. */
const TRACKER_ID_RE = /\b(?:ONE|BRA|RAD|SKL|PSM|BGB|SCR|WRT|GBT|BFS|GTF|FSM|ATL|BGIT|GTT)-\d+\b/;
const EM_DASH = "\u2014";
/** K5: `<major>.<minor>.<patch>`, each part `0` or digits with no leading zero. */
const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
/** A line markdown reads as a heading: an ATX `#`, or a setext underline of `=` or `-`. */
const HEADING_RE = /^ {0,3}(#|=+ *$|-+ *$)/;
/** A line break inside one body line: markdown reads CR, LF and the Unicode separators as one. */
const LINE_BREAK_RE = /[\r\n\u2028\u2029]/;
/** The width biome formats `changelog/releases.json` to (`biome.json` lineWidth). */
const LINE_WIDTH = 100;

/**
 * @typedef {{ slug: string, kind: string, title: string, date: string, body: readonly string[] }} Entry
 * @typedef {{ version: string, date: string, entries: readonly string[] }} Release
 * @typedef {{ id: string, file: string, entry: Entry }} Listed
 */

/** @param {string} root */
function paths(root) {
  const dir = join(root, "changelog");
  return {
    entriesDir: join(dir, "entries"),
    indexPath: join(dir, "index.generated.ts"),
    releasesPath: join(dir, "releases.json"),
  };
}

/**
 * The root's own typed data module: the renderer and the kinds. Load it after the root's index
 * exists, since the module imports the index.
 * @param {string} root
 * @returns {Promise<{ KIND_LABELS: Record<string, string>, buildChangelogMd: Function }>}
 */
async function dataModule(root) {
  return import(pathToFileURL(join(root, "changelog/changelog-data.ts")).href);
}

/** @param {string} value */
export function isCalendarDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === value;
}

/** @param {unknown} err */
const errorText = (err) => (err instanceof Error ? err.message : String(err));

/** The entries folders whose files may import nothing at run time. */
const guardedDirs = new Set();

/**
 * R1: an entry imports nothing but types. Node erases an `import type` before the entry runs, so
 * any import an entry file still makes at run time (static, dynamic, in any expression) is a value
 * import. This resolve hook refuses it, so a package the release job never installs is named,
 * never crashed on.
 * @param {string} entriesDir
 */
function refuseRunTimeImports(entriesDir) {
  const prefix = `${pathToFileURL(entriesDir).href}/`;
  if (guardedDirs.size === 0) {
    module.registerHooks({
      resolve(specifier, context, nextResolve) {
        const parent = context.parentURL ?? "";
        for (const dir of guardedDirs) {
          if (parent.startsWith(dir)) {
            throw new Error(`imports "${specifier}" at run time; an entry uses import type only`);
          }
        }
        return nextResolve(specifier, context);
      },
    });
  }
  guardedDirs.add(prefix);
}

/**
 * The offset of each `satisfies` operator in a TypeScript source, by Node's own type stripping:
 * an operator is erased, a word in a string or a comment is not.
 * @param {string} source
 */
function satisfiesOffsets(source) {
  // Node marks the stripping function experimental; its warning is no problem of the entry.
  const emit = process.emitWarning;
  process.emitWarning = /** @type {typeof process.emitWarning} */ (
    (/** @type {any} */ warning, /** @type {any[]} */ ...rest) =>
      String(warning).includes("stripTypeScriptTypes")
        ? undefined
        : emit.call(process, warning, ...rest)
  );
  let code;
  try {
    code = module.stripTypeScriptTypes(source, { mode: "strip" });
  } finally {
    process.emitWarning = emit;
  }
  return [...source.matchAll(/\bsatisfies\b/g)]
    .map((m) => m.index)
    .filter((at) => code.slice(at, at + "satisfies".length).trim() === "");
}

/**
 * The entries of a root, in index order. Writes the root's index (strict) first.
 * @param {string} root
 * @returns {Promise<Listed[]>}
 */
export async function loadEntries(root) {
  const { entriesDir, indexPath } = paths(root);
  generateChangelogIndex({ entriesDir, indexPath });
  refuseRunTimeImports(entriesDir);
  /** @type {any} */
  let index;
  try {
    index = await import(`${pathToFileURL(indexPath).href}?t=${Date.now()}`);
  } catch (err) {
    // Name the entry that failed: each entry module keeps its first failure.
    for (const name of readdirSync(entriesDir)
      .filter((n) => parseEntryFileName(n))
      .sort()) {
      try {
        await import(pathToFileURL(join(entriesDir, name)).href);
      } catch (entryErr) {
        throw new Error(`changelog/entries/${name}: ${errorText(entryErr)}`);
      }
    }
    throw err;
  }
  /** @type {string[]} */
  const files = [...index.GENERATED_CHANGELOG_FILES];
  return files.map((file, i) => ({
    id: file.replace(/\.ts$/, ""),
    file,
    entry: index.GENERATED_CHANGELOG[i],
  }));
}

/** Words after which a `/` starts a regular expression, never a division. */
const REGEX_AFTER_WORD = new Set(
  "return typeof case do else in of new delete void throw instanceof yield await".split(" "),
);

/**
 * The source with the text of every string, template, regular expression and comment blanked to
 * spaces, for the layout check of an entry: a line of customer text is never read as its
 * `export default {` or its closing line. Quotes, slashes, line breaks and the code inside a
 * template's `${...}` stay; every character of the source gives one character of the result.
 * It is a lexer, not a parser: imports and `satisfies` are checked by Node itself (above).
 * @param {string} source
 */
export function codeOnly(source) {
  let out = "";
  let i = 0;
  const blank = (/** @type {string} */ c) => (c === "\n" ? "\n" : " ");
  const escaped = () => {
    out += " ";
    i++;
    if (i < source.length) out += blank(source[i++]);
  };
  const quoted = (/** @type {string} */ q) => {
    out += q;
    i++;
    while (i < source.length && source[i] !== q && source[i] !== "\n") {
      if (source[i] === "\\") escaped();
      else out += blank(source[i++]);
    }
    if (source[i] === q) out += source[i++];
  };
  const regex = () => {
    out += "/";
    i++;
    let inClass = false;
    while (i < source.length && source[i] !== "\n") {
      const c = source[i];
      if (c === "\\") {
        escaped();
        continue;
      }
      if (c === "/" && !inClass) break;
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      out += " ";
      i++;
    }
    if (source[i] === "/") out += source[i++];
  };
  const template = () => {
    out += "`";
    i++;
    while (i < source.length && source[i] !== "`") {
      if (source[i] === "\\") escaped();
      else if (source[i] === "$" && source[i + 1] === "{") {
        out += "${";
        i += 2;
        code(true);
        if (i < source.length) out += source[i++];
      } else out += blank(source[i++]);
    }
    if (source[i] === "`") out += source[i++];
  };
  /** Code to the end, or, inside a template, to the `}` that closes its `${`. */
  const code = (/** @type {boolean} */ inTemplate) => {
    let depth = 0;
    let prev = "";
    let word = "";
    while (i < source.length) {
      const c = source[i];
      if (c === "}" && inTemplate && depth === 0) return;
      if (c === '"' || c === "'") quoted(c);
      else if (c === "`") template();
      else if (c === "/" && source[i + 1] === "/") {
        while (i < source.length && !"\n\r\u2028\u2029".includes(source[i]))
          out += blank(source[i++]);
        continue;
      } else if (c === "/" && source[i + 1] === "*") {
        const close = source.indexOf("*/", i + 2);
        const stop = close < 0 ? source.length : close + 2;
        while (i < stop) out += blank(source[i++]);
        continue;
      } else if (
        c === "/" &&
        (prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev) || REGEX_AFTER_WORD.has(word))
      )
        regex();
      else {
        if (c === "{") depth++;
        else if (c === "}") depth--;
        out += c;
        i++;
        if (/\s/.test(c)) continue;
        word = /[\w$]/.test(c) ? (/[\w$]/.test(prev) ? word : "") + c : "";
        prev = c;
        continue;
      }
      prev = c;
      word = "";
    }
  };
  code(false);
  return out;
}

/**
 * R1, the source half: each entry file has one `export default {` line, whose closing line
 * `} satisfies ChangelogEntry;` ends the file, and no other `satisfies`. Read as text before any
 * entry runs. Imports are checked when the entries load (`refuseRunTimeImports`). A folder or a
 * link under an entry name is left to the generator, which names it as misnamed.
 * @param {string} root
 */
export function checkSources(root) {
  const { entriesDir } = paths(root);
  const problems = [];
  const files = readdirSync(entriesDir, { withFileTypes: true })
    .filter((d) => d.isFile() && parseEntryFileName(d.name))
    .map((d) => d.name)
    .sort();
  for (const file of files) {
    const at = `changelog/entries/${file}`;
    const source = readFileSync(join(entriesDir, file), "utf8").replace(/\r\n/g, "\n");
    const shown = source.split("\n");
    const lines = codeOnly(source).trimEnd().split("\n");
    const lineOf = (/** @type {number} */ i) => `${at}:${i + 1}`;
    const quote = (/** @type {number} */ i) => `"${shown[i].trim()}"`;
    const start = lines.indexOf("export default {");
    if (start < 0 || lines.lastIndexOf("export default {") !== start) {
      problems.push(`${at}: needs one "export default {" line`);
      continue;
    }
    // The object's own lines are indented: its first unindented line closes it.
    const close = lines.findIndex((l, i) => i > start && /^\S/.test(l));
    if (close < 0) {
      problems.push(`${at}: the default export has no closing line "${SATISFIES}"`);
      continue;
    }
    if (lines[close] !== SATISFIES) {
      problems.push(
        `${lineOf(close)}: the default export ends ${quote(close)}; end it with "${SATISFIES}"`,
      );
    }
    const after = lines.findIndex((l, i) => i > close && l.trim() !== "");
    if (after >= 0) {
      problems.push(
        `${lineOf(after)}: ${quote(after)} is code after the default export; the default export must be the last statement, the one that satisfies ChangelogEntry`,
      );
    }
    /** @type {number[]} */
    let offsets;
    try {
      offsets = satisfiesOffsets(source);
    } catch (err) {
      problems.push(`${at}: is not TypeScript that Node runs: ${errorText(err)}`);
      continue;
    }
    const lineAt = (/** @type {number} */ offset) => source.slice(0, offset).split("\n").length - 1;
    const second = offsets.map(lineAt).find((i) => i !== close);
    if (second !== undefined) {
      problems.push(
        `${lineOf(second)}: a second satisfies; only the default export satisfies ChangelogEntry`,
      );
    }
  }
  return problems;
}

/**
 * R1, the data half: each entry's fields, against its file name and the other entries.
 * @param {Listed[]} listed
 * @param {readonly string[]} kinds the keys of `KIND_LABELS` in changelog-data.ts
 */
export function checkEntries(listed, kinds) {
  const problems = [];
  /** @type {Map<string, string>} */
  const slugs = new Map();
  for (const { file, entry } of listed) {
    const name = parseEntryFileName(file);
    const at = `changelog/entries/${file}`;
    if (!entry || typeof entry !== "object") {
      problems.push(
        `${at}: has no default export (export default { ... } satisfies ChangelogEntry)`,
      );
      continue;
    }
    if (entry.slug !== name?.slug)
      problems.push(`${at}: slug "${entry.slug}" is not "${name?.slug}"`);
    const other = slugs.get(entry.slug);
    if (other) problems.push(`${at}: slug "${entry.slug}" is also the slug of ${other}`);
    slugs.set(entry.slug, `changelog/entries/${file}`);
    if (entry.date !== name?.date)
      problems.push(`${at}: date "${entry.date}" is not "${name?.date}"`);
    else if (!isCalendarDate(entry.date)) problems.push(`${at}: date "${entry.date}" is no day`);
    if (!kinds.includes(entry.kind))
      problems.push(`${at}: kind "${entry.kind}" is not one of ${kinds.join(", ")}`);
    if (typeof entry.title !== "string" || entry.title.trim() === "")
      problems.push(`${at}: title is blank`);
    // Customer text: the readers are the users of the npm package.
    const fields = /** @type {[string, unknown][]} */ ([
      ["title", entry.title],
      ["body", Array.isArray(entry.body) ? entry.body.join("\n") : ""],
    ]);
    for (const [field, value] of fields) {
      if (typeof value !== "string") continue;
      const id = TRACKER_ID_RE.exec(value);
      if (id)
        problems.push(
          `${at}: ${field} names the tracker id ${id[0]}; write what the reader can now do`,
        );
      if (value.includes(EM_DASH))
        problems.push(`${at}: ${field} holds an em dash; use a period or a colon`);
    }
    const body = entry.body;
    if (!Array.isArray(body) || body.some((line) => typeof line !== "string")) {
      problems.push(`${at}: body is not a list of strings (one string for each line of markdown)`);
    } else if (body.some((line) => LINE_BREAK_RE.test(line))) {
      problems.push(
        `${at}: body has a line break inside one string; give each line its own string`,
      );
    } else if (body.join("").trim() === "") {
      problems.push(`${at}: body is blank (one string for each line of markdown)`);
    } else if (body[0].trim() === "" || body[body.length - 1].trim() === "") {
      problems.push(`${at}: body starts or ends with a blank line`);
    } else if (body.some((line) => HEADING_RE.test(line))) {
      problems.push(`${at}: body has a heading line; the render writes every heading`);
    }
  }
  return problems;
}

/**
 * The releases of a root, and every problem with them.
 * @param {string} root
 * @param {Listed[]} listed
 * @returns {{ releases: Release[], problems: string[] }}
 */
export function loadReleases(root, listed) {
  const { releasesPath } = paths(root);
  const problems = [];
  if (!existsSync(releasesPath))
    return { releases: [], problems: ["changelog/releases.json is missing"] };
  /** @type {unknown} */
  let data;
  try {
    data = JSON.parse(readFileSync(releasesPath, "utf8"));
  } catch (err) {
    return { releases: [], problems: [`changelog/releases.json is not JSON: ${err}`] };
  }
  if (!Array.isArray(data))
    return { releases: [], problems: ["changelog/releases.json is not a list"] };
  const ids = new Set(listed.map((l) => l.id));
  const seenEntries = new Set();
  const seenVersions = new Set();
  /** @type {Release[]} */
  const releases = [];
  for (const r of data) {
    const ok =
      r && typeof r.version === "string" && typeof r.date === "string" && Array.isArray(r.entries);
    if (!ok) {
      problems.push(
        `changelog/releases.json: ${JSON.stringify(r)} is not { version, date, entries }`,
      );
      continue;
    }
    if (!VERSION_RE.test(r.version))
      problems.push(`release ${r.version}: the version is not <major>.<minor>.<patch>`);
    if (!isCalendarDate(r.date))
      problems.push(`release ${r.version}: the date "${r.date}" is not YYYY-MM-DD`);
    if (seenVersions.has(r.version)) problems.push(`release ${r.version} is listed twice`);
    if (r.entries.length === 0) problems.push(`release ${r.version} has no entry`);
    seenVersions.add(r.version);
    for (const id of r.entries) {
      if (!ids.has(id))
        problems.push(`release ${r.version} lists ${id}, an entry that does not exist`);
      if (seenEntries.has(id)) problems.push(`${id} is listed twice in changelog/releases.json`);
      seenEntries.add(id);
    }
    releases.push(r);
  }
  return { releases, problems };
}

/**
 * Every file in the root whose name is a changelog name (K4), other than the two rendered ones.
 * @param {string} root
 */
export function strayChangelogs(root) {
  /** @type {string[]} */
  let files;
  if (existsSync(join(root, ".git"))) {
    // NUL-separated: git quotes a name with an unusual character in the newline form.
    files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
    })
      .split("\0")
      .filter(Boolean);
  } else {
    files = [];
    const walk = (/** @type {string} */ dir) => {
      for (const d of readdirSync(dir, { withFileTypes: true })) {
        if (d.isDirectory()) {
          if (!WALK_SKIP.has(d.name)) walk(join(dir, d.name));
        } else files.push(relative(root, join(dir, d.name)).split(sep).join("/"));
      }
    };
    walk(root);
  }
  const allowed = new Set(Object.values(RENDERED));
  // Git paths stay as written: a backslash is a character of a POSIX name, never a separator.
  return files
    .filter((f) => CHANGELOG_NAME_RE.test(basename(f)) && !allowed.has(f))
    .filter((f) => existsSync(join(root, f)))
    .sort();
}

/**
 * True when git tracks the generated index, which is gitignored and never committed.
 * @param {string} root
 */
export function indexIsTracked(root) {
  if (!existsSync(join(root, ".git"))) return false;
  const out = execFileSync("git", ["ls-files", "--", INDEX_FILE], { cwd: root, encoding: "utf8" });
  return out.trim() !== "";
}

/**
 * The two markdown files as the entries render them, by the root's own renderer.
 * @param {Loaded} loaded
 * @param {Release[]} releases
 * @param {{ unreleased?: boolean }} [options]
 */
export function renderFiles({ data, listed }, releases, { unreleased = false } = {}) {
  const { buildChangelogMd } = data;
  return Object.fromEntries(
    Object.entries(RENDERED).map(([file, path]) => [
      path,
      /** @type {string} */ (buildChangelogMd(listed, releases, { file, unreleased })),
    ]),
  );
}

/** @param {string} path @param {string} text */
function writeAtomic(path, text) {
  if (existsSync(path) && readFileSync(path, "utf8") === text) return;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/**
 * @typedef {Awaited<ReturnType<typeof dataModule>>} Data
 * @typedef {{ data: Data, listed: Listed[], releases: Release[], problems: string[] }} Loaded
 */

/**
 * Entries and releases, or the problems that stop a render.
 * @param {string} root
 * @returns {Promise<Loaded>}
 */
async function load(root) {
  /** @param {string[]} problems @returns {Loaded} */
  const fail = (problems) => ({
    data: /** @type {Data} */ ({}),
    listed: [],
    releases: [],
    problems,
  });
  if (indexIsTracked(root)) {
    // Refused before the index is written: a tracked index is a file a pull request edits.
    return fail([`${INDEX_FILE} is generated and gitignored: git rm --cached ${INDEX_FILE}`]);
  }
  try {
    const sourceProblems = existsSync(paths(root).entriesDir) ? checkSources(root) : [];
    if (sourceProblems.length > 0) return fail(sourceProblems);
    const listed = await loadEntries(root);
    const data = await dataModule(root);
    const { releases, problems } = loadReleases(root, listed);
    const kinds = Object.keys(data.KIND_LABELS);
    return { data, listed, releases, problems: [...checkEntries(listed, kinds), ...problems] };
  } catch (err) {
    return fail([err instanceof Error ? err.message : String(err)]);
  }
}

/**
 * R5: every problem with the changelog of a root. Empty = current.
 * @param {string} [root]
 */
export async function checkRepo(root = ROOT) {
  return (await checkLoaded(root)).problems;
}

/**
 * The check of a root, with what it loaded.
 * @param {string} root
 */
async function checkLoaded(root) {
  const loaded = await load(root);
  const problems = [...loaded.problems];
  if (problems.length === 0) {
    const files = renderFiles(loaded, loaded.releases);
    for (const [path, text] of Object.entries(files)) {
      const full = join(root, path);
      const now = existsSync(full) ? readFileSync(full, "utf8") : null;
      if (now !== text)
        problems.push(`${path} differs from the render of the entries: ${GENERATE_HINT}`);
    }
  }
  for (const f of strayChangelogs(root)) {
    problems.push(`${f} is a hand-kept changelog: ${GENERATE_HINT}, and delete ${f}`);
  }
  return { loaded, problems };
}

/**
 * Writes both markdown files. Returns the problems that stopped it, or none.
 * @param {string} [root]
 */
export async function generate(root = ROOT) {
  const loaded = await load(root);
  if (loaded.problems.length > 0) return loaded.problems;
  const files = renderFiles(loaded, loaded.releases);
  for (const [path, text] of Object.entries(files)) writeAtomic(join(root, path), text);
  return [];
}

/**
 * The changelog with `## Unreleased`, as text. Writes no file but the gitignored index.
 * @param {string} [root]
 */
export async function preview(root = ROOT) {
  const loaded = await load(root);
  if (loaded.problems.length > 0) return { text: "", problems: loaded.problems };
  const files = renderFiles(loaded, loaded.releases, { unreleased: true });
  return { text: files[RENDERED.docs], problems: [] };
}

/**
 * R6: a new release, first in the list, with every entry no release lists.
 * @param {string} root
 * @param {string} version
 * @param {string} date
 */
export async function addRelease(root, version, date) {
  if (!VERSION_RE.test(version)) return [`the version "${version}" is not <major>.<minor>.<patch>`];
  if (!isCalendarDate(date)) return [`the date "${date}" is not a calendar date YYYY-MM-DD`];
  const loaded = await load(root);
  const { listed, releases, problems } = loaded;
  if (problems.length > 0) return problems;
  if (releases.some((r) => r.version === version)) return [`${version} is already released`];
  const newest = releases.reduce(
    (a, r) => (a && a.date >= r.date ? a : r),
    /** @type {Release | null} */ (null),
  );
  if (newest && date < newest.date) {
    return [`the date ${date} is earlier than ${newest.version} (${newest.date})`];
  }
  const listedIds = new Set(releases.flatMap((r) => r.entries));
  const open = listed.filter((l) => !listedIds.has(l.id)).map((l) => l.id);
  if (open.length === 0) return ["no unreleased entry: add an entry file before a release"];
  const next = [{ version, date, entries: open }, ...releases];
  // The markdown first and the release list last, each replaced whole: a failure between the
  // writes leaves a release that a rerun of the same command, with the same date, completes.
  const files = renderFiles(loaded, next);
  try {
    for (const [path, text] of Object.entries(files)) writeAtomic(join(root, path), text);
    writeAtomic(paths(root).releasesPath, formatReleases(next));
  } catch (err) {
    return [
      `the release stopped part way (${err instanceof Error ? err.message : err}): rerun pnpm changelog release ${version} --date ${date}`,
    ];
  }
  return [];
}

/**
 * `changelog/releases.json` in the layout biome keeps: each release an expanded object, its
 * `entries` on one line when that line fits the width, else one entry a line.
 * @param {Release[]} releases
 */
export function formatReleases(releases) {
  const entries = (/** @type {readonly string[]} */ ids) => {
    const inline = `    "entries": [${ids.map((e) => JSON.stringify(e)).join(", ")}]`;
    if (inline.length <= LINE_WIDTH) return inline;
    return `    "entries": [\n${ids.map((e) => `      ${JSON.stringify(e)}`).join(",\n")}\n    ]`;
  };
  const one = (/** @type {Release} */ r) =>
    [
      "  {",
      `    "version": ${JSON.stringify(r.version)},`,
      `    "date": ${JSON.stringify(r.date)},`,
      entries(r.entries),
      "  }",
    ].join("\n");
  return `[\n${releases.map(one).join(",\n")}\n]\n`;
}

/**
 * R7: the release workflow's tag check.
 * @param {string} root
 * @param {string} tag
 */
export async function checkRelease(root, tag) {
  const m = /^v(.+)$/.exec(tag);
  if (!m || !VERSION_RE.test(m[1])) return [`the tag "${tag}" is not v<version>`];
  const { loaded, problems } = await checkLoaded(root);
  if (loaded.problems.length === 0 && !loaded.releases.some((r) => r.version === m[1])) {
    problems.push(`the changelog has no release ${m[1]}: run pnpm changelog release ${m[1]} first`);
  }
  return problems;
}

const RELEASE_USAGE = "usage: pnpm changelog release <version> [--date YYYY-MM-DD]";

/**
 * `<version> [--date <date>]`, in either order, and nothing else. Null on any other form.
 * @param {string[]} args
 */
export function parseReleaseArgs(args) {
  /** @type {string[]} */
  const positional = [];
  /** @type {string | undefined} */
  let date;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--date") {
      if (date !== undefined || i + 1 >= args.length || args[i + 1].startsWith("--")) return null;
      date = args[++i];
    } else if (args[i].startsWith("-")) return null;
    else positional.push(args[i]);
  }
  if (positional.length !== 1) return null;
  return { version: positional[0], date: date ?? new Date().toISOString().slice(0, 10) };
}

/** @param {string[]} argv */
async function main(argv) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 18)) {
    process.stderr.write(`changelog: needs Node 22.18 or later (this is ${process.version})\n`);
    return 1;
  }
  const [command, ...rest] = argv;
  /** @param {string[]} problems */
  const finish = (problems) => {
    if (problems.length === 0) return 0;
    process.stderr.write(`changelog: ${problems.length} problem(s)\n- ${problems.join("\n- ")}\n`);
    return 1;
  };
  switch (command) {
    case "generate":
      return finish(await generate());
    case "check": {
      const problems = await checkRepo();
      if (problems.length === 0) process.stdout.write("changelog: current\n");
      return finish(problems);
    }
    case "preview": {
      const { text, problems } = await preview();
      process.stdout.write(text);
      return finish(problems);
    }
    case "release": {
      const args = parseReleaseArgs(rest);
      if (!args) return finish([RELEASE_USAGE]);
      return finish(await addRelease(ROOT, args.version, args.date));
    }
    case "check-release":
      return finish(await checkRelease(ROOT, rest[0] ?? ""));
    default:
      process.stderr.write(
        "usage: node scripts/changelog.mjs generate | check | preview | release <version> [--date YYYY-MM-DD] | check-release v<version>\n",
      );
      return 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2));
}

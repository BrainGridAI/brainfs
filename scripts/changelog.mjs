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
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ENTRY_FILE_RE as ENTRY_NAME_RE,
  generateChangelogIndex,
  ROOT,
} from "./gen-changelog-index.mjs";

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

/** K5: `<major>.<minor>.<patch>`, each part `0` or digits with no leading zero. */
/** K7: a tracker id of the Radial workspace. Customer text never names one; `SHA-256` is fine. */
const TRACKER_ID_RE = /\b(?:ONE|BRA|RAD|SKL|PSM|BGB|SCR|WRT|GBT|BFS|GTF|FSM|ATL|BGIT|GTT)-\d+\b/;
const EM_DASH = "\u2014";
const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
/** A line markdown reads as a heading: an ATX `#`, or a setext underline of `=` or `-`. */
const HEADING_RE = /^ {0,3}(#|=+ *$|-+ *$)/;
const KINDS = ["feature", "improvement", "fix"];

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

/** The pure renderer lives in the typed data module; it is loaded after the repo index exists. */
async function dataModule() {
  generateChangelogIndex();
  return import(pathToFileURL(join(ROOT, "changelog/changelog-data.ts")).href);
}

/** @param {string} value */
export function isCalendarDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === value;
}

/**
 * The entries of a root, in index order. Writes the root's index (strict) first.
 * @param {string} root
 * @returns {Promise<Listed[]>}
 */
export async function loadEntries(root) {
  const { entriesDir, indexPath } = paths(root);
  generateChangelogIndex({ entriesDir, indexPath });
  const index = await import(`${pathToFileURL(indexPath).href}?t=${Date.now()}`);
  /** @type {string[]} */
  const files = [...index.GENERATED_CHANGELOG_FILES];
  return files.map((file, i) => ({
    id: file.replace(/\.ts$/, ""),
    file,
    entry: index.GENERATED_CHANGELOG[i],
  }));
}

/**
 * R1, the source half: each entry file is `import type` lines, then one `export default {` whose
 * closing line `} satisfies ChangelogEntry;` ends the file. Read as text BEFORE any entry is
 * imported, so a value import (a package the release job never installs) is named, not crashed on.
 * @param {string} root
 */
export function checkSources(root) {
  const { entriesDir } = paths(root);
  const problems = [];
  for (const file of readdirSync(entriesDir)
    .filter((f) => ENTRY_NAME_RE.test(f))
    .sort()) {
    const at = `changelog/entries/${file}`;
    const lines = readFileSync(join(entriesDir, file), "utf8").trimEnd().split("\n");
    const start = lines.indexOf("export default {");
    if (start < 0 || lines.lastIndexOf("export default {") !== start) {
      problems.push(`${at}: needs one "export default {" line`);
      continue;
    }
    if (lines[lines.length - 1] !== SATISFIES) {
      problems.push(`${at}: does not end with "${SATISFIES}"`);
    }
    // After `export default {`, only the object's own indented lines and its closing line.
    const tail = lines.slice(start + 1, -1).filter((l) => /^\S/.test(l));
    if (tail.length > 0 || lines.filter((l) => /\bsatisfies\b/.test(l)).length !== 1) {
      problems.push(
        `${at}: the default export must be the last statement, and the one that satisfies`,
      );
    }
    for (const line of lines.slice(0, start)) {
      if (line.trim() === "") continue;
      if (!/^import type /.test(line)) {
        problems.push(`${at}: "${line.trim()}" before the export; an entry uses import type only`);
      }
    }
  }
  return problems;
}

/**
 * R1, the data half: each entry's fields, against its file name and the other entries.
 * @param {Listed[]} listed
 */
export function checkEntries(listed) {
  const problems = [];
  /** @type {Map<string, string>} */
  const slugs = new Map();
  for (const { file, entry } of listed) {
    const m = /^(\d{4}-\d{2}-\d{2})-\d{2}-(.+)\.ts$/.exec(file);
    const at = `changelog/entries/${file}`;
    if (!entry || typeof entry !== "object") {
      problems.push(
        `${at}: has no default export (export default { ... } satisfies ChangelogEntry)`,
      );
      continue;
    }
    if (entry.slug !== m?.[2]) problems.push(`${at}: slug "${entry.slug}" is not "${m?.[2]}"`);
    const other = slugs.get(entry.slug);
    if (other) problems.push(`${at}: slug "${entry.slug}" is also the slug of ${other}`);
    slugs.set(entry.slug, `changelog/entries/${file}`);
    if (entry.date !== m?.[1]) problems.push(`${at}: date "${entry.date}" is not "${m?.[1]}"`);
    else if (!isCalendarDate(entry.date)) problems.push(`${at}: date "${entry.date}" is no day`);
    if (!KINDS.includes(entry.kind))
      problems.push(`${at}: kind "${entry.kind}" is not one of ${KINDS.join(", ")}`);
    if (typeof entry.title !== "string" || entry.title.trim() === "")
      problems.push(`${at}: title is blank`);
    // Customer text: the readers are the users of the npm package.
    const text = [entry.title, ...(Array.isArray(entry.body) ? entry.body : [])]
      .filter((t) => typeof t === "string")
      .join("\n");
    const id = TRACKER_ID_RE.exec(text);
    if (id) problems.push(`${at}: names the tracker id ${id[0]}; write what the reader can now do`);
    if (text.includes(EM_DASH)) problems.push(`${at}: holds an em dash; use a period or a colon`);
    const body = entry.body;
    if (
      !Array.isArray(body) ||
      body.some((line) => typeof line !== "string" || line.includes("\n")) ||
      body.join("").trim() === ""
    ) {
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
        } else files.push(relative(root, join(dir, d.name)));
      }
    };
    walk(root);
  }
  const allowed = new Set(Object.values(RENDERED));
  return files
    .map((f) => f.split("\\").join("/"))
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
 * The two markdown files as the entries render them.
 * @param {Listed[]} listed
 * @param {Release[]} releases
 * @param {{ unreleased?: boolean }} [options]
 */
export async function renderFiles(listed, releases, { unreleased = false } = {}) {
  const { buildChangelogMd } = await dataModule();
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
 * Entries and releases, or the problems that stop a render.
 * @param {string} root
 */
async function load(root) {
  if (indexIsTracked(root)) {
    // Refused before the index is written: a tracked index is a file a pull request edits.
    const problem = `${INDEX_FILE} is generated and gitignored: git rm --cached ${INDEX_FILE}`;
    return { listed: [], releases: [], problems: [problem] };
  }
  const sourceProblems = existsSync(paths(root).entriesDir) ? checkSources(root) : [];
  if (sourceProblems.length > 0) return { listed: [], releases: [], problems: sourceProblems };
  /** @type {Listed[]} */
  let listed;
  try {
    listed = await loadEntries(root);
  } catch (err) {
    return {
      listed: [],
      releases: [],
      problems: [err instanceof Error ? err.message : String(err)],
    };
  }
  const { releases, problems } = loadReleases(root, listed);
  return { listed, releases, problems: [...checkEntries(listed), ...problems] };
}

/**
 * R5: every problem with the changelog of a root. Empty = current.
 * @param {string} [root]
 */
export async function checkRepo(root = ROOT) {
  const { listed, releases, problems } = await load(root);
  if (problems.length === 0) {
    const files = await renderFiles(listed, releases);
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
  return problems;
}

/**
 * Writes both markdown files. Returns the problems that stopped it, or none.
 * @param {string} [root]
 */
export async function generate(root = ROOT) {
  const { listed, releases, problems } = await load(root);
  if (problems.length > 0) return problems;
  const files = await renderFiles(listed, releases);
  for (const [path, text] of Object.entries(files)) writeAtomic(join(root, path), text);
  return [];
}

/**
 * The changelog with `## Unreleased`, as text. Writes no file but the gitignored index.
 * @param {string} [root]
 */
export async function preview(root = ROOT) {
  const { listed, releases, problems } = await load(root);
  if (problems.length > 0) return { text: "", problems };
  const files = await renderFiles(listed, releases, { unreleased: true });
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
  const { listed, releases, problems } = await load(root);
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
  const files = await renderFiles(listed, next);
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
 * `changelog/releases.json` in the layout biome formats it.
 * @param {Release[]} releases
 */
export function formatReleases(releases) {
  const one = (/** @type {Release} */ r) =>
    [
      "  {",
      `    "version": ${JSON.stringify(r.version)},`,
      `    "date": ${JSON.stringify(r.date)},`,
      `    "entries": [${r.entries.length === 0 ? "" : `\n${r.entries.map((e) => `      ${JSON.stringify(e)}`).join(",\n")}\n    `}]`,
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
  const problems = await checkRepo(root);
  const { releases } = await load(root);
  if (!releases.some((r) => r.version === m[1])) {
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

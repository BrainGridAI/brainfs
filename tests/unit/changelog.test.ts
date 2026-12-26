import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { checkRepo, formatReleases } from "../../scripts/changelog.mjs";

/**
 * The changelog commands, run as a maintainer runs them: `node scripts/changelog.mjs <command>`
 * in a git checkout that holds the scripts, the entries, the releases and the two rendered files.
 * Each scenario gets its own temporary checkout, so no test writes to this repository.
 */

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
/** Both changelog files at 499aebe, before the move: CI checks out one commit, no history. */
const BASE_DIR = join(REPO_ROOT, "tests/unit/fixtures/changelog-499aebe");
const BASE_FILES: Record<string, string> = {
  "docs/changelog.md": "docs-changelog.md",
  "CHANGELOG.md": "root-changelog.md",
};
/** The code under test, copied from this repository. */
const CODE = [
  "scripts/changelog.mjs",
  "scripts/gen-changelog-index.mjs",
  "changelog/changelog-data.ts",
];
/**
 * The starting state, frozen at the move: six entries, release 0.1.0 and the two rendered files.
 * A later entry or release in this repository changes none of it; AC10 checks the live changelog.
 */
const START_DIR = join(REPO_ROOT, "tests/unit/fixtures/changelog-start");
const START: Record<string, string> = {
  "changelog/releases.json": "releases.json",
  "CHANGELOG.md": "root-changelog.md",
  "docs/changelog.md": "docs-changelog.md",
};

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
}

/** A git checkout of the starting state: the six entries, release 0.1.0 and the rendered files. */
function checkout(): string {
  const root = mkdtempSync(join(tmpdir(), "brainfs-changelog-"));
  for (const rel of CODE) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    cpSync(join(REPO_ROOT, rel), join(root, rel));
  }
  for (const [rel, fixture] of Object.entries(START)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    cpSync(join(START_DIR, fixture), join(root, rel));
  }
  mkdirSync(join(root, "changelog/entries"));
  for (const name of readdirSync(join(START_DIR, "entries"))) {
    cpSync(
      join(START_DIR, "entries", name),
      join(root, "changelog/entries", name.replace(/\.txt$/, "")),
    );
  }
  writeFileSync(join(root, "package.json"), '{ "type": "module" }\n');
  writeFileSync(
    join(root, ".gitignore"),
    "changelog/index.generated.ts\nchangelog/index.generated.ts.*.tmp\n",
  );
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "start");
  return root;
}

function run(root: string, ...args: string[]) {
  const r = spawnSync(process.execPath, ["scripts/changelog.mjs", ...args], {
    cwd: root,
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const read = (root: string, rel: string) => readFileSync(join(root, rel), "utf8");
const write = (root: string, rel: string, text: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const status = (root: string) => git(root, "status", "--porcelain");

interface EntryFields {
  slug?: string;
  kind?: string;
  title?: string;
  date?: string;
  body?: string[];
  satisfies?: boolean;
  /** Source lines added before the default export. */
  before?: string[];
  /** Source lines added after the default export. */
  after?: string[];
}

/** The source of an entry file, as a maintainer writes it. */
function entrySource(file: string, fields: EntryFields = {}): string {
  const m = /^(\d{4}-\d{2}-\d{2})-\d{2}-(.+)\.ts$/.exec(file);
  const f = {
    slug: m?.[2],
    kind: "improvement",
    title: "Mounts start faster",
    date: m?.[1],
    body: ["**Mounts start faster.** `brainfs mount` opens a workspace in under one second."],
    ...fields,
  };
  const body = f.body.map((l) => `    ${JSON.stringify(l)},`).join("\n");
  return [
    'import type { ChangelogEntry } from "../changelog-data.ts";',
    ...(fields.before ?? []),
    "",
    "export default {",
    `  slug: ${JSON.stringify(f.slug)},`,
    `  kind: ${JSON.stringify(f.kind)},`,
    `  title: ${JSON.stringify(f.title)},`,
    `  date: ${JSON.stringify(f.date)},`,
    "  body: [",
    body,
    "  ],",
    fields.satisfies === false ? "};" : "} satisfies ChangelogEntry;",
    ...(fields.after ?? []),
    "",
  ].join("\n");
}

const addEntry = (root: string, file: string, fields?: EntryFields) =>
  write(root, `changelog/entries/${file}`, entrySource(file, fields));

function releases(root: string) {
  return JSON.parse(read(root, "changelog/releases.json")) as {
    version: string;
    date: string;
    entries: string[];
  }[];
}

/** The text of a file at the baseline, lines `from` to `to` (1-based, inclusive). */
function baseLines(rel: string, ...ranges: [number, number][]): string {
  const lines = readFileSync(join(BASE_DIR, BASE_FILES[rel]), "utf8").split("\n");
  return `${ranges.flatMap(([a, b]) => lines.slice(a - 1, b)).join("\n")}\n`;
}

const FASTER = "2026-12-11-01-faster-mounts.ts";

describe("J1: an entry file", () => {
  it.each<[string, EntryFields, string[] | null]>([
    ["1: every field as the file name says", {}, null],
    ["2: slug quick-mounts", { slug: "quick-mounts" }, ["slug"]],
    ["3: date 2026-12-12", { date: "2026-12-12" }, ["date"]],
    ["4: kind bugfix", { kind: "bugfix" }, ["kind"]],
    ["5: a body of 2 spaces", { body: ["  "] }, ["body"]],
    ["6: a body whose last line is empty", { body: ["**A.** b.", ""] }, ["body"]],
    ["7: a body line ## Unreleased", { body: ["**A.** b.", "## Unreleased"] }, ["body"]],
    ["8: a body line   ## Unreleased", { body: ["**A.** b.", "  ## Unreleased"] }, ["body"]],
    ["9: a body line --- under a text line", { body: ["**A.** b.", "---"] }, ["body"]],
    ["11: a title of an empty string", { title: "" }, ["title"]],
    ['12: a body line "Fixed in BFS-38."', { body: ["**A.** Fixed in BFS-38."] }, ["BFS-38"]],
    ["13: a title with an em dash", { title: "Faster mounts \u2014 2x" }, ["em dash"]],
    ['14: a body line "Hashes use SHA-256."', { body: ["**A.** Hashes use SHA-256."] }, null],
    ["16: no satisfies ChangelogEntry", { satisfies: false }, ["satisfies ChangelogEntry"]],
    [
      '17: a second declaration that ends "} satisfies ChangelogEntry;"',
      {
        satisfies: false,
        after: ["", "const other = {", '  slug: "x",', "} satisfies ChangelogEntry;"],
      },
      ["satisfies"],
    ],
    [
      '18: an import { parse } from "yaml" line',
      { before: ['import { parse } from "yaml";'] },
      ["import type"],
    ],
    ['19: a body line "-" under a text line', { body: ["**A.** b.", "-"] }, ["body"]],
  ])("BFS-38 AC1.%s", (_case, fields, words) => {
    const root = checkout();
    addEntry(root, FASTER, fields);
    const r = run(root, "check");
    if (words === null) {
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      return;
    }
    expect(r.code).toBe(1);
    expect(r.err).toContain(`changelog/entries/${FASTER}`);
    for (const w of words) expect(r.err).toContain(w);
  });

  it("BFS-38 AC1.10: date 2026-02-30 in a file 2026-02-30-01-faster-mounts.ts", () => {
    const root = checkout();
    addEntry(root, "2026-02-30-01-faster-mounts.ts");
    const r = run(root, "check");
    expect(r.code).toBe(1);
    expect(r.err).toContain("2026-02-30-01-faster-mounts.ts: date");
  });

  it("BFS-38 AC1.15: the slug of another entry file", () => {
    const root = checkout();
    addEntry(root, "2026-12-11-01-install-from-npm.ts");
    const r = run(root, "check");
    expect(r.code).toBe(1);
    expect(r.err).toContain("changelog/entries/2026-12-11-01-install-from-npm.ts");
    expect(r.err).toContain('slug "install-from-npm" is also the slug of');
    expect(r.err).toContain("changelog/entries/2026-12-10-02-install-from-npm.ts");
  });

  const source = entrySource(FASTER);
  const IMPORT = 'import type { ChangelogEntry } from "../changelog-data.ts";';
  const BODY =
    '    "**Mounts start faster.** `brainfs mount` opens a workspace in under one second.",';
  it.each<[string, string, string[] | null]>([
    [
      "the word satisfies in a body line",
      source.replace("opens a workspace", "satisfies a mount"),
      null,
    ],
    [
      "an import type over three lines",
      source.replace(IMPORT, 'import type {\n  ChangelogEntry,\n} from "../changelog-data.ts";'),
      null,
    ],
    ["line ends CRLF", source.replace(/\n/g, "\r\n"), null],
    [
      "a value import after an import type on one line",
      source.replace(IMPORT, `${IMPORT} import "node:fs";`),
      [":1:", "imports a value; an entry uses import type only"],
    ],
    [
      "a dynamic import in a body line",
      source.replace(BODY, `${BODY}\n    (await import("node:path")).sep,`),
      [":10:", "plain data"],
    ],
    [
      "a second satisfies after the export",
      source.replace(
        "} satisfies ChangelogEntry;",
        "} satisfies ChangelogEntry;\nconst x = {} satisfies object;\nexport { x };",
      ),
      ["satisfies ChangelogEntry"],
    ],
    [
      "a CR then a heading in one body line",
      source.replace(BODY, '    "**A.** b.\\r## Unreleased",'),
      ["body has a line break"],
    ],
    [
      "an LF in one body line",
      source.replace(BODY, '    "**A.** b.\\nmore",'),
      ["body has a line break"],
    ],
    [
      "a blank first body line",
      source.replace(BODY, `    "",\n${BODY}`),
      ["body starts or ends with a blank line"],
    ],
    [
      "a tracker id in the title",
      source.replace('"Mounts start faster"', '"Mounts start faster (BFS-38)"'),
      ["title names the tracker id BFS-38"],
    ],
    [
      "a tracker id in the body",
      source.replace("opens a workspace", "opens a workspace (BFS-38)"),
      ["body names the tracker id BFS-38"],
    ],
    [
      "a value import inside a template's code",
      source.replace('"Mounts start faster"', "`Path $" + '{(await import("node:path")).sep}`'),
      [":6:", "a template with $" + "{...}"],
    ],
    [
      "a satisfies inside a template's code",
      source.replace('"Mounts start faster"', "`Mounts $" + "{1 satisfies number}`"),
      [":6:", "plain data"],
    ],
    [
      "the word import in a regular expression",
      source.replace('"Mounts start faster"', '"Mounts import fast".replace(/import/g, "start")'),
      [":6:", "plain data"],
    ],
    [
      "a single-quoted import type with no semicolon",
      source.replace(IMPORT, "import type { ChangelogEntry } from '../changelog-data.ts'"),
      null,
    ],
    ["a title over two lines", source.replace('"Mounts start faster"', '"Mounts\\nstart"'), null],
    [
      "a line of code after the default export",
      source.replace("} satisfies ChangelogEntry;", "} satisfies ChangelogEntry;\nconst x = 1;"),
      [':12: "const x = 1;" is code after the default export'],
    ],
    [
      "a wrong slug and a blank title together",
      source.replace('"faster-mounts"', '"quick-mounts"').replace('"Mounts start faster"', '""'),
      ['slug "quick-mounts" is not "faster-mounts"', "title is blank"],
    ],
    [
      "a value import after a non-null assertion and a division",
      source.replace(
        '"Mounts start faster"',
        "`Count $" + '{[4][0]! / (await import("node:path")).sep.length / 2}`',
      ),
      [":6:", "plain data"],
    ],
    [
      "a satisfies after a non-null assertion and a division",
      source.replace('"Mounts start faster"', "`Count $" + "{[4][0]! / (2 satisfies number) / 2}`"),
      [":6:", "plain data"],
    ],
    [
      "a value import after a comment that ends at U+2028",
      source.replace(
        '  title: "Mounts start faster",',
        '  title: // a note\u2028 String((await import("node:path")).sep),',
      ),
      [":6:", "plain data"],
    ],
    [
      "the word import in a regular expression after an if",
      source.replace(
        '"Mounts start faster"',
        '(() => { if (true) /import/.test("a"); return "Mounts start faster" })()',
      ),
      [":6:", "plain data"],
    ],
    [
      "import type with no space before its brace, and two on one line",
      source.replace(
        IMPORT,
        "import type{ChangelogEntry} from '../changelog-data.ts';import type * as T from \"../changelog-data.ts\";",
      ),
      null,
    ],
    [
      "a value import the entry catches",
      source.replace(
        '"Mounts start faster"',
        'await import("node:path").then((m) => m.sep).catch(() => "fallback")',
      ),
      [":6:", "plain data"],
    ],
    [
      "a branch that runs only in the release job",
      source.replace(
        '"Mounts start faster"',
        'process.env.GITHUB_EVENT_NAME === "release" ? "a" : "b"',
      ),
      [":6:", "plain data"],
    ],
    [
      "an import.meta.resolve call",
      source.replace('"Mounts start faster"', 'import.meta.resolve("node:path")'),
      [":6:", "plain data"],
    ],
    [
      "a second satisfies after a string",
      source.replace('"Mounts start faster"', '"Mounts start faster" satisfies string'),
      [":6:", "plain data"],
    ],
    [
      "a comment with the word satisfies inside an import type",
      source.replace(
        IMPORT,
        'import type { ChangelogEntry /* satisfies the entry contract */ } from "../changelog-data.ts";',
      ),
      null,
    ],
    [
      "strings joined by +, and a template with no code",
      source.replace('"Mounts start faster"', '"Mounts " + `start` + ' + "'faster'"),
      null,
    ],
    [
      "an import type with an alias",
      source.replace(
        IMPORT,
        'import type { ChangelogEntry, ChangelogKind as Kind } from "../changelog-data.ts";',
      ),
      null,
    ],
    ["a quoted field name", source.replace("  title:", '  "title":'), null],
    [
      "comments between the fields",
      source.replace("  kind:", "  // a note\n  /* another */\n  kind:"),
      null,
    ],
    [
      "export and default on two lines",
      source.replace("export default {", "export\ndefault {"),
      [":3:", 'opens with the line "export default {"'],
    ],
    [
      "a string that never closes",
      source.replace(BODY, '    "**A.** b.,'),
      [":9:", "a string that never closes"],
    ],
    [
      "a template that never closes",
      source.replace(BODY, "    `**A.** b.,"),
      [":9:", "a string that never closes"],
    ],
    [
      "a comment that never closes",
      source.replace("  kind:", "  /* a note\n  kind:"),
      [":5:", "a comment that never closes"],
    ],
    [
      "a quoted imported name with its alias, and a Unicode alias",
      source.replace(
        IMPORT,
        'import type { "ChangelogEntry" as ChangelogEntry, ChangelogKind as Cat\u00e9gorie } from "../changelog-data.ts";',
      ),
      null,
    ],
    [
      "a quoted imported name with no alias",
      source.replace(IMPORT, 'import type { "ChangelogEntry" } from "../changelog-data.ts";'),
      [":1:", "plain data"],
    ],
    [
      "a Unicode escape in an import alias",
      source.replace(
        IMPORT,
        String.raw`import type { ChangelogEntry, ChangelogKind as Cat\u00e9gorie, ChangelogFile as F\u{e9} } from "../changelog-data.ts";`,
      ),
      null,
    ],
    [
      "a zero-padded braced escape in an import alias",
      source.replace(
        IMPORT,
        String.raw`import type { ChangelogEntry, ChangelogKind as \u{0000041} } from "../changelog-data.ts";`,
      ),
      null,
    ],
    [
      "an import alias that escapes a digit first, which spells no identifier",
      source.replace(
        IMPORT,
        String.raw`import type { ChangelogEntry, ChangelogKind as \u0030 } from "../changelog-data.ts";`,
      ),
      [":1:", "plain data"],
    ],
    [
      "an import alias that escapes a hyphen, which spells no identifier",
      source.replace(
        IMPORT,
        String.raw`import type { ChangelogEntry, ChangelogKind as A\u002d } from "../changelog-data.ts";`,
      ),
      [":1:", "plain data"],
    ],
    [
      "an import alias that escapes a code point past U+10FFFF, which spells no identifier",
      source.replace(
        IMPORT,
        String.raw`import type { ChangelogEntry, ChangelogKind as \u{110000} } from "../changelog-data.ts";`,
      ),
      [":1:", "plain data"],
    ],
    [
      "an import alias of two surrogate escapes, which spells no identifier",
      source.replace(
        IMPORT,
        String.raw`import type { ChangelogEntry, ChangelogKind as \uD801\uDC00 } from "../changelog-data.ts";`,
      ),
      [":1:", "plain data"],
    ],
    [
      "an import alias of one braced escape past U+FFFF",
      source.replace(
        IMPORT,
        String.raw`import type { ChangelogEntry, ChangelogKind as \u{10400} } from "../changelog-data.ts";`,
      ),
      null,
    ],
    [
      "a require call in a body line",
      source.replace(BODY, `${BODY}\n    String(require("node:fs")),`),
      [":10:", "plain data"],
    ],
  ])("R1: an entry source with %s", (_case, text, words) => {
    const root = checkout();
    write(root, `changelog/entries/${FASTER}`, text);
    const r = run(root, "check");
    if (words === null) {
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      return;
    }
    expect(r.code).toBe(1);
    expect(r.err).toContain(`changelog/entries/${FASTER}`);
    for (const w of words) expect(r.err).toContain(w);
    if (words.some((w) => w.includes("code after")))
      expect(r.err).not.toContain("second satisfies");
  });

  it.each<[string, string, (root: string, name: string) => void]>([
    [
      "a folder",
      "2026-12-11-01-nested.ts",
      (root, name) => mkdirSync(join(root, "changelog/entries", name)),
    ],
    [
      "a link to no file",
      "2026-12-11-01-nested.ts",
      (root, name) => symlinkSync(join(root, "gone.ts"), join(root, "changelog/entries", name)),
    ],
    [
      "a file with a capital in its slug",
      "2026-12-11-01-Faster-mounts.ts",
      (root, name) => write(root, `changelog/entries/${name}`, entrySource(FASTER)),
    ],
  ])("R2: %s in the entries folder is named with the pattern, not crashed on", (_kind, name, make) => {
    const root = checkout();
    make(root, name);
    for (const command of ["check", "generate", "preview"]) {
      const r = run(root, command);
      expect(r.code, command).toBe(1);
      expect(r.err).toContain(name);
      expect(r.err).toContain("<YYYY-MM-DD>-<nn>-<slug>.ts");
      expect(r.err).not.toContain("EISDIR");
      expect(r.err).not.toContain("ENOENT");
    }
  });
});

describe("J1: the rendered files", () => {
  it("BFS-38 AC5: today's released section comes back byte for byte", () => {
    const root = checkout();
    const r = run(root, "generate");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(read(root, "docs/changelog.md")).toBe(baseLines("docs/changelog.md", [1, 2], [50, 58]));
    expect(read(root, "CHANGELOG.md")).toBe(baseLines("CHANGELOG.md", [1, 4], [19, 27]));
    expect(status(root)).toBe("");
    expect(run(root, "generate").code).toBe(0);
    expect(status(root)).toBe("");
  });

  it("BFS-38 AC6: entries of one kind keep the index order, releases newest first", () => {
    const root = checkout();
    write(
      root,
      "changelog/releases.json",
      JSON.stringify([
        {
          version: "0.2.0",
          date: "2026-12-20",
          entries: ["2026-12-07-02-shared-file-contents", "2026-12-10-02-install-from-npm"],
        },
        ...releases(root),
      ]),
    );
    expect(run(root, "generate").code).toBe(0);
    const docs = read(root, "docs/changelog.md");
    const at = (s: string) => docs.indexOf(s);
    expect(at("## 0.2.0 (2026-12-20)")).toBeGreaterThan(0);
    expect(at("## 0.2.0 (2026-12-20)")).toBeLessThan(at("## 0.1.0 (2026-12-06)"));
    expect(at("**Install brainfs from npm.**")).toBeLessThan(
      at("**Keep shared file contents alive across workspaces.**"),
    );
  });

  it("BFS-38 AC6: two releases of one date print the higher version first", () => {
    const root = checkout();
    write(
      root,
      "changelog/releases.json",
      JSON.stringify([
        { version: "0.1.1", date: "2026-12-06", entries: ["2026-12-10-01-braingrid-scope"] },
        { version: "0.1.10", date: "2026-12-06", entries: ["2026-12-10-02-install-from-npm"] },
        ...releases(root),
      ]),
    );
    expect(run(root, "generate").code).toBe(0);
    const docs = read(root, "docs/changelog.md");
    const heads = [...docs.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    expect(heads).toEqual(["0.1.10 (2026-12-06)", "0.1.1 (2026-12-06)", "0.1.0 (2026-12-06)"]);
  });

  it("R3: version parts past 2^53 compare as whole numbers", () => {
    const root = checkout();
    // Both parts are the same Number: only a whole-number compare orders them.
    expect(Number("9007199254740993")).toBe(Number("9007199254740992"));
    write(
      root,
      "changelog/releases.json",
      JSON.stringify([
        {
          version: "0.1.9007199254740992",
          date: "2026-12-06",
          entries: ["2026-12-10-01-braingrid-scope"],
        },
        {
          version: "0.1.9007199254740993",
          date: "2026-12-06",
          entries: ["2026-12-10-02-install-from-npm"],
        },
        ...releases(root),
      ]),
    );
    expect(run(root, "generate").code).toBe(0);
    const heads = [...read(root, "docs/changelog.md").matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    expect(heads).toEqual([
      "0.1.9007199254740993 (2026-12-06)",
      "0.1.9007199254740992 (2026-12-06)",
      "0.1.0 (2026-12-06)",
    ]);
  });
});

describe("J1: an unreleased entry", () => {
  it("BFS-38 AC7: two pull requests that each add an entry merge without a conflict", () => {
    const root = checkout();
    const before = { root: read(root, "CHANGELOG.md"), docs: read(root, "docs/changelog.md") };
    git(root, "checkout", "-q", "-b", "a");
    addEntry(root, FASTER);
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "a");
    git(root, "checkout", "-q", "main");
    git(root, "checkout", "-q", "-b", "b");
    addEntry(root, "2026-12-11-02-smaller-blobs.ts", { title: "Smaller blobs" });
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "b");
    git(root, "checkout", "-q", "main");
    git(root, "merge", "-q", "--no-ff", "-m", "merge a", "a");
    git(root, "merge", "-q", "--no-ff", "-m", "merge b", "b");
    expect(readdirSync(join(root, "changelog/entries"))).toContain(FASTER);
    expect(run(root, "check").code).toBe(0);
    expect(read(root, "CHANGELOG.md")).toBe(before.root);
    expect(read(root, "docs/changelog.md")).toBe(before.docs);
  });

  it("BFS-38 AC8: the preview prints today's changelog byte for byte and changes no tracked file", () => {
    const root = checkout();
    const r = run(root, "preview");
    expect(r.code).toBe(0);
    expect(r.out).toBe(readFileSync(join(BASE_DIR, "docs-changelog.md"), "utf8"));
    expect(status(root)).toBe("");
  });

  it("BFS-38 AC8: with a tracked index, every command refuses before it writes", () => {
    const root = checkout();
    write(root, "changelog/index.generated.ts", "// stale\n");
    git(root, "add", "-f", "changelog/index.generated.ts");
    git(root, "commit", "-q", "-m", "track the index");
    for (const command of [["preview"], ["generate"], ["release", "0.2.0"]]) {
      const r = run(root, ...command);
      expect(r.code, command.join(" ")).toBe(1);
      expect(r.err).toContain("changelog/index.generated.ts");
      expect(read(root, "changelog/index.generated.ts")).toBe("// stale\n");
      expect(status(root)).toBe("");
    }
  });
});

describe("J1: the check", () => {
  const changes: [string, (root: string) => void, string[] | null][] = [
    ["1: adds an entry file and changes nothing else", (r) => addEntry(r, FASTER), null],
    [
      "2: edits the body of the 0.1.0 entry and runs generate",
      (r) => {
        const file = "changelog/entries/2026-12-06-01-shared-workspace.ts";
        const was = "persistent workspace across AI turns and cloud sandboxes with";
        const is = "lasting workspace across AI turns and cloud sandboxes with";
        const source = read(r, file);
        // The title holds the same words without "with": only the body line changes.
        expect(source.split(was)).toHaveLength(2);
        write(r, file, source.replace(was, is));
        expect(run(r, "generate").code).toBe(0);
        for (const md of ["CHANGELOG.md", "docs/changelog.md"]) {
          expect(read(r, md), md).toContain(`Share one ${is}`);
          expect(read(r, md), md).not.toContain(was);
        }
      },
      null,
    ],
    [
      "3: appends an entry under ### Feature of docs/changelog.md",
      (r) =>
        write(
          r,
          "docs/changelog.md",
          `${read(r, "docs/changelog.md")}\n**Faster mounts.** Mounts start 2 times faster.\n`,
        ),
      ["docs/changelog.md", "pnpm changelog generate"],
    ],
    [
      "4: adds a ## Unreleased section to CHANGELOG.md",
      (r) =>
        write(
          r,
          "CHANGELOG.md",
          read(r, "CHANGELOG.md").replace("## 0.1.0", "## Unreleased\n\n- x\n\n## 0.1.0"),
        ),
      ["CHANGELOG.md", "pnpm changelog generate"],
    ],
    [
      "5: adds a missing entry to release 0.1.0",
      (r) => {
        const rel = releases(r);
        rel[0].entries.push("2026-12-11-09-missing");
        write(r, "changelog/releases.json", JSON.stringify(rel));
      },
      ["2026-12-11-09-missing", "does not exist"],
    ],
    [
      "6: lists the 0.1.0 entry twice",
      (r) => {
        const rel = releases(r);
        rel[0].entries.push(rel[0].entries[0]);
        write(r, "changelog/releases.json", JSON.stringify(rel));
      },
      ["2026-12-06-01-shared-workspace is listed twice"],
    ],
    [
      "7: adds a tracked packages/brainfs/CHANGELOG.md",
      (r) => {
        write(r, "packages/brainfs/CHANGELOG.md", "# Changelog\n");
        git(r, "add", "-A");
      },
      ["packages/brainfs/CHANGELOG.md"],
    ],
    [
      "8: adds a tracked docs/release-notes.md",
      (r) => {
        write(r, "docs/release-notes.md", "# Notes\n");
        git(r, "add", "-A");
      },
      ["docs/release-notes.md"],
    ],
    [
      "9: adds a tracked docs/changes.md",
      (r) => {
        write(r, "docs/changes.md", "# Changes\n");
        git(r, "add", "-A");
      },
      ["docs/changes.md"],
    ],
    [
      "10: force-adds the index to git",
      (r) => {
        expect(run(r, "generate").code).toBe(0);
        git(r, "add", "-f", "changelog/index.generated.ts");
      },
      ["changelog/index.generated.ts", "git rm --cached"],
    ],
    [
      "11: adds a second release 0.1.0 with no entry",
      (r) =>
        write(
          r,
          "changelog/releases.json",
          JSON.stringify([{ version: "0.1.0", date: "2026-12-08", entries: [] }, ...releases(r)]),
        ),
      ["release 0.1.0 is listed twice", "release 0.1.0 has no entry"],
    ],
    [
      "12: sets the date of release 0.1.0 to 2026-02-30",
      (r) => {
        const rel = releases(r);
        rel[0].date = "2026-02-30";
        write(r, "changelog/releases.json", JSON.stringify(rel));
      },
      ["release 0.1.0", "2026-02-30"],
    ],
  ];

  it.each(changes)("BFS-38 AC9.%s", (_change, act, words) => {
    const root = checkout();
    act(root);
    const r = run(root, "check");
    if (words === null) {
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      return;
    }
    expect(r.code).toBe(1);
    for (const w of words) expect(r.err).toContain(w);
  });

  it("R5: the check of another checkout renders with that checkout's renderer, and writes only its index", async () => {
    const root = checkout();
    const data = "changelog/changelog-data.ts";
    write(root, data, read(root, data).replace('"# Changelog"', '"# Release notes"'));
    const index = join(REPO_ROOT, "changelog/index.generated.ts");
    const before = readFileSync(index, "utf8");
    expect(await checkRepo(root)).toEqual([
      expect.stringContaining("docs/changelog.md differs"),
      expect.stringContaining("CHANGELOG.md differs"),
    ]);
    expect(readFileSync(index, "utf8")).toBe(before);
    expect(existsSync(join(root, "changelog/index.generated.ts"))).toBe(true);
  });

  it("R5: without git metadata, the check finds a changelog file on disk", async () => {
    const root = checkout();
    execFileSync("rm", ["-rf", join(root, ".git")]);
    write(root, "docs/HISTORY.md", "# History\n");
    expect(await checkRepo(root)).toEqual([expect.stringContaining("docs/HISTORY.md")]);
  });

  it("R5: a changelog file is found under any name, tracked or untracked, and never when ignored", () => {
    const root = checkout();
    const tracked = ["docs/a\\b/NEWS.md", 'docs/\u00fc "q"/CHANGES.md', "docs/x\ny/HISTORY.md"];
    for (const f of tracked) write(root, f, "# x\n");
    git(root, "add", "-A");
    write(root, "docs/untracked/RELEASES.md", "# x\n");
    write(root, ".gitignore", `${read(root, ".gitignore")}scratch/\n`);
    write(root, "scratch/NEWS.md", "# x\n");
    const r = run(root, "check");
    expect(r.code).toBe(1);
    for (const f of [...tracked, "docs/untracked/RELEASES.md"]) {
      expect(r.err).toContain(`- ${f} is a hand-kept changelog`);
    }
    expect(r.err).not.toContain("scratch/NEWS.md");
  });

  it("BFS-38 AC10: the repository's own changelog passes the check", async () => {
    expect(await checkRepo(REPO_ROOT)).toEqual([]);
  });
});

describe("J2: a release", () => {
  it("BFS-38 AC11: a release takes every unlisted entry", () => {
    const root = checkout();
    const r = run(root, "release", "0.2.0", "--date", "2026-12-20");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const rel = releases(root);
    expect(rel[0]).toEqual({
      version: "0.2.0",
      date: "2026-12-20",
      entries: [
        "2026-12-10-02-install-from-npm",
        "2026-12-10-01-braingrid-scope",
        "2026-12-07-03-scoped-search-result-count",
        "2026-12-07-02-shared-file-contents",
        "2026-12-07-01-mounts-save-automatically",
      ],
    });
    const docs = read(root, "docs/changelog.md");
    const at = (s: string) => docs.indexOf(s);
    expect(at("## 0.2.0 (2026-12-20)")).toBe(13);
    expect(at("### Feature")).toBeLessThan(at("### Improvement"));
    expect(at("### Improvement")).toBeLessThan(at("### Fix"));
    expect(at("### Fix")).toBeLessThan(at("## 0.1.0 (2026-12-06)"));
    expect(read(root, "CHANGELOG.md").endsWith(docs.slice("# Changelog\n\n".length))).toBe(true);
    expect(run(root, "preview").out).not.toContain("## Unreleased");
    expect(run(root, "check").code).toBe(0);
  });

  it.each<[string, (root: string) => void, string[], string]>([
    ["BFS-38 AC12.1: the starting state", () => {}, ["0.1.0"], "0.1.0 is already released"],
    ["BFS-38 AC12.2: the starting state", () => {}, ["v0.2.0"], "is not <major>.<minor>.<patch>"],
    ["K5 version form: the starting state", () => {}, ["0.02.0"], "is not <major>.<minor>.<patch>"],
    [
      "BFS-38 AC12.3: the starting state",
      () => {},
      ["0.2.0", "--date", "2026-12-32"],
      "not a calendar date",
    ],
    [
      "BFS-38 AC12.4: every entry is listed by a release",
      (root) => expect(run(root, "release", "0.2.0", "--date", "2026-12-20").code).toBe(0),
      ["0.3.0", "--date", "2026-12-21"],
      "no unreleased entry",
    ],
    [
      "BFS-38 AC12.5: the starting state",
      () => {},
      ["0.2.0", "--date", "2026-12-01"],
      "earlier than 0.1.0",
    ],
    [
      "BFS-38 AC12.6: the starting state",
      () => {},
      ["0.2.0", "--date"],
      "usage: pnpm changelog release",
    ],
    [
      "BFS-38 AC12.7: the starting state",
      () => {},
      ["0.2.0", "0.3.0"],
      "usage: pnpm changelog release",
    ],
    [
      "BFS-38 AC12.8: the starting state",
      () => {},
      ["0.2.0", "--force"],
      "usage: pnpm changelog release",
    ],
    [
      "R6 release list check: a release list with a missing entry",
      (root) => {
        const rel = releases(root);
        rel[0].entries.push("2026-12-11-09-missing");
        write(root, "changelog/releases.json", JSON.stringify(rel));
        git(root, "commit", "-qam", "broken");
      },
      ["0.2.0", "--date", "2026-12-20"],
      "2026-12-11-09-missing",
    ],
  ])("%s, release %j is refused", (_state, setup, args, reason) => {
    const root = checkout();
    setup(root);
    git(root, "add", "-A");
    if (status(root) !== "") git(root, "commit", "-qm", "state");
    const r = run(root, "release", ...args);
    expect(r.code).toBe(1);
    expect(r.err).toContain(reason);
    expect(status(root)).toBe("");
  });

  it("R6: a release with no --date is dated today in UTC", () => {
    const root = checkout();
    const before = new Date().toISOString().slice(0, 10);
    expect(run(root, "release", "0.2.0").code).toBe(0);
    const after = new Date().toISOString().slice(0, 10);
    expect([before, after]).toContain(releases(root)[0].date);
  });

  it.skipIf(process.getuid?.() === 0)(
    "R6: a write that fails part way exits 1 with the rerun, and the rerun completes",
    () => {
      const root = checkout();
      expect(run(root, "generate").code).toBe(0);
      // The release list's folder takes no new file: the markdown writes, the release list fails.
      chmodSync(join(root, "changelog"), 0o555);
      const r = (() => {
        try {
          return run(root, "release", "0.2.0", "--date", "2026-12-20");
        } finally {
          chmodSync(join(root, "changelog"), 0o755);
        }
      })();
      expect(r.code).toBe(1);
      expect(r.err).toContain("the release stopped part way");
      expect(r.err).toContain("rerun pnpm changelog release 0.2.0 --date 2026-12-20");
      expect(read(root, "docs/changelog.md")).toContain("## 0.2.0 (2026-12-20)");
      expect(releases(root).map((x) => x.version)).toEqual(["0.1.0"]);
      expect(run(root, "release", "0.2.0", "--date", "2026-12-20").code).toBe(0);
      expect(run(root, "check").code).toBe(0);
    },
  );

  it("R6: the release list is written in the layout biome keeps", () => {
    const long = Array.from({ length: 4 }, (_, i) => `2026-12-1${i}-01-an-entry-with-a-long-name`);
    for (const list of [
      [{ version: "0.1.0", date: "2026-12-06", entries: ["2026-12-06-01-shared-workspace"] }],
      [
        { version: "0.3.0", date: "2026-12-30", entries: long },
        { version: "0.2.0", date: "2026-12-20", entries: ["2026-12-10-02-a", "2026-12-10-01-b"] },
        { version: "0.1.0", date: "2026-12-06", entries: ["2026-12-06-01-shared-workspace"] },
      ],
    ]) {
      const text = formatReleases(list);
      const biome = spawnSync(
        join(REPO_ROOT, "node_modules/.bin/biome"),
        ["format", "--stdin-file-path=changelog/releases.json"],
        { cwd: REPO_ROOT, input: text, encoding: "utf8" },
      );
      expect(biome.status).toBe(0);
      expect(biome.stdout).toBe(text);
    }
    expect(read(REPO_ROOT, "changelog/releases.json")).toBe(formatReleases(releases(REPO_ROOT)));
  });

  it("R6: a rerun completes a release whose release list was not written", () => {
    const root = checkout();
    expect(run(root, "release", "0.2.0", "--date", "2026-12-20").code).toBe(0);
    // A crash after the markdown and before the release list: put the old list back.
    git(root, "checkout", "--", "changelog/releases.json");
    expect(run(root, "check").code).toBe(1);
    expect(run(root, "release", "0.2.0", "--date", "2026-12-20").code).toBe(0);
    expect(run(root, "check").code).toBe(0);
  });
});

describe("J2: the release workflow", () => {
  it.each([
    [1, "v0.1.0", 0, ""],
    [2, "v0.2.0", 1, "the changelog has no release 0.2.0"],
    [3, "0.1.0", 1, "is not v<version>"],
  ])("BFS-38 AC13.%i: check-release %s exits %i with no installed dependency", (_n, tag, code, words) => {
    const root = checkout();
    expect(existsSync(join(root, "node_modules"))).toBe(false);
    expect(existsSync(join(root, "changelog/index.generated.ts"))).toBe(false);
    const r = run(root, "check-release", tag);
    expect(r.code).toBe(code);
    expect(r.err).toContain(words);
  });

  it("BFS-38 AC14: the tag job runs the changelog check, unconditionally, before the checks", () => {
    const wf = parse(readFileSync(join(REPO_ROOT, ".github/workflows/release.yml"), "utf8"));
    const tag = wf.jobs.tag;
    expect(tag.if).toBeUndefined();
    expect(tag["continue-on-error"]).toBeUndefined();
    const steps = tag.steps.filter((s: { run?: string }) => s.run?.includes("changelog.mjs"));
    expect(steps).toHaveLength(1);
    expect(steps[0].run).toBe('node scripts/changelog.mjs check-release "$TAG"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not JS.
    expect(steps[0].env).toEqual({ TAG: "${{ github.event.release.tag_name }}" });
    expect(steps[0].if).toBeUndefined();
    expect(steps[0]["continue-on-error"]).toBeUndefined();
    expect([wf.jobs.checks.needs].flat()).toContain("tag");
    expect(wf.jobs.checks.if).toBeUndefined();
  });
});

describe("the contributor docs", () => {
  it.each([
    [1, "AGENTS.md"],
    [2, "changelog/README.md"],
  ])("BFS-38 AC15.%i: %s says how to add an entry", (_n, doc) => {
    const whole = readFileSync(join(REPO_ROOT, doc), "utf8");
    // AGENTS.md (CLAUDE.md imports it): only its changelog section counts; the README is all changelog.
    const text =
      doc === "AGENTS.md" ? (/^### Changelog\n[\s\S]*?(?=^#)/m.exec(whole)?.[0] ?? "") : whole;
    for (const words of [
      "changelog/entries/",
      "<YYYY-MM-DD>-<nn>-<slug>.ts",
      "satisfies ChangelogEntry",
      "`slug`",
      "`kind`",
      "`title`",
      "`date`",
      "`body`",
      "`feature`",
      "`improvement`",
      "`fix`",
      "pnpm changelog generate",
      "pnpm changelog preview",
      "pnpm changelog release",
      "internal-only",
      "no entry",
    ]) {
      expect(text, words).toContain(words);
    }
    // The docs define the fields and the kinds, not only name them.
    const prose = text.replace(/\s+/g, " ");
    expect(prose).toMatch(/fields `slug`, `kind`, `title`, `date`,? (and )?`body`/);
    expect(prose).toContain("`kind` is `feature`, `improvement` or `fix`");
    // The paragraph that says "never edit" names each generated file itself.
    const never = text.split(/\n\s*\n/).find((p) => /never edit/i.test(p)) ?? "";
    for (const file of ["CHANGELOG.md", "docs/changelog.md", "changelog/index.generated.ts"]) {
      expect(never, file).toContain(file);
    }
  });
});

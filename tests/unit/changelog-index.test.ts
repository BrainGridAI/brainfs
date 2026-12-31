import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CHANGELOG, CHANGELOG_FILES } from "../../changelog/changelog-data.ts";
import { GENERATED_CHANGELOG, GENERATED_CHANGELOG_FILES } from "../../changelog/index.generated.ts";
import {
  byChars,
  checkIndex,
  ENTRIES_DIR,
  generateChangelogIndex,
  INDEX_PATH,
  REGENERATE_HINT,
  readEntryFileNames,
  renderIndex,
  sortEntryFiles,
} from "../../scripts/gen-changelog-index.mjs";

/**
 * Each changelog entry is its own file and the list of them is GENERATED (gitignored), as in
 * Plansmith. These tests pin the contract between the entries folder, that list and
 * `changelog/changelog-data.ts`. The contract checks run on the index's TEXT, never by importing a
 * possibly stale index.
 */

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const A = "2026-12-10-01-b.ts";
const B = "2026-12-06-01-a.ts";

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "brainfs-changelog-index-"));
  const entriesDir = join(dir, "entries");
  mkdirSync(entriesDir);
  return { entriesDir, indexPath: join(dir, "index.generated.ts") };
}

const entry = (slug: string) =>
  `import type { ChangelogEntry } from "../changelog-data.ts";\n\nexport default { slug: "${slug}" } satisfies ChangelogEntry;\n`;

/** The order the index exports, as entry ids, after a generator run over these file names. */
function orderOf(files: string[]): string[] {
  const paths = scratch();
  for (const f of files) {
    if (f.endsWith("/")) mkdirSync(join(paths.entriesDir, f));
    else writeFileSync(join(paths.entriesDir, f), entry(f));
  }
  generateChangelogIndex(paths);
  const text = readFileSync(paths.indexPath, "utf8");
  return [...text.matchAll(/^ {2}"([^"]+)\.ts",$/gm)].map((m) => m[1]);
}

describe("the generated list of entries", () => {
  it.each([
    [1, ["2026-12-06-01-a.ts", "2026-12-10-01-b.ts"], ["2026-12-10-01-b", "2026-12-06-01-a"]],
    [
      2,
      ["2026-12-07-01-a.ts", "2026-12-07-03-c.ts", "2026-12-07-02-b.ts"],
      ["2026-12-07-03-c", "2026-12-07-02-b", "2026-12-07-01-a"],
    ],
    [
      7,
      ["2026-12-07-01-beta.ts", "2026-12-07-01-alpha.ts"],
      ["2026-12-07-01-alpha", "2026-12-07-01-beta"],
    ],
    [8, [], []],
  ])("BFS-38 AC2.%i: %j is listed in the order %j", (_n, files, order) => {
    expect(orderOf(files)).toEqual(order);
  });

  it.each([
    [3, "2026-12-07-01-Alpha-wrong.ts"],
    [4, "2026-12-07-01-notes.md"],
    [5, "2026-12-07-02-nested/"],
    [6, "2026-12-07-02-nested.ts/"],
  ])("BFS-38 AC2.%i: a strict run refuses %s and names it", (_n, bad) => {
    const name = bad.replace(/\/$/, "");
    expect(() => orderOf(["2026-12-07-01-zeta.ts", bad])).toThrow(name);
    expect(() => orderOf(["2026-12-07-01-zeta.ts", bad])).toThrow("<YYYY-MM-DD>-<nn>-<slug>.ts");
  });

  it.each([
    ["pnpm gen:changelog", [], 1],
    ["the --lenient run", ["--lenient"], 0],
  ])("R2: %s on a misnamed entry, as a command", (_run, flags, code) => {
    const root = mkdtempSync(join(tmpdir(), "brainfs-changelog-gen-"));
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "changelog/entries"), { recursive: true });
    copyFileSync(
      join(REPO_ROOT, "scripts/gen-changelog-index.mjs"),
      join(root, "scripts/gen-changelog-index.mjs"),
    );
    writeFileSync(join(root, "package.json"), '{ "type": "module" }\n');
    writeFileSync(join(root, "changelog/entries/2026-12-07-01-zeta.ts"), entry("zeta"));
    writeFileSync(join(root, "changelog/entries/2026-12-07-01-Bad.ts"), entry("bad"));
    const r = spawnSync(process.execPath, ["scripts/gen-changelog-index.mjs", ...flags], {
      cwd: root,
      encoding: "utf8",
    });
    expect(r.status).toBe(code);
    expect(r.stderr).toContain("2026-12-07-01-Bad.ts");
    expect(r.stderr).toContain("<YYYY-MM-DD>-<nn>-<slug>.ts");
    const index = join(root, "changelog/index.generated.ts");
    if (code === 1) expect(existsSync(index)).toBe(false);
    else expect(readFileSync(index, "utf8")).toContain("2026-12-07-01-zeta.ts");
  });

  it("R2: a link in the entries folder is refused, even under an entry name", () => {
    const paths = scratch();
    writeFileSync(join(paths.entriesDir, "2026-12-07-01-zeta.ts"), entry("zeta"));
    symlinkSync(
      join(paths.entriesDir, "2026-12-07-01-zeta.ts"),
      join(paths.entriesDir, "2026-12-07-02-link.ts"),
    );
    expect(() => generateChangelogIndex(paths)).toThrow("2026-12-07-02-link.ts");
  });

  it("R2: a lenient run skips a misnamed file and warns with its name", () => {
    const paths = scratch();
    writeFileSync(join(paths.entriesDir, "2026-12-07-01-one.ts"), entry("one"));
    writeFileSync(join(paths.entriesDir, "bad_name.ts"), entry("bad"));
    writeFileSync(join(paths.entriesDir, ".DS_Store"), "");
    const warnings: string[] = [];
    generateChangelogIndex({ ...paths, lenient: true, warn: (m: string) => warnings.push(m) });
    expect(warnings).toEqual([expect.stringContaining("bad_name.ts")]);
    const text = readFileSync(paths.indexPath, "utf8");
    expect(text).toContain("2026-12-07-01-one");
    expect(text).not.toContain("bad_name");
    expect(text).not.toContain("DS_Store");
  });

  it("R2: a slug tie breaks in plain character order, the same on every machine", () => {
    expect(sortEntryFiles(["2026-12-07-01-ab.ts", "2026-12-07-01-a-z.ts"])).toEqual([
      "2026-12-07-01-a-z.ts",
      "2026-12-07-01-ab.ts",
    ]);
    expect(["a", "B"].sort(byChars)).toEqual(["B", "a"]);
  });
});

describe("checkIndex", () => {
  it.each([
    [1, "none: the generator's own text", renderIndex([A, B]), []],
    [2, "omits 2026-12-06-01-a", renderIndex([A]), [`entry file ${B} is missing from the index`]],
    [
      3,
      "lists 2026-12-01-01-gone",
      renderIndex([A, B, "2026-12-01-01-gone.ts"]),
      ["lists 2026-12-01-01-gone.ts, which no longer exists"],
    ],
    [4, "lists 2026-12-10-01-b twice", renderIndex([A, A, B]), [`lists ${A} more than once`]],
    [5, "lists 2026-12-06-01-a first", renderIndex([B, A]), ["not in newest-first order"]],
  ])("BFS-38 AC3.%i: an index that %s", (_n, _defect, text, problems) => {
    const found = checkIndex([A, B], text);
    expect(found).toEqual(problems.map((p) => expect.stringContaining(p)));
    for (const p of found) expect(p).toContain(REGENERATE_HINT);
  });

  it("R2: reads the EXPORTED array: a dropped or reordered element is refused", () => {
    const good = renderIndex([A, B]);
    const truncated = good.replace("  e0,\n  e1,\n", "  e0,\n");
    const reordered = good.replace("  e0,\n  e1,\n", "  e1,\n  e0,\n");
    expect(truncated).not.toBe(good);
    expect(checkIndex([A, B], truncated)).toEqual([
      expect.stringContaining(`${B} is missing from the index`),
    ]);
    expect(checkIndex([A, B], reordered)).toEqual([
      expect.stringContaining("not in newest-first order"),
    ]);
  });

  it("R2: the file names the commands pair with each entry must match the entries, in order", () => {
    const good = renderIndex([A, B]);
    const filesLine = `"${A}",\n  "${B}",\n`;
    expect(good).toContain(filesLine);
    for (const bad of [
      good.replace("GENERATED_CHANGELOG_FILES", "MISSING"),
      good.replace(filesLine, `"${B}",\n  "${A}",\n`),
      good.replace(filesLine, `"${A}",\n`),
    ]) {
      expect(checkIndex([A, B], bad)).toEqual([
        expect.stringContaining("GENERATED_CHANGELOG_FILES does not name its entries in order"),
      ]);
    }
  });

  it("R2: any other edit of the index text is refused", () => {
    const good = renderIndex([A, B]);
    for (const bad of [
      good.replace("GENERATED_CHANGELOG_FILES", "NO_GENERATED_CHANGELOG_FILES"),
      good.replace(/\];\n$/, "].reverse();\n"),
      `${good}export const EXTRA = 1;\n`,
    ]) {
      expect(bad).not.toBe(good);
      expect(checkIndex([A, B], bad)).toEqual([
        expect.stringContaining("not the text the generator writes"),
      ]);
    }
  });

  it("R2: the index on disk is current (vitest.config.ts regenerates it)", () => {
    expect(checkIndex(readEntryFileNames(), readFileSync(INDEX_PATH, "utf8"))).toEqual([]);
  });
});

describe("where the generator runs", () => {
  it("BFS-38 AC4: every entry point regenerates the gitignored index, and changelog-data holds no entry", () => {
    const gitignore = readFileSync(join(REPO_ROOT, ".gitignore"), "utf8").split("\n");
    expect(gitignore).toContain("changelog/index.generated.ts");
    expect(gitignore).toContain("changelog/index.generated.ts.*.tmp");

    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    expect(pkg.scripts["gen:changelog"]).toBe("node scripts/gen-changelog-index.mjs");
    expect(pkg.scripts["type-check"]).toMatch(/^node scripts\/gen-changelog-index\.mjs && /);
    expect(pkg.scripts.changelog).toBe("node scripts/changelog.mjs");

    const config = readFileSync(join(REPO_ROOT, "vitest.config.ts"), "utf8");
    expect(config).toContain("generateChangelogIndex({ lenient: true });");

    const data = readFileSync(join(REPO_ROOT, "changelog/changelog-data.ts"), "utf8");
    expect(data).toContain(
      "export const CHANGELOG: readonly ChangelogEntry[] = GENERATED_CHANGELOG;",
    );
    expect(data).not.toMatch(/\} satisfies ChangelogEntry/);
    expect(CHANGELOG).toBe(GENERATED_CHANGELOG);
    expect(CHANGELOG_FILES).toBe(GENERATED_CHANGELOG_FILES);
    expect([...CHANGELOG_FILES]).toEqual(sortEntryFiles(readEntryFileNames(ENTRIES_DIR)));
  });

  it("BFS-38 AC4: a second run over an unchanged folder does not write the index", () => {
    const paths = scratch();
    writeFileSync(join(paths.entriesDir, "2026-12-07-01-one.ts"), entry("one"));
    expect(generateChangelogIndex(paths)).toBe(true);
    const mtime = statSync(paths.indexPath).mtimeMs;
    expect(generateChangelogIndex(paths)).toBe(false);
    expect(statSync(paths.indexPath).mtimeMs).toBe(mtime);
    writeFileSync(join(paths.entriesDir, "2026-12-08-01-two.ts"), entry("two"));
    expect(generateChangelogIndex(paths)).toBe(true);
  });
});

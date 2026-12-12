import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const SELF = fileURLToPath(import.meta.url);
const SCOPED = "@braingrid/brainfs";

function readJson<T>(rel: string): T {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, rel), "utf8")) as T;
}

function filesUnder(rel: string, ext: RegExp): string[] {
  return readdirSync(resolve(REPO_ROOT, rel), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && ext.test(e.name))
    .map((e) => resolve(e.parentPath, e.name));
}

// An unscoped module specifier: `from "brainfs"`, `import("brainfs/ai")`, `require("brainfs")`.
const UNSCOPED_SPECIFIER = /(?:\bfrom\s+|\bimport\(\s*|\brequire\(\s*)["']brainfs(?:\/[a-z]+)?["']/;
// An unscoped install: `pnpm add brainfs`, `npm i -D brainfs`.
const UNSCOPED_INSTALL =
  /\b(?:pnpm add|npm (?:i|install)|yarn add|bun add)\s+(?:-\S+\s+)*brainfs(?![\w/-])/;
// A bare entrypoint name in prose or a diagram label: `brainfs/ai`, `brainfs/gateway`.
// Paths such as `packages/brainfs/src/gateway` and the scoped `@braingrid/brainfs/ai` pass.
const UNSCOPED_ENTRYPOINT = /(?<![@\w/.-])brainfs\/(?:ai|gateway)(?![\w-])/;

// Living docs: what a reader copies from. `.braingrid/plans/` holds approved plans as written.
const DOC_FILES = [
  "README.md",
  "CHANGELOG.md",
  "CLAUDE.md",
  "AGENTS.md",
  "packages/brainfs/README.md",
  ".braingrid/actors.md",
  ".braingrid/surfaces.md",
]
  .map((rel) => resolve(REPO_ROOT, rel))
  .filter((file) => existsSync(file))
  .concat(filesUnder("docs", /\.md$/))
  // Changelog entries hold customer text before a release renders it into docs/changelog.md.
  .concat(
    filesUnder("changelog", /./).filter((f) => !/[/\\]index\.generated\.ts(\..*\.tmp)?$/.test(f)),
  );

const CODE_FILES = [...filesUnder("tests", /\.ts$/), ...filesUnder("scripts", /\.m?[jt]s$/)].filter(
  (file) => file !== SELF,
);

function textOffenders(label: string, text: string, patterns: RegExp[]): string[] {
  return text
    .split("\n")
    .map((line, i) => ({ line, at: `${label}:${i + 1}` }))
    .filter(({ line }) => patterns.some((p) => p.test(line)))
    .map(({ at, line }) => `${at}: ${line.trim()}`);
}

function offenders(files: string[], patterns: RegExp[]): string[] {
  return files.flatMap((file) =>
    textOffenders(file.slice(REPO_ROOT.length + 1), readFileSync(file, "utf8"), patterns),
  );
}

const DOC_PATTERNS = [UNSCOPED_SPECIFIER, UNSCOPED_INSTALL, UNSCOPED_ENTRYPOINT];

/**
 * The changelog as `pnpm changelog preview` renders it, unreleased entries included: an entry may
 * compute its text, so its source alone does not show what a reader gets.
 */
function preview(root: string): string {
  const r = spawnSync(process.execPath, ["scripts/changelog.mjs", "preview"], {
    cwd: root,
    encoding: "utf8",
  });
  expect(r.stderr).toBe("");
  return r.stdout;
}

/** A copy of the changelog with one more entry whose body is the given source line. */
function changelogWithEntry(bodyLine: string): string {
  const root = mkdtempSync(join(tmpdir(), "brainfs-changelog-scan-"));
  for (const rel of [
    "scripts/changelog.mjs",
    "scripts/gen-changelog-index.mjs",
    "changelog/changelog-data.ts",
    "changelog/releases.json",
    "changelog/entries",
    "CHANGELOG.md",
    "docs/changelog.md",
  ]) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    cpSync(join(REPO_ROOT, rel), join(root, rel), { recursive: true });
  }
  writeFileSync(join(root, "package.json"), '{ "type": "module" }\n');
  writeFileSync(
    join(root, "changelog/entries/2026-12-11-01-faster-mounts.ts"),
    [
      'import type { ChangelogEntry } from "../changelog-data.ts";',
      "",
      "export default {",
      '  slug: "faster-mounts",',
      '  kind: "improvement",',
      '  title: "Mounts start faster",',
      '  date: "2026-12-11",',
      `  body: [${bodyLine}],`,
      "} satisfies ChangelogEntry;",
      "",
    ].join("\n"),
  );
  return root;
}

describe("npm package name", () => {
  it("publishes as the public scoped package @braingrid/brainfs", () => {
    const pkg = readJson<{ name: string; publishConfig?: { access?: string } }>(
      "packages/brainfs/package.json",
    );
    expect(pkg.name).toBe(SCOPED);
    expect(pkg.publishConfig?.access).toBe("public");
  });

  it("links the workspace package into the root under the scoped name only", () => {
    const root = readJson<{ devDependencies: Record<string, string> }>("package.json");
    expect(root.devDependencies[SCOPED]).toBe("workspace:*");
    expect(root.devDependencies).not.toHaveProperty("brainfs");
  });

  it("R9: the living-docs scan reads every changelog entry and the preview", () => {
    expect(DOC_FILES).toContain(join(REPO_ROOT, "changelog/README.md"));
    expect(DOC_FILES).toContain(
      join(REPO_ROOT, "changelog/entries/2026-12-10-02-install-from-npm.ts"),
    );
    expect(DOC_FILES).not.toContain(join(REPO_ROOT, "changelog/index.generated.ts"));
    expect(textOffenders("preview", preview(REPO_ROOT), DOC_PATTERNS)).toEqual([]);
  });

  it.each([
    [1, '"Run `pnpm add @braingrid/brainfs`."', []],
    [2, '"Run `pnpm add brainfs`."', ["changelog/entries/2026-12-11-01-faster-mounts.ts:8"]],
    [3, '"Run `pnpm add " + "brainfs`."', ["preview:"]],
  ])("BFS-38 AC16.%i: an entry with the body line %s", (_n, bodyLine, hits) => {
    const root = changelogWithEntry(bodyLine);
    const file = join(root, "changelog/entries/2026-12-11-01-faster-mounts.ts");
    const found = [
      ...textOffenders(
        "changelog/entries/2026-12-11-01-faster-mounts.ts",
        readFileSync(file, "utf8"),
        DOC_PATTERNS,
      ),
      ...textOffenders("preview", preview(root), DOC_PATTERNS),
    ];
    if (hits.length === 0) expect(found).toEqual([]);
    for (const h of hits) expect(found.join("\n")).toContain(h);
  });

  it("living docs name, import, and install only the scoped package", () => {
    expect(textOffenders("preview", preview(REPO_ROOT), DOC_PATTERNS)).toEqual([]);
    expect(
      offenders(DOC_FILES, [UNSCOPED_SPECIFIER, UNSCOPED_INSTALL, UNSCOPED_ENTRYPOINT]),
    ).toEqual([]);
  });

  it("tests and scripts import the scoped package, never bare brainfs", () => {
    expect(offenders(CODE_FILES, [UNSCOPED_SPECIFIER, UNSCOPED_INSTALL])).toEqual([]);
  });

  it("test titles name the scoped entrypoints", () => {
    const titled = CODE_FILES.filter((file) => file.includes("/tests/"));
    const stale = offenders(titled, [UNSCOPED_ENTRYPOINT]).filter((hit) =>
      /\b(?:it|test|describe)\(/.test(hit),
    );
    expect(stale).toEqual([]);
  });

  it("the guard patterns catch the unscoped forms and pass the scoped ones", () => {
    const bad = [
      [UNSCOPED_SPECIFIER, 'import { BrainFs } from "brainfs";'],
      [UNSCOPED_SPECIFIER, "export { BrainFs } from 'brainfs';"],
      [UNSCOPED_SPECIFIER, 'await import("brainfs/gateway")'],
      [UNSCOPED_SPECIFIER, 'const { BrainFs } = require("brainfs");'],
      [UNSCOPED_INSTALL, "pnpm add brainfs"],
      [UNSCOPED_INSTALL, "npm install -D brainfs"],
      [UNSCOPED_ENTRYPOINT, 'GW["Mount Gateway\\n(brainfs/gateway or brainfs serve)"]'],
      [UNSCOPED_ENTRYPOINT, 'SDK["brainfs + brainfs/ai"]'],
      [UNSCOPED_ENTRYPOINT, "Vercel AI SDK tools (`brainfs/ai`)"],
    ] as const;
    for (const [pattern, line] of bad) expect(pattern.test(line), line).toBe(true);

    const good = [
      `import { BrainFs } from "${SCOPED}";`,
      `await import("${SCOPED}/ai")`,
      `pnpm add ${SCOPED}`,
      `Mount Gateway (\`${SCOPED}/gateway\` or \`brainfs serve\`)`,
      "Node N-API bindings live in `packages/brainfs/src/gateway/`.",
      "Run `brainfs mount /workspace` and `brainfs serve`.",
      "Embed it in `app/api/brainfs/[...path]/route.ts`.",
    ];
    for (const line of good) {
      for (const pattern of [UNSCOPED_SPECIFIER, UNSCOPED_INSTALL, UNSCOPED_ENTRYPOINT]) {
        expect(pattern.test(line), line).toBe(false);
      }
    }
  });
});

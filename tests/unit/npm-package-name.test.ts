import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const SCOPED = "@braingrid/brainfs";

function readJson<T>(rel: string): T {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, rel), "utf8")) as T;
}

function filesUnder(rel: string, ext: RegExp): string[] {
  return readdirSync(resolve(REPO_ROOT, rel), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && ext.test(e.name))
    .map((e) => resolve(e.parentPath, e.name));
}

// An unscoped specifier: `from "brainfs"`, `import("brainfs/ai")`, `pnpm add brainfs`.
const UNSCOPED_IMPORT = /(?:from\s+|import\(\s*)["']brainfs(?:\/[a-z]+)?["']/;
const UNSCOPED_INSTALL =
  /\b(?:pnpm add|npm (?:i|install)|yarn add|bun add)\s+(?:-\S+\s+)*brainfs\b/;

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

  it("documents, tests, and scripts import and install the scoped name, never bare brainfs", () => {
    const files = [
      resolve(REPO_ROOT, "README.md"),
      ...filesUnder("docs", /\.md$/),
      ...filesUnder("tests", /\.ts$/),
      ...filesUnder("scripts", /\.m?[jt]s$/),
    ].filter((file) => file !== fileURLToPath(import.meta.url));
    const offenders = files.flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .map((line, i) => ({ line, at: `${file.slice(REPO_ROOT.length + 1)}:${i + 1}` }))
        .filter(({ line }) => UNSCOPED_IMPORT.test(line) || UNSCOPED_INSTALL.test(line))
        .map(({ at, line }) => `${at}: ${line.trim()}`),
    );
    expect(offenders).toEqual([]);
  });

  it("the guard patterns catch the unscoped forms and pass the scoped ones", () => {
    expect(UNSCOPED_IMPORT.test('import { BrainFs } from "brainfs";')).toBe(true);
    expect(UNSCOPED_IMPORT.test('await import("brainfs/gateway")')).toBe(true);
    expect(UNSCOPED_INSTALL.test("pnpm add brainfs")).toBe(true);
    expect(UNSCOPED_INSTALL.test("npm install -D brainfs")).toBe(true);
    expect(UNSCOPED_IMPORT.test(`import { BrainFs } from "${SCOPED}";`)).toBe(false);
    expect(UNSCOPED_IMPORT.test(`await import("${SCOPED}/ai")`)).toBe(false);
    expect(UNSCOPED_INSTALL.test(`pnpm add ${SCOPED}`)).toBe(false);
  });
});

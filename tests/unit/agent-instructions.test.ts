import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const SELF = fileURLToPath(import.meta.url);

// A test that reads the text of CLAUDE.md: a row of an it.each table, or a readFileSync path.
const READS_CLAUDE_TEXT =
  /\[\s*\d+\s*,\s*["'`]CLAUDE\.md["'`]\s*\]|readFileSync\([^)]*["'`][^"'`]*CLAUDE\.md["'`]/;

function testFiles(): string[] {
  return readdirSync(resolve(REPO_ROOT, "tests"), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.test\.ts$/.test(e.name))
    .map((e) => join(e.parentPath, e.name))
    .filter((file) => file !== SELF);
}

describe("the agent instruction files", () => {
  it("CLAUDE.md holds only imports, so the rules live in AGENTS.md", () => {
    const lines = readFileSync(resolve(REPO_ROOT, "CLAUDE.md"), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "");
    expect(lines).toEqual(["@AGENTS.md"]);
    expect(readFileSync(resolve(REPO_ROOT, "AGENTS.md"), "utf8")).toMatch(/^### Changelog$/m);
  });

  it("no test reads the rule text from CLAUDE.md", () => {
    const offenders = testFiles().flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .map((line, i) => ({ line, at: `${relative(REPO_ROOT, file)}:${i + 1}` }))
        .filter(({ line }) => READS_CLAUDE_TEXT.test(line))
        .map(({ at, line }) => `${at}: ${line.trim()}`),
    );
    expect(offenders).toEqual([]);
  });
});

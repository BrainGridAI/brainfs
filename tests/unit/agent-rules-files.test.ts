import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), "utf8");

const NOTE = /<!-- kit:note start -->\n[\s\S]*?\n<!-- kit:note end -->\n?/;

describe("the agent rules files", () => {
  it("CLAUDE.md holds only the AGENTS.md import and the kit note", () => {
    const claude = read("CLAUDE.md");
    expect(claude).toMatch(NOTE);
    expect(claude.replace(NOTE, "").trim()).toBe("@AGENTS.md");
  });

  it("AGENTS.md holds the project rules and the kit note", () => {
    const agents = read("AGENTS.md");
    expect(agents).toMatch(NOTE);
    for (const heading of [
      "## Coordinates",
      "## Non-negotiables",
      "## The guards: a rule and the test that pins it",
      "## Copy rules",
      "## Review bar",
      "## Verification gates",
    ]) {
      expect(agents, heading).toContain(`\n${heading}\n`);
    }
    expect(agents).toContain("Always `--team BFS`.");
  });
});

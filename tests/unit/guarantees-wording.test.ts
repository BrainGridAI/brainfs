import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// BFS-51 RR2: the guarantees page promises only what the mounts do.
const page = readFileSync(resolve(import.meta.dirname, "../../docs/guarantees.md"), "utf8");

describe("BFS-51 R12 the wording of the guarantees page", () => {
  it("BFS-51 AC24 P13: a remote commit after a save may replace the last local version", () => {
    const row = page.split("\n").find((l) => l.startsWith("| P13 |")) ?? "";
    expect(row).toContain("until a remote commit made after that version was saved replaces it");
  });

  it("BFS-51 AC24 fsync: only a Linux FUSE3 mount makes a file safe on fsync", () => {
    const start = page.indexOf("- **Local `fsync` is not a commit.**");
    const bullet = page.slice(start, page.indexOf("\n- ", start + 1));
    expect(bullet).toContain("On a Linux FUSE3 mount, `fsync` makes a file safe");
    expect(bullet).toContain("On a macOS NFSv3 mount, neither does");
    expect(bullet).not.toContain("On a mount, `fsync` makes a file safe");
  });
});

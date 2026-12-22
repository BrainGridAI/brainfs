import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const ASSETS = resolve(REPO_ROOT, "docs/assets");

function pngSize(path: string): { width: number; height: number } {
  const bytes = readFileSync(path);
  expect(bytes.subarray(1, 4).toString("ascii")).toBe("PNG");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

describe("logo assets", () => {
  it("README header shows the PNG logo from the published package above the title", () => {
    const readme = readFileSync(resolve(REPO_ROOT, "README.md"), "utf8");
    const logoAt = readme.indexOf(
      'src="https://cdn.jsdelivr.net/npm/@braingrid/brainfs/docs/assets/logo.png" width="120"',
    );
    expect(logoAt).toBeGreaterThanOrEqual(0);
    expect(logoAt).toBeLessThan(readme.indexOf("# brainfs"));
  });

  it("keeps the PNG as a 512x512 raster copy next to the SVG", () => {
    expect(existsSync(resolve(ASSETS, "logo.svg"))).toBe(true);
    expect(pngSize(resolve(ASSETS, "logo.png"))).toEqual({ width: 512, height: 512 });
  });

  it("documents both logo files and that a logo change replaces both", () => {
    const notePath = resolve(ASSETS, "README.md");
    expect(existsSync(notePath)).toBe(true);
    const note = readFileSync(notePath, "utf8");
    expect(note).toContain("`logo.svg`");
    expect(note).toContain("`logo.png`");
    expect(note).toMatch(/replace both files\s+in the same commit/);
  });
});

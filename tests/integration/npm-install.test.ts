/**
 * BFS-33 AC3: the packed `@braingrid/brainfs` and the platform package of this machine install
 * into an empty npm project, and the SDK runs there with the addon from the platform package.
 * Each pull request runs the same script on all five targets (.github/workflows/native.yml).
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { currentMachine, nativeTarget } from "../../packages/brainfs/src/native-target.js";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const target = nativeTarget(currentMachine());
const addon = join(REPO_ROOT, "packages/brainfs/brainfs.node");

describe("BFS-33 AC3: An empty project installs the packed packages and runs a native call", () => {
  it.runIf(process.env.RUN_INTEGRATION === "1" && target !== null)(
    "BFS-33 AC3: the host target installs from its tarballs and reads back a committed file",
    () => {
      expect(existsSync(addon), "run `pnpm build` first: no local addon to pack").toBe(true);
      const out = execFileSync(
        process.execPath,
        [join(REPO_ROOT, "scripts/npm-smoke.mjs"), "--target", String(target), "--addon", addon],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      const result = JSON.parse(out.trim().split("\n").pop() ?? "{}") as {
        addonPath: string;
        readBack: string;
        mainShips: string[];
        platformTarballFiles: string[];
      };
      expect(result.addonPath).toContain(
        join("node_modules", "@braingrid", `brainfs-${target}`, `brainfs.${target}.node`),
      );
      expect(result.readBack).toBe("hi");
      expect(result.mainShips).toEqual(["README.md", "LICENSE", "docs/assets/logo.png"]);
      expect(result.platformTarballFiles.sort()).toEqual([
        `brainfs.${target}.node`,
        "package.json",
      ]);
    },
  );
});

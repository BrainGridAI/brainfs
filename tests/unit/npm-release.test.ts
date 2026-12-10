/**
 * Guard of the release pipeline (BFS-33): the target lists agree, the tag check, the publish
 * plan, the CLI release assets, and the shape of the checks and release workflows.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { NATIVE_TARGETS } from "../../packages/brainfs/src/native-target.js";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const SCRIPT = join(REPO_ROOT, "scripts/npm-release.mjs");
const K1 = ["linux-x64-gnu", "linux-arm64-gnu", "linux-x64-musl", "darwin-arm64", "darwin-x64"];

function release(args: string[]) {
  const res = spawnSync(process.execPath, [SCRIPT, "--root", REPO_ROOT, ...args], {
    encoding: "utf8",
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function workflow(name: string): string {
  return readFileSync(join(REPO_ROOT, ".github/workflows", name), "utf8");
}

/** The `target:` values of the first matrix block that follows `jobKey:` in a workflow. */
function matrixTargets(text: string, jobKey: string): string[] {
  const job = text.split(new RegExp(`^  ${jobKey}:$`, "m"))[1] ?? "";
  const body = job.split(/^ {2}\S/m)[0];
  return [...body.matchAll(/^\s+- target: (\S+)$/gm)].map((m) => m[1]);
}

describe("BFS-33 AC5: The loader, the package directories, the build matrix and the publish list agree", () => {
  it("BFS-33 AC5: every list names exactly the five targets", () => {
    const packageDirs = readdirSync(join(REPO_ROOT, "packages/brainfs/npm")).filter((d) =>
      existsSync(join(REPO_ROOT, "packages/brainfs/npm", d, "package.json")),
    );
    const native = workflow("native.yml");
    const publishList = release(["plan", "--held", ""])
      .stdout.trim()
      .split("\n")
      .filter((name) => name !== "@braingrid/brainfs" && name !== "brainfs")
      .map((name) => name.replace("@braingrid/brainfs-", ""));

    expect([...NATIVE_TARGETS]).toEqual(K1);
    expect([...packageDirs].sort()).toEqual([...K1].sort());
    expect(matrixTargets(native, "build")).toEqual(K1);
    expect([...matrixTargets(native, "smoke")].sort()).toEqual([...K1].sort());
    expect(publishList).toEqual(K1);
  });
});

describe("BFS-33 AC6: The release asset set has every binary and its checksum", () => {
  const work = mkdtempSync(join(tmpdir(), "bfs33-ac6-"));
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  function builtCli(dir: string, targets: string[]) {
    for (const t of targets) {
      mkdirSync(join(dir, `cli-${t}`), { recursive: true });
      writeFileSync(join(dir, `cli-${t}`, "brainfs"), `binary for ${t}\n`);
    }
  }

  it("BFS-33 AC6.1: linux-x64-musl, darwin-arm64 and darwin-x64 give three assets and SHA256SUMS", () => {
    const inDir = join(work, "all");
    const outDir = join(work, "all-out");
    builtCli(inDir, ["linux-x64-musl", "darwin-arm64", "darwin-x64"]);
    const res = release(["cli-assets", inDir, outDir]);
    expect(res.status, res.stderr).toBe(0);

    const assets = ["brainfs-linux-x86_64-musl", "brainfs-darwin-arm64", "brainfs-darwin-x86_64"];
    expect(readdirSync(outDir).sort()).toEqual([...assets, "SHA256SUMS"].sort());
    const sums = readFileSync(join(outDir, "SHA256SUMS"), "utf8").trim().split("\n");
    expect(sums).toHaveLength(3);
    for (const asset of assets) {
      const digest = createHash("sha256")
        .update(readFileSync(join(outDir, asset)))
        .digest("hex");
      expect(sums).toContain(`${digest}  ${asset}`);
    }
  });

  it("BFS-33 AC6.2: a missing darwin-x64 binary fails, names it, and writes no file", () => {
    const inDir = join(work, "partial");
    const outDir = join(work, "partial-out");
    builtCli(inDir, ["linux-x64-musl", "darwin-arm64"]);
    const res = release(["cli-assets", inDir, outDir]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("darwin-x64");
    expect(existsSync(outDir)).toBe(false);
  });
});

describe("BFS-33 AC7: The tag check accepts only v plus the package version", () => {
  const rows: Array<[string, string, boolean]> = [
    ["AC7.1", "v0.1.0", true],
    ["AC7.2", "0.1.0", false],
    ["AC7.3", "v0.1.1", false],
    ["AC7.4", "v0.1.0-rc1", false],
  ];
  it.each(rows)("BFS-33 %s: tag %s passes: %s", (_id, tag, passes) => {
    const res = release(["check-tag", tag]);
    if (passes) {
      expect(res.status, res.stderr).toBe(0);
    } else {
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("v0.1.0");
    }
  });
});

describe("BFS-33 AC8: The publish plan puts the platform packages first and skips what npm holds", () => {
  const platform = K1.map((t) => `@braingrid/brainfs-${t}`);
  const main = (
    JSON.parse(readFileSync(join(REPO_ROOT, "packages/brainfs/package.json"), "utf8")) as {
      name: string;
    }
  ).name;
  const rows: Array<[string, string[], string[]]> = [
    ["AC8.1", [], [...platform, main]],
    ["AC8.2", platform, [main]],
    ["AC8.3", ["@braingrid/brainfs-linux-x64-gnu"], [...platform.slice(1), main]],
    ["AC8.4", [...platform, main], []],
  ];
  it.each(rows)("BFS-33 %s: npm holds %j", (_id, held, plan) => {
    const res = release(["plan", "--held", held.join(",")]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.split("\n").filter(Boolean)).toEqual(plan);
  });
});

describe("BFS-33 AC9: The release workflow publishes through Trusted Publishing, with provenance when the repository is public", () => {
  function publishJobOf(text: string): string {
    return text.split(/^ {2}publish:$/m)[1].split(/^ {2}\S/m)[0];
  }

  /** The value release.yml gives NPM_PROVENANCE, evaluated for a repository's `private` flag. */
  function provenanceEnv(text: string, repoPrivate: boolean): string {
    const expr = /NPM_PROVENANCE: \$\{\{ (.+?) \}\}/.exec(publishJobOf(text))?.[1];
    expect(expr).toBe("github.event.repository.private == false");
    return String(repoPrivate === false);
  }

  const rows: Array<[string, string, boolean, string]> = [
    ["AC9.1", "public", false, "publish --access public --provenance"],
    ["AC9.2", "private", true, "publish --access public"],
  ];
  it.each(
    rows,
  )("BFS-33 %s: a %s repository publishes with %s", (_id, _visibility, repoPrivate, args) => {
    const text = workflow("release.yml");
    expect(text).toMatch(/^on:\n {2}release:\n {4}types: \[published\]\n/m);
    expect(text).not.toMatch(/workflow_dispatch/);
    expect(text).toMatch(/check-tag "\$TAG"/);

    const publishJob = publishJobOf(text);
    expect(publishJob).toMatch(/^ {4}environment: npm$/m);
    expect(publishJob).toMatch(/^ {6}id-token: write$/m);
    expect(publishJob).toContain("npm install --global npm@12.2.3");
    expect(publishJob).toContain("run: node scripts/npm-release.mjs publish");
    const steps = text
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    expect(steps).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN/);

    const res = spawnSync(process.execPath, [SCRIPT, "publish-args"], {
      encoding: "utf8",
      env: { ...process.env, NPM_PROVENANCE: provenanceEnv(text, repoPrivate) },
    });
    expect(res.stdout.trim()).toBe(args);
    const script = readFileSync(SCRIPT, "utf8");
    expect(script).toContain('execFileSync("npm", publishArgs(),');
  });
});

describe("BFS-33 AC10: The PR workflow and the release workflow run the same checks", () => {
  it("BFS-33 AC10: checks run on PRs into dev and main, and release runs them before publishing", () => {
    const checks = workflow("checks.yml");
    expect(checks).toMatch(/pull_request:\n {4}branches: \[dev, main\]/);
    expect(checks).toMatch(/^ {2}workflow_call:$/m);
    for (const step of [
      "pnpm lint",
      "pnpm type-check",
      "node scripts/rust-gate.mjs check",
      "pnpm test:unit",
    ]) {
      expect(checks).toContain(`- run: ${step}`);
    }
    expect(checks).toContain("uses: ./.github/workflows/native.yml");

    const native = workflow("native.yml");
    expect(native).toContain("node scripts/npm-smoke.mjs --target $" + "{{ matrix.target }}");
    expect(matrixTargets(native, "smoke")).toHaveLength(5);

    const rel = workflow("release.yml");
    expect(rel).toMatch(
      /^ {2}checks:\n {4}needs: tag\n {4}uses: \.\/\.github\/workflows\/checks\.yml$/m,
    );
    expect(rel).toMatch(/^ {2}publish:\n {4}needs: checks$/m);
    expect(rel).toMatch(/^ {2}cli-assets:\n {4}needs: checks$/m);
  });
});

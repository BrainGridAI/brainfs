/**
 * Guard of the release pipeline (BFS-33): the target lists agree, the tag check, the publish
 * plan and the publish itself (against a fake `npm` on PATH), the CLI release assets, and the
 * shape of the checks and release workflows.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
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
const K3 = {
  "linux-x64-musl": "brainfs-linux-x86_64-musl",
  "darwin-arm64": "brainfs-darwin-arm64",
  "darwin-x64": "brainfs-darwin-x86_64",
};
const PLATFORM = K1.map((t) => `@braingrid/brainfs-${t}`);
const MAIN = "@braingrid/brainfs";
/** The version of this checkout, and the patch after it as a version no manifest has. */
const VERSION: string = JSON.parse(
  readFileSync(join(REPO_ROOT, "packages/brainfs/package.json"), "utf8"),
).version;
const OTHER_VERSION = VERSION.replace(/\d+$/, (patch) => String(Number(patch) + 1));
/** `${{ <expr> }}` of a workflow, built so no string holds a template placeholder. */
const gh = (expr: string) => `$${"{{"} ${expr} }}`;

const work = mkdtempSync(join(tmpdir(), "bfs33-release-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

function release(args: string[], opts: { root?: string; env?: NodeJS.ProcessEnv } = {}) {
  const res = spawnSync(process.execPath, [SCRIPT, "--root", opts.root ?? REPO_ROOT, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...opts.env },
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

/** A workflow file with its comment lines removed. */
function workflow(name: string): string {
  return readFileSync(join(REPO_ROOT, ".github/workflows", name), "utf8")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
}

/** The body of one job (`  <key>:` up to the next job) of a workflow. */
function job(text: string, key: string): string {
  const rest = text.split(new RegExp(`^ {2}${key}:$`, "m"))[1];
  expect(rest, `job ${key}`).toBeDefined();
  return (rest ?? "").split(/^ {2}\S/m)[0];
}

/** The matrix entries of a job, as objects of their `key: value` lines. */
function matrix(text: string, key: string): Array<Record<string, string>> {
  return job(text, key)
    .split(/^ {10}- target: /m)
    .slice(1)
    .map((entry) => {
      const lines = entry.split("\n");
      const row: Record<string, string> = { target: lines[0].trim() };
      for (const line of lines.slice(1)) {
        const m = /^ {12}(\w+): (.+)$/.exec(line);
        if (!m) break;
        row[m[1]] = m[2].trim();
      }
      return row;
    });
}

/** A copy of the manifests the release script reads, to change without touching the checkout. */
function repoCopy(name: string): string {
  const root = join(work, name);
  mkdirSync(join(root, "packages/brainfs/dist"), { recursive: true });
  cpSync(join(REPO_ROOT, "Cargo.toml"), join(root, "Cargo.toml"));
  cpSync(
    join(REPO_ROOT, "packages/brainfs/package.json"),
    join(root, "packages/brainfs/package.json"),
  );
  cpSync(join(REPO_ROOT, "packages/brainfs/npm"), join(root, "packages/brainfs/npm"), {
    recursive: true,
    filter: (src) => !src.endsWith(".node"),
  });
  return root;
}

/**
 * A repository copy as the publish job leaves it before `publish`: the SDK built, every addon
 * staged by the real `stage-native`, and the main manifest stamped by the real `stamp`.
 */
function readyCopy(name: string): string {
  const root = repoCopy(name);
  writeFileSync(join(root, "packages/brainfs/dist/index.js"), "export {};\n");
  for (const file of ["README.md", "LICENSE", "docs/assets/logo.png"]) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    cpSync(join(REPO_ROOT, file), join(root, file));
  }
  const addons = join(work, `${name}-addons`);
  mkdirSync(addons, { recursive: true });
  for (const t of K1) {
    writeFileSync(join(addons, `brainfs.${t}.node`), `addon for ${t}\n`);
  }
  for (const step of [["stage-native", addons], ["stamp"]]) {
    const res = release(step, { root });
    expect(res.status, `${step[0]}: ${res.stderr}`).toBe(0);
  }
  return root;
}

/**
 * A fake `npm` on PATH. `view <name>@<v> version` answers from FAKE_NPM_HELD (comma list), with
 * E404 for the rest, or fails with FAKE_NPM_VIEW_ERROR; `publish` logs the package and its args.
 */
function fakeNpm(name: string): { bin: string; log: string } {
  const bin = join(work, `${name}-bin`);
  const log = join(work, `${name}-npm.log`);
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "npm"),
    [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      "const [cmd, ...args] = process.argv.slice(2);",
      'if (cmd === "view") {',
      "  if (process.env.FAKE_NPM_VIEW_ERROR) {",
      '    process.stderr.write("npm error code " + process.env.FAKE_NPM_VIEW_ERROR + "\\n");',
      "    process.exit(1);",
      "  }",
      "  const spec = args[0];",
      '  const at = spec.lastIndexOf("@");',
      '  const held = (process.env.FAKE_NPM_HELD || "").split(",").filter(Boolean);',
      "  if (held.includes(spec.slice(0, at))) {",
      '    process.stdout.write(spec.slice(at + 1) + "\\n");',
      "    process.exit(0);",
      "  }",
      '  process.stderr.write("npm error code E404\\nnpm error 404 " + spec + " is not in this registry.\\n");',
      "  process.exit(1);",
      "}",
      'if (cmd === "publish") {',
      '  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8")).name;',
      `  fs.appendFileSync(${JSON.stringify(log)}, pkg + " " + args.join(" ") + "\\n");`,
      "  process.exit(0);",
      "}",
      "process.exit(2);",
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "npm"), 0o755);
  return { bin, log };
}

function published(log: string): string[] {
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
}

describe("BFS-33 AC5: The loader, the package directories, the build matrix and the publish list agree", () => {
  it("BFS-33 AC5: every list names exactly the five targets, and the CLI lists agree", () => {
    const packageDirs = readdirSync(join(REPO_ROOT, "packages/brainfs/npm")).filter((d) =>
      existsSync(join(REPO_ROOT, "packages/brainfs/npm", d, "package.json")),
    );
    const native = workflow("native.yml");
    const scriptTargets = JSON.parse(release(["targets"]).stdout) as {
      native: string[];
      cli: Record<string, string>;
      shipped: string[];
    };
    const publishList = release(["plan", "--held", ""])
      .stdout.trim()
      .split("\n")
      .filter((name) => name !== MAIN)
      .map((name) => name.replace("@braingrid/brainfs-", ""));
    const build = matrix(native, "build");
    const loaderSource = readFileSync(join(REPO_ROOT, "packages/brainfs/src/index.ts"), "utf8");

    expect([...NATIVE_TARGETS]).toEqual(K1);
    expect(scriptTargets.native).toEqual(K1);
    expect([...packageDirs].sort()).toEqual([...K1].sort());
    expect(build.map((r) => r.target)).toEqual(K1);
    expect(matrix(native, "smoke").map((r) => r.target)).toEqual(K1);
    expect(publishList).toEqual(K1);
    // The CLI targets of the build matrix are the ones the release names (K3).
    expect(scriptTargets.cli).toEqual(K3);
    // The smoke stages the files stamp copies from this one list (npm-smoke.mjs reads it).
    expect(scriptTargets.shipped).toEqual(["README.md", "LICENSE", "docs/assets/logo.png"]);
    expect(readFileSync(join(REPO_ROOT, "scripts/npm-smoke.mjs"), "utf8")).not.toContain(
      '"docs/assets/logo.png"',
    );
    expect(build.filter((r) => r.cli === "true").map((r) => r.target)).toEqual(Object.keys(K3));
    // Each platform package has a literal require, so bundlers and file tracers can see it.
    for (const pkg of PLATFORM) {
      expect(loaderSource).toContain(`return req("${pkg}");`);
    }
  });
});

describe("BFS-33 AC6: The release asset set has every binary and its checksum", () => {
  function builtCli(dir: string, targets: string[]) {
    for (const t of targets) {
      mkdirSync(join(dir, `cli-${t}`), { recursive: true });
      writeFileSync(join(dir, `cli-${t}`, "brainfs"), `binary for ${t}\n`);
    }
  }

  it("BFS-33 AC6.1: linux-x64-musl, darwin-arm64 and darwin-x64 give three assets and SHA256SUMS", () => {
    const inDir = join(work, "cli-all");
    const outDir = join(work, "cli-all-out");
    builtCli(inDir, ["linux-x64-musl", "darwin-arm64", "darwin-x64"]);
    const res = release(["cli-assets", inDir, outDir]);
    expect(res.status, res.stderr).toBe(0);

    const assets = Object.values(K3);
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
    const inDir = join(work, "cli-partial");
    const outDir = join(work, "cli-partial-out");
    builtCli(inDir, ["linux-x64-musl", "darwin-arm64"]);
    const res = release(["cli-assets", inDir, outDir]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("no CLI binary for darwin-x64");
    expect(existsSync(outDir)).toBe(false);
  });

  it("BFS-33 R4: the release uploads the assets the build names, and replaces them on a re-run", () => {
    const build = job(workflow("native.yml"), "build");
    expect(build).toContain(`name: cli-${gh("matrix.target")}`);
    expect(build).toContain(`path: target/${gh("matrix.rust")}/release/brainfs`);
    expect(build).toContain(`name: native-${gh("matrix.target")}`);
    const assetsJob = job(workflow("release.yml"), "cli-assets");
    expect(assetsJob).toMatch(/pattern: cli-\*\n\s+path: cli\n/);
    expect(assetsJob).toContain("run: node scripts/npm-release.mjs cli-assets cli assets");
    expect(assetsJob).toMatch(/run: gh release upload "\$TAG" assets\/\* --clobber/);
    expect(assetsJob).toMatch(/^ {6}contents: write$/m);
    expect(job(workflow("release.yml"), "publish")).toMatch(
      /pattern: native-\*\n\s+merge-multiple: true\n\s+path: native\n/,
    );
  });
});

describe("BFS-33 AC7: The tag check accepts only v plus the package version", () => {
  const rows: Array<[string, string, boolean]> = [
    ["AC7.1", `v${VERSION}`, true],
    ["AC7.2", VERSION, false],
    ["AC7.3", `v${OTHER_VERSION}`, false],
    ["AC7.4", `v${VERSION}-rc1`, false],
  ];
  it.each(rows)("BFS-33 %s: tag %s passes: %s", (_id, tag, passes) => {
    const res = release(["check-tag", tag]);
    if (passes) {
      expect(res.status, res.stderr).toBe(0);
    } else {
      expect(res.status).toBe(1);
      expect(res.stderr).toContain(`release tag ${tag} does not match v${VERSION}`);
    }
  });

  it("BFS-33 R7: a platform package at another version fails the matching tag", () => {
    const root = repoCopy("drift-platform");
    const path = join(root, "packages/brainfs/npm/darwin-x64/package.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...manifest, version: OTHER_VERSION }));
    const res = release(["check-tag", `v${VERSION}`], { root });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(
      `@braingrid/brainfs-darwin-x64 is at ${OTHER_VERSION}, not ${VERSION}`,
    );
  });

  it("BFS-33 R7: a Rust workspace at another version fails the matching tag", () => {
    const root = repoCopy("drift-cargo");
    const cargo = readFileSync(join(root, "Cargo.toml"), "utf8");
    const drifted = cargo.replace(
      /(\[workspace\.package\]\nversion = )"[^"]+"/,
      `$1"${OTHER_VERSION}"`,
    );
    expect(drifted).not.toBe(cargo);
    writeFileSync(join(root, "Cargo.toml"), drifted);
    const res = release(["check-tag", `v${VERSION}`], { root });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`the Rust workspace is at ${OTHER_VERSION}, not ${VERSION}`);
  });
});

describe("BFS-33 AC8: The publish plan puts the platform packages first and skips what npm holds", () => {
  const rows: Array<[string, string[], string[]]> = [
    ["AC8.1", [], [...PLATFORM, MAIN]],
    ["AC8.2", PLATFORM, [MAIN]],
    ["AC8.3", ["@braingrid/brainfs-linux-x64-gnu"], [...PLATFORM.slice(1), MAIN]],
    ["AC8.4", [...PLATFORM, MAIN], []],
  ];
  it.each(rows)("BFS-33 %s: npm holds %j", (id, held, plan) => {
    const root = readyCopy(`publish-${id}`);
    const npm = fakeNpm(`publish-${id}`);
    const env = { PATH: `${npm.bin}:${process.env.PATH}`, FAKE_NPM_HELD: held.join(",") };

    const planned = release(["plan"], { root, env });
    expect(planned.status, planned.stderr).toBe(0);
    expect(planned.stdout.split("\n").filter(Boolean)).toEqual(plan);

    const res = release(["publish"], { root, env });
    expect(res.status, res.stderr).toBe(0);
    expect(published(npm.log).map((line) => line.split(" ")[0])).toEqual(plan);
  });

  it("BFS-33 R7: an npm view failure other than E404 stops the release before any publish", () => {
    const root = readyCopy("publish-view-error");
    const npm = fakeNpm("publish-view-error");
    const res = release(["publish"], {
      root,
      env: { PATH: `${npm.bin}:${process.env.PATH}`, FAKE_NPM_VIEW_ERROR: "E403" },
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("the publish plan is unknown");
    expect(published(npm.log)).toEqual([]);
  });

  const unready: Array<[string, (root: string) => void, string]> = [
    [
      "an addon stage-native did not stage",
      (root) => rmSync(join(root, "packages/brainfs/npm/darwin-x64/brainfs.darwin-x64.node")),
      "no staged addon for darwin-x64",
    ],
    [
      "an empty addon",
      (root) =>
        writeFileSync(
          join(root, "packages/brainfs/npm/linux-x64-musl/brainfs.linux-x64-musl.node"),
          "",
        ),
      "no staged addon for linux-x64-musl",
    ],
    [
      "a main manifest stamp did not stamp",
      (root) =>
        cpSync(
          join(REPO_ROOT, "packages/brainfs/package.json"),
          join(root, "packages/brainfs/package.json"),
        ),
      `does not list @braingrid/brainfs-linux-x64-gnu@${VERSION}`,
    ],
  ];
  it.each(
    unready,
  )("BFS-33 R5: publish refuses %s and publishes nothing", (label, spoil, message) => {
    const root = readyCopy(`unready-${label.replace(/\W+/g, "-")}`);
    spoil(root);
    const npm = fakeNpm(`unready-${label.replace(/\W+/g, "-")}`);
    const res = release(["publish"], { root, env: { PATH: `${npm.bin}:${process.env.PATH}` } });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("not ready to publish, nothing was published");
    expect(res.stderr).toContain(message);
    expect(published(npm.log)).toEqual([]);
  });

  it("BFS-33 R5: stage-native fails and names each missing addon", () => {
    const root = repoCopy("stage-missing");
    const dir = join(work, "stage-missing-addons");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "brainfs.linux-x64-gnu.node"), "addon");
    const res = release(["stage-native", dir], { root });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(
      "no native addon for linux-arm64-gnu, linux-x64-musl, darwin-arm64, darwin-x64",
    );
  });

  const refusals: Array<[string, Record<string, unknown>, string]> = [
    ["a .node file in files", { files: ["dist", "*.node"] }, "must not ship a .node file"],
    [
      "a runtime dependency",
      { dependencies: { left: "1.0.0" } },
      "must declare zero runtime dependencies",
    ],
  ];
  it.each(
    refusals,
  )("BFS-33 R5: stamp refuses a main manifest with %s", (label, change, message) => {
    const root = repoCopy(`stamp-refuse-${label.replace(/\W+/g, "-")}`);
    const path = join(root, "packages/brainfs/package.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...change }));
    const res = release(["stamp"], { root });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(message);
  });
});

describe("BFS-33 AC9: The release workflow publishes through Trusted Publishing, with provenance when the repository is public", () => {
  /** Evaluates the `<context path> == <true|false>` expression release.yml gives NPM_PROVENANCE. */
  function provenanceFor(publishJob: string, repoPrivate: boolean): string {
    const expr = /NPM_PROVENANCE: \$\{\{ (.+?) \}\}/.exec(publishJob)?.[1] ?? "";
    const m = /^([\w.]+) == (true|false)$/.exec(expr);
    expect(m, `NPM_PROVENANCE expression: ${expr}`).not.toBeNull();
    const context: Record<string, unknown> = {
      github: { event: { repository: { private: repoPrivate } } },
    };
    const value = (m?.[1] ?? "")
      .split(".")
      .reduce<unknown>((obj, key) => (obj as Record<string, unknown> | undefined)?.[key], context);
    return String(value === (m?.[2] === "true"));
  }

  const rows: Array<[string, string, boolean, string]> = [
    ["AC9.1", "public", false, "--access public --provenance"],
    ["AC9.2", "private", true, "--access public"],
  ];
  it.each(
    rows,
  )("BFS-33 %s: a %s repository publishes with %s", (id, _visibility, repoPrivate, args) => {
    const text = workflow("release.yml");
    expect(text).toMatch(/^on:\n {2}release:\n {4}types: \[published\]\n/m);
    expect(text).not.toMatch(/workflow_dispatch/);
    expect(job(text, "tag")).toContain('run: node scripts/npm-release.mjs check-tag "$TAG"');
    expect(text).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN/);

    const publishJob = job(text, "publish");
    expect(publishJob).toMatch(/^ {4}environment: npm$/m);
    expect(publishJob).toMatch(/^ {6}id-token: write$/m);
    expect(publishJob).toContain("run: npm install --global npm@12.2.3");
    expect(publishJob).toMatch(
      /NPM_PROVENANCE: .+\n\s+run: node scripts\/npm-release\.mjs publish\n/,
    );
    // The addons are downloaded and staged, and the manifest stamped, before the publish.
    const order = [
      "pattern: native-*",
      "run: node scripts/npm-release.mjs stage-native native",
      "run: node scripts/npm-release.mjs stamp",
      "run: node scripts/npm-release.mjs publish",
    ].map((step) => publishJob.indexOf(step));
    expect(
      order.every((at) => at >= 0),
      `publish job steps at ${order}`,
    ).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The job that holds the OIDC token installs no dependency.
    expect(publishJob).not.toMatch(/pnpm|npm ci|npm install (?!--global npm@)/);

    const root = readyCopy(`provenance-${id}`);
    const npm = fakeNpm(`provenance-${id}`);
    const res = release(["publish"], {
      root,
      env: {
        PATH: `${npm.bin}:${process.env.PATH}`,
        NPM_PROVENANCE: provenanceFor(publishJob, repoPrivate),
      },
    });
    expect(res.status, res.stderr).toBe(0);
    const lines = published(npm.log);
    expect(lines).toHaveLength(6);
    for (const line of lines) {
      expect(line.split(" ").slice(1).join(" ")).toBe(args);
    }
  });
});

describe("BFS-33 AC10: The PR workflow and the release workflow run the same checks", () => {
  it("BFS-33 AC10: a merge into dev or main runs the checks, so a PR restores its base's Rust cache", () => {
    // GitHub scopes a cache to its branch: a PR restores only its own caches and its base
    // branch's. With no push run on dev and main, every new PR builds all five targets cold.
    const checks = workflow("checks.yml");
    expect(checks).toMatch(/^ {2}push:\n {4}branches: \[dev, main\]$/m);
  });

  it("BFS-33 AC10: checks run on PRs into dev and main, and release runs them before publishing", () => {
    const checks = workflow("checks.yml");
    expect(checks).toMatch(/pull_request:\n {4}branches: \[dev, main\]/);
    expect(checks).toMatch(/^ {2}workflow_call:$/m);
    const verify = job(checks, "verify");
    expect(verify).not.toMatch(/^ {4}if:/m);
    const steps = [...verify.matchAll(/^ {6}- run: (.+)$/gm)].map((m) => m[1]);
    expect(steps).toEqual([
      "pnpm install --frozen-lockfile",
      "pnpm lint",
      // The tests import @braingrid/brainfs by name: its types (dist) exist before type-check.
      "node scripts/rust-gate.mjs dist",
      "pnpm type-check",
      "node scripts/rust-gate.mjs check",
      "pnpm test:unit",
    ]);
    expect(job(checks, "native")).toMatch(/^ {4}uses: \.\/\.github\/workflows\/native\.yml$/m);

    const native = workflow("native.yml");
    const smoke = job(native, "smoke");
    expect(smoke).not.toMatch(/^ {4}if:/m);
    expect(smoke).toMatch(/^ {4}needs: \[build, dist\]$/m);
    expect(smoke).toContain(`node scripts/npm-smoke.mjs --target ${gh("matrix.target")}`);

    const rel = workflow("release.yml");
    expect(job(rel, "checks")).toMatch(
      /^ {4}needs: tag\n {4}uses: \.\/\.github\/workflows\/checks\.yml$/m,
    );
    expect(job(rel, "publish")).toMatch(/^ {4}needs: checks$/m);
    expect(job(rel, "cli-assets")).toMatch(/^ {4}needs: checks$/m);
    expect(job(rel, "tag")).toContain('git merge-base --is-ancestor "$GITHUB_SHA" origin/main');
  });
});

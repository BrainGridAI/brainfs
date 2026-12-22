#!/usr/bin/env node
// Release steps for the npm packages and the CLI assets, called by .github/workflows/release.yml.
//
//   node scripts/npm-release.mjs check-tag <tag>          the tag must be v<version> of every manifest
//   node scripts/npm-release.mjs stage-native <dir>       copy <dir>/brainfs.<target>.node into each platform package
//   node scripts/npm-release.mjs stamp                    list the platform packages as optionalDependencies,
//                                                         and copy README.md, LICENSE and the logo into the package
//   node scripts/npm-release.mjs plan [--held a,b]        print the packages to publish, platform packages first
//   node scripts/npm-release.mjs publish                  npm publish each package npm does not hold yet
//   node scripts/npm-release.mjs cli-assets <in> <out>    name the CLI binaries for the release and write SHA256SUMS
//   node scripts/npm-release.mjs targets                  print the native and CLI target lists, and the files
//                                                         stamp copies from the repository root, as JSON
//
// Every command takes --root <dir> (default: the current directory).
// publish adds --provenance only when NPM_PROVENANCE=true: npm refuses provenance from a private
// repository, so release.yml sets it only while the repository is public.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Keep in step with packages/brainfs/src/native-target.ts (tests/unit/npm-release.test.ts). */
const NATIVE_TARGETS = [
  "linux-x64-gnu",
  "linux-arm64-gnu",
  "linux-x64-musl",
  "darwin-arm64",
  "darwin-x64",
];

/** CLI build target → release asset name. */
const CLI_ASSETS = {
  "linux-x64-musl": "brainfs-linux-x86_64-musl",
  "darwin-arm64": "brainfs-darwin-arm64",
  "darwin-x64": "brainfs-darwin-x86_64",
};

const MAIN_DIR = "packages/brainfs";
const MAIN_PACKAGE = "@braingrid/brainfs";

/** Files the main package ships from the repository root; the README logo loads from the package (jsDelivr). */
const SHIPPED_FROM_ROOT = ["README.md", "LICENSE", "docs/assets/logo.png"];

function fail(message) {
  process.stderr.write(`npm-release: ${message}\n`);
  process.exit(1);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function platformDir(root, target) {
  return join(root, MAIN_DIR, "npm", target);
}

function mainManifest(root) {
  return readJson(join(root, MAIN_DIR, "package.json"));
}

function cargoWorkspaceVersion(root) {
  const cargo = readFileSync(join(root, "Cargo.toml"), "utf8");
  const section = cargo.split("[workspace.package]")[1] ?? "";
  return /^version\s*=\s*"([^"]+)"/m.exec(section)?.[1] ?? null;
}

function checkTag(root, tag) {
  const version = mainManifest(root).version;
  const problems = [];
  if (tag !== `v${version}`) {
    problems.push(`release tag ${tag} does not match v${version} of @braingrid/brainfs`);
  }
  for (const target of NATIVE_TARGETS) {
    const m = readJson(join(platformDir(root, target), "package.json"));
    if (m.version !== version) {
      problems.push(`${m.name} is at ${m.version}, not ${version}`);
    }
  }
  const cargo = cargoWorkspaceVersion(root);
  if (cargo !== version) {
    problems.push(`the Rust workspace is at ${cargo}, not ${version}`);
  }
  if (problems.length > 0) {
    fail(problems.join("; "));
  }
  process.stdout.write(`release tag ${tag} matches ${version}\n`);
}

function stageNative(root, dir) {
  const missing = NATIVE_TARGETS.filter((t) => !existsSync(join(dir, `brainfs.${t}.node`)));
  if (missing.length > 0) {
    fail(`no native addon for ${missing.join(", ")} in ${dir}`);
  }
  for (const target of NATIVE_TARGETS) {
    const file = `brainfs.${target}.node`;
    copyFileSync(join(dir, file), join(platformDir(root, target), file));
  }
  process.stdout.write(`staged ${NATIVE_TARGETS.length} native addons\n`);
}

function stamp(root) {
  const path = join(root, MAIN_DIR, "package.json");
  const manifest = readJson(path);
  if ((manifest.files ?? []).some((f) => f.includes(".node"))) {
    fail("the main package must not ship a .node file");
  }
  if (Object.keys(manifest.dependencies ?? {}).length > 0) {
    fail("the main package must declare zero runtime dependencies");
  }
  const optionalDependencies = {};
  for (const target of NATIVE_TARGETS) {
    const m = readJson(join(platformDir(root, target), "package.json"));
    optionalDependencies[m.name] = manifest.version;
  }
  manifest.optionalDependencies = optionalDependencies;
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
  for (const file of SHIPPED_FROM_ROOT) {
    const from = join(root, file);
    if (!existsSync(from)) {
      fail(`${file} is missing at the repository root`);
    }
    const to = join(root, MAIN_DIR, file);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
  process.stdout.write(
    `stamped ${NATIVE_TARGETS.length} optionalDependencies at ${manifest.version}\n`,
  );
}

/** The publish order: platform packages first, then the main package; skip what npm holds. */
function publishPlan(root, held) {
  const dirs = [...NATIVE_TARGETS.map((t) => join(MAIN_DIR, "npm", t)), MAIN_DIR];
  return dirs
    .map((dir) => ({ dir, name: readJson(join(root, dir, "package.json")).name }))
    .filter((p) => !held.has(p.name));
}

/**
 * The packages npm already holds at this version. `npm view` fails with E404 for a package or a
 * version npm does not have; any other failure (network, auth, registry outage) stops the release,
 * so a re-run never republishes a held package.
 */
function heldOnNpm(root) {
  const version = mainManifest(root).version;
  const held = new Set();
  for (const p of publishPlan(root, new Set())) {
    let out;
    try {
      out = execFileSync("npm", ["view", `${p.name}@${version}`, "version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const stderr = String(err.stderr ?? "");
      if (/\bE404\b/.test(stderr)) {
        continue;
      }
      fail(`npm view ${p.name}@${version} failed, so the publish plan is unknown:\n${stderr}`);
    }
    if (out.trim() === version) {
      held.add(p.name);
    }
  }
  return held;
}

/** The `npm publish` arguments: provenance only when NPM_PROVENANCE is "true" (a public repository). */
function publishArgs(env = process.env) {
  const args = ["publish", "--access", "public"];
  if (env.NPM_PROVENANCE === "true") {
    args.push("--provenance");
  }
  return args;
}

/**
 * What `stage-native` and `stamp` leave behind, checked before any npm call: npm publishes a
 * package whose `files` entry is missing, and a published version can never be replaced.
 */
function unstaged(root) {
  const manifest = mainManifest(root);
  const problems = [];
  for (const target of NATIVE_TARGETS) {
    const addon = join(platformDir(root, target), `brainfs.${target}.node`);
    if (!existsSync(addon) || statSync(addon).size === 0) {
      problems.push(`no staged addon for ${target} (run stage-native)`);
    }
  }
  const optional = manifest.optionalDependencies ?? {};
  for (const target of NATIVE_TARGETS) {
    const name = readJson(join(platformDir(root, target), "package.json")).name;
    if (optional[name] !== manifest.version) {
      problems.push(`${MAIN_PACKAGE} does not list ${name}@${manifest.version} (run stamp)`);
    }
  }
  for (const file of ["dist/index.js", ...SHIPPED_FROM_ROOT]) {
    if (!existsSync(join(root, MAIN_DIR, file))) {
      problems.push(`${MAIN_PACKAGE} lacks ${file}`);
    }
  }
  return problems;
}

function publish(root) {
  const problems = unstaged(root);
  if (problems.length > 0) {
    fail(`not ready to publish, nothing was published: ${problems.join("; ")}`);
  }
  const plan = publishPlan(root, heldOnNpm(root));
  if (plan.length === 0) {
    process.stdout.write("npm already holds every package at this version\n");
    return;
  }
  for (const p of plan) {
    process.stdout.write(`publishing ${p.name}\n`);
    execFileSync("npm", publishArgs(), {
      cwd: join(root, p.dir),
      stdio: "inherit",
    });
  }
}

function cliAssets(inDir, outDir) {
  const sources = Object.entries(CLI_ASSETS).map(([target, asset]) => ({
    target,
    asset,
    from: join(inDir, `cli-${target}`, "brainfs"),
  }));
  const missing = sources.filter((s) => !existsSync(s.from)).map((s) => s.target);
  if (missing.length > 0) {
    fail(`no CLI binary for ${missing.join(", ")} in ${inDir}`);
  }
  mkdirSync(outDir, { recursive: true });
  const sums = [];
  for (const s of sources) {
    const bytes = readFileSync(s.from);
    writeFileSync(join(outDir, s.asset), bytes, { mode: 0o755 });
    sums.push(`${createHash("sha256").update(bytes).digest("hex")}  ${s.asset}`);
  }
  writeFileSync(join(outDir, "SHA256SUMS"), `${sums.join("\n")}\n`);
  process.stdout.write(`wrote ${sources.length} CLI assets and SHA256SUMS to ${outDir}\n`);
}

function main(argv) {
  const args = [...argv];
  let root = process.cwd();
  const rootAt = args.indexOf("--root");
  if (rootAt >= 0) {
    root = args[rootAt + 1];
    args.splice(rootAt, 2);
  }
  const [command, ...rest] = args;
  switch (command) {
    case "check-tag":
      if (!rest[0]) fail("usage: check-tag <tag>");
      return checkTag(root, rest[0]);
    case "stage-native":
      if (!rest[0]) fail("usage: stage-native <dir>");
      return stageNative(root, rest[0]);
    case "stamp":
      return stamp(root);
    case "plan": {
      const heldAt = rest.indexOf("--held");
      const held =
        heldAt >= 0
          ? new Set((rest[heldAt + 1] ?? "").split(",").filter(Boolean))
          : heldOnNpm(root);
      for (const p of publishPlan(root, held)) {
        process.stdout.write(`${p.name}\n`);
      }
      return;
    }
    case "targets":
      process.stdout.write(
        `${JSON.stringify({ native: NATIVE_TARGETS, cli: CLI_ASSETS, shipped: SHIPPED_FROM_ROOT })}\n`,
      );
      return;
    case "publish":
      return publish(root);
    case "cli-assets":
      if (!rest[0] || !rest[1]) fail("usage: cli-assets <in-dir> <out-dir>");
      return cliAssets(rest[0], rest[1]);
    default:
      fail(`unknown command ${command ?? "(none)"}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}

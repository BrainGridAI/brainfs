#!/usr/bin/env node
// Packs @braingrid/brainfs and one platform package, installs both tarballs into an empty npm
// project, and proves the install: the SDK loads the addon from the platform package, an
// in-memory workspace writes, commits and reads a file back, and the main package holds no
// `.node` file.
//
//   node scripts/npm-smoke.mjs --target <target> --addon <path to the built addon> [--work <dir>]
//
// Needs `packages/brainfs/dist` (node scripts/rust-gate.mjs dist). Prints one JSON line on
// success and exits 1 with the reason on failure. It never writes inside packages/.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function arg(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

function fail(message) {
  process.stderr.write(`npm-smoke: ${message}\n`);
  process.exit(1);
}

function run(cmd, args, cwd) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, npm_config_audit: "false", npm_config_fund: "false" },
  });
}

function nodeFiles(dir) {
  const found = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      found.push(...nodeFiles(path));
    } else if (entry.endsWith(".node")) {
      found.push(path);
    }
  }
  return found;
}

const target = arg("--target");
const addon = arg("--addon");
if (!target || !addon) {
  fail("usage: npm-smoke.mjs --target <target> --addon <path> [--work <dir>]");
}
if (!existsSync(addon)) {
  fail(`no addon at ${addon}`);
}
if (!existsSync(join(ROOT, "packages/brainfs/dist/index.js"))) {
  fail("packages/brainfs/dist is missing: run node scripts/rust-gate.mjs dist first");
}

const work = resolve(arg("--work") ?? join(ROOT, ".context", `npm-smoke-${target}`));
rmSync(work, { recursive: true, force: true });

// 1. A copy of the repository's package sources, so stamping never touches the checkout.
const stage = join(work, "stage");
const stageMain = join(stage, "packages/brainfs");
mkdirSync(stageMain, { recursive: true });
copyFileSync(join(ROOT, "packages/brainfs/package.json"), join(stageMain, "package.json"));
cpSync(join(ROOT, "packages/brainfs/dist"), join(stageMain, "dist"), { recursive: true });
cpSync(join(ROOT, "packages/brainfs/npm"), join(stageMain, "npm"), {
  recursive: true,
  filter: (src) => !src.endsWith(".node"),
});
// The files stamp copies into the main package come from the release script's own list.
const releaseScript = join(ROOT, "scripts/npm-release.mjs");
const { shipped: shippedFromRoot } = JSON.parse(
  run(process.execPath, [releaseScript, "--root", ROOT, "targets"], ROOT),
);
for (const file of shippedFromRoot) {
  if (!existsSync(join(ROOT, file))) {
    fail(`${file} is missing at the repository root ${ROOT}`);
  }
  mkdirSync(dirname(join(stage, file)), { recursive: true });
  copyFileSync(join(ROOT, file), join(stage, file));
}
const platformDir = join(stageMain, "npm", target);
if (!existsSync(join(platformDir, "package.json"))) {
  fail(`no platform package for ${target}`);
}
copyFileSync(addon, join(platformDir, `brainfs.${target}.node`));
run(process.execPath, [releaseScript, "--root", stage, "stamp"], ROOT);

// 2. Both tarballs.
const tarballs = join(work, "tarballs");
mkdirSync(tarballs, { recursive: true });
const packOne = (dir) => {
  const out = JSON.parse(run("npm", ["pack", "--json", "--pack-destination", tarballs], dir));
  return { file: join(tarballs, out[0].filename), files: out[0].files.map((f) => f.path) };
};
const platformPack = packOne(platformDir);
const mainPack = packOne(stageMain);
const mainNodeFiles = mainPack.files.filter((f) => f.endsWith(".node"));
if (mainNodeFiles.length > 0) {
  fail(`the main tarball ships ${mainNodeFiles.join(", ")}`);
}

// 3. An empty project installs both tarballs.
const project = join(work, "project");
mkdirSync(project, { recursive: true });
run("npm", ["init", "-y"], project);
run("npm", ["install", "--no-save", platformPack.file, mainPack.file], project);

// 4. Load the SDK the way an app does, and use it.
const check = `
import { createRequire } from "node:module";
import { BrainFs, loadNativeModule } from "@braingrid/brainfs";
const target = ${JSON.stringify(target)};
const pkg = "@braingrid/brainfs-" + target;
const fromMain = createRequire(createRequire(import.meta.url).resolve("@braingrid/brainfs"));
const addonPath = fromMain.resolve(pkg);
if (loadNativeModule() !== fromMain(pkg)) throw new Error("the SDK did not load " + pkg);
const fs = await BrainFs.open({ workspaceId: "kernos" });
const turn = fs.beginTurn({ sessionId: "smoke", turnId: "smoke-1" });
await turn.writeFile("hello.txt", "hi");
await turn.commit("npm smoke");
const text = (await fs.readFile("hello.txt")).toString("utf8");
if (text !== "hi") throw new Error("read back " + JSON.stringify(text));
console.log(JSON.stringify({ addonPath, text }));
`;
const out = run(process.execPath, ["--input-type=module", "-e", check], project).trim();
const result = JSON.parse(out.split("\n").pop());
const expected = join("node_modules", "@braingrid", `brainfs-${target}`, `brainfs.${target}.node`);
if (!result.addonPath.endsWith(expected)) {
  fail(`the addon loaded from ${result.addonPath}, not ${expected}`);
}

const installedMain = join(project, "node_modules/@braingrid/brainfs");
const strayNodeFiles = nodeFiles(installedMain);
if (strayNodeFiles.length > 0) {
  fail(`the installed main package holds ${strayNodeFiles.join(", ")}`);
}
const shipped = shippedFromRoot.filter((f) => existsSync(join(installedMain, f)));
const notShipped = shippedFromRoot.filter((f) => !shipped.includes(f));
if (notShipped.length > 0) {
  fail(`the installed main package lacks ${notShipped.join(", ")}`);
}

process.stdout.write(
  `${JSON.stringify({
    target,
    addonPath: result.addonPath,
    readBack: result.text,
    mainTarballFiles: mainPack.files.length,
    mainShips: shipped,
    platformTarballFiles: platformPack.files,
  })}\n`,
);

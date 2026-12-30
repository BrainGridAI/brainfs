#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync } from "node:fs";
import { arch, platform } from "node:os";
import { dirname } from "node:path";
import { exactSkipArgs, listedTests } from "./rust-owned-tests.mjs";

const mode = process.argv[2] ?? "check";
if (!existsSync("Cargo.toml")) {
  process.exit(0);
}

const env = {
  ...process.env,
  PATH: `${process.env.HOME ?? ""}/.cargo/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
};

function runCargo(args) {
  execFileSync("cargo", args, { stdio: "inherit", env });
}

function buildNativeAddon() {
  if (!existsSync("packages/brainfs/Cargo.toml")) {
    return;
  }
  runCargo(["build", "--package", "brainfs-napi", "--locked"]);
  const os = platform();
  const libName =
    os === "darwin"
      ? "libbrainfs_napi.dylib"
      : os === "win32"
        ? "brainfs_napi.dll"
        : "libbrainfs_napi.so";
  const built = `target/debug/${libName}`;
  if (existsSync(built)) {
    copyFileSync(built, "packages/brainfs/brainfs.node");
  }
  buildDist();
  if (existsSync("crates/brainfs-cli/Cargo.toml")) {
    runCargo(["build", "--package", "brainfs-cli", "--locked"]);
  }
}

/** Compiles the TypeScript SDK into packages/brainfs/dist, with no Rust build. */
function buildDist() {
  execFileSync(
    "./node_modules/.bin/tsc",
    [
      "--rootDir",
      "packages/brainfs/src",
      "--outDir",
      "packages/brainfs/dist",
      "--declaration",
      "--target",
      "ES2023",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--strict",
      "--skipLibCheck",
      "--verbatimModuleSyntax",
      "packages/brainfs/src/index.ts",
      ...(existsSync("packages/brainfs/src/ai/index.ts")
        ? ["packages/brainfs/src/ai/index.ts"]
        : []),
      ...(existsSync("packages/brainfs/src/gateway/index.ts")
        ? ["packages/brainfs/src/gateway/index.ts"]
        : []),
      ...(existsSync("packages/brainfs/src/testing/index.ts")
        ? ["packages/brainfs/src/testing/index.ts"]
        : []),
    ],
    { stdio: "inherit", env },
  );
}

/**
 * Builds the CLI binaries that the integration and e2e tests read from `target/`: the release CLI
 * of this host, the static x86_64 Linux CLI (the cloud sandboxes) and the static Linux CLI of this
 * host's architecture (the FUSE3 container). A new checkout has none of them, and the live
 * benchmark otherwise falls back to the release CLI of the main checkout, which can be older.
 */
function buildTestBinaries() {
  const linuxArch = arch() === "arm64" ? "aarch64" : "x86_64";
  runCargo(["build", "--release", "--locked", "-p", "brainfs-cli"]);
  // BFS-51 R5: the Rust side of the SQL twin test (tests/integration/sql-twins.test.ts).
  runCargo(["build", "--locked", "-p", "brainfs-core", "--example", "twin_oracle"]);
  runCargo([
    "zigbuild",
    "--release",
    "--locked",
    "--target",
    "x86_64-unknown-linux-musl",
    "-p",
    "brainfs-cli",
  ]);
  runCargo([
    "zigbuild",
    "--locked",
    "--target",
    `${linuxArch}-unknown-linux-musl`,
    "-p",
    "brainfs-cli",
  ]);
}

/**
 * The names of the tests of one `cargo test` run (its `-- --list` output). The run then skips the
 * tests that a vitest file owns (scripts/rust-owned-tests.mjs) by their whole name, so a test whose
 * name holds an owned name still runs.
 */
function cargoTestNames(args) {
  const out = execFileSync("cargo", [...args, "--", "--list"], {
    env,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  });
  return listedTests(out);
}

/**
 * The Rust tests of the Mac run (the int:rust unit). Only brainfs-mount and brainfs-cli compile
 * code that differs between macOS and Linux (the NFSv3 mount, errno and xattr values), so only
 * they run again on the Mac; the tests of the other crates run once, in the Linux unit run.
 * `--tests` takes every test target (lib, bins and tests/*.rs), so a new target runs too.
 */
const MAC_RUNS = [
  ["-p", "brainfs-mount", "--tests"],
  ["-p", "brainfs-cli", "--tests"],
];

/**
 * Compiles the test binaries of the Mac run and returns them. The run then starts each binary
 * itself, not through `cargo test`, so that it holds no cargo lock while its tests run: the
 * integration units build with cargo at the same time (sql-twins builds twin_oracle).
 */
function buildMacTests() {
  const binaries = [];
  for (const target of MAC_RUNS) {
    const out = execFileSync(
      "cargo",
      ["test", "--locked", "--no-run", "--message-format=json", ...target],
      { env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] },
    );
    for (const line of out.split("\n")) {
      if (!line.startsWith("{")) continue;
      const msg = JSON.parse(line);
      if (msg.reason === "compiler-artifact" && msg.profile?.test && msg.executable) {
        binaries.push({ executable: msg.executable, cwd: dirname(msg.manifest_path) });
      }
    }
  }
  return binaries;
}

/** Runs each test binary of the Mac run; every binary runs, and the run fails if one fails. */
function runMacTests() {
  let failed = 0;
  for (const bin of buildMacTests()) {
    // The line cargo prints before a binary, so scripts/check-units.mjs names its suite.
    process.stdout.write(`     Running ${bin.executable}\n`);
    const list = spawnSync(bin.executable, ["--list"], {
      cwd: bin.cwd,
      env,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    const skips = exactSkipArgs(listedTests(list.stdout ?? ""));
    const r = spawnSync(bin.executable, skips, { cwd: bin.cwd, env, stdio: "inherit" });
    if (r.status !== 0) failed++;
  }
  if (failed > 0) {
    process.stderr.write(`rust-gate mac: ${failed} test binaries failed\n`);
    process.exit(1);
  }
}

if (mode === "build") {
  buildNativeAddon();
} else if (mode === "test-binaries") {
  buildTestBinaries();
} else if (mode === "dist") {
  buildDist();
} else if (mode === "check") {
  runCargo(["fmt", "--all", "--", "--check"]);
  runCargo(["clippy", "--workspace", "--all-targets", "--locked", "--", "-D", "warnings"]);
} else if (mode === "unit") {
  buildNativeAddon();
  // Every default target of the workspace (lib, bins, tests/*.rs and the doc tests), as `cargo
  // test --workspace` in `pnpm test:all` ran them, but the tests a vitest file owns.
  const test = ["test", "--workspace", "--locked"];
  runCargo([...test, "--", ...exactSkipArgs(cargoTestNames(test))]);
} else if (mode === "mac-build") {
  buildMacTests();
} else if (mode === "mac") {
  runMacTests();
} else if (mode === "integration") {
  if (process.env.RUN_INTEGRATION === "1") {
    buildNativeAddon();
    runCargo(["test", "--workspace", "--tests", "--locked"]);
  }
} else {
  buildNativeAddon();
  runCargo(["test", "--workspace", "--locked"]);
}

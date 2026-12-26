#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync } from "node:fs";
import { arch, platform } from "node:os";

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
  runCargo(["test", "--workspace", "--lib", "--locked"]);
} else if (mode === "integration") {
  if (process.env.RUN_INTEGRATION === "1") {
    buildNativeAddon();
    runCargo(["test", "--workspace", "--tests", "--locked"]);
  }
} else {
  buildNativeAddon();
  runCargo(["test", "--workspace", "--locked"]);
}

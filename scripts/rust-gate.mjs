#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync } from "node:fs";
import { platform } from "node:os";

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
  if (existsSync("crates/brainfs-cli/Cargo.toml")) {
    runCargo(["build", "--package", "brainfs-cli", "--locked"]);
  }
}

if (mode === "build") {
  buildNativeAddon();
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

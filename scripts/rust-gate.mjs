#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

const mode = process.argv[2] ?? "check";
if (!existsSync("Cargo.toml")) {
  process.exit(0);
}

const env = {
  ...process.env,
  PATH: `${process.env.HOME ?? ""}/.cargo/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
};

function runCargo(args) {
  execFileSync("cargo", args, { stdio: "inherit", env });
}

if (mode === "check") {
  runCargo(["fmt", "--all", "--", "--check"]);
  runCargo(["clippy", "--workspace", "--all-targets", "--locked", "--", "-D", "warnings"]);
} else if (mode === "unit") {
  runCargo(["test", "--workspace", "--lib", "--locked"]);
} else if (mode === "integration") {
  if (process.env.RUN_INTEGRATION === "1") {
    runCargo(["test", "--workspace", "--tests", "--locked"]);
  }
} else {
  runCargo(["test", "--workspace", "--locked"]);
}

#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const gaps = [];
const envPath = {
  ...process.env,
  PATH: `${process.env.HOME ?? ""}/.cargo/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
};

if (existsSync("Cargo.toml")) {
  for (const bin of ["rustc", "cargo"]) {
    try {
      execFileSync(bin, ["--version"], { stdio: "ignore", env: envPath });
    } catch {
      gaps.push(
        `missing ${bin} on PATH (install via rustup: brew install rustup && rustup-init -y)`,
      );
    }
  }
}

if (existsSync("tests/integration")) {
  const testEnv = existsSync(".env.test.local") ? readFileSync(".env.test.local", "utf8") : "";
  if (!/^TEST_DATABASE_URL=.+/m.test(testEnv) && !process.env.TEST_DATABASE_URL) {
    gaps.push(".env.test.local lacks TEST_DATABASE_URL (run: sh .kit/kit.sh setup)");
  }
}

if (gaps.length > 0) {
  process.stderr.write(`release preflight: ${gaps.length} gap(s)\n- ${gaps.join("\n- ")}\n`);
  process.exit(1);
}
process.stdout.write("release preflight: no gaps\n");

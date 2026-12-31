#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const gaps = [];
const envPath = {
  ...process.env,
  PATH: `${process.env.HOME ?? ""}/.cargo/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ""}`,
};

if (existsSync("Cargo.toml")) {
  for (const bin of ["rustc", "cargo"]) {
    try {
      execFileSync(bin, ["--version"], { stdio: "ignore", env: envPath });
    } catch {
      gaps.push(
        `missing ${bin} on PATH (install via rustup: brew install rustup && rustup install stable)`,
      );
    }
  }
}

if (existsSync("tests/integration")) {
  // The same names and sources as tests/integration/helpers/global-setup-postgres.ts: an empty
  // value counts as unset.
  const testEnv = existsSync(".env.test.local") ? readFileSync(".env.test.local", "utf8") : "";
  const fileValues = {};
  for (const line of testEnv.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) fileValues[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  const names = ["BRAINFS_TEST_PG_URL", "TEST_DATABASE_URL"];
  const hasExplicitDb = names.some(
    (name) => Boolean(process.env[name]?.trim()) || Boolean(fileValues[name]?.trim()),
  );
  if (!hasExplicitDb) {
    try {
      execFileSync("docker", ["info"], { stdio: "ignore", env: envPath });
    } catch {
      gaps.push(
        "no BRAINFS_TEST_PG_URL set and Docker daemon is not reachable for the brainfs-test-pg container (pgvector/pgvector:pg17)",
      );
    }
  }
}

if (gaps.length > 0) {
  process.stderr.write(`release preflight: ${gaps.length} gap(s)\n- ${gaps.join("\n- ")}\n`);
  process.exit(1);
}
process.stdout.write("release preflight: no gaps\n");

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

// The save scheduler scenarios of BFS-17 run on a paused Tokio clock against the scheduler
// state, so they are Rust tests in crates/brainfs-mount/src/sync_watch.rs (`tests`). This file
// runs them once and reports each case under its scenario id.

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const HOME = process.env.HOME ?? "";
const PATH = `${HOME}/.cargo/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`;

let cargoOutput = "";

beforeAll(() => {
  try {
    cargoOutput = execFileSync(
      "cargo",
      ["test", "-p", "brainfs-mount", "--lib", "--locked", "sync_watch::tests::bfs_17_"],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, PATH },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
      },
    );
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    cargoOutput = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
  }
}, 900_000);

function expectRustCase(fn: string) {
  const line = new RegExp(`^test sync_watch::tests::${fn} \\.\\.\\. (ok|FAILED)$`, "m").exec(
    cargoOutput,
  );
  expect(line?.[1], `cargo test case ${fn}\n${cargoOutput.slice(-4000)}`).toBe("ok");
}

describe("BFS-17 save scheduler scenarios", () => {
  it("BFS-17 AC6: a chatty writer cannot starve the saves", () => {
    expectRustCase("bfs_17_ac6_a_chatty_writer_cannot_starve_the_saves");
  });

  it("BFS-17 AC12: the retry delays grow and then stay at 30 seconds", () => {
    expectRustCase("bfs_17_ac12_the_retry_delays_grow_and_then_stay_at_30_seconds");
    expectRustCase("bfs_17_ac12_a_failure_shows_until_the_next_successful_save");
  });

  it("BFS-17 AC21: a save that meets a busy tree retries without backoff", () => {
    expectRustCase("bfs_17_ac21_a_save_that_meets_a_busy_tree_retries_without_backoff");
    expectRustCase("bfs_17_a_busy_retry_waits_at_least_50_ms");
  });
});

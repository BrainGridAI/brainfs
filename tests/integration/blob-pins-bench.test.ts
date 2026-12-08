import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// BFS-15 R12 / AC20: the check run runs the A/B commit benchmark (`pnpm bench:ab`) against
// origin/dev. The bench seeds 10,000 pins in 10 scopes into each run of this tree, alternates
// baseline and tree rounds to cancel drift, and prints the W1 (100-file commit) verdict.

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const W1_LINE =
  /W1 commit median: ([\d.]+) ms baseline -> ([\d.]+) ms \(([\d.]+)% of baseline, limit 105%\): (PASS|FAIL)/;

describe("BFS-15 R12: commits stay as fast with pins", () => {
  it("BFS-15 AC20: A 100-file commit stays within 5% of the baseline", {
    timeout: 45 * 60_000,
  }, () => {
    const outDir = resolve(REPO_ROOT, ".context", "bench");
    mkdirSync(outDir, { recursive: true });
    const jsonOut = resolve(outDir, `ac20-${process.pid}.json`);
    const run = spawnSync(
      process.execPath,
      ["scripts/bench-postgres.mjs", "--ab", "--ab-rounds", "2", "--json-out", jsonOut],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        env: {
          ...process.env,
          PATH: `/usr/local/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
        },
      },
    );
    const verdict = W1_LINE.exec(run.stdout ?? "");
    expect(
      verdict,
      `no W1 verdict line; stderr tail:\n${(run.stderr ?? "").slice(-4000)}`,
    ).not.toBeNull();
    const [, baseMs, treeMs, percent, result] = verdict as RegExpExecArray;
    const combined = JSON.parse(readFileSync(jsonOut, "utf8")) as {
      mode: string;
      optimizedPinsSeeded: number[];
    };

    expect(combined.mode).toBe("ab");
    expect(combined.optimizedPinsSeeded).toEqual([10_000, 10_000]);
    expect(Number(treeMs) / Number(baseMs)).toBeLessThanOrEqual(1.05);
    expect(Number(percent)).toBeLessThanOrEqual(105);
    expect(result).toBe("PASS");
    expect(run.status).toBe(0);
  });
});

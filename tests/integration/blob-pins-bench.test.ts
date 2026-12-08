import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runWithDeadline, w1Ratio } from "../support/bench-ab.js";

// BFS-15 R12 / AC20: the check run runs the A/B commit benchmark (`pnpm bench:ab`) against
// origin/dev. The bench seeds 10,000 pins in 10 scopes into each run of this tree, alternates
// baseline and tree rounds to cancel drift, and prints the W1 (100-file commit) verdict.

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const W1_VERDICT = /W1 commit median: .* \(([\d.]+)% of baseline, limit 105%\): (PASS|FAIL)/;
const BENCH_DEADLINE_MS = 40 * 60_000;

describe("BFS-15 R12: commits stay as fast with pins", () => {
  it("BFS-15 AC20: A 100-file commit stays within 5% of the baseline", {
    timeout: BENCH_DEADLINE_MS + 60_000,
  }, async () => {
    const outDir = resolve(REPO_ROOT, ".context", "bench");
    mkdirSync(outDir, { recursive: true });
    const jsonOut = resolve(outDir, `ac20-${process.pid}.json`);
    const run = await runWithDeadline(
      process.execPath,
      ["scripts/bench-postgres.mjs", "--ab", "--ab-rounds", "2", "--json-out", jsonOut],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PATH: `/usr/local/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
        },
        deadlineMs: BENCH_DEADLINE_MS,
      },
    );
    const why = `bench status ${run.status}, timed out ${run.timedOut}; stderr tail:\n${run.stderr.slice(-4000)}`;
    expect(run.timedOut, why).toBe(false);
    const verdict = W1_VERDICT.exec(run.stdout);
    expect(verdict, why).not.toBeNull();
    const combined = JSON.parse(readFileSync(jsonOut, "utf8")) as {
      mode: string;
      optimizedPinsSeeded: number[];
      baseline: { id: string; p50Ms: number }[];
      optimized: { id: string; p50Ms: number }[];
    };

    expect(combined.mode).toBe("ab");
    expect(combined.optimizedPinsSeeded).toEqual([10_000, 10_000]);
    expect(w1Ratio(combined)).toBeLessThanOrEqual(1.05);
    expect((verdict as RegExpExecArray)[2]).toBe("PASS");
    expect(run.status, why).toBe(0);
  });
});

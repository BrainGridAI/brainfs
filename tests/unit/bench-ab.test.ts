import { describe, expect, it } from "vitest";

// The harness loads inside each case, so this file also runs on a tree without it.
const harness = () => import("../support/bench-ab.js");

describe("BFS-15 AC20 bench harness", () => {
  it("stops a stalled bench and its child processes at the deadline", async () => {
    const { runWithDeadline } = await harness();
    const started = Date.now();
    // The shell starts a grandchild that would outlive a kill of the shell alone.
    const run = await runWithDeadline("/bin/sh", ["-c", "sleep 30 & wait"], {
      cwd: process.cwd(),
      env: process.env,
      deadlineMs: 300,
      graceMs: 300,
    });
    expect(run.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("returns the output and exit status of a bench that ends in time", async () => {
    const { runWithDeadline } = await harness();
    const run = await runWithDeadline(process.execPath, ["-e", "console.log('W1 ok')"], {
      cwd: process.cwd(),
      env: process.env,
      deadlineMs: 10_000,
    });
    expect(run).toMatchObject({ status: 0, timedOut: false });
    expect(run.stdout).toContain("W1 ok");
  });

  it("takes the W1 ratio from the unrounded medians", async () => {
    const { w1Ratio } = await harness();
    // Printed with 2 decimals these are 10.10 and 10.61 (105.05%); the real ratio is below 105%.
    const ratio = w1Ratio({
      baseline: [{ id: "W1", p50Ms: 10.104 }],
      optimized: [{ id: "W1", p50Ms: 10.609 }],
    });
    expect(ratio).toBeLessThanOrEqual(1.05);
    expect(ratio).toBeCloseTo(1.04998, 4);
  });
});

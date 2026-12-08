import { spawn } from "node:child_process";

export interface DeadlineRun {
  status: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

/**
 * Runs a command in its own process group without blocking the event loop. At the deadline the
 * whole group gets SIGTERM (so the bench can remove its worktree and container), then SIGKILL
 * after `graceMs`. The promise always settles.
 */
export function runWithDeadline(
  command: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; deadlineMs: number; graceMs?: number },
): Promise<DeadlineRun> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.setEncoding("utf8").on("data", (d: string) => {
      stderr += d;
    });
    const signalGroup = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        // the group is already gone
      }
    };
    const deadline = setTimeout(() => {
      timedOut = true;
      signalGroup("SIGTERM");
      killTimer = setTimeout(() => signalGroup("SIGKILL"), opts.graceMs ?? 15_000);
    }, opts.deadlineMs);
    child.on("error", (err) => {
      clearTimeout(deadline);
      if (killTimer) clearTimeout(killTimer);
      reject(err);
    });
    child.on("close", (status, signal) => {
      clearTimeout(deadline);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise({ status, signal, timedOut, stdout, stderr });
    });
  });
}

interface AbRow {
  id: string;
  p50Ms: number;
}

/** The W1 (100-file commit) median of the tree over the baseline median, from the A/B JSON. */
export function w1Ratio(combined: { baseline: AbRow[]; optimized: AbRow[] }): number {
  const base = combined.baseline.find((r) => r.id === "W1");
  const tree = combined.optimized.find((r) => r.id === "W1");
  if (!base || !tree) throw new Error("the A/B result has no W1 row");
  return tree.p50Ms / base.p50Ms;
}

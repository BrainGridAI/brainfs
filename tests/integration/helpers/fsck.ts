import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { REPO_ROOT } from "./global-setup-postgres.js";

// BFS-44: the tests run `brainfs fsck` through the CLI binary, so one copy of the invariant
// queries exists (crates/brainfs-core/src/fsck.rs).

export const CLI_BIN = join(REPO_ROOT, "target/debug/brainfs");

export interface FsckRun {
  status: number | null;
  stdout: string;
  stderr: string;
  /** The parsed `--json` report when the run printed one. */
  report: FsckReport | null;
}

export interface FsckReport {
  workspaceId: string;
  ok: boolean;
  checked: string[];
  broken: { id: string; rule: string; rows: Record<string, unknown>[] }[];
}

/** Runs `brainfs fsck`; `env` replaces the variables it names (undefined removes one). */
export function runFsck(args: string[], env: Record<string, string | undefined> = {}): FsckRun {
  if (!existsSync(CLI_BIN)) {
    throw new Error(`the CLI binary ${CLI_BIN} is missing: run node scripts/rust-gate.mjs build`);
  }
  const merged: NodeJS.ProcessEnv = { ...process.env };
  delete merged.BRAINFS_DATABASE_URL;
  delete merged.BRAINFS_WORKSPACE;
  delete merged.DATABASE_URL;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete merged[k];
    else merged[k] = v;
  }
  const res = spawnSync(CLI_BIN, ["fsck", ...args], {
    encoding: "utf8",
    env: merged,
    timeout: 120_000,
  });
  let report: FsckReport | null = null;
  if (args.includes("--json") && res.stdout.trim().startsWith("{")) {
    report = JSON.parse(res.stdout) as FsckReport;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, report };
}

/** Runs fsck on one workspace; returns the broken invariant lines, or throws when it cannot check. */
export function fsckWorkspace(databaseUrl: string, workspaceId: string): string[] {
  return brokenLines(
    workspaceId,
    runFsck(["--database-url", databaseUrl, "--workspace", workspaceId, "--json"]),
  );
}

/**
 * The broken invariant lines of one fsck run. The exit status and the report must agree: 0 with
 * no broken invariant, 1 with at least one (RR3 FND25). Anything else is an error of the check.
 */
export function brokenLines(workspaceId: string, run: FsckRun): string[] {
  if (run.status !== 0 && run.status !== 1) {
    throw new Error(`brainfs fsck of ${workspaceId} exited ${run.status}: ${run.stderr.trim()}`);
  }
  if (!run.report) throw new Error(`brainfs fsck of ${workspaceId} printed no report`);
  const broken = run.report.broken;
  if ((run.status === 1) !== broken.length > 0 || run.report.ok !== (broken.length === 0)) {
    throw new Error(
      `brainfs fsck of ${workspaceId} exited ${run.status} with ok ${run.report.ok} and ${broken.length} broken invariants`,
    );
  }
  return broken.map((b) => `${b.id} (${b.rule}): ${JSON.stringify(b.rows)}`);
}

/**
 * The end-of-file check of a heavy test (R10): fsck on every workspace of the database, and a
 * failure when a workspace the file keeps is gone or when any run is not clean.
 */
export async function fsckEveryWorkspace(
  databaseUrl: string,
  keeps: string[] = [],
): Promise<{ checked: string[]; failures: string[] }> {
  const client = new pg.Client({ connectionString: databaseUrl });
  client.on("error", () => {});
  await client.connect();
  let ids: string[];
  try {
    const { rows } = await client.query<{ workspace_id: string }>(
      "SELECT workspace_id FROM fs_workspaces ORDER BY workspace_id",
    );
    ids = rows.map((r) => r.workspace_id);
  } finally {
    await client.end();
  }
  const failures: string[] = [];
  for (const kept of keeps) {
    if (!ids.includes(kept)) failures.push(`workspace ${kept} is gone`);
  }
  for (const id of ids) {
    const run = runFsck(["--database-url", databaseUrl, "--workspace", id, "--json"]);
    if (run.status !== 0) {
      failures.push(`fsck ${id} exited ${run.status}: ${run.stdout.trim()} ${run.stderr.trim()}`);
    }
  }
  return { checked: ids, failures };
}

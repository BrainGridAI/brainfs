import { createRequire } from "node:module";
import { type BrainFs, BrainFsSdkError, loadNativeModule, unwrapNativeError } from "../index.js";
import {
  arbitraries,
  checkProperty,
  type FC,
  MAX_OPS,
  ModelMismatch,
  type Op,
  PRELUDE_LENGTH,
  QUOTA_BYTES,
  runAgainstModel,
  showOp,
} from "./model.js";

// BFS-51 R10, R11: the test kit of brainfs. `fast-check` is an optional peer dependency that
// only `runModel` loads, so the other exports work without it.

export {
  FAULT_POINTS,
  type FaultPlan,
  type FaultPoint,
  faultyDbAdapter,
  faultyObjectStore,
  InjectedFault,
} from "./faults.js";
export { checkHistory, type HistoryEvent, type HistoryReport, recordHistory } from "./history.js";

export interface RunModelOptions {
  /** Opens a new, empty workspace with this id. Each run and each shrink attempt gets its own. */
  open: (workspaceId: string) => Promise<BrainFs>;
  runs?: number;
  seed?: number;
  maxOps?: number;
  /** The `path` of a failure report, to replay that run. */
  path?: string;
  /** The prefix of the workspace ids. Default `brainfs-model`. */
  workspacePrefix?: string;
}

export interface ModelReport {
  ok: boolean;
  /** The runs that executed. */
  runs: number;
  seed: number;
  workspaceIds: string[];
  failure?: {
    ops: string[];
    expected: unknown;
    actual: unknown;
    version: string;
    replay: string;
  };
}

function packageVersion(): string {
  try {
    const req = createRequire(import.meta.url);
    return (req("../../package.json") as { version?: string }).version ?? "unknown";
  } catch {
    return "unknown";
  }
}

async function loadFastCheck(): Promise<FC> {
  try {
    const mod = (await import("fast-check")) as FC & { default?: FC };
    return mod.default && typeof mod.default.assert === "function" ? mod.default : mod;
  } catch {
    throw new BrainFsSdkError(
      "invalid_argument",
      "runModel needs fast-check. Run: pnpm add -D fast-check",
    );
  }
}

/**
 * Runs random turns against a store and against the model of the commit rules, and stops at the
 * first difference. The model's quota is the `maxBytes` of each opened workspace.
 */
export async function runModel(opts: RunModelOptions): Promise<ModelReport> {
  const fc = await loadFastCheck();
  const seed = opts.seed ?? 20261224;
  const maxOps = opts.maxOps ?? MAX_OPS;
  if (!Number.isInteger(maxOps) || maxOps <= PRELUDE_LENGTH) {
    throw new BrainFsSdkError(
      "invalid_argument",
      `runModel maxOps must be an integer above ${PRELUDE_LENGTH}, the operations every run starts with`,
    );
  }
  const prefix = opts.workspacePrefix ?? "brainfs-model";
  const workspaceIds: string[] = [];
  const details = await checkProperty(
    fc,
    async (ops: Op[]) => {
      const workspaceId = `${prefix}-${workspaceIds.length + 1}`;
      workspaceIds.push(workspaceId);
      const fs = await opts.open(workspaceId);
      const stat = await fs.stat();
      await runAgainstModel(fs, ops, { maxBytes: stat.maxBytes || QUOTA_BYTES });
    },
    {
      seed,
      numRuns: opts.runs ?? 100,
      ...(opts.path === undefined ? {} : { path: opts.path }),
    },
    arbitraries(fc, maxOps).opsArb,
  );
  const report: ModelReport = { ok: !details.failed, runs: details.numRuns, seed, workspaceIds };
  if (details.failed) {
    const failure = details.errorInstance;
    const mismatch = failure instanceof ModelMismatch ? failure : null;
    const ops = (details.counterexample?.[0] ?? []).slice(0, mismatch?.opsRun);
    report.failure = {
      ops: ops.map(showOp),
      expected: mismatch?.expected ?? String(failure),
      actual: mismatch?.actual ?? details.harnessErrors[0] ?? null,
      version: packageVersion(),
      // A path names steps of the arbitrary that maxOps sets: the replay keeps a custom maxOps.
      replay: `runModel({ open, seed: ${seed}, ${maxOps === MAX_OPS ? "" : `maxOps: ${maxOps}, `}path: ${JSON.stringify(details.counterexamplePath ?? "")} })`,
    };
  }
  return report;
}

export interface FsckReport {
  workspaceId: string;
  ok: boolean;
  checked: string[];
  broken: { id: string; rule: string; rows: unknown[] }[];
}

/**
 * Checks the byte count, the blobs and the history of one workspace, as `brainfs fsck --json`
 * does. It takes a database URL and a workspace id only: a gateway token cannot reach workspace
 * accounting.
 */
export async function fsck(opts: {
  databaseUrl: string;
  workspaceId: string;
}): Promise<FsckReport> {
  if (opts === null || typeof opts !== "object") {
    throw new BrainFsSdkError("invalid_argument", "fsck needs { databaseUrl, workspaceId }");
  }
  const keys = Object.keys(opts);
  const extra = keys.filter((k) => k !== "databaseUrl" && k !== "workspaceId");
  if (extra.length > 0) {
    throw new BrainFsSdkError(
      "invalid_argument",
      `fsck takes databaseUrl and workspaceId only, not ${extra.join(", ")}; a gateway token or an adapter cannot read workspace accounting`,
    );
  }
  const { databaseUrl, workspaceId } = opts;
  if (typeof databaseUrl !== "string" || !/^postgres(ql)?:\/\//.test(databaseUrl)) {
    throw new BrainFsSdkError(
      "invalid_argument",
      "fsck needs databaseUrl, a postgres:// or postgresql:// URL",
    );
  }
  if (typeof workspaceId !== "string" || workspaceId.trim() === "") {
    throw new BrainFsSdkError("invalid_argument", "fsck needs workspaceId");
  }
  const native = loadNativeModule() as unknown as {
    fsckWorkspace(url: string, workspaceId: string): Promise<string>;
  };
  try {
    return JSON.parse(await native.fsckWorkspace(databaseUrl, workspaceId)) as FsckReport;
  } catch (err) {
    unwrapNativeError(err);
  }
}

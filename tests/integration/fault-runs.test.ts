import {
  BrainFs,
  type BrainFsDbAdapter,
  type BrainFsObjectStore,
  type CommitTurnOutcome,
} from "@braingrid/brainfs";
import {
  FAULT_POINTS,
  type FaultPlan,
  type FaultPoint,
  faultyDbAdapter,
  faultyObjectStore,
  fsck,
} from "@braingrid/brainfs/testing";
import * as fc from "fast-check";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkProperty,
  describeFailure,
  type Op,
  runAgainstModel,
  sha256Hex,
} from "../../packages/brainfs/dist/testing/model.js";
import { FV_NEXT } from "../support/fv-next-counts.js";
import { PRUNE_SCENARIOS } from "../support/prune-scenarios.js";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-51 R1, R2: faults at the commit points of the dbAdapter store. Each generated run and each
// table row has its own workspace `kernos-fault-<n>`; the object store is one in-memory map.

const QUOTA = 1 << 20;
const LARGE = 300_000;
const SMALL = 1_024;
const COMMIT_POINTS: FaultPoint[] = [
  "commit:before",
  "commit:reply",
  "commit:socket",
  "object:put",
  "object:put-slow",
];

let testDb: TestDatabase;
let databaseUrl = "";
let pool: pg.Pool;
const objects = new Map<string, Buffer>();
/** The one plan every wrapper reads; a test arms it for one call at a time. */
const plan: Extract<FaultPlan, { at: FaultPoint | null }> = { at: null, injected: {} };
let workspaceNo = 7;
/** What the gcBlobs calls of the runs did, for the report line. */
const gcSeen = { calls: 0, deleted: 0, failed: 0 };

const memoryStore: BrainFsObjectStore = {
  put: (key, bytes) => void objects.set(key, Buffer.from(bytes)),
  get: (key) => objects.get(key) ?? null,
  delete: (key) => void objects.delete(key),
};

function poolAdapter(p: pg.Pool): BrainFsDbAdapter & { connect: () => Promise<pg.PoolClient> } {
  return {
    query: async (sql: string, params?: unknown[]) => {
      const res = params && params.length > 0 ? await p.query(sql, params) : await p.query(sql);
      const last = Array.isArray(res) ? res[res.length - 1] : res;
      return { rows: (last?.rows ?? []) as Record<string, unknown>[] };
    },
    connect: () => p.connect(),
  };
}

function arm(point: FaultPoint): void {
  plan.at = point;
  plan.times = 1;
}
function disarm(): void {
  plan.at = null;
  plan.times = undefined;
}

/** Ends the 60 s GC lease of every blob, as the database owner (R2). */
async function endGcLease(): Promise<void> {
  await pool.query(
    "UPDATE fs_blobs SET gc_locked_until = now() - interval '1 second' WHERE gc_locked_until IS NOT NULL",
  );
}

/** A handle on the faulty stores; its gcBlobs ends the GC lease first. */
async function openFaulty(workspaceId: string): Promise<BrainFs> {
  const fs = await BrainFs.open({
    workspaceId,
    dbAdapter: faultyDbAdapter(poolAdapter(pool), plan),
    objectStore: faultyObjectStore(memoryStore, plan),
    maxBytes: QUOTA,
  });
  return new Proxy(fs, {
    get(target, prop) {
      if (prop === "gcBlobs") {
        return async (...args: Parameters<BrainFs["gcBlobs"]>) => {
          await endGcLease();
          gcSeen.calls += 1;
          try {
            const out = await target.gcBlobs(...args);
            gcSeen.deleted += out.deletedBlobs.length;
            return out;
          } catch (err) {
            gcSeen.failed += 1;
            throw err;
          }
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * The final commits of one turn in the commit list of the workspace: the commits that
 * `app_commits_since` (the store's `commitsSince`) lists, less the turn's checkpoints. A commit
 * that the list omits is not applied, whatever `fs_commits` holds (RR1 FND28).
 */
async function turnCommits(workspaceId: string, turnId: string): Promise<number[]> {
  const listed = await pool.query<{ commit_id: string; turn_id: string }>(
    "SELECT DISTINCT commit_id, turn_id FROM app_commits_since($1, 0, 100000)",
    [workspaceId],
  );
  const checkpoints = await pool.query<{ commit_id: string }>(
    "SELECT commit_id FROM fs_commits WHERE workspace_id = $1 AND is_checkpoint",
    [workspaceId],
  );
  const skip = new Set(checkpoints.rows.map((r) => Number(r.commit_id)));
  return listed.rows
    .filter((r) => r.turn_id === turnId)
    .map((r) => Number(r.commit_id))
    .filter((id) => !skip.has(id))
    .sort((a, b) => a - b);
}

/** A fast-check path to replay, as a failing AC1 run prints it. */
const REPLAY_PATH = process.env.FV_REPLAY_PATH ?? "";
/**
 * RR2 FND85: the tag of the write bytes of the failing run, as the replay line prints it, so a
 * replay writes the same bytes and gets the same object digests.
 */
const REPLAY_TAG = process.env.FV_REPLAY_TAG ?? "";

/** The operations of a fault run: no prelude, small and large writes, faults on commit and gc. */
function faultOps(): fc.Arbitrary<Op[]> {
  const session = fc.constantFrom(0, 0, 1, 1, 2);
  const path = fc.constantFrom("a", "a", "c");
  const content = fc
    .tuple(fc.constantFrom("x", "y", "z"), fc.constantFrom(LARGE, SMALL))
    .map(([letter, size]) => letter.repeat(size));
  const op: fc.Arbitrary<Op> = fc.oneof(
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("read" as const), session, path }) },
    {
      weight: 5,
      arbitrary: fc.record({
        kind: fc.constant("write" as const),
        session,
        path,
        content,
        expect: fc.constant("none" as const),
      }),
    },
    { weight: 3, arbitrary: fc.record({ kind: fc.constant("delete" as const), session, path }) },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant("rename" as const),
        session,
        from: path,
        to: path,
        copy: fc.boolean(),
        expect: fc.constant("none" as const),
      }),
    },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant("checkpoint" as const), session }) },
    {
      weight: 5,
      arbitrary: fc.record({
        kind: fc.constant("commit" as const),
        session,
        fault: fc.constantFrom<string | undefined>(undefined, ...COMMIT_POINTS),
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant("gc" as const),
        session: fc.constant(0),
        fault: fc.constantFrom<string | undefined>(undefined, "object:delete", "object:delete"),
      }),
    },
  );
  // A large file written, deleted by its own session and collected: its commit puts a blob, so
  // an object fault meets a real put, and the blob it frees meets a real delete.
  const freeThenGc: fc.Arbitrary<Op[]> = fc
    .record({
      session,
      path,
      letter: fc.constantFrom("x", "y", "z"),
      put: fc.constantFrom<string | undefined>(...COMMIT_POINTS, undefined),
      fault: fc.constantFrom<string | undefined>("object:delete", undefined),
    })
    .map(({ session: s, path: p, letter, put, fault }): Op[] => [
      { kind: "write", session: s, path: p, content: letter.repeat(LARGE), expect: "none" },
      { kind: "commit", session: s, fault: put },
      { kind: "delete", session: s, path: p },
      { kind: "commit", session: s },
      { kind: "gc", session: 0, fault },
    ]);
  const unit = fc.oneof(
    { weight: 6, arbitrary: op.map((o) => [o]) },
    { weight: 1, arbitrary: freeThenGc },
  );
  return fc
    .array(unit, { minLength: 1, maxLength: FV_NEXT.faultMaxOps })
    .map((units) => units.flat().slice(0, FV_NEXT.faultMaxOps));
}

async function expectClean(workspaceId: string): Promise<void> {
  const report = await fsck({ databaseUrl, workspaceId });
  expect(report.broken, workspaceId).toEqual([]);
  expect(report.ok).toBe(true);
}

/** Commits once with `point` armed; on a failure, rebuilds the turn and commits it once more. */
async function commitWithFault(
  fs: BrainFs,
  ids: { sessionId: string; turnId: string },
  write: (turn: ReturnType<BrainFs["beginTurn"]>) => Promise<void>,
  point: FaultPoint,
): Promise<{ first: CommitTurnOutcome | null; replay: CommitTurnOutcome | null }> {
  const turn = fs.beginTurn(ids);
  await write(turn);
  arm(point);
  let first: CommitTurnOutcome | null = null;
  try {
    first = await turn.commit("fault case");
  } catch {
    first = null;
  } finally {
    disarm();
  }
  if (first) return { first, replay: null };
  // The exact replay: a failed commit leaves the turn open with its base and its writes.
  return { first, replay: await turn.commit("fault case") };
}

describe("BFS-51 faults at the commit points", { timeout: 1_800_000 }, () => {
  beforeAll(async () => {
    testDb = await startTestPostgresContainer();
    databaseUrl = testDb.url;
    pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
    await BrainFs.open({ workspaceId: "bootstrap-fault-runs", databaseUrl, migrate: true });
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(testDb);
  });

  const runIds: string[] = [];

  it(`BFS-51 AC1: ${FV_NEXT.faultRuns} generated fault runs agree with the model (seed ${FV_NEXT.seed})`, async () => {
    plan.injected = {};
    const stats = new Map<string, number>();
    const started = Date.now();
    const tagOf = new WeakMap<Op[], string>();
    const details = await checkProperty(
      fc,
      async (ops: Op[]) => {
        workspaceNo += 1;
        const workspaceId = `kernos-fault-${workspaceNo}`;
        runIds.push(workspaceId);
        const fs = await openFaulty(workspaceId);
        disarm();
        // Blobs are shared by every workspace of the host: content of its own, at the same size,
        // lets a blob this run frees be collected in this run.
        const tag = REPLAY_PATH && REPLAY_TAG ? REPLAY_TAG : `#${workspaceNo}`;
        tagOf.set(ops, tag);
        const own = ops.map((o) =>
          o.kind === "write"
            ? { ...o, content: o.content.slice(0, o.content.length - tag.length) + tag }
            : o,
        );
        await runAgainstModel(fs, own, {
          maxBytes: QUOTA,
          stats,
          arm: (fault) => arm(fault as FaultPoint),
          disarm,
          committed: async ({ turnId }) => (await turnCommits(workspaceId, turnId)).at(-1) ?? null,
          audit: async () => {
            const report = await fsck({ databaseUrl, workspaceId });
            return report.broken.map((b) => `${b.id} (${b.rule}): ${JSON.stringify(b.rows)}`);
          },
        });
      },
      {
        seed: FV_NEXT.seed,
        numRuns: FV_NEXT.faultRuns,
        endOnFailure: false,
        // RR1 FND27: FV_REPLAY_PATH replays one shrunk run of the seed.
        ...(REPLAY_PATH ? { path: REPLAY_PATH } : {}),
      },
      faultOps(),
    );
    const failedOps = details.counterexample?.[0];
    const failedTag = failedOps ? (tagOf.get(failedOps) ?? "") : "";
    const replay = `replay: FV_REPLAY_PATH=${JSON.stringify(details.counterexamplePath ?? "")} FV_REPLAY_TAG=${JSON.stringify(failedTag)} RUN_INTEGRATION=1 pnpm vitest run --project integration tests/integration/fault-runs.test.ts -t "BFS-51 AC1:"`;
    expect(details.failed, details.failed ? `${describeFailure(details)}\n${replay}` : "").toBe(
      false,
    );
    if (!REPLAY_PATH) expect(details.numRuns).toBe(FV_NEXT.faultRuns);
    const injected = { ...plan.injected };
    console.info(
      `[FV] fault runs: ${details.numRuns} runs, ${Date.now() - started} ms, injected ${JSON.stringify(injected)}, gc ${JSON.stringify(gcSeen)}, ${[...stats].map(([k, v]) => `${k}=${v}`).join(", ")}`,
    );
    for (const point of REPLAY_PATH ? [] : FAULT_POINTS) {
      expect(injected[point] ?? 0, `injected ${point}`).toBeGreaterThanOrEqual(3);
    }
  });

  PRUNE_SCENARIOS.forEach((sc, i) => {
    it(`BFS-51 AC1.${i + 1}: ${sc.label}: ${sc.expected} with and without the prune (Postgres)`, async () => {
      const open = (workspaceId: string) =>
        BrainFs.open({ workspaceId, dbAdapter: poolAdapter(pool), objectStore: memoryStore });
      expect(await sc.run(await open(`kernos-prune-${i}-a`), false)).toBe(sc.expected);
      expect(await sc.run(await open(`kernos-prune-${i}-b`), true)).toBe(sc.expected);
      await expectClean(`kernos-prune-${i}-b`);
    });
  });

  it("BFS-51 AC3: every object a file or a retained change names is in the store after the fault runs", async () => {
    expect(runIds.length).toBeGreaterThan(0);
    const res = await pool.query<{ sha256: string; byte_size: string; storage_key: string | null }>(
      `WITH named AS (
         SELECT sha256 FROM fs_files WHERE workspace_id = ANY($1)
         UNION SELECT sha256 FROM fs_commit_changes WHERE workspace_id = ANY($1) AND sha256 IS NOT NULL
         UNION SELECT previous_sha256 FROM fs_commit_changes
           WHERE workspace_id = ANY($1) AND previous_sha256 IS NOT NULL
       )
       SELECT n.sha256, b.byte_size, b.storage_key
         FROM named n LEFT JOIN fs_blobs b USING (sha256)
        WHERE b.sha256 IS NULL OR b.byte_size > 262144`,
      [runIds],
    );
    const missing = res.rows.filter((r) => r.storage_key === null || !objects.has(r.storage_key));
    expect(missing).toEqual([]);
    expect(res.rows.length, "the runs named at least one large blob").toBeGreaterThan(0);
    for (const workspaceId of runIds) await expectClean(workspaceId);
  });

  const cases: {
    no: number;
    label: string;
    point: FaultPoint;
    bytes: number;
    replay: "idempotent" | "new" | "either";
  }[] = [
    {
      no: 1,
      label: "lost reply after app_commit_fs_turn",
      point: "commit:reply",
      bytes: SMALL,
      replay: "idempotent",
    },
    {
      no: 2,
      label: "lost reply after app_commit_fs_turn",
      point: "commit:reply",
      bytes: LARGE,
      replay: "idempotent",
    },
    {
      no: 3,
      label: "failed send before app_commit_fs_turn",
      point: "commit:before",
      bytes: SMALL,
      replay: "new",
    },
    {
      no: 4,
      label: "killed connection during app_commit_fs_turn",
      point: "commit:socket",
      bytes: SMALL,
      replay: "either",
    },
    {
      no: 5,
      label: "failed object put of the blob",
      point: "object:put",
      bytes: LARGE,
      replay: "new",
    },
  ];
  for (const c of cases) {
    it(`BFS-51 AC2.${c.no}: ${c.label}, ${c.bytes} bytes, then the exact replay`, async () => {
      const workspaceId = `kernos-fault-${c.no}`;
      const fs = await openFaulty(workspaceId);
      const bytes = "a".repeat(c.bytes);
      const ids = { sessionId: "s1", turnId: `case-${c.no}` };
      const out = await commitWithFault(fs, ids, (t) => t.writeFile("a", bytes), c.point);
      expect(out.first, "the first call fails").toBeNull();
      expect(out.replay).not.toBeNull();
      if (c.replay === "idempotent") expect(out.replay?.idempotent).toBe(true);
      if (c.replay === "new") expect(out.replay?.idempotent).toBe(false);
      const commits = await turnCommits(workspaceId, ids.turnId);
      expect(commits).toEqual([out.replay?.commitId]);
      expect((await fs.readFile("a")).toString()).toBe(bytes);
      await expectClean(workspaceId);
    });
  }

  it("BFS-51 AC28: a slow object put delays the commit and does not fail it", async () => {
    const workspaceId = "kernos-fault-6";
    const fs = await openFaulty(workspaceId);
    const bytes = "s".repeat(LARGE);
    const started = Date.now();
    const out = await commitWithFault(
      fs,
      { sessionId: "s1", turnId: "case-6" },
      (t) => t.writeFile("a", bytes),
      "object:put-slow",
    );
    expect(out.first).not.toBeNull();
    expect(out.replay).toBeNull();
    expect(Date.now() - started).toBeGreaterThanOrEqual(2_000);
    expect((await fs.readFile("a")).toString()).toBe(bytes);
    await expectClean(workspaceId);
  });

  it("BFS-51 AC29: a lost reply and a lost replay reply still leave one commit", async () => {
    const workspaceId = "kernos-fault-7";
    const fs = await openFaulty(workspaceId);
    const content = "r".repeat(SMALL);
    const ops: Op[] = [
      { kind: "write", session: 0, path: "a", content, expect: "none" },
      { kind: "commit", session: 0, fault: "commit:reply" },
    ];
    plan.injected = {};
    await runAgainstModel(fs, ops, {
      maxBytes: QUOTA,
      // The first call and the replay both lose their reply: disarm leaves the fault armed.
      arm: () => {
        plan.at = "commit:reply";
        plan.times = 2;
      },
      disarm: () => undefined,
      committed: async ({ turnId }) => {
        disarm();
        return (await turnCommits(workspaceId, turnId)).at(-1) ?? null;
      },
    });
    expect(plan.injected?.["commit:reply"]).toBe(2);
    const commits = await pool.query(
      "SELECT commit_id FROM fs_commits WHERE workspace_id = $1 AND NOT is_checkpoint",
      [workspaceId],
    );
    expect(commits.rows).toHaveLength(1);
    expect((await fs.readFile("a")).toString()).toBe(content);
    await expectClean(workspaceId);
  });

  /** A blob of 300,000 bytes that the workspace wrote, then freed, past its retention. */
  async function freedBlob(workspaceId: string, letter: string) {
    const fs = await openFaulty(workspaceId);
    const bytes = letter.repeat(LARGE);
    const sha = sha256Hex(bytes);
    const t1 = fs.beginTurn({ sessionId: "s1", turnId: "write" });
    await t1.writeFile("a", bytes);
    await t1.commit("write");
    const t2 = fs.beginTurn({ sessionId: "s1", turnId: "delete" });
    await t2.deleteFile("a");
    await t2.commit("delete");
    return { fs, bytes, sha };
  }

  async function blobRow(sha: string): Promise<{ storage_key: string } | undefined> {
    const res = await pool.query<{ storage_key: string }>(
      "SELECT storage_key FROM fs_blobs WHERE sha256 = $1",
      [sha],
    );
    return res.rows[0];
  }

  const gcRows: {
    label: string;
    between: (fs: BrainFs, bytes: string, sha: string) => Promise<void>;
    after: (fs: BrainFs, bytes: string, sha: string, key: string) => Promise<void>;
  }[] = [
    {
      label: "nothing happens: the object and the blob row are gone",
      between: async () => undefined,
      after: async (_fs, _bytes, sha, key) => {
        expect(await blobRow(sha)).toBeUndefined();
        expect(objects.has(key)).toBe(false);
      },
    },
    {
      label: "a turn writes the same bytes again: the blob row stays and the file reads its bytes",
      between: async (fs, bytes) => {
        const t = fs.beginTurn({ sessionId: "s1", turnId: "again" });
        await t.writeFile("b", bytes);
        await t.commit("again");
      },
      after: async (fs, bytes, sha, key) => {
        expect(await blobRow(sha)).toBeDefined();
        expect(objects.has(key)).toBe(true);
        expect((await fs.readFile("b")).toString()).toBe(bytes);
      },
    },
    {
      label: "a scope pins the digest again: the blob row stays and readPinnedBlob reads its bytes",
      // A pin needs a digest the workspace can read: a file names it while the scope pins it,
      // and is deleted again, so only the pin names the digest at the second gcBlobs.
      between: async (fs, bytes, sha) => {
        const t = fs.beginTurn({ sessionId: "s1", turnId: "pin-write" });
        await t.writeFile("b", bytes);
        await t.commit("pin write");
        await fs.pinBlobs("kernos-scope", [sha]);
        const d = fs.beginTurn({ sessionId: "s1", turnId: "pin-delete" });
        await d.deleteFile("b");
        await d.commit("pin delete");
      },
      after: async (fs, bytes, sha, key) => {
        expect(await blobRow(sha)).toBeDefined();
        expect(objects.has(key)).toBe(true);
        expect((await fs.readPinnedBlob("kernos-scope", sha)).toString()).toBe(bytes);
      },
    },
  ];
  gcRows.forEach((row, i) => {
    it(`BFS-51 AC4.${i + 1}: a failed object delete in gcBlobs, then ${row.label}`, async () => {
      const workspaceId = `kernos-fault-gc-${i + 1}`;
      const { fs, bytes, sha } = await freedBlob(workspaceId, ["g", "h", "k"][i] ?? "g");
      const key = (await blobRow(sha))?.storage_key;
      expect(key).toBeDefined();
      if (!key) return;
      arm("object:delete");
      let failed: unknown;
      try {
        await fs.gcBlobs({ retainCommits: 0 });
      } catch (err) {
        failed = err;
      } finally {
        disarm();
      }
      expect(failed, "the first gcBlobs reports the failed delete").toBeInstanceOf(Error);
      expect(await blobRow(sha), "the blob row stays").toBeDefined();
      expect(objects.has(key)).toBe(true);
      await row.between(fs, bytes, sha);
      await fs.gcBlobs({ retainCommits: 0 });
      await row.after(fs, bytes, sha, key);
      await expectClean(workspaceId);
    });
  });
});

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BrainFs, type BrainFsTurn } from "@braingrid/brainfs";
import {
  checkHistory,
  faultyDbAdapter,
  fsck,
  type HistoryEvent,
  recordHistory,
  runModel,
} from "@braingrid/brainfs/testing";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  arbitraries,
  ModelMismatch,
  type Op,
  PRELUDE_LENGTH,
  prelude,
  QUOTA_BYTES,
  runAgainstModel,
  sha256Hex,
} from "../../packages/brainfs/dist/testing/model.js";
import { FV_NEXT } from "../support/fv-next-counts.js";

// BFS-51 R10, R11: the testing subpath on the in-memory store. The Postgres runs, fsck and the
// packed install are in tests/integration/testing-subpath.test.ts.

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const PKG_DIR = resolve(REPO_ROOT, "packages/brainfs");

const v1 = sha256Hex("one");
const v2 = sha256Hex("two");

/** One event; `at` is [seq, done]. */
function ev(
  kind: HistoryEvent["kind"],
  turn: string,
  at: [number, number],
  extra: Partial<HistoryEvent> = {},
): HistoryEvent {
  return { kind, session: turn === "" ? "" : "s", turn, seq: at[0], done: at[1], ...extra };
}

/** "a" written as v1 and acknowledged at [3, 4]. */
const firstVersion: HistoryEvent[] = [
  ev("write", "t1", [1, 2], { path: "a", sha256: v1 }),
  ev("commit", "t1", [3, 4], { outcome: "ok", commitId: 1 }),
];

const TABLE: {
  label: string;
  events: HistoryEvent[];
  ok: boolean;
  check: (r: ReturnType<typeof checkHistory>) => void;
}[] = [
  {
    label:
      'a read after the acknowledged write of "a" returns the old bytes: a lost write naming both events',
    events: [
      ...firstVersion,
      ev("write", "t2", [5, 6], { path: "a", sha256: v2 }),
      ev("commit", "t2", [7, 8], { outcome: "ok", commitId: 2 }),
      ev("read", "", [9, 10], { path: "a", sha256: v1 }),
    ],
    ok: false,
    check: (r) => {
      expect(r.lost).toHaveLength(1);
      expect(r.lost[0]?.write).toMatchObject({ kind: "write", turn: "t2", seq: 5, sha256: v2 });
      expect(r.lost[0]?.read).toMatchObject({ kind: "read", seq: 9, sha256: v1 });
    },
  },
  {
    label: 'a read that overlaps the acknowledgement of "a" returns the old bytes: ok',
    events: [
      ...firstVersion,
      ev("write", "t2", [5, 6], { path: "a", sha256: v2 }),
      ev("commit", "t2", [7, 10], { outcome: "ok", commitId: 2 }),
      ev("read", "", [8, 9], { path: "a", sha256: v1 }),
    ],
    ok: true,
    check: (r) => expect(r.lost).toEqual([]),
  },
  {
    label: 'a delete of "a" is acknowledged before the read, which finds no "a": ok',
    events: [
      ...firstVersion,
      ev("delete", "t2", [5, 6], { path: "a" }),
      ev("commit", "t2", [7, 8], { outcome: "ok", commitId: 2 }),
      ev("read", "", [9, 10], { path: "a", sha256: null }),
    ],
    ok: true,
    check: (r) => expect(r.lost).toEqual([]),
  },
  {
    label: 'a write of "a" is acknowledged and never read: ok, with "a" listed as unread',
    events: [...firstVersion],
    ok: true,
    check: (r) => {
      expect(r.unread).toHaveLength(1);
      expect(r.unread[0]).toMatchObject({ kind: "write", path: "a", sha256: v1 });
    },
  },
  {
    label: 'the commit of "a" failed and a read returns the old bytes: ok',
    events: [
      ...firstVersion,
      ev("write", "t2", [5, 6], { path: "a", sha256: v2 }),
      ev("commit", "t2", [7, 8], { outcome: "storage_error" }),
      ev("read", "", [9, 10], { path: "a", sha256: v1 }),
    ],
    ok: true,
    check: (r) => expect(r.lost).toEqual([]),
  },
];

describe("BFS-51 checkHistory", () => {
  TABLE.forEach((row, i) => {
    it(`BFS-51 AC20.${i + 1}: ${row.label}`, () => {
      const report = checkHistory(row.events);
      expect(report.ok).toBe(row.ok);
      row.check(report);
      // The report replays from the saved JSON: the same events give the same verdict.
      expect(report.replay).toContain("checkHistory(");
      const again = checkHistory(JSON.parse(JSON.stringify(row.events)) as HistoryEvent[]);
      expect(again.ok).toBe(report.ok);
    });
  });
});

// BFS-51 RR1: the checker keeps each acknowledged version and the recorder records what the
// SDK did (FND13 to FND19).
describe("BFS-51 AC20 regressions of the history check", () => {
  it("BFS-51 AC20 retry: a failed commit, then an idempotent retry, still acknowledges the write", () => {
    const r = checkHistory([
      ev("write", "t1", [1, 2], { path: "a", sha256: v1 }),
      ev("commit", "t1", [3, 4], { outcome: "storage_error" }),
      ev("commit", "t1", [5, 6], { outcome: "idempotent", commitId: 1 }),
      ev("read", "", [7, 8], { path: "a", sha256: null }),
    ]);
    expect(r.ok).toBe(false);
    expect(r.lost[0]?.write.sha256).toBe(v1);
  });

  it("BFS-51 AC20 checkpoint: a read after the turn's own checkpoint is checked", () => {
    const r = checkHistory([
      ev("write", "t1", [1, 2], { path: "a", sha256: v1 }),
      ev("checkpoint", "t1", [3, 4], { outcome: "ok", commitId: 1 }),
      ev("read", "t1", [5, 6], { path: "a", sha256: v2 }),
    ]);
    expect(r.ok).toBe(false);
    const seen = checkHistory([
      ev("write", "t1", [1, 2], { path: "a", sha256: v1 }),
      ev("checkpoint", "t1", [3, 4], { outcome: "ok", commitId: 1 }),
      ev("read", "t1", [5, 6], { path: "a", sha256: v1 }),
    ]);
    expect(seen.ok).toBe(true);
    expect(seen.unread).toEqual([]);
  });

  it("BFS-51 AC20 order: overlapping commits are ordered by commit id, not by reply", () => {
    const events = (read: string) => [
      ev("write", "t1", [1, 2], { path: "a", sha256: v1 }),
      ev("commit", "t1", [3, 10], { outcome: "ok", commitId: 1 }),
      ev("write", "t2", [4, 5], { path: "a", sha256: v2 }),
      ev("commit", "t2", [6, 7], { outcome: "ok", commitId: 2 }),
      ev("read", "", [11, 12], { path: "a", sha256: read }),
    ];
    expect(checkHistory(events(v2)).ok).toBe(true);
    expect(checkHistory(events(v1)).ok).toBe(false);
  });

  it("BFS-51 AC20 paths: a write of a and a read of /a are one path", () => {
    const r = checkHistory([...firstVersion, ev("read", "", [5, 6], { path: "/a", sha256: v2 })]);
    expect(r.ok).toBe(false);
  });

  it("BFS-51 AC20 recorder: a copy, a symlink and readFiles of one missing path", async () => {
    const { fs, history } = recordHistory(await BrainFs.open({ workspaceId: "kernos-rec" }));
    const t1 = fs.beginTurn({ sessionId: "s", turnId: "t1" });
    await t1.writeFile("a", "content");
    await t1.commit("a");
    const t2 = fs.beginTurn({ sessionId: "s", turnId: "t2" });
    await t2.renameFile("a", "b", { copySource: true });
    await t2.writeSymlink("link", "a");
    await t2.commit("copy and link");
    expect((await fs.readFile("a")).toString()).toBe("content");
    expect((await fs.readFile("link")).toString()).toBe("content");
    await expect(fs.readFiles(["missing"])).rejects.toMatchObject({ code: "not_found" });
    const events = history();
    expect(events.find((e) => e.kind === "rename")?.copy).toBe(true);
    expect(events.at(-1)).toMatchObject({ kind: "read", path: "missing", sha256: null });
    expect(events.at(-1)?.outcome).toBeUndefined();
    const r = checkHistory(events);
    expect(r.lost).toEqual([]);
  });
});

// BFS-51 RR2: the recorder records every write of the SDK, and the checker keeps the store's
// order and the turn overlay (FND70 to FND75).
describe("BFS-51 AC20 regressions of the history check, round 2", () => {
  it("BFS-51 AC20 handle write: a write through the handle is recorded with its commit", async () => {
    const { fs, history } = recordHistory(await BrainFs.open({ workspaceId: "kernos-rec2" }));
    const t1 = fs.beginTurn({ sessionId: "s", turnId: "one" });
    await t1.writeFile("a", "one");
    await t1.commit("one");
    await fs.writeFile("a", "two", { sessionId: "s", turnId: "two" });
    expect((await fs.readFile("a")).toString()).toBe("two");
    const events = history();
    expect(events.filter((e) => e.kind === "write")).toHaveLength(2);
    expect(events.filter((e) => e.kind === "commit" && e.outcome === "ok")).toHaveLength(2);
    expect(checkHistory(events).lost).toEqual([]);
  });

  it("BFS-51 AC20 symlinkTarget: a symlink made by writeFile is read through its link", async () => {
    const { fs, history } = recordHistory(await BrainFs.open({ workspaceId: "kernos-rec3" }));
    const t1 = fs.beginTurn({ sessionId: "s", turnId: "one" });
    await t1.writeFile("a", "one");
    await t1.commit("one");
    const t2 = fs.beginTurn({ sessionId: "s", turnId: "two" });
    await t2.writeFile("b", "a", { symlinkTarget: "a" });
    await t2.commit("link");
    expect((await fs.readFile("b")).toString()).toBe("one");
    const events = history();
    expect(events.find((e) => e.path === "b" && e.kind !== "read")?.kind).toBe("symlink");
    expect(checkHistory(events).lost).toEqual([]);
  });

  it("BFS-51 AC20 empty checkpoint: a checkpoint that saves nothing keeps the overlay", async () => {
    const { fs, history } = recordHistory(await BrainFs.open({ workspaceId: "kernos-rec4" }));
    const t1 = fs.beginTurn({ sessionId: "s", turnId: "one" });
    await t1.writeFile("a", "one");
    await t1.commit("one");
    const t2 = fs.beginTurn({ sessionId: "s", turnId: "two" });
    await t2.writeFile("a", "two");
    const saved = await t2.checkpoint();
    expect((await t2.readFile("a")).toString()).toBe("two");
    const events = history();
    if (saved === null) expect(events.find((e) => e.kind === "checkpoint")?.outcome).toBe("none");
    expect(checkHistory(events).lost).toEqual([]);
  });

  it("BFS-51 AC20 copy source: a read of a copy's source in its turn is still checked", () => {
    const r = checkHistory([
      ...firstVersion,
      ev("rename", "t2", [5, 6], { path: "a", to: "b", copy: true }),
      ev("read", "t2", [7, 8], { path: "a", sha256: null }),
    ]);
    expect(r.ok).toBe(false);
    expect(r.lost[0]?.write.sha256).toBe(v1);
  });

  it("BFS-51 AC20 older reply: a pending older commit does not excuse a read of its version", () => {
    const events = (read: string) => [
      ev("write", "t1", [1, 2], { path: "a", sha256: v1 }),
      ev("commit", "t1", [3, 10], { outcome: "ok", commitId: 1 }),
      ev("write", "t2", [4, 5], { path: "a", sha256: v2 }),
      ev("commit", "t2", [6, 7], { outcome: "ok", commitId: 2 }),
      ev("read", "", [8, 9], { path: "a", sha256: read }),
    ];
    expect(checkHistory(events(v1)).ok).toBe(false);
    expect(checkHistory(events(v2)).ok).toBe(true);
  });

  it("BFS-51 AC20 superseded: a write replaced in its own turn is not an unread version", async () => {
    const { fs, history } = recordHistory(await BrainFs.open({ workspaceId: "kernos-rec5" }));
    const t1 = fs.beginTurn({ sessionId: "s", turnId: "one" });
    await t1.writeFile("a", "one");
    await t1.writeFile("a", "two");
    await t1.commit("two");
    expect((await fs.readFile("a")).toString()).toBe("two");
    const r = checkHistory(history());
    expect(r.ok).toBe(true);
    expect(r.unread).toEqual([]);
  });

  it("BFS-51 AC20 writeFiles: each item of a batch write is one write event", async () => {
    const { fs, history } = recordHistory(await BrainFs.open({ workspaceId: "kernos-rec6" }));
    const t1 = fs.beginTurn({ sessionId: "s", turnId: "one" });
    await t1.writeFiles([
      { path: "a", content: "one" },
      { path: "b", content: "bee" },
    ]);
    await t1.commit("batch");
    await fs.readFiles(["a", "b"]);
    const r = checkHistory(history());
    expect(history().filter((e) => e.kind === "write")).toHaveLength(2);
    expect(r.ok).toBe(true);
    expect(r.unread).toEqual([]);
  });
});

describe("BFS-51 AC21 regressions of the model, round 2", () => {
  it("BFS-51 AC21 blind rename: the model refuses a stale blind rename as the stores do", async () => {
    const fs = await BrainFs.open({ workspaceId: "kernos-fnd69", maxBytes: QUOTA_BYTES });
    const ops: Op[] = [
      ...prelude(false),
      { kind: "write", session: 0, path: "a", content: "mine", expect: "none" },
      { kind: "rename", session: 0, from: "a", to: "e", copy: false, expect: "none" },
      { kind: "write", session: 1, path: "a", content: "other", expect: "none" },
      { kind: "commit", session: 1 },
      { kind: "commit", session: 0 },
    ];
    await expect(runAgainstModel(fs, ops, { maxBytes: QUOTA_BYTES })).resolves.toBeUndefined();
  });

  it("BFS-51 AC21 armed fault: an error that is not the armed fault fails the run", async () => {
    const real = await BrainFs.open({ workspaceId: "kernos-fnd77", maxBytes: QUOTA_BYTES });
    let committed = 0;
    const broken = new Proxy(real, {
      get(target, prop) {
        if (prop === "beginTurn") {
          return (...args: Parameters<BrainFs["beginTurn"]>) => {
            const turn = target.beginTurn(...args);
            return new Proxy(turn, {
              get(t, p) {
                if (p === "commit") {
                  return async (...a: Parameters<BrainFsTurn["commit"]>) => {
                    // The prelude commits; the armed commit after it meets a broken client.
                    committed += 1;
                    if (committed > 1) throw new TypeError("broken client");
                    return t.commit(...a);
                  };
                }
                const v = Reflect.get(t, p, t);
                return typeof v === "function" ? v.bind(t) : v;
              },
            });
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const ops: Op[] = [
      ...prelude(false),
      { kind: "write", session: 0, path: "a", content: "x", expect: "none" },
      { kind: "commit", session: 0, fault: "object:put" },
    ];
    await expect(
      runAgainstModel(broken, ops, {
        maxBytes: QUOTA_BYTES,
        arm: () => undefined,
        disarm: () => undefined,
        committed: async () => null,
      }),
    ).rejects.toThrow("broken client");
  });
});

// BFS-51 RR1 FND20, FND21: commit:socket closes the socket before the reply, and an early
// error of the query is handled.
describe("BFS-51 AC2 regressions of commit:socket", () => {
  const COMMIT = "SELECT app_commit_fs_turn($1)";
  /** The query of a wrapped adapter: a pool adapter always has one. */
  function commit(db: ReturnType<typeof faultyDbAdapter>) {
    if (!db.query) throw new Error("the wrapped adapter has no query");
    return db.query(COMMIT, []);
  }
  function fakePool(query: () => Promise<{ rows: Record<string, unknown>[] }>, stream = true) {
    const log: string[] = [];
    const client = {
      query: () => {
        log.push("query");
        return query().then((r) => {
          log.push("reply");
          return r;
        });
      },
      release: () => log.push("release"),
      on: () => undefined,
      connection: stream
        ? {
            stream: {
              writableLength: 0,
              pause: () => log.push("pause"),
              destroy: () => log.push("destroy"),
            },
          }
        : {},
    };
    return { log, pool: { query: async () => ({ rows: [] }), connect: async () => client } };
  }

  it("BFS-51 AC2 socket: a failed connect counts no socket fault", async () => {
    const pool = {
      query: async () => ({ rows: [] }),
      connect: async () => {
        throw new Error("connection unavailable");
      },
    };
    const plan: { at: "commit:socket"; times: number; injected?: Record<string, number> } = {
      at: "commit:socket",
      times: 1,
    };
    await expect(commit(faultyDbAdapter(pool, plan))).rejects.toThrow("connection unavailable");
    expect(plan.injected?.["commit:socket"] ?? 0).toBe(0);
    expect(plan.times).toBe(1);
  });

  it("BFS-51 AC2 socket: a statement still in the buffer is not closed and counts no fault", async () => {
    const { log, pool } = fakePool(async () => ({ rows: [{ ok: 2 }] }));
    const client = (await pool.connect()) as unknown as {
      connection: { stream: { writableLength: number; resume?: () => void } };
    };
    client.connection.stream.writableLength = 1;
    client.connection.stream.resume = () => log.push("resume");
    const plan: { at: "commit:socket"; injected?: Record<string, number> } = {
      at: "commit:socket",
    };
    await expect(commit(faultyDbAdapter(pool, plan))).resolves.toEqual({ rows: [{ ok: 2 }] });
    expect(log).toContain("resume");
    expect(log).not.toContain("destroy");
    expect(plan.injected?.["commit:socket"] ?? 0).toBe(0);
  });

  it("BFS-51 AC2 socket: a reply that comes first is returned and no fault is counted", async () => {
    const { log, pool } = fakePool(async () => ({ rows: [{ ok: 1 }] }));
    const plan: { at: "commit:socket"; injected?: Record<string, number> } = {
      at: "commit:socket",
    };
    const db = faultyDbAdapter(pool, plan);
    await expect(commit(db)).resolves.toEqual({ rows: [{ ok: 1 }] });
    expect(log).toContain("pause");
    expect(log).toContain("query");
    expect(log.indexOf("pause")).toBeLessThan(log.indexOf("query"));
    expect(plan.injected?.["commit:socket"] ?? 0).toBe(0);
  });

  it("BFS-51 AC2 socket: the socket closes before a slow reply, and the fault is counted", async () => {
    let answer: (v: { rows: Record<string, unknown>[] }) => void = () => undefined;
    const { log, pool } = fakePool(
      () =>
        new Promise((resolve) => {
          answer = resolve;
          setTimeout(() => answer({ rows: [] }), 50);
        }),
    );
    const plan: { at: "commit:socket"; injected?: Record<string, number> } = {
      at: "commit:socket",
    };
    await expect(commit(faultyDbAdapter(pool, plan))).rejects.toMatchObject({
      point: "commit:socket",
    });
    expect(log).toContain("destroy");
    expect(log).toContain("reply");
    expect(log.indexOf("destroy")).toBeLessThan(log.indexOf("reply"));
    expect(plan.injected?.["commit:socket"]).toBe(1);
  });

  it("BFS-51 AC2 socket: an early query error is handled, not unhandled", async () => {
    const unhandled: unknown[] = [];
    const listener = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", listener);
    try {
      const { pool } = fakePool(async () => {
        throw new Error("early");
      });
      await expect(commit(faultyDbAdapter(pool, { at: "commit:socket" }))).rejects.toThrow("early");
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  it("BFS-51 AC2 socket: a client with no socket is refused and counts no fault", async () => {
    const { pool } = fakePool(async () => ({ rows: [] }), false);
    const plan: { at: "commit:socket"; injected?: Record<string, number> } = {
      at: "commit:socket",
    };
    await expect(commit(faultyDbAdapter(pool, plan))).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(plan.injected?.["commit:socket"] ?? 0).toBe(0);
  });
});

/** An in-memory store whose turns and handle pass through `edit`. */
async function editedStore(
  workspaceId: string,
  edit: {
    /** Edits the commit reply of the turns of this session only. */
    session?: string;
    commit?: (out: Record<string, unknown>) => Record<string, unknown>;
    gc?: () => never;
  },
): Promise<BrainFs> {
  const real = await BrainFs.open({ workspaceId, maxBytes: QUOTA_BYTES });
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "beginTurn") {
        return (...args: Parameters<BrainFs["beginTurn"]>) => {
          const turn = target.beginTurn(...args);
          return new Proxy(turn, {
            get(t, p) {
              if (p === "commit" && edit.commit && args[0].sessionId === edit.session) {
                const commitEdit = edit.commit;
                return async (...a: Parameters<BrainFsTurn["commit"]>) =>
                  commitEdit((await t.commit(...a)) as unknown as Record<string, unknown>);
              }
              const v = Reflect.get(t, p, t);
              return typeof v === "function" ? v.bind(t) : v;
            },
          });
        };
      }
      if (prop === "gcBlobs" && edit.gc) return edit.gc;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// BFS-51 RR1 FND22 to FND25, FND29: the runner keeps model differences, accepts only the armed
// fault, honors maxOps, reports both states, and checks the fsck arguments.
describe("BFS-51 AC21 regressions of the model runner", () => {
  const write: Op = { kind: "write", session: 0, path: "x", content: "xx", expect: "none" };

  it("BFS-51 AC21 fault: a wrong commit reply while a fault is armed is a difference", async () => {
    const fs = await editedStore("kernos-fnd22", {
      session: "s0",
      commit: (out) => ({ ...out, parentCommitId: 99 }),
    });
    const ops: Op[] = [
      ...prelude(false),
      write,
      { kind: "commit", session: 0, fault: "object:put" },
    ];
    await expect(
      runAgainstModel(fs, ops, {
        maxBytes: QUOTA_BYTES,
        arm: () => undefined,
        disarm: () => undefined,
        committed: async () => 2,
      }),
    ).rejects.toBeInstanceOf(ModelMismatch);
  });

  it("BFS-51 AC21 states: a wrong commit parent names the expected and the actual parent", async () => {
    const fs = await editedStore("kernos-fnd76", {
      session: "s0",
      commit: (out) => ({ ...out, parentCommitId: 99 }),
    });
    const ops: Op[] = [...prelude(false), write, { kind: "commit", session: 0 }];
    const err = await runAgainstModel(fs, ops, { maxBytes: QUOTA_BYTES }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ModelMismatch);
    const mismatch = err as ModelMismatch;
    expect(mismatch.expected).toMatch(/^parent \d+$/);
    expect(mismatch.actual).toBe("parent 99");
  });

  it("BFS-51 AC21 gc: an armed gc accepts only the injected delete", async () => {
    const fs = await editedStore("kernos-fnd23", {
      gc: () => {
        throw new Error("unrelated failure");
      },
    });
    const ops: Op[] = [...prelude(false), { kind: "gc", session: 0, fault: "object:delete" }];
    await expect(
      runAgainstModel(fs, ops, {
        maxBytes: QUOTA_BYTES,
        arm: () => undefined,
        disarm: () => undefined,
      }),
    ).rejects.toThrow("unrelated failure");
  });

  it("BFS-51 AC21 maxOps: no run has more operations than maxOps, and a maxOps of the prelude length is refused", async () => {
    const runs = await fc.sample(arbitraries(fc, 6).opsArb, {
      seed: FV_NEXT.seed,
      numRuns: FV_NEXT.testingRuns,
    });
    expect(runs).toHaveLength(FV_NEXT.testingRuns);
    expect(Math.max(...runs.map((r) => r.length))).toBeLessThanOrEqual(6);
    await expect(
      runModel({ open: (id) => BrainFs.open({ workspaceId: id }), maxOps: PRELUDE_LENGTH }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("BFS-51 AC21 state: a content difference reports the model's and the store's bytes", async () => {
    const fs = await BrainFs.open({ workspaceId: "kernos-fnd25", maxBytes: QUOTA_BYTES });
    const lying = new Proxy(fs, {
      get(target, prop) {
        if (prop === "readFiles") {
          return async (paths: string[]) => paths.map(() => Buffer.from("oops"));
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const err = await runAgainstModel(lying, prelude(false), { maxBytes: QUOTA_BYTES }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ModelMismatch);
    expect((err as ModelMismatch).expected).toBe("p".repeat(8));
    expect((err as ModelMismatch).actual).toBe("oops");
  });

  it("BFS-51 AC21 fsck: no options and null options are refused with invalid_argument", async () => {
    await expect((fsck as (o?: unknown) => Promise<unknown>)()).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect((fsck as (o?: unknown) => Promise<unknown>)(null)).rejects.toMatchObject({
      code: "invalid_argument",
    });
  });
});

/**
 * An in-memory store whose turns, after the first commit, drop one writeFile (the first, or with
 * `which: 2` the second) and report it as done.
 */
async function droppingStore(workspaceId: string, which: 1 | 2 = 1): Promise<BrainFs> {
  const real = await BrainFs.open({ workspaceId, maxBytes: QUOTA_BYTES });
  // The bug hits only after the first commit of the store, the commit of the fixed prelude: a
  // failing run then needs generated operations, and shrinking has something to remove.
  let commits = 0;
  const wrapTurn = (turn: BrainFsTurn) => {
    let writes = 0;
    return new Proxy(turn, {
      get(target, prop) {
        if (prop === "writeFile") {
          return async (...args: Parameters<BrainFsTurn["writeFile"]>) => {
            writes += 1;
            if (writes === which && commits > 0) return;
            return target.writeFile(...args);
          };
        }
        if (prop === "commit") {
          return async (...args: Parameters<BrainFsTurn["commit"]>) => {
            const out = await target.commit(...args);
            commits += 1;
            return out;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "beginTurn") {
        return (...args: Parameters<BrainFs["beginTurn"]>) => wrapTurn(target.beginTurn(...args));
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("BFS-51 runModel", () => {
  it(`BFS-51 AC21: a failing run returns the seed, the shrunk operations, both states, the version and a replay (seed ${FV_NEXT.seed})`, async () => {
    const report = await runModel({
      open: droppingStore,
      seed: FV_NEXT.seed,
      runs: FV_NEXT.testingRuns,
      workspacePrefix: "kernos-drop",
    });
    expect(report.ok).toBe(false);
    expect(report.seed).toBe(FV_NEXT.seed);
    expect(report.runs).toBeGreaterThan(0);
    expect(report.workspaceIds.length).toBeGreaterThan(0);
    expect(report.workspaceIds.every((id) => id.startsWith("kernos-drop-"))).toBe(true);
    const failure = report.failure;
    expect(failure).toBeDefined();
    if (!failure) return;
    // The bug needs one write after the prelude commit and one read of it: the shrunk run is the
    // prelude and those two operations, of one path, and nothing else.
    expect(failure.ops).toHaveLength(PRELUDE_LENGTH + 2);
    const [write, readBack] = failure.ops.slice(PRELUDE_LENGTH);
    const pathOf = (op: string | undefined) => /\.(?:write|read)\(([^,)]+)/.exec(op ?? "")?.[1];
    expect(write).toMatch(/\.write\(/);
    expect(readBack).toMatch(/\.read\(/);
    expect(pathOf(readBack)).toBe(pathOf(write));
    expect(failure.expected).toBeDefined();
    expect(failure.actual).toBeDefined();
    expect(failure.expected).not.toEqual(failure.actual);
    const pkg = JSON.parse(readFileSync(resolve(PKG_DIR, "package.json"), "utf8")) as {
      version: string;
    };
    expect(failure.version).toBe(pkg.version);
    expect(failure.replay).toContain(`seed: ${FV_NEXT.seed}`);
    // The replay call runs the shrunk run again, and only it.
    const path = /path: "([0-9:]+)"/.exec(failure.replay)?.[1];
    expect(path).toBeDefined();
    const again = await runModel({
      open: droppingStore,
      seed: FV_NEXT.seed,
      path,
      workspacePrefix: "kernos-drop-replay",
    });
    expect(again.ok).toBe(false);
    expect(again.failure?.ops).toEqual(failure.ops);
  });

  it("BFS-51 AC21 replay: a failure of a run with its own maxOps replays with that maxOps", async () => {
    const report = await runModel({
      open: droppingStore,
      seed: FV_NEXT.seed,
      runs: FV_NEXT.testingRuns,
      maxOps: PRELUDE_LENGTH + 4,
      workspacePrefix: "kernos-drop-max",
    });
    const failure = report.failure;
    expect(failure?.replay).toContain(`maxOps: ${PRELUDE_LENGTH + 4},`);
    const path = /path: "([0-9:]+)"/.exec(failure?.replay ?? "")?.[1];
    expect(path).toBeDefined();
    const again = await runModel({
      open: droppingStore,
      seed: FV_NEXT.seed,
      maxOps: PRELUDE_LENGTH + 4,
      path,
      workspacePrefix: "kernos-drop-max-replay",
    });
    expect(again.failure?.ops).toEqual(failure?.ops);
  });

  it("BFS-51 AC21 second write: a store that drops the second write of a turn fails the run", async () => {
    const report = await runModel({
      open: (id) => droppingStore(id, 2),
      seed: FV_NEXT.seed,
      // Two writes in one turn after the prelude are rarer than one: at this seed, run 32 is
      // the first to find the loss, so this case runs ten times the K2 count.
      runs: FV_NEXT.testingRuns * 10,
      workspacePrefix: "kernos-drop-second",
    });
    expect(report.ok).toBe(false);
    const ops = report.failure?.ops.slice(PRELUDE_LENGTH) ?? [];
    // The loss needs two writes after the prelude commit; a read or the commit then shows it.
    expect(ops.filter((op) => /\.write\(/.test(op)).length).toBeGreaterThanOrEqual(2);
    expect(report.failure?.expected).not.toEqual(report.failure?.actual);
  });
});

/**
 * Loads one entry of the package in a child process whose resolve hook refuses `fast-check`, and
 * returns the specifiers it refused and the export names of the entry.
 */
function loadWithoutFastCheck(entry: string): {
  refused: string[];
  keys: string[];
  stderr: string;
} {
  const script = `
import { registerHooks } from "node:module";
const refused = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "fast-check" || specifier.startsWith("fast-check/")) {
      refused.push(specifier);
      throw new Error("fast-check is not installed");
    }
    return nextResolve(specifier, context);
  },
});
const mod = await import(${JSON.stringify(entry)});
process.stdout.write(JSON.stringify({ refused, keys: Object.keys(mod) }));
`;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (res.status !== 0) {
    throw new Error(`loading ${entry} exited ${res.status}: ${res.stderr}`);
  }
  const out = JSON.parse(res.stdout) as { refused: string[]; keys: string[] };
  return { ...out, stderr: res.stderr };
}

describe("BFS-51 the package keeps zero runtime dependencies", () => {
  it("BFS-51 AC22: dependencies is empty and fast-check is an optional peer dependency", () => {
    const pkg = JSON.parse(readFileSync(resolve(PKG_DIR, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
      exports: Record<string, unknown>;
    };
    expect(pkg.dependencies ?? {}).toEqual({});
    // RR1 FND26: checkProperty needs the plugin API of fast-check 4.10.0.
    expect(pkg.peerDependencies?.["fast-check"]).toBe(">=4.10.0");
    expect(pkg.peerDependenciesMeta?.["fast-check"]?.optional).toBe(true);
    expect(Object.keys(pkg.exports).sort()).toEqual([".", "./ai", "./gateway", "./testing"]);
  });

  for (const entry of [".", "./ai", "./gateway"]) {
    const specifier = entry === "." ? "@braingrid/brainfs" : `@braingrid/brainfs/${entry.slice(2)}`;
    it(`BFS-51 AC22.${entry}: loading "${entry}" does not resolve fast-check and exports no fsck`, () => {
      const out = loadWithoutFastCheck(specifier);
      expect(out.refused).toEqual([]);
      expect(out.keys.length).toBeGreaterThan(0);
      expect(out.keys).not.toContain("fsck");
    });
  }

  it('BFS-51 AC22.testing: loading "./testing" does not resolve fast-check until runModel runs', () => {
    const out = loadWithoutFastCheck("@braingrid/brainfs/testing");
    expect(out.refused).toEqual([]);
    for (const name of [
      "runModel",
      "recordHistory",
      "checkHistory",
      "faultyDbAdapter",
      "faultyObjectStore",
      "fsck",
    ]) {
      expect(out.keys).toContain(name);
    }
  });
});

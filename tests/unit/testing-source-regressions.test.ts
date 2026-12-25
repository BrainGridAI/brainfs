import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { BrainFs } from "../../packages/brainfs/src/index.js";
import { faultyDbAdapter } from "../../packages/brainfs/src/testing/faults.js";
import {
  checkHistory,
  type HistoryEvent,
  recordHistory,
} from "../../packages/brainfs/src/testing/history.js";
import {
  ModelMismatch,
  type Op,
  prelude,
  QUOTA_BYTES,
  runAgainstModel,
} from "../../packages/brainfs/src/testing/model.js";

// BFS-51 RR2: regressions of the testing kit that run on its source, with an in-memory fake
// store, so that they need no build and no native addon.

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

interface Entry {
  content: string;
  symlink: string | null;
}

type Change =
  | { kind: "write"; path: string; content: string; symlink: string | null }
  | { kind: "delete"; path: string }
  | { kind: "rename"; from: string; to: string; copy: boolean };

interface Outcome {
  commitId: number;
  parentCommitId: number;
  headCommitId: number;
  idempotent: boolean;
  usedBytes: number;
}

/**
 * A small store: last writer wins, except that a rename whose source another turn committed
 * after the turn's base is refused with cas_conflict, as both real stores do.
 */
class FakeStore {
  files = new Map<string, Entry>();
  head = 0;
  touched = new Map<string, { commit: number; owner: string }>();
  commitHook: (owner: string, out: Outcome) => Outcome = (_o, out) => out;

  beginTurn(ids: { sessionId: string; turnId: string }) {
    return new FakeTurn(this, `${ids.sessionId}/${ids.turnId}`);
  }

  resolve(path: string): Entry | undefined {
    const e = this.files.get(path);
    return e?.symlink ? this.files.get(e.symlink) : e;
  }

  async readFile(path: string): Promise<Buffer> {
    const e = this.resolve(path);
    if (!e)
      throw Object.assign(new Error(`${path}: not found`), {
        name: "BrainFsSdkError",
        code: "not_found",
      });
    return Buffer.from(e.content);
  }

  async readFiles(paths: string[]): Promise<Buffer[]> {
    return Promise.all(paths.map((p) => this.readFile(p)));
  }

  async listFiles() {
    return [...this.files].map(([path, e]) => ({
      path,
      sha256: sha(e.symlink ?? e.content),
      symlinkTarget: e.symlink,
    }));
  }

  async stat() {
    let used = 0;
    for (const e of this.files.values()) if (e.symlink === null) used += e.content.length;
    return { usedBytes: used, headCommitId: this.head, maxBytes: QUOTA_BYTES };
  }

  async writeFile(path: string, content: string, opts?: { sessionId?: string; turnId?: string }) {
    const t = this.beginTurn({ sessionId: opts?.sessionId ?? "default", turnId: "one-shot" });
    await t.writeFile(path, content);
    return t.commit("one-shot");
  }

  apply(owner: string, base: number, changes: Change[]): Outcome {
    for (const c of changes) {
      const t = c.kind === "rename" && !c.copy ? this.touched.get(c.from) : undefined;
      if (t && t.commit > base && t.owner !== owner) {
        throw Object.assign(new Error("cas_conflict"), {
          name: "BrainFsSdkError",
          code: "cas_conflict",
        });
      }
    }
    const parent = this.head;
    this.head += 1;
    for (const c of changes) {
      if (c.kind === "write") {
        this.files.set(c.path, { content: c.content, symlink: c.symlink });
        this.touched.set(c.path, { commit: this.head, owner });
      } else if (c.kind === "delete") {
        this.files.delete(c.path);
        this.touched.set(c.path, { commit: this.head, owner });
      } else {
        const e = this.files.get(c.from);
        if (e) this.files.set(c.to, e);
        if (!c.copy) this.files.delete(c.from);
        this.touched.set(c.to, { commit: this.head, owner });
        if (!c.copy) this.touched.set(c.from, { commit: this.head, owner });
      }
    }
    let used = 0;
    for (const e of this.files.values()) if (e.symlink === null) used += e.content.length;
    return this.commitHook(owner, {
      commitId: this.head,
      parentCommitId: parent,
      headCommitId: this.head,
      idempotent: false,
      usedBytes: used,
    });
  }
}

class FakeTurn {
  base: number;
  changes: Change[] = [];
  constructor(
    readonly store: FakeStore,
    readonly owner: string,
  ) {
    this.base = store.head;
  }

  view(path: string): Entry | undefined {
    let entry = this.store.files.get(path);
    for (const c of this.changes) {
      if (c.kind === "write" && c.path === path) entry = { content: c.content, symlink: c.symlink };
      if (c.kind === "delete" && c.path === path) entry = undefined;
      if (c.kind === "rename" && c.to === path) entry = this.view(c.from);
      if (c.kind === "rename" && !c.copy && c.from === path) entry = undefined;
    }
    return entry;
  }

  async readFile(path: string): Promise<Buffer> {
    const e = this.view(path);
    const target = e?.symlink ? this.view(e.symlink) : e;
    if (!target)
      throw Object.assign(new Error(`${path}: not found`), {
        name: "BrainFsSdkError",
        code: "not_found",
      });
    return Buffer.from(target.content);
  }

  async writeFile(path: string, content: string, opts?: { symlinkTarget?: string }) {
    const link = opts?.symlinkTarget ?? null;
    this.changes.push({ kind: "write", path, content: link ?? content, symlink: link });
  }

  async writeSymlink(path: string, target: string) {
    this.changes.push({ kind: "write", path, content: target, symlink: target });
  }

  async writeFiles(items: { path: string; content: string }[]) {
    for (const it of items) await this.writeFile(it.path, it.content);
  }

  async deleteFile(path: string) {
    this.changes.push({ kind: "delete", path });
  }

  async renameFile(from: string, to: string, opts?: { copySource?: boolean }) {
    this.changes.push({ kind: "rename", from, to, copy: opts?.copySource === true });
  }

  /** As a real store may do, an unforced checkpoint saves nothing and answers null. */
  async checkpoint(force = false): Promise<Outcome | null> {
    if (!force || this.changes.length === 0) return null;
    const out = await this.commit("checkpoint");
    return out;
  }

  async commit(_message?: string): Promise<Outcome> {
    const out = this.store.apply(this.owner, this.base, this.changes);
    this.changes = [];
    this.base = this.store.head;
    return out;
  }
}

const fake = () => {
  const store = new FakeStore();
  return { store, fs: store as unknown as BrainFs };
};

const ev = (
  kind: HistoryEvent["kind"],
  turn: string,
  [seq, done]: [number, number],
  more: Partial<HistoryEvent> = {},
): HistoryEvent => ({ kind, session: turn === "" ? "" : "s", turn, seq, done, ...more });

describe("BFS-51 AC20 history regressions on the source, round 2", () => {
  it("BFS-51 AC20 reverse replies: the store's commit order decides the newest version", () => {
    const v1 = sha("one");
    const v2 = sha("two");
    const events = (read: string) => [
      ev("write", "t1", [1, 2], { path: "a", sha256: v1 }),
      ev("write", "t2", [3, 4], { path: "a", sha256: v2 }),
      // t1's reply ends first, but t1 committed later (commit 3): the store holds t1's bytes.
      // The order of the replies names t2 as the newest; the order of the commits names t1.
      ev("commit", "t1", [5, 7], { outcome: "ok", commitId: 3 }),
      ev("commit", "t2", [6, 8], { outcome: "ok", commitId: 2 }),
      ev("read", "", [9, 10], { path: "a", sha256: read }),
    ];
    expect(checkHistory(events(v1)).lost).toEqual([]);
    expect(checkHistory(events(v2)).lost).toHaveLength(1);
  });

  it("BFS-51 AC20 pending older reply: a completed newer commit decides the read", () => {
    const v1 = sha("one");
    const v2 = sha("two");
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

  it("BFS-51 AC20 handle write: a write through the handle is recorded with its commit", async () => {
    const { fs: raw } = fake();
    const { fs, history } = recordHistory(raw);
    const t1 = fs.beginTurn({ sessionId: "s", turnId: "one" });
    await t1.writeFile("a", "one");
    await t1.commit("one");
    await fs.writeFile("a", "two", { sessionId: "s", turnId: "two" });
    await fs.readFile("a");
    const events = history();
    expect(events.filter((e) => e.kind === "write")).toHaveLength(2);
    expect(checkHistory(events).lost).toEqual([]);
  });

  it("BFS-51 AC20 symlink option: a symlink made by writeFile is read through its link", async () => {
    const { fs: raw } = fake();
    const { fs, history } = recordHistory(raw);
    const t1 = fs.beginTurn({ sessionId: "s", turnId: "one" });
    await t1.writeFile("a", "one");
    await t1.commit("one");
    const t2 = fs.beginTurn({ sessionId: "s", turnId: "two" });
    await t2.writeFile("b", "a", { symlinkTarget: "a" });
    await t2.commit("link");
    expect((await fs.readFile("b")).toString()).toBe("one");
    expect(checkHistory(history()).lost).toEqual([]);
  });

  it("BFS-51 AC20 writeSymlink: a read of a link gives its target's bytes, not the link text", async () => {
    const { fs: raw } = fake();
    const { fs, history } = recordHistory(raw);
    const t1 = fs.beginTurn({ sessionId: "s", turnId: "one" });
    await t1.writeFile("a", "one");
    await t1.commit("one");
    const t2 = fs.beginTurn({ sessionId: "s", turnId: "two" });
    await t2.writeSymlink("b", "a");
    await t2.commit("link");
    expect((await fs.readFile("b")).toString()).toBe("one");
    expect(checkHistory(history()).lost).toEqual([]);
  });

  it("BFS-51 AC20 copy: a copy keeps its source, and a read of the source is not lost", async () => {
    const { fs: raw } = fake();
    const { fs, history } = recordHistory(raw);
    const t1 = fs.beginTurn({ sessionId: "s", turnId: "one" });
    await t1.writeFile("a", "one");
    await t1.commit("one");
    const t2 = fs.beginTurn({ sessionId: "s", turnId: "two" });
    await t2.renameFile("a", "b", { copySource: true });
    await t2.commit("copy");
    expect((await fs.readFile("a")).toString()).toBe("one");
    expect(checkHistory(history()).lost).toEqual([]);
  });

  it("BFS-51 AC20 rename destination: a read of older bytes at the destination is a lost write", () => {
    const v1 = sha("one");
    const old = sha("old b");
    const events = (read: string) => [
      ev("write", "t0", [1, 2], { path: "b", sha256: old }),
      ev("commit", "t0", [3, 4], { outcome: "ok", commitId: 1 }),
      ev("write", "t1", [5, 6], { path: "a", sha256: v1 }),
      ev("commit", "t1", [7, 8], { outcome: "ok", commitId: 2 }),
      ev("rename", "t2", [9, 10], { path: "a", to: "b" }),
      ev("commit", "t2", [11, 12], { outcome: "ok", commitId: 3 }),
      ev("read", "", [13, 14], { path: "b", sha256: read }),
    ];
    expect(checkHistory(events(old)).ok).toBe(false);
    expect(checkHistory(events(v1)).ok).toBe(true);
  });

  it("BFS-51 AC20 copy source: a read of a copy's source in its turn is still checked", () => {
    const v1 = sha("one");
    const r = checkHistory([
      ev("write", "t1", [1, 2], { path: "a", sha256: v1 }),
      ev("commit", "t1", [3, 4], { outcome: "ok", commitId: 1 }),
      ev("rename", "t2", [5, 6], { path: "a", to: "b", copy: true }),
      ev("read", "t2", [7, 8], { path: "a", sha256: null }),
    ]);
    expect(r.ok).toBe(false);
  });

  it("BFS-51 AC20 empty checkpoint: a checkpoint that saves nothing keeps the overlay", async () => {
    const { fs: raw } = fake();
    const { fs, history } = recordHistory(raw);
    const t1 = fs.beginTurn({ sessionId: "s", turnId: "one" });
    await t1.writeFile("a", "one");
    await t1.commit("one");
    const t2 = fs.beginTurn({ sessionId: "s", turnId: "two" });
    await t2.writeFile("a", "two");
    expect(await t2.checkpoint()).toBeNull();
    expect((await t2.readFile("a")).toString()).toBe("two");
    expect(checkHistory(history()).lost).toEqual([]);
  });

  it("BFS-51 AC20 superseded: a write replaced in its own turn is not an unread version", async () => {
    const { fs: raw } = fake();
    const { fs, history } = recordHistory(raw);
    const t1 = fs.beginTurn({ sessionId: "s", turnId: "one" });
    await t1.writeFile("a", "one");
    await t1.writeFile("a", "two");
    await t1.commit("two");
    await fs.readFile("a");
    const r = checkHistory(history());
    expect(r.ok).toBe(true);
    expect(r.unread).toEqual([]);
  });
});

describe("BFS-51 AC21 model regressions on the source, round 2", () => {
  it("BFS-51 AC21 blind rename: the model refuses a stale blind rename as the stores do", async () => {
    const { fs } = fake();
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
    const { store, fs } = fake();
    let commits = 0;
    store.commitHook = (_owner, out) => {
      commits += 1;
      if (commits > 1) throw new TypeError("broken client");
      return out;
    };
    const ops: Op[] = [
      ...prelude(false),
      { kind: "write", session: 0, path: "a", content: "x", expect: "none" },
      { kind: "commit", session: 0, fault: "object:put" },
    ];
    await expect(
      runAgainstModel(fs, ops, {
        maxBytes: QUOTA_BYTES,
        arm: () => undefined,
        disarm: () => undefined,
        committed: async () => null,
      }),
    ).rejects.toThrow("broken client");
  });

  it("BFS-51 AC21 states: a wrong commit parent names the expected and the actual parent", async () => {
    const { store, fs } = fake();
    store.commitHook = (owner, out) =>
      owner.startsWith("s0/") ? { ...out, parentCommitId: 99 } : out;
    const ops: Op[] = [
      ...prelude(false),
      { kind: "write", session: 0, path: "x", content: "xx", expect: "none" },
      { kind: "commit", session: 0 },
    ];
    const err = await runAgainstModel(fs, ops, { maxBytes: QUOTA_BYTES }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ModelMismatch);
    expect((err as ModelMismatch).actual).toBe("parent 99");
  });
});

describe("BFS-51 AC2 socket fault regressions on the source, round 2", () => {
  const COMMIT = "SELECT app_commit_fs_turn($1)";
  const call = (db: ReturnType<typeof faultyDbAdapter>) => {
    if (!db.query) throw new Error("the wrapped adapter has no query");
    return db.query(COMMIT, []);
  };

  it("BFS-51 AC2 socket count: a failed connect counts no socket fault", async () => {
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
    await expect(call(faultyDbAdapter(pool, plan))).rejects.toThrow("connection unavailable");
    expect(plan.injected?.["commit:socket"] ?? 0).toBe(0);
    expect(plan.times).toBe(1);
  });

  it("BFS-51 AC2 socket buffer: a statement still in the buffer is not closed and counts no fault", async () => {
    const log: string[] = [];
    const stream = {
      writableLength: 1,
      pause: () => log.push("pause"),
      resume: () => log.push("resume"),
      destroy: () => log.push("destroy"),
    };
    const client = {
      query: async () => ({ rows: [{ ok: 2 }] }),
      release: () => log.push("release"),
      on: () => undefined,
      connection: { stream },
    };
    const pool = { query: async () => ({ rows: [] }), connect: async () => client };
    const plan: { at: "commit:socket"; injected?: Record<string, number> } = {
      at: "commit:socket",
    };
    await expect(call(faultyDbAdapter(pool, plan))).resolves.toEqual({ rows: [{ ok: 2 }] });
    expect(log).not.toContain("destroy");
    expect(plan.injected?.["commit:socket"] ?? 0).toBe(0);
  });
});

describe("BFS-51 AC21 content states on the source, round 2", () => {
  it("BFS-51 AC21 content states: a content mismatch names the model's and the store's bytes", async () => {
    const { store, fs } = fake();
    const real = store.readFiles.bind(store);
    let reads = 0;
    store.readFiles = async (paths: string[]) => {
      reads += 1;
      // The prelude's check reads first; the second check meets the wrong bytes.
      return reads > 1 ? paths.map(() => Buffer.from("oops")) : real(paths);
    };
    const ops: Op[] = [
      ...prelude(false),
      { kind: "write", session: 0, path: "x", content: "xx", expect: "none" },
    ];
    const err = await runAgainstModel(fs, ops, { maxBytes: QUOTA_BYTES }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ModelMismatch);
    expect((err as ModelMismatch).actual).toBe("oops");
    expect((err as ModelMismatch).expected).toMatch(/^[pqr]+$/);
  });
});

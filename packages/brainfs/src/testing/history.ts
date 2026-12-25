import { createHash } from "node:crypto";
import type { BrainFs, BrainFsTurn, CommitTurnOutcome } from "../index.js";

// BFS-51 R10: a recorder of what an application did through a handle, and a checker that every
// acknowledged write is read back or replaced.

export interface HistoryEvent {
  /** When the call started, and when it ended, on one counter shared by both. */
  seq: number;
  done: number;
  kind: "read" | "write" | "delete" | "rename" | "symlink" | "checkpoint" | "commit";
  /** Empty for a read outside a turn. */
  session: string;
  turn: string;
  path?: string;
  /** The destination of a rename. */
  to?: string;
  /** A rename with `copySource: true`: the source stays. */
  copy?: boolean;
  /** The digest written, or read; null for a read that found no file. */
  sha256?: string | null;
  /** `ok`, `idempotent`, `none` (a checkpoint with nothing to save) or an error code. */
  outcome?: string;
  commitId?: number;
}

export interface HistoryReport {
  ok: boolean;
  lost: { write: HistoryEvent; read: HistoryEvent }[];
  unread: HistoryEvent[];
  replay: string;
}

function sha256Of(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function codeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "error";
}

/**
 * Wraps a handle. Every call of `readFile`, `readFiles`, `writeFile`, `deleteFile`, `renameFile`,
 * `writeSymlink`, `checkpoint` and `commit` on it and on its turns becomes one event (a
 * `readFiles` call one read event per path). Opening a turn is not an event.
 */
export function recordHistory(fs: BrainFs): { fs: BrainFs; history(): HistoryEvent[] } {
  const events: HistoryEvent[] = [];
  let clock = 0;
  const tick = () => {
    clock += 1;
    return clock;
  };

  async function track<T>(
    base: Omit<HistoryEvent, "seq" | "done">,
    run: () => Promise<T>,
    after: (value: T, event: HistoryEvent) => void = () => undefined,
  ): Promise<T> {
    const event: HistoryEvent = { ...base, seq: tick(), done: 0 };
    try {
      const value = await run();
      event.done = tick();
      after(value, event);
      events.push(event);
      return value;
    } catch (err) {
      event.done = tick();
      if (event.kind === "read" && codeOf(err) === "not_found") {
        event.sha256 = null;
      } else {
        event.outcome = codeOf(err);
      }
      events.push(event);
      throw err;
    }
  }

  /** One read event per path of a `readFiles` call, all with the call's `seq` and `done`. */
  async function trackReads(
    session: string,
    turn: string,
    paths: string[],
    run: () => Promise<Buffer[]>,
  ): Promise<Buffer[]> {
    const seq = tick();
    let bufs: Buffer[];
    try {
      bufs = await run();
    } catch (err) {
      const done = tick();
      const code = codeOf(err);
      for (const path of paths) {
        // One path that is missing is a read that found no file, as with readFile. For more
        // paths the error does not say which one is missing.
        if (code === "not_found" && paths.length === 1) {
          events.push({ kind: "read", session, turn, path, seq, done, sha256: null });
        } else {
          events.push({ kind: "read", session, turn, path, seq, done, outcome: code });
        }
      }
      throw err;
    }
    const done = tick();
    paths.forEach((path, i) => {
      const buf = bufs[i];
      events.push({
        kind: "read",
        session,
        turn,
        path,
        seq,
        done,
        sha256: buf === undefined ? null : sha256Of(buf),
      });
    });
    return bufs;
  }

  const commitAfter = (out: CommitTurnOutcome | null, event: HistoryEvent) => {
    if (out === null) {
      event.outcome = "none";
      return;
    }
    event.outcome = out.idempotent ? "idempotent" : "ok";
    event.commitId = out.commitId;
  };

  function wrapTurn(turn: BrainFsTurn, session: string, turnId: string): BrainFsTurn {
    const at = { session, turn: turnId };
    return new Proxy(turn, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        switch (prop) {
          case "readFile":
            return (path: string, ...rest: unknown[]) =>
              track(
                { kind: "read", ...at, path },
                () => value.call(target, path, ...rest) as Promise<Buffer>,
                (buf, e) => {
                  e.sha256 = sha256Of(buf);
                },
              );
          case "readFiles":
            return (paths: string[]) =>
              trackReads(
                session,
                turnId,
                paths,
                () => value.call(target, paths) as Promise<Buffer[]>,
              );
          case "writeFile":
            return (path: string, content: string | Uint8Array, ...rest: unknown[]) =>
              track({ kind: "write", ...at, path, sha256: sha256Of(content) }, () =>
                value.call(target, path, content, ...rest),
              );
          case "deleteFile":
            return (path: string, ...rest: unknown[]) =>
              track({ kind: "delete", ...at, path }, () => value.call(target, path, ...rest));
          case "renameFile":
            return (from: string, to: string, ...rest: unknown[]) => {
              const copy = (rest[0] as { copySource?: unknown } | undefined)?.copySource === true;
              return track(
                { kind: "rename", ...at, path: from, to, ...(copy ? { copy: true } : {}) },
                () => value.call(target, from, to, ...rest),
              );
            };
          case "writeSymlink":
            return (path: string, linkTarget: string, ...rest: unknown[]) =>
              track({ kind: "symlink", ...at, path, sha256: sha256Of(linkTarget) }, () =>
                value.call(target, path, linkTarget, ...rest),
              );
          case "checkpoint":
            return (...args: unknown[]) =>
              track(
                { kind: "checkpoint", ...at },
                () => value.apply(target, args) as Promise<CommitTurnOutcome | null>,
                commitAfter,
              );
          case "commit":
            return (...args: unknown[]) =>
              track(
                { kind: "commit", ...at },
                () => value.apply(target, args) as Promise<CommitTurnOutcome>,
                commitAfter,
              );
          default:
            return value.bind(target);
        }
      },
    });
  }

  const wrapped = new Proxy(fs, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      if (prop === "beginTurn") {
        return (opts: { sessionId: string; turnId: string }, ...rest: unknown[]) =>
          wrapTurn(value.call(target, opts, ...rest), opts.sessionId, opts.turnId);
      }
      if (prop === "readFile") {
        return (path: string) =>
          track(
            { kind: "read", session: "", turn: "", path },
            () => value.call(target, path) as Promise<Buffer>,
            (buf, e) => {
              e.sha256 = sha256Of(buf);
            },
          );
      }
      if (prop === "readFiles") {
        return (paths: string[]) =>
          trackReads("", "", paths, () => value.call(target, paths) as Promise<Buffer[]>);
      }
      return value.bind(target);
    },
  });

  // Events are pushed as calls end; the history lists them in invocation order.
  const history = () =>
    [...events].sort((a, b) => a.seq - b.seq || a.done - b.done).map((e) => ({ ...e }));
  return { fs: wrapped, history };
}

interface Version {
  /**
   * null: the path has no file. undefined: unknown bytes (a rename destination, or a symlink,
   * whose read follows the link).
   */
  sha256: string | null | undefined;
  /** The event that wrote it, for the report. */
  write: HistoryEvent;
  /** The commit or checkpoint that acknowledged it. */
  ackSeq: number;
  ackDone: number;
  /** The commit id of the acknowledgement, which orders the versions as the store did. */
  commitId: number | undefined;
}

/** The path as the store keys it: no leading slash, no empty or `.` segment, `..` applied. */
function normalPath(path: string): string {
  const out: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
}

const acknowledges = (e: HistoryEvent) =>
  (e.kind === "commit" || e.kind === "checkpoint") &&
  (e.outcome === "ok" || e.outcome === "idempotent" || e.outcome === "none");

/** Later of two versions: by commit id when both have one, else by the end of the reply. */
function newer(a: Version, b: Version): number {
  if (a.commitId !== undefined && b.commitId !== undefined && a.commitId !== b.commitId) {
    return a.commitId - b.commitId;
  }
  return a.ackDone - b.ackDone;
}

/**
 * True when the read's own turn changed the path before the read, after its last acknowledged
 * commit or checkpoint (which empties the turn's overlay).
 */
function changedInTurn(ordered: HistoryEvent[], r: HistoryEvent): boolean {
  let changed = false;
  const path = normalPath(r.path ?? "");
  for (const e of ordered) {
    if (e.seq >= r.seq) break;
    if (e.session !== r.session || e.turn !== r.turn) continue;
    if (acknowledges(e)) changed = false;
    else if (e.kind !== "read" && e.kind !== "checkpoint" && e.kind !== "commit") {
      if (e.outcome !== undefined) continue;
      if (normalPath(e.path ?? "") === path || (e.to !== undefined && normalPath(e.to) === path)) {
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * Checks the events of `recordHistory`. A read is a lost write when it started after a write's
 * acknowledgement completed, returns an older version, and no later acknowledged write, delete
 * or rename of the path completed before the read started. A read that overlaps an
 * acknowledgement may see either version. An acknowledged write that no later read sees is
 * listed as unread.
 */
export function checkHistory(events: HistoryEvent[]): HistoryReport {
  const ordered = [...events].sort((a, b) => a.seq - b.seq || a.done - b.done);
  const versions = new Map<string, Version[]>();
  const pending = new Map<string, HistoryEvent[]>();
  const key = (e: HistoryEvent) => `${e.session}\u0000${e.turn}`;

  for (const e of ordered) {
    if (e.kind === "write" || e.kind === "delete" || e.kind === "rename" || e.kind === "symlink") {
      if (e.outcome !== undefined) continue;
      const list = pending.get(key(e)) ?? [];
      list.push(e);
      pending.set(key(e), list);
    } else if (e.kind === "commit" || e.kind === "checkpoint") {
      const acknowledged = e.outcome === "ok" || e.outcome === "idempotent";
      const list = pending.get(key(e)) ?? [];
      if (acknowledged) {
        for (const m of list) {
          const add = (raw: string, sha256: string | null | undefined) => {
            const path = normalPath(raw);
            const vs = versions.get(path) ?? [];
            vs.push({ sha256, write: m, ackSeq: e.seq, ackDone: e.done, commitId: e.commitId });
            versions.set(path, vs);
          };
          if (!m.path) continue;
          if (m.kind === "delete") add(m.path, null);
          else if (m.kind === "rename") {
            if (!m.copy) add(m.path, null);
            if (m.to) add(m.to, undefined);
          } else if (m.kind === "symlink") add(m.path, undefined);
          else add(m.path, m.sha256);
        }
      }
      // A failed commit keeps the turn's changes: a retry of the same turn may still
      // acknowledge them.
      if (acknowledged) pending.delete(key(e));
    }
  }

  const lost: HistoryReport["lost"] = [];
  const seen = new Set<Version>();
  for (const r of ordered) {
    if (r.kind !== "read" || !r.path || r.outcome !== undefined) continue;
    // A turn's read of a path it changed itself sees its own overlay.
    if (r.turn !== "" && changedInTurn(ordered, r)) continue;
    const vs = versions.get(normalPath(r.path)) ?? [];
    const before = vs.filter((v) => v.ackDone < r.seq);
    const newest = before.sort(newer).at(-1);
    // Versions whose commit started before the read ended may be seen too.
    const allowed = vs.filter((v) => v === newest || (v.ackSeq < r.done && !before.includes(v)));
    if (allowed.some((v) => v.sha256 === undefined)) continue;
    const match = allowed.find((v) => v.sha256 === (r.sha256 ?? null));
    if (match) {
      seen.add(match);
      continue;
    }
    if (newest === undefined && (r.sha256 ?? null) !== null) continue;
    if (newest) lost.push({ write: newest.write, read: r });
  }

  const unread: HistoryEvent[] = [];
  for (const vs of versions.values()) {
    for (const v of vs) {
      if (v.sha256 !== null && v.sha256 !== undefined && !seen.has(v)) unread.push(v.write);
    }
  }

  return {
    ok: lost.length === 0,
    lost,
    unread,
    replay: 'checkHistory(JSON.parse(readFileSync(<the saved history file>, "utf8")))',
  };
}

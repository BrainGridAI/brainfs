import { createHash } from "node:crypto";
import type * as FastCheck from "fast-check";
import type { BrainFs, BrainFsTurn } from "../index.js";

/** The fast-check module. The caller passes it in, so this file loads no optional peer (R11). */
export type FC = typeof FastCheck;

/**
 * An SDK error, by its name and code. The model never imports the SDK at run time, so an error
 * from any copy of the package counts (BFS-51 D3).
 */
export function sdkErrorCode(err: unknown): string | null {
  if (
    err instanceof Error &&
    err.name === "BrainFsSdkError" &&
    typeof (err as { code?: unknown }).code === "string"
  ) {
    return (err as unknown as { code: string }).code;
  }
  return null;
}

// BFS-44: one executable model of the brainfs turn and commit protocol, a generator of random
// operations, and a runner that drives the SDK and the model with the same operations and stops
// at the first difference. This file imports no database code, so the unit project can run it.
//
// The Postgres store is the rule (migrations/*_workspace_rpcs.sql, app_commit_fs_turn_impl, and
// crates/brainfs-core/src/turn.rs for the client half). The model has two halves:
//   - TurnModel: what a turn buffers and what it expects to find at commit time.
//       * A path it read: the hash it read (compare-and-set).
//       * A path it wrote with `expectedHash`: that hash, or "absent" for `null`.
//       * A path it wrote blind: no other turn changed the path after the turn's base commit,
//         the head at the turn's first blind change.
//   - ServerModel: the committed files, the change rows, the claims, and the commit function.
//     A commit applies all of the turn or nothing. It is refused for the first rule it breaks,
//     in this order: a claim of another session (`path_claimed`); then each mutation in order
//     (destination hash, rename source, source hash, symlink target); then the quota
//     (`quota_exceeded`); then a path that is a file and a directory (`invalid_argument`).

// ---------------------------------------------------------------------------------------------
// The one reader of FV_SEED and FV_RUNS (R1, AC19). Every model test file calls it once.

export const DEFAULT_SEED = 20261224;
/** K1: the run count of each store kind. */
export const K1_RUNS = { memory: 150, dbAdapter: 150, databaseUrl: 40, rls: 40 } as const;
export type StoreKind = keyof typeof K1_RUNS;

export interface FvConfig {
  seed: number;
  runs: Record<StoreKind, number>;
}

function positiveInteger(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(n)) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

/** Reads FV_SEED and FV_RUNS. FV_RUNS replaces the run count of every store kind. */
export function readFvConfig(env: Record<string, string | undefined> = process.env): FvConfig {
  const seed = positiveInteger("FV_SEED", env.FV_SEED) ?? DEFAULT_SEED;
  const runs = positiveInteger("FV_RUNS", env.FV_RUNS);
  return {
    seed,
    runs: {
      memory: runs ?? K1_RUNS.memory,
      dbAdapter: runs ?? K1_RUNS.dbAdapter,
      databaseUrl: runs ?? K1_RUNS.databaseUrl,
      rls: runs ?? K1_RUNS.rls,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Operations

export const PATHS = ["a", "a/b", "c", "d", "e"] as const;
export const LINK_TARGETS = [...PATHS, "../x"] as const;
export const CLAIM_PATTERNS = ["a*", "a/b", "c", "*"] as const;
/** Small, so that random runs reach the quota. */
export const QUOTA_BYTES = 64;
export const CLAIM_TTL_SECS = 3600;
export const SESSIONS = 3;

/** `none`: no expectedHash. `absent`: expectedHash null. `current`: the hash committed now. */
export type Expect = "none" | "absent" | "current";

export type Op =
  | { kind: "read"; session: number; path: string }
  | { kind: "write"; session: number; path: string; content: string; expect: Expect }
  | { kind: "delete"; session: number; path: string }
  | { kind: "rename"; session: number; from: string; to: string; copy: boolean; expect: Expect }
  | { kind: "symlink"; session: number; path: string; target: string }
  | { kind: "checkpoint"; session: number }
  | { kind: "claim"; session: number; pattern: string }
  | { kind: "release"; session: number; claim: number; by: "owner" | "other" | "none" }
  | { kind: "commit"; session: number; fault?: string }
  | { kind: "gc"; session: number; fault?: string };

export function showOp(op: Op): string {
  const who = `s${op.session}`;
  const exp = (e: Expect) => (e === "none" ? "" : `, expect ${e}`);
  switch (op.kind) {
    case "read":
      return `${who}.read(${op.path})`;
    case "write":
      return `${who}.write(${op.path}, ${op.content.length}b ${op.content[0]}${exp(op.expect)})`;
    case "delete":
      return `${who}.delete(${op.path})`;
    case "rename":
      return `${who}.rename(${op.from} -> ${op.to}${op.copy ? ", copy" : ""}${exp(op.expect)})`;
    case "symlink":
      return `${who}.symlink(${op.path} -> ${op.target})`;
    case "checkpoint":
      return `${who}.checkpoint(true)`;
    case "claim":
      return `${who}.claim(${op.pattern})`;
    case "release":
      return `${who}.release(claim #${op.claim}, by ${op.by})`;
    case "commit":
      return `${who}.commit(${op.fault ? `fault ${op.fault}` : ""})`;
    case "gc":
      return `gcBlobs(0${op.fault ? `, fault ${op.fault}` : ""})`;
  }
}

export const MAX_OPS = 40;
/**
 * Every run starts from 3 committed files (24 of the 64 bytes), so that reads, renames and the
 * quota meet real content: `a`, `c` and `d`, or `a/b`, `c` and `d`, so that a write of `a` meets
 * a file below it. The random operations follow; the shrinker never removes the prelude.
 */
export const PRELUDE_LENGTH = 4;
export function prelude(nested: boolean): Op[] {
  return [
    {
      kind: "write",
      session: 2,
      path: nested ? "a/b" : "a",
      content: "p".repeat(8),
      expect: "none",
    },
    { kind: "write", session: 2, path: "c", content: "q".repeat(8), expect: "none" },
    { kind: "write", session: 2, path: "d", content: "r".repeat(8), expect: "none" },
    { kind: "commit", session: 2 },
  ];
}

/** The generator of the BFS-44 model runs: `opArb` is one operation, `opsArb` a run. */
export function arbitraries(
  fc: FC,
  /** The most operations in one run, the prelude included. */
  maxOps: number = MAX_OPS,
): {
  opArb: FastCheck.Arbitrary<Op>;
  opsArb: FastCheck.Arbitrary<Op[]>;
} {
  // Biased toward two sessions and one path, so that random runs often make two turns meet.
  const session = fc.constantFrom(0, 0, 0, 1, 1, 1, 2);
  const path = fc.constantFrom("a", "a", "a", "a/b", "c", "c", "d", "e");
  // Mostly small writes, so that most commits land and turns meet; some large ones reach the quota.
  const content = fc
    .tuple(
      fc.constantFrom("x", "y", "z"),
      fc.oneof(
        { weight: 3, arbitrary: fc.integer({ min: 1, max: 8 }) },
        // With the 24 bytes of the prelude, one large write of a new path can pass the quota.
        { weight: 1, arbitrary: fc.integer({ min: 36, max: 56 }) },
      ),
    )
    .map(([letter, size]) => letter.repeat(size));
  const expect = fc.constantFrom<Expect>("none", "none", "absent", "current");

  const opArb: FastCheck.Arbitrary<Op> = fc.oneof(
    { weight: 3, arbitrary: fc.record({ kind: fc.constant("read" as const), session, path }) },
    {
      weight: 6,
      arbitrary: fc.record({ kind: fc.constant("write" as const), session, path, content, expect }),
    },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("delete" as const), session, path }) },
    {
      weight: 4,
      arbitrary: fc.record({
        kind: fc.constant("rename" as const),
        session,
        from: path,
        to: path,
        copy: fc.boolean(),
        expect,
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant("symlink" as const),
        session,
        path,
        target: fc.constantFrom(...LINK_TARGETS),
      }),
    },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant("checkpoint" as const), session }) },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant("claim" as const),
        session,
        // Narrow patterns more often than `*`, which claims nearly every path at once.
        pattern: fc.constantFrom("a*", "a*", "c", "c", "a/b", "*"),
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant("release" as const),
        session,
        claim: fc.nat({ max: 3 }),
        by: fc.constantFrom("owner" as const, "other" as const, "none" as const),
      }),
    },
    { weight: 4, arbitrary: fc.record({ kind: fc.constant("commit" as const), session }) },
  );

  const opsArb = fc
    .tuple(
      fc.constantFrom(false, false, true),
      fc.array(opArb, { minLength: 1, maxLength: Math.max(1, maxOps - PRELUDE_LENGTH) }),
    )
    .map(([nested, ops]) => [...prelude(nested), ...ops]);
  return { opArb, opsArb };
}

// ---------------------------------------------------------------------------------------------
// Paths, globs and symlinks, as the Rust and SQL code compute them

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

type Resolved = { ok: true; path: string } | { ok: false; code: string };

/** `resolve_symlink_rel` of crates/brainfs-core/src/vfs.rs, for the targets the generator makes. */
export function resolveSymlink(link: string, target: string, ctx: "read" | "write"): Resolved {
  const violation: Resolved = {
    ok: false,
    code: ctx === "read" ? "outside_read_roots" : "outside_write_rule",
  };
  if (target === "" || target.startsWith("/")) return violation;
  const slash = link.lastIndexOf("/");
  const stack = slash < 0 ? [] : link.slice(0, slash).split("/");
  const trimmed = target.endsWith("/") ? target.slice(0, -1) : target;
  let seenNormal = false;
  for (const seg of trimmed.split("/")) {
    if (seg === "" || seg === ".") return { ok: false, code: "invalid_argument" };
    if (seg === "..") {
      if (seenNormal || stack.pop() === undefined) return violation;
    } else {
      seenNormal = true;
      stack.push(seg);
    }
  }
  return { ok: true, path: stack.join("/") };
}

/** `app_glob_matches` for the claim patterns of the generator: `*` stays inside one segment. */
export function globMatches(pattern: string, p: string): boolean {
  const pat = pattern.startsWith("/") ? pattern : `/${pattern}`;
  const rx = pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
  return new RegExp(`^${rx}$`).test(`/${p}`);
}

const OVERLAP_PROBES = [...PATHS, "ab", "a/c", "x"];
/** `app_patterns_overlap`: two patterns overlap when one path matches both. */
export function patternsOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  return OVERLAP_PROBES.some((p) => globMatches(a, p) && globMatches(b, p));
}

// ---------------------------------------------------------------------------------------------
// The server half: app_commit_fs_turn_impl, app_claim_paths and app_release_claim

interface FileRow {
  content: string;
  symlink: string | null;
  commitId: number;
}

interface ChangeRow {
  commitId: number;
  path: string;
  prev: string | null;
  op: "write" | "rename" | "delete";
}

/** The commits of one (session, turn): its checkpoints, then its final commit. */
interface CommitRow {
  owner: string;
  checkpointSeq: number;
  superseded: boolean;
}

interface ClaimRow {
  id: number;
  session: string;
  pattern: string;
}

export interface Mutation {
  op: "write" | "rename" | "delete";
  path: string;
  from: string | null;
  copy: boolean;
  checkExpected: boolean;
  expected: string | null;
  checkSource: boolean;
  sourceExpected: string | null;
  /** `null` on a rename that takes the bytes of its source. */
  content: string | null;
  symlink: string | null;
}

export type CommitResult =
  | { code: "ok"; usedBytes: number; commitId: number; parentCommitId: number }
  | { code: string };

export class ServerModel {
  readonly files = new Map<string, FileRow>();
  readonly changes: ChangeRow[] = [];
  readonly claims: ClaimRow[] = [];
  private readonly commits = new Map<number, CommitRow>();
  head = 0;
  private nextClaimId = 0;

  constructor(readonly maxBytes: number) {}

  /** A copy of the whole state, for a commit whose outcome a fault hid (BFS-51 R1). */
  saveState(): string {
    return JSON.stringify({
      files: [...this.files],
      changes: this.changes,
      claims: this.claims,
      commits: [...this.commits],
      head: this.head,
      nextClaimId: this.nextClaimId,
    });
  }

  restoreState(saved: string): void {
    const s = JSON.parse(saved) as {
      files: [string, FileRow][];
      changes: ChangeRow[];
      claims: ClaimRow[];
      commits: [number, CommitRow][];
      head: number;
      nextClaimId: number;
    };
    this.files.clear();
    for (const [k, v] of s.files) this.files.set(k, v);
    this.changes.splice(0, this.changes.length, ...s.changes);
    this.claims.splice(0, this.claims.length, ...s.claims);
    this.commits.clear();
    for (const [k, v] of s.commits) this.commits.set(k, v);
    this.head = s.head;
    this.nextClaimId = s.nextClaimId;
  }

  get usedBytes(): number {
    let total = 0;
    for (const f of this.files.values()) total += f.content.length;
    return total;
  }

  sha(p: string): string | null {
    const f = this.files.get(p);
    return f ? sha256Hex(f.content) : null;
  }

  claim(session: string, pattern: string): { code: string; claim?: ClaimRow } {
    for (const held of this.claims) {
      if (held.session !== session && patternsOverlap(pattern, held.pattern)) {
        return { code: "path_claimed" };
      }
    }
    this.nextClaimId += 1;
    const row = {
      id: this.nextClaimId,
      session,
      pattern: pattern.startsWith("/") ? pattern : `/${pattern}`,
    };
    this.claims.push(row);
    return { code: "ok", claim: row };
  }

  release(id: number, session: string | null): boolean {
    const i = this.claims.findIndex(
      (c) => c.id === id && (session === null || c.session === session),
    );
    if (i < 0) return false;
    this.claims.splice(i, 1);
    return true;
  }

  /**
   * One commit. `checkpointSeq` is 0 for the final commit of a turn and 1 or more for a
   * checkpoint; a final commit folds the change rows of its live checkpoints into its own.
   */
  commit(
    session: string,
    turn: string,
    base: number | null,
    muts: Mutation[],
    checkpointSeq = 0,
  ): CommitResult {
    const owner = `${session}\u0000${turn}`;
    const own = (commitId: number) => this.commits.get(commitId)?.owner === owner;
    const record = () => {
      this.head += 1;
      this.commits.set(this.head, { owner, checkpointSeq, superseded: false });
      return this.head;
    };
    if (muts.length === 0) {
      const parentCommitId = this.head;
      const commitId = record();
      if (checkpointSeq === 0) this.coalesce(owner, commitId, false);
      return { code: "ok", usedBytes: this.usedBytes, commitId, parentCommitId };
    }

    // The claims of another session, over every path a mutation changes, in mutation order.
    const others = this.claims.filter((c) => c.session !== session);
    for (const m of muts) {
      const touched = m.op === "rename" && !m.copy && m.from !== null ? [m.path, m.from] : [m.path];
      for (const p of touched) {
        if (others.some((c) => globMatches(c.pattern, p))) return { code: "path_claimed" };
      }
    }

    // Pass 1: each mutation against the files before the commit.
    const pre = this.files;
    for (const m of muts) {
      const cur = pre.get(m.path);
      if (m.checkExpected) {
        if (!cur) {
          if (m.expected !== null) return { code: "cas_conflict" };
        } else if (m.expected !== sha256Hex(cur.content)) {
          return { code: "cas_conflict" };
        }
      } else if (base !== null && this.head > base) {
        const changedFile = cur !== undefined && cur.commitId > base && !own(cur.commitId);
        const changedRow = this.changes.some(
          (c) => c.commitId > base && (c.path === m.path || c.prev === m.path) && !own(c.commitId),
        );
        if (changedFile || changedRow) return { code: "cas_conflict" };
      }
      if (m.op === "rename") {
        const src = m.from === null ? undefined : pre.get(m.from);
        if (!src) return { code: "not_found" };
        if (m.checkSource && m.sourceExpected !== sha256Hex(src.content)) {
          return { code: "cas_conflict" };
        }
        // A blind rename that carries the turn's own bytes (a write, then a rename) checks its
        // source against the turn base, as the stores do: a newer commit of the source by
        // another turn refuses it.
        if (!m.checkSource && !m.copy && m.content !== null && base !== null && this.head > base) {
          const from = m.from;
          const srcChanged = src.commitId > base && !own(src.commitId);
          const srcRow = this.changes.some(
            (c) => c.commitId > base && (c.path === from || c.prev === from) && !own(c.commitId),
          );
          if (srcChanged || srcRow) return { code: "cas_conflict" };
        }
        const target = m.symlink ?? src.symlink;
        if (target !== null && !resolveSymlink(m.path, target, "read").ok) {
          return { code: "invalid_argument" };
        }
      }
      if (m.op === "write" || (m.op === "rename" && m.content !== null)) {
        if (m.symlink !== null && !resolveSymlink(m.path, m.symlink, "read").ok) {
          return { code: "invalid_argument" };
        }
      }
    }

    // Pass 2: the deletes, then the upserts, then the quota, then the file-or-directory rule.
    const next = new Map(pre);
    const upsertPaths = new Set(muts.filter((m) => m.op !== "delete").map((m) => m.path));
    for (const m of muts) {
      if (m.op === "delete") next.delete(m.path);
      if (m.op === "rename" && !m.copy && m.from !== null && !upsertPaths.has(m.from)) {
        next.delete(m.from);
      }
    }
    const upserts: Array<[string, Omit<FileRow, "commitId">]> = [];
    for (const m of muts) {
      if (m.op === "write") {
        upserts.push([m.path, { content: m.content ?? "", symlink: m.symlink }]);
      } else if (m.op === "rename") {
        const src = pre.get(m.from ?? "");
        upserts.push([
          m.path,
          {
            content: m.content ?? src?.content ?? "",
            symlink: m.symlink ?? src?.symlink ?? null,
          },
        ]);
      }
    }
    for (const [p, row] of upserts) next.set(p, { ...row, commitId: Number.NaN });
    let used = 0;
    for (const f of next.values()) used += f.content.length;
    if (used > this.maxBytes) return { code: "quota_exceeded" };
    for (const p of upsertPaths) {
      for (const other of next.keys()) {
        if (other !== p && (p.startsWith(`${other}/`) || other.startsWith(`${p}/`))) {
          return { code: "invalid_argument" };
        }
      }
    }

    const parentCommitId = this.head;
    const commitId = record();
    for (const [p] of upserts) {
      const row = next.get(p);
      if (row) row.commitId = commitId;
    }
    for (const m of muts) {
      if (m.op === "delete") {
        if (pre.has(m.path))
          this.changes.push({ commitId, path: m.path, prev: null, op: "delete" });
      } else {
        this.changes.push({
          commitId,
          path: m.path,
          prev: m.op === "rename" ? m.from : null,
          op: m.op,
        });
      }
    }
    this.files.clear();
    for (const [p, row] of next) this.files.set(p, row);
    if (checkpointSeq === 0) this.coalesce(owner, commitId, true);
    return { code: "ok", usedBytes: this.usedBytes, commitId, parentCommitId };
  }

  /**
   * `app_commit_fs_turn_impl` coalescing: each change row of a live checkpoint of this turn
   * joins the final commit, unless another turn changed its path later, or this turn later
   * renamed away from it or deleted it. The empty-commit path only inserts; the other path
   * merges a rename origin into a row the final commit already has on that path.
   */
  private coalesce(owner: string, commitId: number, merge: boolean): void {
    const live = (id: number) => {
      const c = this.commits.get(id);
      return c !== undefined && c.owner === owner && c.checkpointSeq >= 1 && !c.superseded;
    };
    if (![...this.commits.keys()].some(live)) return;
    const own = (id: number) => this.commits.get(id)?.owner === owner;
    const candidates = this.changes
      .filter((cc) => live(cc.commitId))
      .filter(
        (cc) =>
          !this.changes.some(
            (ext) =>
              (ext.path === cc.path || ext.prev === cc.path) &&
              ext.commitId > cc.commitId &&
              !own(ext.commitId),
          ),
      )
      .filter(
        (cc) =>
          !this.changes.some(
            (self) =>
              own(self.commitId) &&
              self.commitId > cc.commitId &&
              (self.prev === cc.path || (self.path === cc.path && self.op === "delete")),
          ),
      )
      .sort((a, b) => {
        const sa = this.commits.get(a.commitId)?.checkpointSeq ?? 0;
        const sb = this.commits.get(b.commitId)?.checkpointSeq ?? 0;
        return sb - sa || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      });
    for (const cc of candidates) {
      const cur = this.changes.find((r) => r.commitId === commitId && r.path === cc.path);
      if (cur) {
        if (merge && cc.prev !== null && cur.op !== "delete") {
          cur.prev = cur.prev ?? cc.prev;
          if (cc.op === "rename" && cur.op === "write") cur.op = "rename";
        }
      } else {
        this.changes.push({ commitId, path: cc.path, prev: cc.prev, op: cc.op });
      }
    }
    for (const c of this.commits.values()) {
      if (c.owner === owner && c.checkpointSeq >= 1) c.superseded = true;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The client half: crates/brainfs-core/src/turn.rs

type OverlayEntry =
  | {
      kind: "present";
      content: string;
      symlink: string | null;
      renamedFrom: string | null;
      copy: boolean;
    }
  | { kind: "ref"; from: string; copy: boolean }
  | { kind: "deleted" };

type ReadResult = { code: "ok"; bytes: string } | { code: string };

const MAX_LINK_DEPTH = 16;

export class TurnModel {
  base: number | null = null;
  overlay = new Map<string, OverlayEntry>();
  readonly expected = new Map<string, string | null>();
  private readCache = new Map<string, FileRow>();
  private checkpointSeq = 0;
  private dirty = false;

  constructor(
    private readonly server: ServerModel,
    readonly session: string,
    readonly turn: string,
  ) {}

  private snapshotBase(): void {
    if (this.base === null) this.base = this.server.head;
  }

  private setDefault(p: string, sha: string | null): void {
    if (!this.expected.has(p)) this.expected.set(p, sha);
  }

  read(p: string, depth = 0): ReadResult {
    if (depth > MAX_LINK_DEPTH) return { code: "invalid_argument" };
    const hit = this.overlay.get(p);
    if (hit?.kind === "deleted") return { code: "not_found" };
    if (hit?.kind === "present") {
      if (hit.symlink === null) return { code: "ok", bytes: hit.content };
      const next = resolveSymlink(p, hit.symlink, "read");
      return next.ok ? this.read(next.path, depth + 1) : next;
    }
    if (hit?.kind === "ref") return this.readBase(p, hit.from, depth + 1);
    return this.readBase(p, p, depth);
  }

  private readBase(_logical: string, basePath: string, depth: number): ReadResult {
    let file = this.readCache.get(basePath);
    if (file) {
      this.setDefault(basePath, sha256Hex(file.content));
    } else {
      file = this.server.files.get(basePath);
      this.setDefault(basePath, file ? sha256Hex(file.content) : null);
      if (!file) return { code: "not_found" };
      this.readCache.set(basePath, file);
    }
    if (file.symlink === null) return { code: "ok", bytes: file.content };
    const next = resolveSymlink(basePath, file.symlink, "read");
    return next.ok ? this.read(next.path, depth + 1) : next;
  }

  write(p: string, content: string, symlink: string | null, expected?: string | null): string {
    if (expected === undefined && !this.expected.has(p)) this.snapshotBase();
    if (symlink !== null) {
      const r = resolveSymlink(p, symlink, "write");
      if (!r.ok) return r.code;
    }
    if (expected !== undefined) this.expected.set(p, expected);
    const prev = this.overlay.get(p);
    const renamedFrom =
      prev?.kind === "present"
        ? prev.renamedFrom
        : prev?.kind === "ref" && !prev.copy
          ? prev.from
          : null;
    this.overlay.set(p, { kind: "present", content, symlink, renamedFrom, copy: false });
    this.dirty = true;
    return "ok";
  }

  delete(p: string): string {
    if (!this.expected.has(p)) this.snapshotBase();
    this.overlay.set(p, { kind: "deleted" });
    this.dirty = true;
    return "ok";
  }

  rename(from: string, to: string, copy: boolean, expected?: string | null): string {
    if (from === to) {
      const ov = this.overlay.get(from);
      if (ov?.kind === "deleted") return "not_found";
      if (ov === undefined) {
        const src = this.server.files.get(from);
        if (!src) return "not_found";
        const sha = sha256Hex(src.content);
        if (expected !== undefined && expected !== sha) return "cas_conflict";
        this.setDefault(from, sha);
      }
      return "ok";
    }
    if (expected === undefined && !this.expected.has(to)) this.snapshotBase();
    if (expected !== undefined) this.expected.set(to, expected);
    const ov = this.overlay.get(from);
    if (ov?.kind === "deleted") return "not_found";
    if (ov?.kind === "present") {
      if (ov.symlink !== null) {
        const r = resolveSymlink(to, ov.symlink, "read");
        if (!r.ok) return r.code;
      }
      let origin = ov.renamedFrom;
      if (origin === null) {
        const known = this.expected.has(from)
          ? this.expected.get(from) !== null
          : this.server.files.has(from);
        origin = known ? from : null;
      }
      if (!copy) this.overlay.set(from, { kind: "deleted" });
      this.overlay.set(to, { ...ov, renamedFrom: origin, copy });
      this.dirty = true;
      return "ok";
    }
    if (ov?.kind === "ref") {
      const origin = this.server.files.get(ov.from);
      if (origin?.symlink != null) {
        const r = resolveSymlink(to, origin.symlink, "read");
        if (!r.ok) return r.code;
      }
      if (!copy) this.overlay.set(from, { kind: "deleted" });
      this.overlay.set(to, { kind: "ref", from: ov.from, copy });
      this.dirty = true;
      return "ok";
    }
    const src = this.server.files.get(from);
    if (!src) return "not_found";
    if (src.symlink !== null) {
      const r = resolveSymlink(to, src.symlink, "read");
      if (!r.ok) return r.code;
    }
    this.setDefault(from, sha256Hex(src.content));
    if (!copy) this.overlay.set(from, { kind: "deleted" });
    this.overlay.set(to, { kind: "ref", from, copy });
    this.dirty = true;
    return "ok";
  }

  /** `build_raw_mutations`: renames, then writes, then deletes, each in path order. */
  private mutations(
    overlay: Map<string, OverlayEntry>,
    cas: Map<string, string | null>,
  ): Mutation[] {
    const consumed = new Set<string>();
    for (const ov of overlay.values()) {
      if (ov.kind === "present" && ov.renamedFrom !== null && !ov.copy)
        consumed.add(ov.renamedFrom);
      if (ov.kind === "ref" && !ov.copy) consumed.add(ov.from);
    }
    const renames: Mutation[] = [];
    const writes: Mutation[] = [];
    const deletes: Mutation[] = [];
    const paths = [...overlay.keys()].sort();
    for (const p of paths) {
      const ov = overlay.get(p);
      if (!ov) continue;
      const base = {
        path: p,
        checkExpected: cas.has(p),
        expected: cas.get(p) ?? null,
        checkSource: false,
        sourceExpected: null,
        from: null,
        copy: false,
        content: null,
        symlink: null,
      };
      if (ov.kind === "present") {
        if (ov.renamedFrom !== null) {
          renames.push({
            ...base,
            op: "rename",
            from: ov.renamedFrom,
            copy: ov.copy,
            checkSource: cas.has(ov.renamedFrom),
            sourceExpected: cas.get(ov.renamedFrom) ?? null,
            content: ov.content,
            symlink: ov.symlink,
          });
        } else {
          writes.push({ ...base, op: "write", content: ov.content, symlink: ov.symlink });
        }
      } else if (ov.kind === "ref") {
        renames.push({
          ...base,
          op: "rename",
          from: ov.from,
          copy: ov.copy,
          checkSource: cas.has(ov.from),
          sourceExpected: cas.get(ov.from) ?? null,
        });
      } else if (!consumed.has(p)) {
        deletes.push({ ...base, op: "delete" });
      }
    }
    return [...renames, ...writes, ...deletes];
  }

  /** `checkpoint_if_due(true)`: `null` when there is nothing to checkpoint. */
  checkpoint(): CommitResult | null {
    if (!this.dirty || this.overlay.size === 0) return null;
    const pre = new Map(this.expected);
    for (const [p, ov] of this.overlay) {
      if (ov.kind === "present" && ov.renamedFrom === null && !this.expected.has(p)) {
        pre.set(p, this.server.sha(p));
      }
    }
    const snapshot = new Map(this.overlay);
    const muts = this.mutations(snapshot, this.expected);
    const seq = this.checkpointSeq + 1;
    // A checkpoint belongs to its turn: the server knows it by (session, turn), as the final commit.
    const res = this.server.commit(this.session, this.turn, this.base, muts, seq);
    if (res.code !== "ok") return res;
    for (const [p, ov] of snapshot) {
      if (ov.kind === "deleted") {
        this.expected.set(p, null);
      } else if (ov.kind === "present") {
        if (
          ov.renamedFrom !== null &&
          !ov.copy &&
          ov.renamedFrom !== p &&
          !snapshot.has(ov.renamedFrom)
        ) {
          this.expected.set(ov.renamedFrom, null);
        }
        this.expected.set(p, sha256Hex(ov.content));
      } else {
        if (!ov.copy && ov.from !== p && !snapshot.has(ov.from)) this.expected.set(ov.from, null);
        this.expected.set(p, pre.get(ov.from) ?? null);
      }
    }
    this.overlay = new Map();
    this.readCache = new Map();
    this.checkpointSeq = seq;
    this.dirty = false;
    return res;
  }

  commit(): CommitResult {
    return this.server.commit(
      this.session,
      this.turn,
      this.base,
      this.mutations(this.overlay, this.expected),
    );
  }
}

// ---------------------------------------------------------------------------------------------
// The runner

/** `codeOf` maps only BrainFsSdkError codes; any other error is a harness error. */
async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "ok";
  } catch (err) {
    const code = sdkErrorCode(err);
    if (code !== null) return code;
    throw err;
  }
}

/**
 * True when `err` is the fault that the runner armed: an `InjectedFault` of that point, or an
 * error whose message or cause names it (the store may wrap the wrapper's error). The closed
 * socket of `commit:socket` reaches the client as a connection error.
 */
function isInjected(err: unknown, fault: string): boolean {
  const texts: string[] = [];
  let e: unknown = err;
  for (let depth = 0; e !== null && e !== undefined && depth < 5; depth++) {
    texts.push(e instanceof Error ? `${e.name} ${e.message}` : String(e));
    e = (e as { cause?: unknown }).cause;
  }
  const text = texts.join("\n");
  if (text.includes(`injected fault ${fault}`)) return true;
  return (
    fault === "commit:socket" &&
    /Connection terminated|ECONNRESET|EPIPE|socket hang up|Client has encountered a connection error/i.test(
      text,
    )
  );
}

export class ModelMismatch extends Error {
  /** How many operations ran, the failing one included. Later operations play no part. */
  constructor(
    message: string,
    readonly opsRun: number,
    /** What the model gives and what the store gives, when one result differs. */
    readonly expected?: string,
    readonly actual?: string,
  ) {
    super(message);
    this.name = "ModelMismatch";
  }
}

/**
 * A store difference that a FINDING test pins (R2). The runner accepts the store's result only
 * when `matches` names the shape: the operation, the model's result and the store's result.
 */
export interface PinnedDifference {
  finding: string;
  matches(op: Op, model: string, store: string): boolean;
}

export interface RunOptions {
  /** Reads the tables after the last operation: the broken invariants, or none. */
  audit?: () => Promise<string[]>;
  /**
   * BFS-51 R1: arms the fault an operation names before the store call runs, and disarms it
   * after. A commit that fails while a fault is armed has an unknown outcome: the runner commits
   * the same turn once more, and resolves what is still unknown from the commit list.
   */
  arm?: (fault: string) => void;
  disarm?: () => void;
  /**
   * BFS-51 R1: the commit id of the turn's final commit in the commit list of the workspace, or
   * null when the list does not hold it. Without it, the runner reads the workspace head.
   */
  committed?: (ids: { sessionId: string; turnId: string }) => Promise<number | null>;
  pinned?: PinnedDifference[];
  maxBytes?: number;
  /** Counts each operation kind and result the run reached, for the report. */
  stats?: Map<string, number>;
}

function committedFromModel(server: ServerModel): string[] {
  return [...server.files]
    .map(([p, f]) => `${p}=${sha256Hex(f.content)}${f.symlink === null ? "" : ` -> ${f.symlink}`}`)
    .sort();
}

/**
 * Runs the operations on the workspace and on the model. Throws a ModelMismatch at the first
 * operation where they differ.
 */
export async function runAgainstModel(
  fs: BrainFs,
  ops: Op[],
  opts: RunOptions = {},
): Promise<void> {
  const server = new ServerModel(opts.maxBytes ?? QUOTA_BYTES);
  const open = new Map<
    number,
    {
      real: BrainFsTurn;
      model: TurnModel;
      ids: { sessionId: string; turnId: string };
    }
  >();
  const claims: Array<{ realId: string; modelId: number; session: string }> = [];
  let turnNo = 0;
  const trace: string[] = [];
  // RR2 FND76: every mismatch names both states, so a failure report can compare them.
  const fail = (what: string, expected: string, actual: string): never => {
    throw new ModelMismatch(
      `${what}\n  operations: ${trace.join("; ")}`,
      trace.length,
      expected,
      actual,
    );
  };
  // RR2 FND21: the store's commit ids map to the model's by order. A new commit gets a new id
  // above every earlier one; its parent and the head are the ids the map names.
  const realIdOf = new Map<number, number>([[0, 0]]);
  let newestReal = 0;
  const commitIds = (
    op: Op,
    what: string,
    want: CommitResult,
    out: { commitId: number; parentCommitId: number; headCommitId: number },
  ): void => {
    if (!("commitId" in want)) return;
    const seen = realIdOf.get(want.commitId);
    if (seen === undefined) {
      if (out.commitId <= newestReal || [...realIdOf.values()].includes(out.commitId)) {
        fail(
          `${showOp(op)}: ${what} returned commit id ${out.commitId}, not a new one`,
          `a commit id above ${newestReal}`,
          `commit id ${out.commitId}`,
        );
      }
      realIdOf.set(want.commitId, out.commitId);
      newestReal = out.commitId;
    } else if (seen !== out.commitId) {
      fail(
        `${showOp(op)}: ${what} returned commit id ${out.commitId}, the model's id maps to ${seen}`,
        `commit id ${seen}`,
        `commit id ${out.commitId}`,
      );
    }
    if (out.headCommitId !== out.commitId) {
      fail(
        `${showOp(op)}: ${what} returned head ${out.headCommitId} and commit ${out.commitId}`,
        `head ${out.commitId}`,
        `head ${out.headCommitId}`,
      );
    }
    // RR3 FND28: the parent maps too, the empty workspace's 0 included.
    const parent = realIdOf.get(want.parentCommitId);
    if (out.parentCommitId !== parent) {
      fail(
        `${showOp(op)}: ${what} returned parent ${out.parentCommitId}, the model's maps to ${parent}`,
        `parent ${parent}`,
        `parent ${out.parentCommitId}`,
      );
    }
  };
  const compare = (op: Op, what: string, model: string, store: string) => {
    const key = `${what} ${store.split(" ")[0]}`;
    opts.stats?.set(key, (opts.stats.get(key) ?? 0) + 1);
    if (model === store) return;
    if (opts.pinned?.some((d) => d.matches(op, model, store))) return;
    fail(`${what}: the model gives ${model}, the store gives ${store}`, model, store);
  };
  const turnOf = (s: number) => {
    let t = open.get(s);
    if (!t) {
      turnNo += 1;
      const sessionId = `s${s}`;
      const turnId = `t${turnNo}`;
      t = {
        real: fs.beginTurn({ sessionId, turnId }),
        model: new TurnModel(server, sessionId, turnId),
        ids: { sessionId, turnId },
      };
      open.set(s, t);
    }
    return t;
  };
  const expectedHash = (e: Expect, p: string): string | null | undefined => {
    if (e === "none") return undefined;
    if (e === "absent") return null;
    return server.sha(p) ?? sha256Hex("missing");
  };

  for (const op of ops) {
    trace.push(showOp(op));
    if (op.kind === "read") {
      const t = turnOf(op.session);
      const want = t.model.read(op.path);
      let bytes = "";
      const code = await codeOf(async () => {
        bytes = (await t.real.readFile(op.path)).toString("utf8");
      });
      const wantText =
        want.code === "ok" && "bytes" in want ? `ok ${JSON.stringify(want.bytes)}` : want.code;
      compare(op, "read", wantText, code === "ok" ? `ok ${JSON.stringify(bytes)}` : code);
    } else if (op.kind === "write") {
      const t = turnOf(op.session);
      const exp = expectedHash(op.expect, op.path);
      const want = t.model.write(op.path, op.content, null, exp);
      const got = await codeOf(() =>
        t.real.writeFile(op.path, op.content, exp === undefined ? {} : { expectedHash: exp }),
      );
      compare(op, "write", want, got);
    } else if (op.kind === "delete") {
      const t = turnOf(op.session);
      compare(
        op,
        "delete",
        t.model.delete(op.path),
        await codeOf(() => t.real.deleteFile(op.path)),
      );
    } else if (op.kind === "rename") {
      const t = turnOf(op.session);
      const exp = expectedHash(op.expect, op.to);
      const want = t.model.rename(op.from, op.to, op.copy, exp);
      const got = await codeOf(() =>
        t.real.renameFile(op.from, op.to, {
          copySource: op.copy,
          ...(exp === undefined ? {} : { expectedTargetHash: exp }),
        }),
      );
      compare(op, "rename", want, got);
    } else if (op.kind === "symlink") {
      const t = turnOf(op.session);
      const want = t.model.write(op.path, op.target, op.target);
      const got = await codeOf(() => t.real.writeSymlink(op.path, op.target));
      compare(op, "symlink", want, got);
    } else if (op.kind === "checkpoint") {
      const t = turnOf(op.session);
      const want = t.model.checkpoint();
      let got = "";
      const code = await codeOf(async () => {
        const out = await t.real.checkpoint(true);
        got = out === null ? "null" : `ok ${out.usedBytes}${out.idempotent ? " idempotent" : ""}`;
        if (out !== null && want !== null) commitIds(op, "checkpoint", want, out);
      });
      const wantText =
        want === null
          ? "null"
          : want.code === "ok" && "usedBytes" in want
            ? `ok ${want.usedBytes}`
            : want.code;
      compare(op, "checkpoint", wantText, code === "ok" ? got : code);
    } else if (op.kind === "claim") {
      const sessionId = `s${op.session}`;
      const want = server.claim(sessionId, op.pattern);
      let got: string;
      try {
        const made = await fs.claimPaths(sessionId, [op.pattern], CLAIM_TTL_SECS);
        got = made.map((c) => `ok ${c.pattern} ${c.sessionId}`).join(",");
        // RR3 FND29: a new claim gets an id no earlier claim had.
        for (const c of made) {
          if (claims.some((held) => held.realId === c.claimId)) {
            fail(
              `${showOp(op)}: claim id ${c.claimId} was already given to an earlier claim`,
              "a new claim id",
              `claim id ${c.claimId}`,
            );
          }
        }
        if (want.claim && made[0]) {
          claims.push({ realId: made[0].claimId, modelId: want.claim.id, session: sessionId });
        }
      } catch (err) {
        const code = sdkErrorCode(err);
        if (code === null) throw err;
        got = code;
      }
      compare(
        op,
        "claim",
        want.code === "ok" ? `ok ${want.claim?.pattern} ${sessionId}` : want.code,
        got,
      );
    } else if (op.kind === "release") {
      if (claims.length > 0) {
        const c = claims[op.claim % claims.length];
        if (c) {
          const owner = Number(c.session.slice(1));
          const by =
            op.by === "owner" ? c.session : op.by === "other" ? `s${(owner + 1) % SESSIONS}` : null;
          const want = server.release(c.modelId, by);
          const got = await fs.releaseClaim(c.realId, by ?? undefined);
          compare(op, "release", String(want), String(got));
        }
      }
    } else if (op.kind === "gc") {
      // BFS-51 R2: gc changes no live file; a failed object delete is reported and retried later.
      if (op.fault) opts.arm?.(op.fault);
      try {
        await fs.gcBlobs({ retainCommits: 0 });
      } catch (err) {
        // Only the armed fault is accepted: the error must come from the injected delete.
        const message = err instanceof Error ? err.message : String(err);
        if (!op.fault || !message.includes(`injected fault ${op.fault}`)) throw err;
      } finally {
        if (op.fault) opts.disarm?.();
      }
    } else {
      const t = turnOf(op.session);
      open.delete(op.session);
      const before = server.saveState();
      const want = t.model.commit();
      const wantText =
        want.code === "ok" && "usedBytes" in want ? `ok ${want.usedBytes}` : want.code;
      let got = "";
      const attempt = async (turn: BrainFsTurn) => {
        const out = await turn.commit("model test");
        got = `ok ${out.usedBytes}${out.idempotent ? " idempotent" : ""}`;
        commitIds(op, "commit", want, out);
      };
      if (!op.fault) {
        const code = await codeOf(() => attempt(t.real));
        compare(op, "commit", wantText, code === "ok" ? got : code);
      } else {
        // The first call runs with the fault armed. A refusal of the store is a result; any other
        // failure hides the outcome, so the turn is rebuilt and committed once more, exactly.
        opts.arm?.(op.fault);
        let first: string | null = null;
        try {
          first = await codeOf(() => attempt(t.real));
        } catch (err) {
          // A difference from the model is a failure, never an unknown outcome. Only the armed
          // fault hides the outcome: any other error is a fault of the store or the harness.
          if (err instanceof ModelMismatch || !isInjected(err, op.fault)) throw err;
          first = null;
        } finally {
          opts.disarm?.();
        }
        // A refusal is a result. A storage error hides the outcome: the replay settles it. The
        // replay must not follow a refusal: it rebuilds the turn on the current head.
        if (first === "storage_error") first = null;
        if (first !== null) {
          compare(op, "commit", wantText, first === "ok" ? got : first);
        } else {
          // The exact replay: the same turn, with its base, session, turn id and message. A
          // failed commit leaves the turn open, so it commits once more.
          let replayed: string | null;
          // No fault is armed for the replay: an error that is no refusal of the store fails the
          // run.
          replayed = await codeOf(() => attempt(t.real));
          if (replayed === "storage_error") replayed = null;
          if (replayed !== null) {
            compare(
              op,
              "commit",
              wantText,
              replayed === "ok" ? got.replace(" idempotent", "") : replayed,
            );
          } else {
            // Both replies are lost: the commit list says whether the commit landed (AC29).
            let landed: number | null;
            if (opts.committed) {
              landed = await opts.committed(t.ids);
            } else {
              const stat = await fs.stat();
              landed = stat.headCommitId > newestReal ? stat.headCommitId : null;
            }
            if (landed !== null) {
              if (!("commitId" in want)) {
                return fail(
                  `${showOp(op)}: a hidden commit landed, the model refuses it with ${want.code}`,
                  want.code,
                  `commit ${landed}`,
                );
              }
              realIdOf.set(want.commitId, landed);
              newestReal = landed;
            } else {
              server.restoreState(before);
            }
          }
        }
      }
    }

    // The committed state, as a reader outside any turn sees it.
    const listed = (await fs.listFiles())
      .map(
        (f) => `${f.path}=${f.sha256}${f.symlinkTarget === null ? "" : ` -> ${f.symlinkTarget}`}`,
      )
      .sort();
    const wanted = committedFromModel(server);
    if (listed.join("\n") !== wanted.join("\n")) {
      fail(
        `committed files: the model has [${wanted.join(", ")}], the store has [${listed.join(", ")}]`,
        wanted.join("\n"),
        listed.join("\n"),
      );
    }
    const stat = await fs.stat();
    if (stat.usedBytes !== server.usedBytes) {
      fail(
        `usedBytes: the model has ${server.usedBytes}, the store has ${stat.usedBytes}`,
        String(server.usedBytes),
        String(stat.usedBytes),
      );
    }
    // RR3 FND28: the stored head is the commit the model's head maps to.
    const head = realIdOf.get(server.head);
    if (stat.headCommitId !== head) {
      fail(
        `headCommitId: the model's head maps to ${head}, the store has ${stat.headCommitId}`,
        String(head),
        String(stat.headCommitId),
      );
    }
    // RR1 FND10: the bytes of every regular file, after every operation, in one read.
    const regular = [...server.files].filter(([, f]) => f.symlink === null);
    const contents = await fs.readFiles(regular.map(([p]) => p));
    regular.forEach(([p, f], i) => {
      const bytes = contents[i]?.toString("utf8");
      if (bytes !== f.content) {
        fail(
          `content of ${p}: the model has ${JSON.stringify(f.content)}, the store has ${JSON.stringify(bytes)}`,
          f.content,
          bytes === undefined ? "(no file)" : bytes,
        );
      }
    });
  }

  const broken = opts.audit ? await opts.audit() : [];
  if (broken.length > 0) {
    fail(
      `fsck found broken invariants:\n  ${broken.join("\n  ")}`,
      "no broken invariant",
      broken.join("\n"),
    );
  }
}

// ---------------------------------------------------------------------------------------------
// fast-check glue

export type ModelRunDetails = FastCheck.RunDetails<[Op[]]> & {
  /** Every error other than a ModelMismatch, from any run or shrink attempt (RR1 FND11). */
  harnessErrors: string[];
};

/**
 * Runs `predicate` over generated operations and returns the run details: a failure is a
 * result here, not a throw. A thrown error that is not a ModelMismatch is a harness error,
 * recorded even when shrinking later ends on a ModelMismatch.
 */
export async function checkProperty(
  fc: FC,
  predicate: (ops: Op[]) => Promise<void>,
  params: FastCheck.Parameters<[Op[]]>,
  opsArb: FastCheck.Arbitrary<Op[]> = arbitraries(fc).opsArb,
): Promise<ModelRunDetails> {
  const harnessErrors: string[] = [];
  const prop = fc.asyncProperty(opsArb, async (ops: Op[]) => {
    try {
      await predicate(ops);
    } catch (err) {
      if (!(err instanceof ModelMismatch)) harnessErrors.push(String(err));
      throw err;
    }
  });
  let details: FastCheck.RunDetails<[Op[]]> | undefined;
  const plugin: FastCheck.Plugin<[Op[]]> = () => ({
    onAllRunsComplete: (d) => {
      details = d;
    },
  });
  await fc.assert(prop, { ...params, plugins: [plugin] }).catch(() => undefined);
  if (!details) throw new Error("fast-check reported no run details");
  return Object.assign(details, { harnessErrors });
}

export interface FindVerdict {
  /** The shrunk counterexample, up to the failing operation. */
  ops: Op[];
  found: boolean;
  pristinePasses: boolean;
  harnessError: string | null;
}

/**
 * The verdict of a seeded bug (R6). It is found only when the property failed with a model
 * difference, no run or shrink attempt raised another error, and the shrunk counterexample
 * passes on the pristine SQL. Any other error, the replay's included, is a harness error.
 */
export async function judgeFind(
  details: ModelRunDetails,
  replayPristine: (ops: Op[]) => Promise<void>,
): Promise<FindVerdict> {
  const failure = details.errorInstance;
  const opsRun = failure instanceof ModelMismatch ? failure.opsRun : undefined;
  const ops = (details.counterexample?.[0] ?? []).slice(0, opsRun);
  if (!details.failed) return { ops, found: false, pristinePasses: false, harnessError: null };
  const harnessError = !(failure instanceof ModelMismatch)
    ? String(failure)
    : (details.harnessErrors[0] ?? null);
  if (harnessError !== null) return { ops, found: false, pristinePasses: false, harnessError };
  try {
    await replayPristine(ops);
    return { ops, found: true, pristinePasses: true, harnessError: null };
  } catch (err) {
    if (err instanceof ModelMismatch) {
      return { ops, found: false, pristinePasses: false, harnessError: null };
    }
    return {
      ops,
      found: false,
      pristinePasses: false,
      harnessError: `pristine replay: ${String(err)}`,
    };
  }
}

/** The report line of a failed run: the seed, the shrunk operations up to the failing one, why. */
export function describeFailure(details: ModelRunDetails): string {
  const failure = details.errorInstance as { opsRun?: number; message?: string } | null;
  const ops = (details.counterexample?.[0] ?? []).slice(0, failure?.opsRun);
  return [
    `seed ${details.seed}, run ${details.numRuns}, ${details.numShrinks} shrinks`,
    `shortest counterexample: ${ops.map(showOp).join("; ")}`,
    String(failure?.message ?? details.errorInstance ?? "")
      .split("\n")
      .filter((line) => !line.startsWith("  operations: "))
      .join("\n"),
    ...details.harnessErrors.map((e) => `harness error: ${e}`),
  ].join("\n");
}

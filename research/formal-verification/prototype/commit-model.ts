import { createHash } from "node:crypto";
import type { BrainFs, BrainFsTurn } from "@braingrid/brainfs";
import * as fc from "fast-check";

// A reference model of the brainfs turn and commit protocol, and a runner that drives the real
// SDK and the model with the same operations and stops at the first difference.
//
// The model is the specification, in about 100 lines:
//   - A turn buffers writes and deletes. Nothing is visible to another turn before the commit.
//   - A turn remembers, for each path, what it expects to find at commit time:
//       * a path it READ: the content it read (compare-and-set on the hash);
//       * a path it wrote with `expectedHash: null`: the path does not exist;
//       * a path it wrote BLIND: no other turn changed the path after the turn's base commit.
//         The base commit is the head of the workspace at the turn's first blind write.
//   - A commit applies all of the turn or nothing. It is refused, in this order, for a
//     compare-and-set conflict, for the quota, and for a path that is a file and a directory.

export const PATHS = ["a", "a/b", "c", "d"] as const;
/** Small, so that random runs reach the quota. */
export const QUOTA_BYTES = 64;

export type Op =
  | { kind: "read"; session: number; path: string }
  | { kind: "write"; session: number; path: string; content: string; createOnly: boolean }
  | { kind: "delete"; session: number; path: string }
  | { kind: "commit"; session: number };

export function showOp(op: Op): string {
  const who = `s${op.session}`;
  if (op.kind === "read") return `${who}.read(${op.path})`;
  if (op.kind === "delete") return `${who}.delete(${op.path})`;
  if (op.kind === "commit") return `${who}.commit()`;
  return `${who}.write(${op.path}, ${op.content.length}b${op.createOnly ? ", expect absent" : ""})`;
}

// Biased toward two sessions and one path, so that random runs often make two turns meet.
const session = fc.constantFrom(0, 0, 0, 1, 1, 1, 2);
const path = fc.constantFrom("a", "a", "a", "a", "a/b", "c", "c", "d");
const content = fc
  .tuple(fc.constantFrom("x", "y", "z"), fc.integer({ min: 1, max: 30 }))
  .map(([letter, size]) => letter.repeat(size));

export const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("read" as const), session, path }) },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("write" as const),
      session,
      path,
      content,
      createOnly: fc.constant(false),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("write" as const),
      session,
      path,
      content,
      createOnly: fc.constant(true),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("delete" as const), session, path }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("commit" as const), session }) },
);

export const opsArb = fc.array(opArb, { minLength: 1, maxLength: 40 });

type CommitResult = "ok" | "cas_conflict" | "quota_exceeded" | "invalid_argument";

/** `null` in the overlay is a delete; `null` in `expected` is "the path does not exist". */
class TurnModel {
  base: number | null = null;
  readonly expected = new Map<string, string | null>();
  readonly overlay = new Map<string, string | null>();
  readonly readCache = new Map<string, string>();
}

export class WorkspaceModel {
  readonly files = new Map<string, string>();
  /** The commit number of the last change of each path. */
  readonly lastChange = new Map<string, number>();
  head = 0;

  /** `pathRuleFirst`: the in-memory store checks the file-or-directory rule before the quota. */
  constructor(private readonly pathRuleFirst = false) {}

  get usedBytes(): number {
    let total = 0;
    for (const c of this.files.values()) total += c.length;
    return total;
  }

  read(turn: TurnModel, p: string): string | null {
    if (turn.overlay.has(p)) return turn.overlay.get(p) ?? null;
    const cached = turn.readCache.get(p);
    if (cached !== undefined) return cached;
    const current = this.files.get(p) ?? null;
    if (!turn.expected.has(p)) turn.expected.set(p, current);
    if (current !== null) turn.readCache.set(p, current);
    return current;
  }

  private snapshotBase(turn: TurnModel, p: string): void {
    if (!turn.expected.has(p) && turn.base === null) turn.base = this.head;
  }

  write(turn: TurnModel, p: string, c: string, createOnly: boolean): void {
    if (createOnly) turn.expected.set(p, null);
    else this.snapshotBase(turn, p);
    turn.overlay.set(p, c);
  }

  delete(turn: TurnModel, p: string): void {
    this.snapshotBase(turn, p);
    turn.overlay.set(p, null);
  }

  commit(turn: TurnModel): CommitResult {
    for (const p of turn.overlay.keys()) {
      if (turn.expected.has(p)) {
        if ((turn.expected.get(p) ?? null) !== (this.files.get(p) ?? null)) return "cas_conflict";
      } else if (turn.base !== null && (this.lastChange.get(p) ?? 0) > turn.base) {
        return "cas_conflict";
      }
    }
    const next = new Map(this.files);
    for (const [p, c] of turn.overlay) {
      if (c === null) next.delete(p);
      else next.set(p, c);
    }
    let used = 0;
    for (const c of next.values()) used += c.length;
    const overQuota = used > QUOTA_BYTES;
    let fileAndDirectory = false;
    for (const [p, c] of turn.overlay) {
      if (c === null) continue;
      for (const other of next.keys()) {
        if (other.startsWith(`${p}/`) || p.startsWith(`${other}/`)) fileAndDirectory = true;
      }
    }
    // Finding F1: the two stores name a different error when a commit breaks both rules.
    if (this.pathRuleFirst && fileAndDirectory) return "invalid_argument";
    if (overQuota) return "quota_exceeded";
    if (fileAndDirectory) return "invalid_argument";
    this.head += 1;
    for (const [p, c] of turn.overlay) {
      if (c !== null || this.files.has(p)) this.lastChange.set(p, this.head);
    }
    this.files.clear();
    for (const [p, c] of next) this.files.set(p, c);
    return "ok";
  }
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "ok";
  } catch (err) {
    return String((err as { code?: string }).code ?? (err as Error).message);
  }
}

export class ModelMismatch extends Error {
  /** How many operations ran, the failing one included. Later operations play no part. */
  constructor(
    message: string,
    readonly opsRun: number,
  ) {
    super(message);
  }
}

/**
 * Runs the operations on the real workspace and on the model. Throws a ModelMismatch at the
 * first operation where they differ. `audit` reads the tables after the last operation.
 */
export async function runAgainstModel(
  fs: BrainFs,
  ops: Op[],
  audit: () => Promise<string[]>,
  opts: { pathRuleFirst?: boolean } = {},
): Promise<void> {
  const model = new WorkspaceModel(opts.pathRuleFirst ?? false);
  const open = new Map<number, { real: BrainFsTurn; model: TurnModel }>();
  let turnNo = 0;
  const trace: string[] = [];
  const fail = (what: string): never => {
    throw new ModelMismatch(`${what}\n  after: ${trace.join("; ")}`, trace.length);
  };
  const turnOf = (s: number) => {
    let t = open.get(s);
    if (!t) {
      turnNo += 1;
      t = {
        real: fs.beginTurn({ sessionId: `s${s}`, turnId: `t${turnNo}` }),
        model: new TurnModel(),
      };
      open.set(s, t);
    }
    return t;
  };

  for (const op of ops) {
    trace.push(showOp(op));
    const t = turnOf(op.session);
    if (op.kind === "read") {
      const want = model.read(t.model, op.path);
      let got: string | null = null;
      const code = await codeOf(async () => {
        got = (await t.real.readFile(op.path)).toString("utf8");
      });
      if (want === null ? code !== "not_found" : code !== "ok" || got !== want) {
        fail(`read: the model has ${JSON.stringify(want)}, brainfs gave ${code} ${got ?? ""}`);
      }
    } else if (op.kind === "write") {
      model.write(t.model, op.path, op.content, op.createOnly);
      const code = await codeOf(() =>
        t.real.writeFile(op.path, op.content, op.createOnly ? { expectedHash: null } : {}),
      );
      if (code !== "ok") fail(`write: brainfs refused a buffered write with ${code}`);
    } else if (op.kind === "delete") {
      model.delete(t.model, op.path);
      const code = await codeOf(() => t.real.deleteFile(op.path));
      if (code !== "ok") fail(`delete: brainfs refused a buffered delete with ${code}`);
    } else {
      open.delete(op.session);
      const want = model.commit(t.model);
      const got = await codeOf(() => t.real.commit("model test"));
      if (got !== want) fail(`commit: the model says ${want}, brainfs says ${got}`);

      // The committed state, as any other reader sees it.
      const listed = (await fs.listFiles()).map((f) => `${f.path}=${f.sha256}`).sort();
      const wanted = [...model.files].map(([p, c]) => `${p}=${sha256Hex(c)}`).sort();
      if (listed.join("\n") !== wanted.join("\n")) {
        fail(`committed files differ: the model has [${wanted}], brainfs has [${listed}]`);
      }
      for (const [p, c] of model.files) {
        const bytes = (await fs.readFile(p)).toString("utf8");
        if (bytes !== c) fail(`content of ${p} differs from the model`);
      }
      const stat = await fs.stat();
      if (stat.usedBytes !== model.usedBytes) {
        fail(`usedBytes: the model has ${model.usedBytes}, brainfs has ${stat.usedBytes}`);
      }
    }
  }

  const broken = await audit();
  if (broken.length > 0) fail(`fsck found broken invariants:\n  ${broken.join("\n  ")}`);
}

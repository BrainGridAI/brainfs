import { type BrainFsDbAdapter, type BrainFsObjectStore, BrainFsSdkError } from "../index.js";

// BFS-51 R1, R2, K1: wrappers that fail a database adapter or an object store at the commit
// points. A test reads the plan on each call, so it can arm the wrapper again between calls by
// setting `at` and `times`; the wrapper counts each fault it injected in `injected`.

/** The points of K1. */
export type FaultPoint =
  | "commit:before"
  | "commit:reply"
  | "commit:socket"
  | "object:put"
  | "object:put-slow"
  | "object:delete";

export const FAULT_POINTS: readonly FaultPoint[] = [
  "commit:before",
  "commit:reply",
  "commit:socket",
  "object:put",
  "object:put-slow",
  "object:delete",
];

/**
 * `{ at, times }` fails the named point `times` times (every time when `times` is not set).
 * `{ seed }` fails each call at a point of the wrapper with a probability of 1 in 4, in an order
 * that the seed fixes. The wrapper adds each fault it injects to `injected`.
 */
export type FaultPlan =
  | { at: FaultPoint | null; times?: number; injected?: Partial<Record<FaultPoint, number>> }
  | { seed: number; injected?: Partial<Record<FaultPoint, number>> };

/** The error a wrapper throws for an injected fault. It is not a refusal of the store. */
export class InjectedFault extends Error {
  constructor(readonly point: FaultPoint) {
    super(`brainfs testing: injected fault ${point}`);
    this.name = "InjectedFault";
  }
}

/** The delay of `object:put-slow`. */
export const SLOW_PUT_MS = 2_000;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function trigger(plan: FaultPlan, points: readonly FaultPoint[]): (point: FaultPoint) => boolean {
  const random = "seed" in plan ? mulberry32(plan.seed) : null;
  return (point) => {
    if (!points.includes(point)) return false;
    let fire: boolean;
    if (random) {
      fire = random() < 0.25;
    } else if ("at" in plan && plan.at === point) {
      if (plan.times === undefined) {
        fire = true;
      } else if (plan.times > 0) {
        plan.times -= 1;
        fire = true;
      } else {
        fire = false;
      }
    } else {
      fire = false;
    }
    if (fire) {
      plan.injected ??= {};
      plan.injected[point] = (plan.injected[point] ?? 0) + 1;
    }
    return fire;
  };
}

/** A `pg.PoolClient`: what `commit:socket` needs from `connect()`. */
interface SocketClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  release(err?: boolean | Error): void;
  on?(event: "error", listener: (err: Error) => void): unknown;
  connection?: {
    stream?: { destroy(): void; pause(): unknown; resume?(): unknown; writableLength?: number };
  };
}

/** Takes back a fault that `trigger` counted but that did not happen. */
function uncount(plan: FaultPlan, point: FaultPoint): void {
  const n = plan.injected?.[point];
  if (plan.injected && n !== undefined) plan.injected[point] = n - 1;
  if ("at" in plan && plan.at === point && plan.times !== undefined) plan.times += 1;
}

const COMMIT_STATEMENT = /\bapp_commit_fs_turn\s*\(/;

/**
 * Wraps the `query` of a `dbAdapter`. The commit statement (`app_commit_fs_turn`) fails before it
 * is sent (`commit:before`), runs and loses its reply (`commit:reply`), or runs on a client of its
 * own whose socket closes after the statement is written (`commit:socket`, which needs
 * `connect()`, as a `pg.Pool` has). The result has `query` only, so a `connectionString` of
 * `inner` never takes the place of the wrapped `query`.
 */
export function faultyDbAdapter(
  inner: BrainFsDbAdapter & { connect?: () => Promise<unknown> },
  plan: FaultPlan,
): BrainFsDbAdapter {
  const query = inner.query;
  if (typeof query !== "function") {
    throw new BrainFsSdkError(
      "invalid_argument",
      "faultyDbAdapter needs an adapter with query(sql, params)",
    );
  }
  const canSocket = typeof inner.connect === "function";
  if ("at" in plan && plan.at === "commit:socket" && !canSocket) {
    throw new BrainFsSdkError(
      "invalid_argument",
      "the fault commit:socket needs an adapter with connect(), such as a pg.Pool",
    );
  }
  const points: FaultPoint[] = ["commit:before", "commit:reply"];
  if (canSocket) points.push("commit:socket");
  const fires = trigger(plan, points);
  return {
    query: async (sql, params) => {
      if (!COMMIT_STATEMENT.test(sql)) return query.call(inner, sql, params);
      if (fires("commit:before")) throw new InjectedFault("commit:before");
      if (canSocket && fires("commit:socket")) {
        let client: SocketClient;
        try {
          client = (await inner.connect?.()) as SocketClient;
        } catch (err) {
          // RR2 FND78: no client, no socket: the fault did not happen.
          uncount(plan, "commit:socket");
          throw err;
        }
        const stream = client.connection?.stream;
        if (typeof stream?.destroy !== "function" || typeof stream.pause !== "function") {
          client.release();
          uncount(plan, "commit:socket");
          throw new BrainFsSdkError(
            "invalid_argument",
            "the fault commit:socket needs a client with a socket (connection.stream), as pg has",
          );
        }
        // The closed socket emits an error on the client; it is the injected fault, not a crash.
        client.on?.("error", () => undefined);
        // Stop reading first, so that the reply cannot arrive before the socket closes.
        stream.pause();
        const box: {
          settled: boolean;
          outcome: { value: { rows: Record<string, unknown>[] } } | { error: unknown };
        } = { settled: false, outcome: { error: new Error("brainfs testing: no reply") } };
        // The handlers are on the promise before any await, so an early rejection is handled.
        const running = client.query(sql, params).then(
          (value) => {
            box.settled = true;
            box.outcome = { value };
          },
          (error: unknown) => {
            box.settled = true;
            box.outcome = { error };
          },
        );
        // pg writes the statement inside query(); wait until the socket has sent it.
        for (let i = 0; i < 200 && (stream.writableLength ?? 0) > 0; i++) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        if ((stream.writableLength ?? 0) > 0) {
          // RR2 FND79: the statement is still in the buffer, so a close now is no fault after
          // the write. The call goes on as an ordinary query and counts no fault.
          stream.resume?.();
          await running;
          client.release();
          uncount(plan, "commit:socket");
          const done = box.outcome;
          if ("error" in done) throw done.error;
          return done.value;
        }
        await new Promise((resolve) => setImmediate(resolve));
        const replyFirst = box.settled;
        stream.destroy();
        await running;
        client.release(true);
        if (replyFirst) {
          // The reply came before the socket closed: no socket fault happened.
          uncount(plan, "commit:socket");
          const done = box.outcome;
          if ("error" in done) throw done.error;
          return done.value;
        }
        throw new InjectedFault("commit:socket");
      }
      const result = await query.call(inner, sql, params);
      if (fires("commit:reply")) throw new InjectedFault("commit:reply");
      return result;
    },
  };
}

/**
 * Wraps an object store: a put fails (`object:put`) or takes 2 s and then succeeds
 * (`object:put-slow`), and a delete fails (`object:delete`).
 */
export function faultyObjectStore(inner: BrainFsObjectStore, plan: FaultPlan): BrainFsObjectStore {
  const fires = trigger(plan, ["object:put", "object:put-slow", "object:delete"]);
  return {
    put: async (key, bytes) => {
      if (fires("object:put")) throw new InjectedFault("object:put");
      if (fires("object:put-slow")) await new Promise((r) => setTimeout(r, SLOW_PUT_MS));
      await inner.put(key, bytes);
    },
    get: (key) => inner.get(key),
    delete: async (key) => {
      if (fires("object:delete")) throw new InjectedFault("object:delete");
      await inner.delete(key);
    },
  };
}

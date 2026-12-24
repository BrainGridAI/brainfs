import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BrainFs, type BrainFsTurn } from "@braingrid/brainfs";
import { checkHistory, type HistoryEvent, runModel } from "@braingrid/brainfs/testing";
import { describe, expect, it } from "vitest";
import { QUOTA_BYTES, sha256Hex } from "../../packages/brainfs/dist/testing/model.js";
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

/** An in-memory store whose turns drop their second writeFile and report it as done. */
async function droppingStore(workspaceId: string): Promise<BrainFs> {
  const real = await BrainFs.open({ workspaceId, maxBytes: QUOTA_BYTES });
  const wrapTurn = (turn: BrainFsTurn) => {
    let writes = 0;
    return new Proxy(turn, {
      get(target, prop) {
        if (prop === "writeFile") {
          return async (...args: Parameters<BrainFsTurn["writeFile"]>) => {
            writes += 1;
            if (writes === 2) return;
            return target.writeFile(...args);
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
      runs: 100,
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
    // The shrunk run holds a turn with at least two writes, the one the wrapper drops.
    expect(failure.ops.filter((op) => op.includes("write")).length).toBeGreaterThanOrEqual(2);
    expect(failure.expected).toBeDefined();
    expect(failure.actual).toBeDefined();
    expect(failure.expected).not.toEqual(failure.actual);
    const pkg = JSON.parse(readFileSync(resolve(PKG_DIR, "package.json"), "utf8")) as {
      version: string;
    };
    expect(failure.version).toBe(pkg.version);
    expect(failure.replay).toContain(`seed: ${FV_NEXT.seed}`);
    expect(failure.replay).toMatch(/path: "[0-9:]+"/);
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
    expect(pkg.peerDependencies?.["fast-check"]).toBeDefined();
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

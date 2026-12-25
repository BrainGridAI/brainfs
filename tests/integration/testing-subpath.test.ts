import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BrainFs, type BrainFsDbAdapter, BrainFsSdkError } from "@braingrid/brainfs";
import { checkHistory, fsck, recordHistory, runModel } from "@braingrid/brainfs/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { QUOTA_BYTES, sha256Hex } from "../../packages/brainfs/dist/testing/model.js";
import { FV_NEXT } from "../support/fv-next-counts.js";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-51 R10, R11: the testing subpath on Postgres: runModel and fsck, the refusals of fsck,
// recordHistory on a real handle, and a packed install with no fast-check.

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const PKG_DIR = resolve(REPO_ROOT, "packages/brainfs");

let testDb: TestDatabase;
let databaseUrl = "";
let pool: pg.Pool;

function poolAdapter(p: pg.Pool): BrainFsDbAdapter {
  return {
    query: async (sql: string, params?: unknown[]) => {
      const res = params && params.length > 0 ? await p.query(sql, params) : await p.query(sql);
      const last = Array.isArray(res) ? res[res.length - 1] : res;
      return { rows: (last?.rows ?? []) as Record<string, unknown>[] };
    },
  };
}

async function refusal(run: () => Promise<unknown>): Promise<BrainFsSdkError> {
  let caught: unknown;
  try {
    await run();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(BrainFsSdkError);
  return caught as BrainFsSdkError;
}

describe("BFS-51 the testing subpath on Postgres", { timeout: 600_000 }, () => {
  beforeAll(async () => {
    testDb = await startTestPostgresContainer();
    databaseUrl = testDb.url;
    pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
    await BrainFs.open({ workspaceId: "bootstrap-testing-subpath", databaseUrl, migrate: true });
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(testDb);
  });

  it(`BFS-51 AC19: runModel on a dbAdapter store for ${FV_NEXT.testingRuns} runs, then fsck on each workspace`, async () => {
    const report = await runModel({
      open: (workspaceId) =>
        BrainFs.open({ workspaceId, dbAdapter: poolAdapter(pool), maxBytes: QUOTA_BYTES }),
      runs: FV_NEXT.testingRuns,
      seed: FV_NEXT.seed,
      workspacePrefix: "kernos-model",
    });
    expect(report.failure, JSON.stringify(report.failure)).toBeUndefined();
    expect(report.ok).toBe(true);
    expect(report.runs).toBe(FV_NEXT.testingRuns);
    expect(report.workspaceIds).toHaveLength(FV_NEXT.testingRuns);
    for (const workspaceId of report.workspaceIds) {
      const out = await fsck({ databaseUrl, workspaceId });
      expect(out.workspaceId).toBe(workspaceId);
      expect(out.broken, workspaceId).toEqual([]);
      expect(out.ok).toBe(true);
      expect(out.checked).toHaveLength(8);
    }
  });

  const token = "bfgw_kernos.not-a-real-token";
  const refusals: { label: string; options: () => Record<string, unknown> }[] = [
    {
      label: "a gateway token and a workspace id",
      options: () => ({ gatewayToken: token, workspaceId: "kernos" }),
    },
    {
      label: "a gateway token as databaseUrl",
      options: () => ({ databaseUrl: token, workspaceId: "kernos" }),
    },
    {
      label: "a database URL, a workspace id and a token",
      options: () => ({ databaseUrl, workspaceId: "kernos", token }),
    },
    {
      label: "a database URL, a workspace id and a dbAdapter",
      options: () => ({ databaseUrl, workspaceId: "kernos", dbAdapter: poolAdapter(pool) }),
    },
    { label: "a database URL and no workspace id", options: () => ({ databaseUrl }) },
  ];
  refusals.forEach((row, i) => {
    it(`BFS-51 AC23.${i + 1}: fsck with ${row.label} refuses with invalid_argument`, async () => {
      const err = await refusal(() => fsck(row.options() as Parameters<typeof fsck>[0]));
      expect(err.code).toBe("invalid_argument");
    });
  });

  it("BFS-51 AC32: recordHistory records each call of a wrapped handle and its turns", async () => {
    const real = await BrainFs.open({
      workspaceId: "kernos-history",
      dbAdapter: poolAdapter(pool),
    });
    const seed = real.beginTurn({ sessionId: "s0", turnId: "seed" });
    await seed.writeFile("a", "zero");
    await seed.commit("seed");

    const { fs, history } = recordHistory(real);
    const second = fs.beginTurn({ sessionId: "s2", turnId: "t2" });
    const first = fs.beginTurn({ sessionId: "s1", turnId: "t1" });
    const read = await second.readFile("a");
    await first.writeFile("a", "one");
    const checkpoint = await first.checkpoint(true);
    await first.writeFile("b", "bee");
    const commit = await first.commit("t1");
    await second.writeFile("a", "two", { expectedHash: sha256Hex(read.toString()) });
    const stale = await refusal(() => second.commit("t2"));
    // The second turn read "zero" and t1 then wrote "one": the store refuses it as stale.
    expect(stale.code).toBe("cas_conflict");
    await fs.readFiles(["a", "b"]);

    const events = history();
    expect(events.map((e) => [e.kind, e.turn, e.path ?? ""])).toEqual([
      ["read", "t2", "a"],
      ["write", "t1", "a"],
      ["checkpoint", "t1", ""],
      ["write", "t1", "b"],
      ["commit", "t1", ""],
      ["write", "t2", "a"],
      ["commit", "t2", ""],
      ["read", "", "a"],
      ["read", "", "b"],
    ]);
    // One counter: each call's seq is above the previous call's done, and done follows seq.
    for (const [i, e] of events.entries()) {
      expect(e.done).toBeGreaterThan(e.seq);
      const prev = events[i - 1];
      if (prev && !(prev.kind === "read" && e.kind === "read" && prev.seq === e.seq)) {
        expect(e.seq).toBeGreaterThan(prev.done);
      }
    }
    expect(events[0]?.sha256).toBe(sha256Hex("zero"));
    expect(events[2]).toMatchObject({ outcome: "ok", commitId: checkpoint?.commitId });
    expect(events[4]).toMatchObject({ outcome: "ok", commitId: commit.commitId });
    expect(events[6]?.outcome).toBe("cas_conflict");
    expect(events[6]?.commitId).toBeUndefined();
    const [ra, rb] = [events[7], events[8]];
    expect(ra?.seq).toBe(rb?.seq);
    expect(ra?.done).toBe(rb?.done);
    expect(ra?.sha256).toBe(sha256Hex("one"));
    expect(rb?.sha256).toBe(sha256Hex("bee"));

    const report = checkHistory(events);
    expect(report.lost).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("BFS-51 AC30: a packed install with no fast-check runs every export, and runModel refuses", () => {
    const dir = mkdtempSync(join(tmpdir(), "brainfs-testing-"));
    try {
      const pack = spawnSync("npm", ["pack", "--silent", "--pack-destination", dir], {
        cwd: PKG_DIR,
        encoding: "utf8",
      });
      expect(pack.status, pack.stderr).toBe(0);
      const tarball = readdirSync(dir).find((f) => f.endsWith(".tgz"));
      expect(tarball).toBeDefined();
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "app", type: "module" }));
      const install = spawnSync(
        "npm",
        ["install", "--offline", "--no-audit", "--no-fund", "--ignore-scripts", `./${tarball}`],
        { cwd: dir, encoding: "utf8" },
      );
      expect(install.status, install.stderr).toBe(0);
      // The platform package of a release holds the addon; this run puts the local build where
      // the SDK looks for one, next to the installed package.
      copyFileSync(
        join(PKG_DIR, "brainfs.node"),
        join(dir, "node_modules/@braingrid/brainfs/brainfs.node"),
      );
      writeFileSync(join(dir, "app.mjs"), APP_SCRIPT);
      const run = spawnSync(process.execPath, ["app.mjs"], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, DB_URL: databaseUrl },
        timeout: 120_000,
      });
      expect(run.status, run.stderr).toBe(0);
      const out = JSON.parse(run.stdout) as Record<string, unknown>;
      expect(out.fastCheck).toBe("not resolvable");
      expect(out.events).toBe(3);
      expect(out.history).toBe(true);
      expect(out.db).toEqual(["query"]);
      expect(out.objectPut).toBe("put");
      expect(out.fsck).toMatchObject({ workspaceId: "kernos-pack", ok: true, broken: [] });
      expect(out.runModel).toMatchObject({ name: "BrainFsSdkError", code: "invalid_argument" });
      expect((out.runModel as { message: string }).message).toContain("pnpm add -D fast-check");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** The application of AC30: it imports the installed package only. */
const APP_SCRIPT = `
import { createRequire } from "node:module";
import { BrainFs } from "@braingrid/brainfs";
import * as testing from "@braingrid/brainfs/testing";

const out = {};
try {
  createRequire(import.meta.url).resolve("fast-check");
  out.fastCheck = "resolvable";
} catch {
  out.fastCheck = "not resolvable";
}
const databaseUrl = process.env.DB_URL;
const real = await BrainFs.open({ workspaceId: "kernos-pack", databaseUrl });
const { fs, history } = testing.recordHistory(real);
const turn = fs.beginTurn({ sessionId: "s", turnId: "t1" });
await turn.writeFile("a", "one");
await turn.commit("t1");
await fs.readFile("a");
out.events = history().length;
out.history = testing.checkHistory(history()).ok;
out.db = Object.keys(testing.faultyDbAdapter({ query: async () => ({ rows: [] }) }, { at: null }));
const store = new Map();
const objects = testing.faultyObjectStore(
  { put: (k, b) => void store.set(k, b), get: (k) => store.get(k) ?? null, delete: (k) => void store.delete(k) },
  { at: null },
);
await objects.put("k", Buffer.from("x"));
out.objectPut = store.has("k") ? "put" : "missing";
out.fsck = await testing.fsck({ databaseUrl, workspaceId: "kernos-pack" });
try {
  await testing.runModel({ open: async () => real });
  out.runModel = "ran";
} catch (err) {
  out.runModel = { name: err.name, code: err.code, message: err.message };
}
process.stdout.write(JSON.stringify(out));
`;

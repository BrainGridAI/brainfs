import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BrainFs, type BrainFsObjectStore } from "@braingrid/brainfs";
import {
  createGatewayHandler,
  mintGatewayToken,
  revokeGatewaySession,
} from "@braingrid/brainfs/gateway";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { ident, withDatabase } from "./helpers/global-setup-postgres.js";
import { releaseRlsSuiteLock, takeRlsSuiteLock } from "./helpers/rls-suite-lock.js";

// BIGINT columns come back as numbers, as the Rust adapter expects.
pg.types.setTypeParser(20, (v: string) => Number(v));

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI_BIN = join(REPO_ROOT, "target/debug/brainfs");
const GW_SECRET = "bfs9-rls-gateway-secret-0123456789abcdef";
// A fresh password for each run, and every suite login expires 3 hours after the run starts, so a
// login that an interrupted run leaves on a shared server is neither guessable nor lasting.
const PW = randomBytes(18).toString("hex");
const ROLE_VALID_UNTIL = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
/** The comment the suite puts on each database and role it creates; it drops nothing else. */
const SUITE_MARK = "brainfs-bfs9-rls-suite";

const K1_TABLES = [
  "fs_workspaces",
  "fs_workspace_blobs",
  "fs_files",
  "fs_commits",
  "fs_commit_changes",
  "fs_path_claims",
  "fs_gateway_sessions",
  "fs_chunks",
] as const;
const CORE_K1_TABLES = K1_TABLES.filter((t) => t !== "fs_chunks");

const KERNOS_SECRET = "kernos-only";
const RIVAL_SECRET = "rival-only";
const S_IN_BYTES = Buffer.from("identical inline content shared by kernos and rival\n");
const S_OBJ_BYTES = patternBytes(300_000, 7);

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function patternBytes(size: number, seed: number): Buffer {
  const out = Buffer.alloc(size);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < size; i += 1) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

function angleEmbedding(theta: number): number[] {
  const v = new Array<number>(1536).fill(0);
  v[0] = Math.cos(theta);
  v[1] = Math.sin(theta);
  return v;
}

function vecLiteral(v: number[]): string {
  return `[${v.join(",")}]`;
}

class InMemoryObjectStore implements BrainFsObjectStore {
  readonly objects = new Map<string, Buffer>();
  failDeleteOnce = new Set<string>();

  put(key: string, bytes: Buffer | Uint8Array): void {
    this.objects.set(key, Buffer.from(bytes));
  }

  get(key: string): Buffer | null {
    return this.objects.get(key) ?? null;
  }

  delete(key: string): void {
    if (this.failDeleteOnce.delete(key)) {
      throw new Error(`injected objectStore.delete failure for ${key}`);
    }
    this.objects.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Containers and connections
// ---------------------------------------------------------------------------

// BFS-36: the suite runs on the run's shared Postgres server (helpers/global-setup-postgres.ts).
// Roles are cluster-wide, and brainfs_app and brainfs_admin have fixed names, so the suite holds
// a session advisory lock in the server's `postgres` database for its whole run: RLS suites of
// two runs on one server never overlap. It creates and drops only the databases and roles that
// it reserves below, and the reset drops them between sections that need a clean role state.

interface PgContainer {
  adminUrl: string;
  host: string;
  port: number;
}

const SUITE_DBS = [
  "rls_main",
  "rls_ac3",
  "rls_ac42",
  "rls_ac43",
  "rls_ac143",
  "rls_ac145",
  "rls_ac9",
  "rls_gc",
  "rls_pins",
  "rls_plan_off",
  "rls_plan_on",
  "rls_iso_a",
  "rls_iso_b",
  "rls_iso_c",
  "rls_hard_a",
  "rls_hard_off",
  "rls_hard_empty",
  "rls_hard_upgrade",
] as const;
type SuiteDb = (typeof SUITE_DBS)[number];

// Login roles first, then the group, then the brainfs roles they may hold.
const SUITE_ROLES = [
  "rls_migrator",
  "rls_tenant_app",
  "rls_gc_worker",
  "rls_ungranted",
  "rls_legacy_reader",
  "rls_plain",
  "rls_nogrants",
  "rls_reader",
  "rls_rotated",
  "rls_sneaky",
  "rls_group",
] as const;
const BRAINFS_ROLES = ["brainfs_app", "brainfs_admin"] as const;

function sharedServer(): PgContainer {
  const shared = inject("brainfsTestPg");
  if (!shared) {
    throw new Error("no shared test Postgres: run this file in the vitest integration project");
  }
  const u = new URL(shared.adminUrl);
  return { adminUrl: shared.adminUrl, host: u.hostname, port: Number(u.port || 5432) };
}

let lockClient: pg.Client | null = null;

async function takeSuiteLock(c: PgContainer): Promise<void> {
  lockClient = await takeRlsSuiteLock(c.adminUrl);
}

async function releaseSuiteLock(): Promise<void> {
  const client = lockClient;
  lockClient = null;
  await releaseRlsSuiteLock(client);
}

/** Puts the suite mark on each named role that exists. */
async function markRoles(c: PgContainer, roles: readonly string[]): Promise<void> {
  const su = superUrl(c, "postgres");
  for (const role of roles) {
    const exists = await sql(su, "SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
    if (exists.length > 0) {
      await sql(su, `COMMENT ON ROLE ${ident(role)} IS '${SUITE_MARK}'`);
    }
  }
}

/** Creates a suite login with the run's password, its expiry and the suite mark. */
async function createLoginRole(c: PgContainer, role: string, attrs: string): Promise<void> {
  await sql(
    superUrl(c, "postgres"),
    `CREATE ROLE ${ident(role)} LOGIN PASSWORD '${PW}' VALID UNTIL '${ROLE_VALID_UNTIL}' ${attrs}`,
  );
  await markRoles(c, [role]);
}

/**
 * Drops the given suite databases, then the given suite roles, then (with `brainfsRoles`)
 * brainfs_app and brainfs_admin. It drops only an object that carries the suite mark, so a
 * database or role of the same name that this suite did not create stays, and the reset fails
 * naming it. A role that still has a dependency elsewhere fails the drop and names it.
 */
async function resetSuite(
  c: PgContainer,
  opts: { dbs: readonly SuiteDb[]; roles: readonly string[]; brainfsRoles: boolean },
): Promise<void> {
  const su = superUrl(c, "postgres");
  const foreign: string[] = [];
  for (const db of opts.dbs) {
    const rows = await sql(
      su,
      "SELECT shobj_description(oid, 'pg_database') AS mark FROM pg_database WHERE datname = $1",
      [db],
    );
    if (rows.length === 0) continue;
    if (rows[0]?.mark !== SUITE_MARK) {
      foreign.push(`database ${db}`);
      continue;
    }
    await sql(su, `DROP DATABASE ${ident(db)} WITH (FORCE)`);
  }
  const roles = [...opts.roles, ...(opts.brainfsRoles ? BRAINFS_ROLES : [])];
  for (const role of roles) {
    const rows = await sql(
      su,
      "SELECT shobj_description(oid, 'pg_authid') AS mark FROM pg_roles WHERE rolname = $1",
      [role],
    );
    if (rows.length === 0) continue;
    if (rows[0]?.mark !== SUITE_MARK) {
      foreign.push(`role ${role}`);
      continue;
    }
    await sql(su, `DROP ROLE ${ident(role)}`);
  }
  if (foreign.length > 0) {
    throw new Error(
      `the RLS suite did not create ${foreign.join(", ")} on this server and drops nothing it did not create: run it on a server without them`,
    );
  }
}

const resetAll = (c: PgContainer) =>
  resetSuite(c, { dbs: SUITE_DBS, roles: SUITE_ROLES, brainfsRoles: true });

function superUrl(c: PgContainer, db: string): string {
  return withDatabase(c.adminUrl, db);
}

function roleUrl(c: PgContainer, role: string, db: string): string {
  return `postgresql://${role}:${PW}@${c.host}:${c.port}/${db}`;
}

async function withClient<T>(url: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function sql(
  url: string,
  text: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>[]> {
  return withClient(url, async (client) => (await client.query(text, params)).rows);
}

async function expectSqlState(p: Promise<unknown>, code: string): Promise<Error> {
  try {
    await p;
  } catch (err) {
    const e = err as Error & { code?: string };
    expect(e.code, `expected SQLSTATE ${code}, got ${e.code}: ${e.message}`).toBe(code);
    return e;
  }
  throw new Error(`expected SQLSTATE ${code}, but the statement succeeded`);
}

/**
 * Creates a suite database from template0 with the vector extension, which only a superuser may
 * create: the shared server's template1 stays untouched.
 */
async function createDatabase(c: PgContainer, db: SuiteDb, owner?: string): Promise<void> {
  await sql(
    superUrl(c, "postgres"),
    `CREATE DATABASE ${ident(db)} TEMPLATE template0${owner ? ` OWNER ${ident(owner)}` : ""}`,
  );
  await sql(superUrl(c, "postgres"), `COMMENT ON DATABASE ${ident(db)} IS '${SUITE_MARK}'`);
  await sql(superUrl(c, db), "CREATE EXTENSION IF NOT EXISTS vector");
}

function runCli(args: string[]): { status: number; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.BRAINFS_DATABASE_URL;
  delete env.BRAINFS_WORKSPACE;
  delete env.BRAINFS_GATEWAY_URL;
  delete env.BRAINFS_TOKEN;
  const res = spawnSync(CLI_BIN, args, { encoding: "utf8", env });
  return { status: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

interface MigrateReport {
  ok: boolean;
  withSearch: boolean;
  withRls: boolean;
  rlsEnabled: boolean;
}

function cliMigrate(url: string, flags: string[]): MigrateReport {
  const res = runCli(["--database-url", url, "migrate", ...flags]);
  if (res.status !== 0) {
    throw new Error(`brainfs migrate ${flags.join(" ")} failed (${res.status}): ${res.stderr}`);
  }
  const line = res.stdout.trim().split("\n").pop() ?? "";
  return JSON.parse(line) as MigrateReport;
}

async function rlsState(url: string): Promise<Map<string, { rls: boolean; policy: boolean }>> {
  const rows = await sql(
    url,
    `SELECT c.relname,
            c.relrowsecurity AS rls,
            EXISTS (SELECT 1 FROM pg_policies p
                     WHERE p.tablename = c.relname
                       AND p.policyname = 'brainfs_workspace_isolation') AS policy
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname LIKE 'fs\\_%'`,
  );
  return new Map(
    rows.map((r) => [String(r.relname), { rls: Boolean(r.rls), policy: Boolean(r.policy) }]),
  );
}

async function expectRlsOn(url: string, tables: readonly string[]): Promise<void> {
  const state = await rlsState(url);
  for (const t of tables) {
    expect(state.get(t), `table ${t} present`).toBeDefined();
    expect(state.get(t)?.rls, `relrowsecurity on ${t}`).toBe(true);
    expect(state.get(t)?.policy, `policy on ${t}`).toBe(true);
  }
}

async function expectRlsOffEverywhere(url: string): Promise<void> {
  const state = await rlsState(url);
  expect(state.size).toBeGreaterThan(0);
  for (const [t, s] of state) {
    expect(s.rls, `relrowsecurity off on ${t}`).toBe(false);
  }
}

function pgAdapter(client: pg.Client) {
  return {
    query: async (text: string, params?: unknown[]) => {
      const res = await client.query(text, params);
      return { rows: res.rows as Record<string, unknown>[] };
    },
  };
}

// ---------------------------------------------------------------------------
// Postgres v3 wire round-trip counter (same method as the BFS-7 wire budgets)
// ---------------------------------------------------------------------------

async function startPgWireCounterProxy(targetHost: string, targetPort: number) {
  const stats = { roundTrips: 0 };
  const sqlTexts: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer({ noDelay: true }, (clientSock) => {
    const upstream = net.connect({ host: targetHost, port: targetPort, noDelay: true });
    sockets.add(clientSock);
    sockets.add(upstream);
    let startupDone = false;
    let buf: Buffer = Buffer.alloc(0);
    clientSock.on("data", (chunk: Buffer) => {
      upstream.write(chunk);
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      while (buf.length >= 5) {
        if (!startupDone) {
          if (buf.length < 8) break;
          const startupLen = buf.readInt32BE(0);
          const code = buf.readInt32BE(4);
          if (startupLen < 8 || buf.length < startupLen) break;
          buf = buf.subarray(startupLen);
          if (code === 196608) startupDone = true;
          continue;
        }
        const tag = buf[0];
        const msgLen = buf.readInt32BE(1);
        if (msgLen < 4) {
          buf = Buffer.alloc(0);
          break;
        }
        if (buf.length < 1 + msgLen) break;
        if (tag === 0x51 || tag === 0x53) stats.roundTrips += 1;
        // Parse carries "<name>\0<sql>\0", Query carries "<sql>\0".
        if (tag === 0x50 || tag === 0x51) {
          const body = buf.subarray(5, 1 + msgLen);
          const start = tag === 0x50 ? body.indexOf(0) + 1 : 0;
          const end = body.indexOf(0, start);
          if (end > start) sqlTexts.push(body.subarray(start, end).toString("utf8"));
        }
        buf = buf.subarray(1 + msgLen);
      }
    });
    upstream.on("data", (chunk: Buffer) => clientSock.write(chunk));
    const cleanup = () => {
      sockets.delete(clientSock);
      sockets.delete(upstream);
      clientSock.destroy();
      upstream.destroy();
    };
    clientSock.on("error", cleanup);
    upstream.on("error", cleanup);
    clientSock.on("close", cleanup);
    upstream.on("close", cleanup);
  });
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", () => res());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    roundTrips: () => stats.roundTrips,
    /** The SQL text of every Parse and simple Query message, in wire order. */
    sqlTexts: () => [...sqlTexts],
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((res) => server.close(() => res()));
    },
  };
}

// ---------------------------------------------------------------------------
// Main container: migrator (NOSUPERUSER CREATEROLE), runtime logins, seeded data
// ---------------------------------------------------------------------------

let main: PgContainer;
const sharedObjects = new InMemoryObjectStore();
const MAIN_DB = "rls_main";
let migratorUrl = "";
let tenantUrl = "";
let ungrantedUrl = "";
let legacyUrl = "";

interface MainFixture {
  offReport: MigrateReport;
  rlsReports: MigrateReport[];
  plainReportAfterRls: MigrateReport;
  legacyReadBeforeUpgrade: number;
  rivalCommitIds: number[];
}

let mainFixturePromise: Promise<MainFixture> | null = null;

async function seedWorkspace(url: string, ws: string, secret: string): Promise<void> {
  const fs = await BrainFs.open({
    workspaceId: ws,
    databaseUrl: url,
    objectStore: sharedObjects,
    withSearch: true,
  });
  const t1 = fs.beginTurn({ sessionId: "seed", turnId: "seed-1" });
  await t1.writeFiles([
    { path: "secret.txt", content: secret },
    { path: "shared/config.json", content: JSON.stringify({ owner: ws, v: 1 }) },
    { path: "docs/guide.md", content: `${ws} invoice ledger for the quarterly audit\n` },
    { path: "same/inline.txt", content: S_IN_BYTES },
    { path: "same/object.bin", content: S_OBJ_BYTES },
  ]);
  await t1.commit("seed");
  const t2 = fs.beginTurn({ sessionId: "seed", turnId: "seed-2" });
  await t2.writeFile("shared/config.json", JSON.stringify({ owner: ws, v: 2 }));
  await t2.commit("update config");
  await fs.claimPaths("seed-claims", ["locks/**"], 3600);
  await fs.indexFile("docs/guide.md", { embedding: angleEmbedding(0.1) });
  await mintGatewayToken({
    databaseUrl: url,
    signingSecret: GW_SECRET,
    workspaceId: ws,
    sessionId: "gw-seed",
    ttlSecs: 600,
  });
}

function ensureMainFixture(): Promise<MainFixture> {
  if (!mainFixturePromise) {
    mainFixturePromise = (async () => {
      // AC14.4 precondition: kernos and rival seeded under withRls: false.
      const offReport = cliMigrate(migratorUrl, ["--with-search"]);
      await seedWorkspace(migratorUrl, "kernos", KERNOS_SECRET);
      await seedWorkspace(migratorUrl, "rival", RIVAL_SECRET);
      await BrainFs.open({ workspaceId: "outsider", databaseUrl: migratorUrl, withSearch: true });

      // AC7.7 precondition: a pre-existing role holds column SELECT on fs_blobs and
      // EXECUTE on every helper before RLS is enabled.
      await withClient(migratorUrl, async (c) => {
        await c.query("GRANT SELECT (content) ON fs_blobs TO rls_legacy_reader");
        const helpers = await c.query(
          "SELECT p.oid::regprocedure::text AS sig FROM pg_proc p WHERE p.proname LIKE '\\_brainfs\\_definer\\_%'",
        );
        for (const h of helpers.rows) {
          await c.query(`GRANT EXECUTE ON FUNCTION ${String(h.sig)} TO rls_legacy_reader`);
        }
      });
      const legacyRows = await sql(
        legacyUrl,
        "SELECT count(content)::int AS n FROM fs_blobs WHERE content IS NOT NULL",
      );
      const legacyReadBeforeUpgrade = Number(legacyRows[0]?.n ?? 0);

      // AC4.1 + AC14.4: in-place upgrade twice, then a plain migrate.
      const rlsReports = [
        cliMigrate(migratorUrl, ["--with-search", "--with-rls"]),
        cliMigrate(migratorUrl, ["--with-search", "--with-rls"]),
      ];
      const plainReportAfterRls = cliMigrate(migratorUrl, []);
      // The first --with-rls migrate created brainfs_app and brainfs_admin.
      await markRoles(main, BRAINFS_ROLES);

      // Runtime logins: tenant-only and GC worker memberships.
      const su = superUrl(main, MAIN_DB);
      await sql(su, "GRANT brainfs_app TO rls_tenant_app WITH INHERIT FALSE, SET TRUE");
      await sql(su, "GRANT brainfs_app TO rls_gc_worker WITH INHERIT FALSE, SET TRUE");
      await sql(su, "GRANT brainfs_admin TO rls_gc_worker WITH INHERIT FALSE, SET TRUE");

      const rival = await sql(
        su,
        "SELECT commit_id FROM fs_commits WHERE workspace_id = 'rival' ORDER BY commit_id",
      );
      return {
        offReport,
        rlsReports,
        plainReportAfterRls,
        legacyReadBeforeUpgrade,
        rivalCommitIds: rival.map((r) => Number(r.commit_id)),
      };
    })();
  }
  return mainFixturePromise;
}

async function openTenant(ws: string, extra: Partial<Parameters<typeof BrainFs.open>[0]> = {}) {
  return BrainFs.open({
    workspaceId: ws,
    databaseUrl: tenantUrl,
    objectStore: sharedObjects,
    withSearch: true,
    ...extra,
  });
}

// Every tenant store method the SDK reaches, bound to "kernos".
async function exerciseKernos(fs: BrainFs, label: string): Promise<void> {
  const rivalSecretSha = sha256Hex(RIVAL_SECRET);

  const stat = await fs.stat();
  expect(stat.workspaceId).toBe("kernos");

  expect((await fs.readFile("secret.txt")).toString("utf8")).toBe(KERNOS_SECRET);
  const many = await fs.readFiles([
    "secret.txt",
    "shared/config.json",
    "same/inline.txt",
    "same/object.bin",
  ]);
  expect(many[0]?.toString("utf8")).toBe(KERNOS_SECRET);
  expect(many[1]?.toString("utf8")).toContain('"owner":"kernos"');
  expect(many[2]?.equals(S_IN_BYTES)).toBe(true);
  expect(many[3]?.equals(S_OBJ_BYTES)).toBe(true);

  const entry = await fs.statFile("secret.txt");
  expect(entry?.workspaceId).toBe("kernos");
  expect(entry?.sha256).toBe(sha256Hex(KERNOS_SECRET));

  const all = await fs.listFiles();
  expect(all.length).toBeGreaterThanOrEqual(5);
  expect(all.every((e) => e.workspaceId === "kernos")).toBe(true);
  expect(all.some((e) => e.sha256 === rivalSecretSha)).toBe(false);
  const shared = await fs.listFiles("shared");
  expect(shared.map((e) => e.path)).toEqual(["shared/config.json"]);

  expect(await fs.inspectBlob(sha256Hex(KERNOS_SECRET))).not.toBeNull();
  expect((await fs.inspectBlob(sha256Hex(S_OBJ_BYTES)))?.storageKey).toBeTruthy();
  expect(await fs.inspectBlob(rivalSecretSha)).toBeNull();

  const turn = fs.beginTurn({ sessionId: `ac5-${label}`, turnId: `t-${label}` });
  await turn.writeFiles([
    { path: `flows/${label}/a.txt`, content: `alpha invoice ${label}\n` },
    { path: `flows/${label}/big.bin`, content: patternBytes(280_000, label.length + 11) },
  ]);
  expect(await turn.checkpoint(true)).not.toBeNull();
  await turn.writeFile(`flows/${label}/b.txt`, "bravo\n");
  const out = await turn.commit(`ac5 ${label}`);
  expect(out.commitId).toBeGreaterThan(0);
  expect((await fs.readFile(`flows/${label}/b.txt`)).toString("utf8")).toBe("bravo\n");

  const sh = fs.beginTurn({ sessionId: `ac5-${label}`, turnId: `sh-${label}` });
  const shOut = await sh.exec("cat secret.txt; ls shared; cat shared/config.json");
  expect(shOut.exitCode).toBe(0);
  expect(shOut.stdout).toContain(KERNOS_SECRET);
  expect(shOut.stdout).not.toContain("rival");

  const claims = await fs.claimPaths(`ac5-${label}`, [`flows/${label}/**`], 60);
  expect(claims.length).toBe(1);
  expect(claims.every((c) => c.workspaceId === "kernos")).toBe(true);
  await expect(
    fs.claimPaths(`ac5-${label}-other`, [`flows/${label}/a.txt`], 60),
  ).rejects.toMatchObject({ code: "path_claimed" });
  expect(await fs.releaseClaim(claims[0]?.claimId ?? "", `ac5-${label}`)).toBe(true);

  const del = fs.beginTurn({ sessionId: `ac5-${label}`, turnId: `del-${label}` });
  await del.renameFile(`flows/${label}/b.txt`, `flows/${label}/c.txt`);
  await del.deleteFile(`flows/${label}/big.bin`);
  await del.commit(`ac5 delete ${label}`);
  expect(await fs.statFile(`flows/${label}/big.bin`)).toBeNull();
  expect((await fs.readFile(`flows/${label}/c.txt`)).toString("utf8")).toBe("bravo\n");
  const deletedHistory = await fs.fileHistory(`flows/${label}/big.bin`);
  expect(deletedHistory[0]?.op).toBe("delete");
  expect(deletedHistory.every((r) => r.path === `flows/${label}/big.bin`)).toBe(true);

  const history = await fs.fileHistory("shared/config.json");
  expect(history.length).toBeGreaterThanOrEqual(2);
  const firstRev = history[history.length - 1];
  expect(firstRev).toBeDefined();
  const restored = await fs.restoreFile("shared/config.json", firstRev?.commitId ?? 0, {
    sessionId: `ac5-${label}`,
    turnId: `restore-${label}`,
  });
  expect(restored.commitId).toBeGreaterThan(out.commitId);
  expect((await fs.readFile("shared/config.json")).toString("utf8")).toContain('"owner":"kernos"');

  await fs.indexFile(`flows/${label}/a.txt`, { embedding: angleEmbedding(0.2) });
  const hits = await fs.search("invoice", { limit: 20 });
  expect(hits.length).toBeGreaterThanOrEqual(2);
  expect(hits.every((h) => !h.content.includes("rival"))).toBe(true);
  const vhits = await fs.search("", { embedding: angleEmbedding(0.1), limit: 20 });
  expect(vhits.length).toBeGreaterThanOrEqual(1);
  expect(vhits.every((h) => !h.content.includes("rival"))).toBe(true);

  const minted = await mintGatewayToken({
    fs,
    signingSecret: GW_SECRET,
    sessionId: `gw-ac5-${label}`,
    ttlSecs: 120,
  });
  expect(minted.workspaceId).toBe("kernos");
  expect(
    await revokeGatewaySession({
      fs,
      signingSecret: GW_SECRET,
      workspaceId: "kernos",
      sessionId: `gw-ac5-${label}`,
    }),
  ).toBe(true);
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe("BFS-9 Postgres row-level security", () => {
  beforeAll(async () => {
    main = sharedServer();
    await takeSuiteLock(main);
    // A run that crashed may have left the suite's databases and roles.
    await resetAll(main);
    // Login roles and the main database. brainfs_app and brainfs_admin stay absent until the
    // first --with-rls migrate of the main fixture, after the isolated sections.
    await createLoginRole(main, "rls_migrator", "NOSUPERUSER CREATEROLE");
    await createLoginRole(main, "rls_tenant_app", "NOSUPERUSER NOINHERIT");
    await createLoginRole(main, "rls_gc_worker", "NOSUPERUSER NOINHERIT");
    await createLoginRole(main, "rls_ungranted", "NOSUPERUSER");
    await createLoginRole(main, "rls_legacy_reader", "NOSUPERUSER");
    await createDatabase(main, MAIN_DB, "rls_migrator");
    migratorUrl = roleUrl(main, "rls_migrator", MAIN_DB);
    tenantUrl = roleUrl(main, "rls_tenant_app", MAIN_DB);
    ungrantedUrl = roleUrl(main, "rls_ungranted", MAIN_DB);
    legacyUrl = roleUrl(main, "rls_legacy_reader", MAIN_DB);
  }, 30 * 60_000);

  afterAll(async () => {
    try {
      if (main) await resetAll(main);
    } finally {
      await releaseSuiteLock();
    }
  });

  describe("Suite safety on a shared server", () => {
    it("the reset keeps a database and a role of a reserved name that the suite did not create", async () => {
      const su = superUrl(main, "postgres");
      // Made by someone else: no suite mark.
      await sql(su, "CREATE DATABASE rls_hard_upgrade TEMPLATE template0");
      await sql(su, "CREATE ROLE rls_rotated NOLOGIN");
      try {
        await expect(
          resetSuite(main, {
            dbs: ["rls_hard_upgrade"],
            roles: ["rls_rotated"],
            brainfsRoles: false,
          }),
        ).rejects.toThrow(
          "the RLS suite did not create database rls_hard_upgrade, role rls_rotated on this server",
        );
        const db = await sql(su, "SELECT 1 FROM pg_database WHERE datname = 'rls_hard_upgrade'");
        const role = await sql(su, "SELECT 1 FROM pg_roles WHERE rolname = 'rls_rotated'");
        expect(db).toHaveLength(1);
        expect(role).toHaveLength(1);
      } finally {
        await sql(su, "DROP DATABASE IF EXISTS rls_hard_upgrade WITH (FORCE)");
        await sql(su, "DROP ROLE IF EXISTS rls_rotated");
      }
    });

    it("the suite logins have a fresh password and expire", async () => {
      expect(PW).toMatch(/^[0-9a-f]{36}$/);
      const rows = await sql(
        superUrl(main, "postgres"),
        "SELECT rolvaliduntil, shobj_description(oid, 'pg_authid') AS mark FROM pg_roles WHERE rolname = 'rls_migrator'",
      );
      expect(rows[0]?.rolvaliduntil).not.toBeNull();
      expect(new Date(String(rows[0]?.rolvaliduntil)).getTime()).toBeLessThanOrEqual(
        Date.now() + 3 * 60 * 60 * 1000,
      );
      expect(rows[0]?.mark).toBe(SUITE_MARK);
    });
  });

  // The isolated sections need brainfs_app and brainfs_admin absent, so they run before the main
  // fixture creates them, and each drops its databases, its roles and the brainfs roles after.
  describe("Isolated container: NOCREATEROLE migrations", () => {
    let iso: PgContainer;
    const isoUrl = (db: string) => roleUrl(iso, "rls_plain", db);
    const ISO_DBS = ["rls_iso_a", "rls_iso_b", "rls_iso_c"] as const;

    beforeAll(async () => {
      iso = main;
      await createLoginRole(main, "rls_plain", "NOSUPERUSER NOCREATEROLE");
      await createLoginRole(main, "rls_nogrants", "NOSUPERUSER");
      for (const db of ISO_DBS) {
        await createDatabase(iso, db, "rls_plain");
      }
    });

    afterAll(async () => {
      await resetSuite(main, {
        dbs: ISO_DBS,
        roles: ["rls_plain", "rls_nogrants"],
        brainfsRoles: true,
      });
    });

    it("BFS-9 AC4.5: withRls without brainfs roles on a NOCREATEROLE login fails naming CREATE ROLE", async () => {
      const err = await BrainFs.open({
        workspaceId: "kernos",
        databaseUrl: isoUrl("rls_iso_a"),
        migrate: true,
        withSearch: true,
        withRls: true,
      }).then(
        () => null,
        (e: Error) => e,
      );
      expect(err).not.toBeNull();
      expect(err?.message).toContain("CREATE ROLE brainfs_admin");
      expect(err?.message).toContain("CREATE ROLE brainfs_app");
      // The migration is one atomic statement: nothing was left behind.
      const left = await sql(
        isoUrl("rls_iso_a"),
        "SELECT to_regclass('fs_files') IS NULL AS clean",
      );
      expect(left[0]?.clean).toBe(true);
    });

    it("BFS-9 AC14.1: default migrate on a NOCREATEROLE login keeps RLS off and every operation works", async () => {
      const url = isoUrl("rls_iso_b");
      const report = cliMigrate(url, ["--with-search"]);
      expect(report).toEqual({ ok: true, withSearch: true, withRls: false, rlsEnabled: false });
      const roles = await sql(
        url,
        "SELECT count(*)::int AS n FROM pg_roles WHERE rolname LIKE 'brainfs\\_%'",
      );
      expect(roles[0]?.n).toBe(0);
      await expectRlsOffEverywhere(url);
      const state = await rlsState(url);
      for (const t of K1_TABLES) expect(state.has(t)).toBe(true);

      const fs = await BrainFs.open({ workspaceId: "kernos", databaseUrl: url, withSearch: true });
      await fs.writeFile("doc.txt", "kernos invoice doc\n");
      await fs.writeFile("tmp/orphan.txt", `orphan ${randomUUID()}\n`);
      const orphanSha = (await fs.statFile("tmp/orphan.txt"))?.sha256;
      const del = fs.beginTurn({ sessionId: "s", turnId: "del-orphan" });
      await del.deleteFile("tmp/orphan.txt");
      await del.commit("delete orphan");
      expect((await fs.readFile("doc.txt")).toString("utf8")).toBe("kernos invoice doc\n");
      await fs.indexFile("doc.txt", { embedding: angleEmbedding(0.4) });
      expect((await fs.search("invoice", { limit: 5 })).map((h) => h.path)).toContain("doc.txt");
      const gc = await fs.gcBlobs({ retainCommits: 0 });
      expect(gc.deletedBlobs).toContain(orphanSha);
    });

    it("BFS-9 AC14.2: OFF-mode RPCs are SECURITY INVOKER and grant an unprivileged login nothing", async () => {
      const url = roleUrl(iso, "rls_nogrants", "rls_iso_b");
      await sql(superUrl(iso, "rls_iso_b"), "GRANT USAGE ON SCHEMA public TO rls_nogrants");
      await withClient(url, async (c) => {
        await expectSqlState(
          c.query("SELECT * FROM app_read_files_batch('kernos', ARRAY['doc.txt'])"),
          "42501",
        );
        await expectSqlState(c.query("SELECT app_gc_prune_and_collect('kernos', 0)"), "42501");
      });
      const secdef = await sql(
        superUrl(iso, "rls_iso_b"),
        "SELECT count(*)::int AS n FROM pg_proc WHERE (proname LIKE 'app\\_%' OR proname LIKE '\\_brainfs\\_%') AND prosecdef",
      );
      expect(secdef[0]?.n).toBe(0);
    });

    it("BFS-9 AC4.4: DBA-bootstrapped roles let a NOCREATEROLE login enable RLS", async () => {
      const su = superUrl(iso, "postgres");
      await sql(
        su,
        "CREATE ROLE brainfs_admin NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS",
      );
      await sql(
        su,
        "CREATE ROLE brainfs_app NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS",
      );
      await markRoles(iso, BRAINFS_ROLES);
      await sql(su, "GRANT brainfs_admin TO rls_plain WITH INHERIT FALSE, SET TRUE");
      await sql(su, "GRANT brainfs_app TO rls_plain WITH INHERIT FALSE, SET TRUE");
      const url = isoUrl("rls_iso_c");
      const fs = await BrainFs.open({
        workspaceId: "kernos",
        databaseUrl: url,
        migrate: true,
        withSearch: true,
        withRls: true,
      });
      await fs.writeFile("doc.txt", "kernos doc\n");
      expect((await fs.readFile("doc.txt")).toString("utf8")).toBe("kernos doc\n");
      await expectRlsOn(url, K1_TABLES);
      const plain = await sql(
        url,
        "SELECT rolcreaterole FROM pg_roles WHERE rolname = 'rls_plain'",
      );
      expect(plain[0]?.rolcreaterole).toBe(false);
    });
  });

  describe("Isolated container: unsafe roles, host policies, and repeated migrations", () => {
    let hard: PgContainer;
    const DB = "rls_hard_a" as const;
    const su = (db: string) => superUrl(hard, db);
    const migrateCli = (db: string, timeoutMs = 60_000) => {
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.BRAINFS_DATABASE_URL;
      return spawnSync(CLI_BIN, ["--database-url", su(db), "migrate", "--with-rls"], {
        encoding: "utf8",
        env,
        timeout: timeoutMs,
      });
    };

    beforeAll(async () => {
      hard = main;
      await createDatabase(hard, DB);
      await createDatabase(hard, "rls_hard_off");
      await createDatabase(hard, "rls_hard_empty");
      await createLoginRole(main, "rls_reader", "NOSUPERUSER");
    });

    afterAll(async () => {
      await resetSuite(main, {
        dbs: [DB, "rls_hard_off", "rls_hard_empty", "rls_hard_upgrade"],
        roles: ["rls_reader", "rls_rotated", "rls_sneaky", "rls_group"],
        brainfsRoles: true,
      });
    });

    it("BFS-9 AC4.4: a brainfs_app with BYPASSRLS, or a login that inherits brainfs_admin through a group, blocks --with-rls", async () => {
      const pgSu = su("postgres");
      await sql(pgSu, "CREATE ROLE brainfs_admin NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS");
      await sql(pgSu, "CREATE ROLE brainfs_app NOLOGIN NOINHERIT NOSUPERUSER BYPASSRLS");
      await markRoles(hard, BRAINFS_ROLES);
      const bypass = migrateCli(DB);
      expect(bypass.status).not.toBe(0);
      expect(bypass.stderr).toContain("ALTER ROLE brainfs_app NOSUPERUSER NOLOGIN NOBYPASSRLS");
      expect((await sql(su(DB), "SELECT to_regclass('fs_files') IS NULL AS clean"))[0]?.clean).toBe(
        true,
      );

      await sql(pgSu, "ALTER ROLE brainfs_app NOBYPASSRLS");
      await sql(pgSu, "CREATE ROLE rls_group NOLOGIN INHERIT");
      await markRoles(hard, ["rls_group"]);
      await sql(pgSu, "GRANT brainfs_admin TO rls_group WITH INHERIT TRUE");
      await createLoginRole(main, "rls_sneaky", "NOSUPERUSER INHERIT");
      await sql(pgSu, "GRANT rls_group TO rls_sneaky WITH INHERIT TRUE");
      const inherited = migrateCli(DB);
      expect(inherited.status).not.toBe(0);
      expect(inherited.stderr).toContain("role rls_sneaky inherits brainfs_admin");
      expect(inherited.stderr).toContain("REVOKE rls_group FROM rls_sneaky;");

      await sql(pgSu, "REVOKE rls_group FROM rls_sneaky");
      const ok = migrateCli(DB);
      expect(ok.status, ok.stderr).toBe(0);
      expect(JSON.parse(ok.stdout.trim().split("\n").pop() ?? "{}")).toMatchObject({
        rlsEnabled: true,
      });
      await expectRlsOn(su(DB), CORE_K1_TABLES);
    });

    it("BFS-9 AC1.3: a host policy USING (true) on fs_files does not widen workspace isolation", async () => {
      for (const ws of ["kernos", "rival"]) {
        const fs = await BrainFs.open({ workspaceId: ws, databaseUrl: su(DB) });
        await fs.writeFile("secret.txt", `${ws} secret\n`);
      }
      await sql(su(DB), "CREATE POLICY legacy_allow ON fs_files USING (true) WITH CHECK (true)");
      await sql(su("postgres"), "GRANT brainfs_app TO rls_reader WITH INHERIT FALSE, SET TRUE");
      const policies = await sql(
        su(DB),
        "SELECT polname, polpermissive FROM pg_policy WHERE polrelid = 'fs_files'::regclass ORDER BY polname",
      );
      expect(policies).toEqual([
        { polname: "brainfs_workspace_isolation", polpermissive: true },
        { polname: "brainfs_workspace_isolation_strict", polpermissive: false },
        { polname: "legacy_allow", polpermissive: true },
      ]);
      await withClient(roleUrl(hard, "rls_reader", DB), async (c) => {
        await c.query("BEGIN");
        await c.query("SET LOCAL ROLE brainfs_app");
        await c.query("SELECT set_config('app.workspace_id', 'kernos', true)");
        const seen = await c.query("SELECT DISTINCT workspace_id FROM fs_files ORDER BY 1");
        expect(seen.rows).toEqual([{ workspace_id: "kernos" }]);
        await expectSqlState(
          c.query(
            "UPDATE fs_files SET workspace_id = 'rival' WHERE workspace_id = 'kernos' RETURNING 1",
          ),
          "42501",
        );
        await c.query("ROLLBACK");
      });
    });

    it("BFS-9 AC4.1: a repeated --with-rls migrate needs no ACCESS EXCLUSIVE lock and any login reads the ledger", async () => {
      await withClient(su(DB), async (holder) => {
        await holder.query("BEGIN");
        await holder.query("SELECT count(*) FROM fs_files");
        // Before the change-only DDL, the migrate queued behind this open transaction.
        const again = migrateCli(DB, 30_000);
        expect(again.error, "migrate blocked on a table lock").toBeUndefined();
        expect(again.status, again.stderr).toBe(0);
        await holder.query("COMMIT");
      });
      const ledger = await sql(
        roleUrl(hard, "rls_reader", DB),
        "SELECT version FROM fs_schema_migrations WHERE version = '20261207145519_workspace_rls'",
      );
      expect(ledger).toHaveLength(1);
      await withClient(roleUrl(hard, "rls_reader", DB), async (c) => {
        await expectSqlState(
          c.query("INSERT INTO fs_schema_migrations (version) VALUES ('forged')"),
          "42501",
        );
      });
    });

    it("BFS-9 AC4.7: a second login without brainfs_admin that runs migrate on an RLS database fails naming the GRANT", async () => {
      await createLoginRole(main, "rls_rotated", "NOSUPERUSER");
      const res = spawnSync(
        CLI_BIN,
        ["--database-url", roleUrl(hard, "rls_rotated", DB), "migrate"],
        {
          encoding: "utf8",
          timeout: 60_000,
        },
      );
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("role rls_rotated cannot assume it");
      expect(res.stderr).toContain(
        "GRANT brainfs_admin TO rls_rotated WITH INHERIT FALSE, SET TRUE;",
      );
    });

    it("BFS-9 AC14.4: an upgrade migrate that meets a live transaction fails in seconds, changes nothing, and succeeds on retry", async () => {
      await createDatabase(hard, "rls_hard_upgrade");
      const url = su("rls_hard_upgrade");
      const plainMigrate = () =>
        spawnSync(CLI_BIN, ["--database-url", url, "migrate"], {
          encoding: "utf8",
          timeout: 60_000,
        });
      expect(plainMigrate().status).toBe(0);
      const fs = await BrainFs.open({ workspaceId: "kernos", databaseUrl: url });
      await fs.writeFile("doc.txt", "kernos doc\n");
      // Back to the schema before the RPC migration: no composite keys, no ledger row.
      await sql(url, "ALTER TABLE fs_files DROP CONSTRAINT fs_files_workspace_commit_fkey");
      await sql(
        url,
        "ALTER TABLE fs_commit_changes DROP CONSTRAINT fs_commit_changes_workspace_commit_fkey",
      );
      await sql(url, "ALTER TABLE fs_commits DROP CONSTRAINT fs_commits_workspace_commit_key");
      await sql(
        url,
        "DELETE FROM fs_schema_migrations WHERE version = '20261207145518_workspace_rpcs'",
      );

      await withClient(url, async (holder) => {
        await holder.query("BEGIN");
        await holder.query("SELECT count(*) FROM fs_files");
        const started = Date.now();
        const blocked = plainMigrate();
        expect(blocked.error, "migrate queued behind the open transaction").toBeUndefined();
        expect(blocked.status).not.toBe(0);
        expect(blocked.stderr).toContain(
          "could not lock fs_commits, fs_files and fs_commit_changes",
        );
        expect(Date.now() - started).toBeLessThan(20_000);
        await holder.query("COMMIT");
      });
      const keyCount = async () =>
        (
          await sql(
            url,
            "SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'fs_commits_workspace_commit_key'",
          )
        )[0]?.n;
      expect(await keyCount()).toBe(0);

      expect(plainMigrate().status).toBe(0);
      expect(await keyCount()).toBe(1);
      expect((await fs.readFile("doc.txt")).toString("utf8")).toBe("kernos doc\n");
    });

    it("BFS-9 AC14.6: withRls without migrate needs a Postgres backend and a database that already has RLS", async () => {
      const onDb = await BrainFs.open({
        workspaceId: "kernos",
        databaseUrl: su(DB),
        withRls: true,
      });
      expect((await onDb.readFile("secret.txt")).toString("utf8")).toBe("kernos secret\n");

      await BrainFs.open({ workspaceId: "kernos", databaseUrl: su("rls_hard_off"), migrate: true });
      const offErr = await BrainFs.open({
        workspaceId: "kernos",
        databaseUrl: su("rls_hard_off"),
        withRls: true,
      }).then(
        () => null,
        (e: Error & { code?: string }) => e,
      );
      expect(offErr?.code).toBe("invalid_argument");
      expect(offErr?.message).toContain("row-level security is not enabled on this database");

      const memErr = await BrainFs.open({ workspaceId: "kernos", withRls: true }).then(
        () => null,
        (e: Error & { code?: string }) => e,
      );
      expect(memErr?.code).toBe("invalid_argument");
      expect(memErr?.message).toContain("withRls needs a Postgres backend");

      // A database that never ran this release's migrate has no guard function: still a
      // clear invalid_argument, not an undefined-function storage error.
      const emptyErr = await BrainFs.open({
        workspaceId: "kernos",
        databaseUrl: su("rls_hard_empty"),
        withRls: true,
      }).then(
        () => null,
        (e: Error & { code?: string }) => e,
      );
      expect(emptyErr?.code).toBe("invalid_argument");

      // The dbAdapter branch runs its own check.
      for (const [db, rlsOn] of [
        [DB, true],
        ["rls_hard_off", false],
        ["rls_hard_empty", false],
      ] as const) {
        await withClient(su(db), async (client) => {
          const opened = BrainFs.open({
            workspaceId: "kernos",
            dbAdapter: pgAdapter(client),
            withRls: true,
          });
          if (rlsOn) {
            const fs = await opened;
            expect((await fs.readFile("secret.txt")).toString("utf8")).toBe("kernos secret\n");
          } else {
            await expect(opened).rejects.toMatchObject({ code: "invalid_argument" });
          }
        });
      }
    });

    it("BFS-9 AC4.4: brainfs_app or brainfs_admin with SUPERUSER or LOGIN, or brainfs_app inheriting brainfs_admin, blocks migrate", async () => {
      const pgSu = su("postgres");
      const cases = [
        [
          "brainfs_app",
          "SUPERUSER",
          "NOSUPERUSER",
          "ALTER ROLE brainfs_app NOSUPERUSER NOLOGIN NOBYPASSRLS;",
        ],
        [
          "brainfs_app",
          "LOGIN",
          "NOLOGIN",
          "ALTER ROLE brainfs_app NOSUPERUSER NOLOGIN NOBYPASSRLS;",
        ],
        [
          "brainfs_admin",
          "SUPERUSER",
          "NOSUPERUSER",
          "ALTER ROLE brainfs_admin NOSUPERUSER NOLOGIN;",
        ],
        ["brainfs_admin", "LOGIN", "NOLOGIN", "ALTER ROLE brainfs_admin NOSUPERUSER NOLOGIN;"],
      ] as const;
      for (const [role, bad, good, fix] of cases) {
        await sql(pgSu, `ALTER ROLE ${role} ${bad}`);
        try {
          const res = migrateCli(DB);
          expect(res.status, `${role} ${bad}`).not.toBe(0);
          expect(res.stderr).toContain(fix);
        } finally {
          await sql(pgSu, `ALTER ROLE ${role} ${good}`);
        }
      }

      await sql(pgSu, "GRANT brainfs_admin TO brainfs_app WITH INHERIT TRUE");
      try {
        const res = migrateCli(DB);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain("role brainfs_app inherits brainfs_admin");
        expect(res.stderr).toContain("REVOKE brainfs_admin FROM brainfs_app;");
      } finally {
        await sql(pgSu, "REVOKE brainfs_admin FROM brainfs_app");
      }
      expect(migrateCli(DB).status).toBe(0);
    });
  });

  describe("R1: opt-in workspace row-level security", () => {
    for (const [i, table] of K1_TABLES.entries()) {
      it(`BFS-9 AC1.${i + 1}: a raw query with app.workspace_id = 'kernos' reads only kernos rows from ${table}`, async () => {
        await ensureMainFixture();
        await withClient(migratorUrl, async (c) => {
          await c.query("BEGIN");
          await c.query("SET LOCAL app.workspace_id = 'kernos'");
          const { rows } = await c.query(`SELECT workspace_id FROM ${table}`);
          await c.query("COMMIT");
          expect(rows.length).toBeGreaterThanOrEqual(1);
          expect(rows.every((r) => r.workspace_id === "kernos")).toBe(true);
        });
        // Both workspaces hold rows in the table, so the filter above is the policy.
        const both = await sql(
          superUrl(main, MAIN_DB),
          `SELECT count(DISTINCT workspace_id)::int AS n FROM ${table} WHERE workspace_id IN ('kernos','rival')`,
        );
        expect(both[0]?.n).toBe(2);
      });
    }

    async function countAll(c: pg.Client): Promise<number[]> {
      const out: number[] = [];
      for (const t of K1_TABLES) {
        const { rows } = await c.query(`SELECT count(*)::int AS n FROM ${t}`);
        out.push(Number(rows[0]?.n));
      }
      return out;
    }

    const ZEROS = K1_TABLES.map(() => 0);

    it("BFS-9 AC2.1: a fresh connection with app.workspace_id never set counts 0 rows in all 8 tables", async () => {
      await ensureMainFixture();
      await withClient(migratorUrl, async (c) => {
        expect(await countAll(c)).toEqual(ZEROS);
      });
    });

    it("BFS-9 AC2.2: SET LOCAL app.workspace_id = '' counts 0 rows in all 8 tables", async () => {
      await ensureMainFixture();
      await withClient(migratorUrl, async (c) => {
        await c.query("BEGIN");
        await c.query("SET LOCAL app.workspace_id = ''");
        expect(await countAll(c)).toEqual(ZEROS);
        await c.query("COMMIT");
      });
    });

    it("BFS-9 AC2.3: right after COMMIT of a kernos transaction the connection counts 0 rows", async () => {
      await ensureMainFixture();
      await withClient(migratorUrl, async (c) => {
        await c.query("BEGIN");
        await c.query("SET LOCAL app.workspace_id = 'kernos'");
        const inside = await c.query("SELECT count(*)::int AS n FROM fs_files");
        expect(Number(inside.rows[0]?.n)).toBeGreaterThan(0);
        await c.query("COMMIT");
        expect(await countAll(c)).toEqual(ZEROS);
      });
    });

    it("BFS-9 AC2.4: right after ROLLBACK of a kernos transaction the connection counts 0 rows", async () => {
      await ensureMainFixture();
      await withClient(migratorUrl, async (c) => {
        await c.query("BEGIN");
        await c.query("SET LOCAL app.workspace_id = 'kernos'");
        await c.query("ROLLBACK");
        expect(await countAll(c)).toEqual(ZEROS);
      });
    });

    it("BFS-9 AC2.5: SET LOCAL app.workspace_id = 'unused-workspace' counts 0 rows", async () => {
      await ensureMainFixture();
      await withClient(migratorUrl, async (c) => {
        await c.query("BEGIN");
        await c.query("SET LOCAL app.workspace_id = 'unused-workspace'");
        expect(await countAll(c)).toEqual(ZEROS);
        await c.query("COMMIT");
      });
    });

    describe("AC3 writes", () => {
      const DB = "rls_ac3";
      let url = "";
      let rivalCommit = 0;
      let rivalBaseline: number[] = [];

      async function rivalCounts(): Promise<number[]> {
        const out: number[] = [];
        for (const t of ["fs_workspaces", "fs_files", "fs_commits", "fs_commit_changes"]) {
          const r = await sql(
            superUrl(main, DB),
            `SELECT count(*)::int AS n FROM ${t} WHERE workspace_id = 'rival'`,
          );
          out.push(Number(r[0]?.n));
        }
        return out;
      }

      beforeAll(async () => {
        await ensureMainFixture();
        await createDatabase(main, DB, "rls_migrator");
        url = roleUrl(main, "rls_migrator", DB);
        cliMigrate(url, ["--with-search", "--with-rls"]);
        const k = await BrainFs.open({ workspaceId: "kernos", databaseUrl: url });
        await k.writeFile("shared/config.json", '{"owner":"kernos"}');
        const r = await BrainFs.open({ workspaceId: "rival", databaseUrl: url });
        const out = await r.writeFile("shared/config.json", '{"owner":"rival"}');
        rivalCommit = out?.commitId ?? 0;
        expect(rivalCommit).toBeGreaterThan(0);
        rivalBaseline = await rivalCounts();
        expect(rivalBaseline.every((n) => n >= 1)).toBe(true);
      });

      async function inTx<T>(context: string | null, fn: (c: pg.Client) => Promise<T>): Promise<T> {
        return withClient(url, async (c) => {
          await c.query("BEGIN");
          try {
            if (context !== null) {
              await c.query("SELECT set_config('app.workspace_id', $1, true)", [context]);
            }
            return await fn(c);
          } finally {
            await c.query("ROLLBACK").catch(() => undefined);
          }
        });
      }

      const cases: Array<{
        name: string;
        context: string | null;
        run: (c: pg.Client) => Promise<unknown>;
        expectState?: string;
        /** The `workspace_id, mode` of each row the mutation returned, before the rollback. */
        expectRows?: Array<[string, number | null]>;
      }> = [
        {
          name: "context unset: INSERT fs_workspaces ('kernos') is rejected with 42501",
          context: null,
          run: (c) => c.query("INSERT INTO fs_workspaces (workspace_id) VALUES ('kernos')"),
          expectState: "42501",
        },
        {
          name: "kernos context: INSERT fs_workspaces ('rival') is rejected with 42501",
          context: "kernos",
          run: (c) => c.query("INSERT INTO fs_workspaces (workspace_id) VALUES ('rival')"),
          expectState: "42501",
        },
        {
          name: "empty context: INSERT fs_workspaces ('') is rejected with 42501",
          context: "",
          run: (c) => c.query("INSERT INTO fs_workspaces (workspace_id) VALUES ('')"),
          expectState: "42501",
        },
        {
          name: "kernos context: UPDATE fs_files SET mode = 493 updates only kernos (1 row)",
          context: "kernos",
          run: (c) => c.query("UPDATE fs_files SET mode = 493 RETURNING workspace_id, mode"),
          expectRows: [["kernos", 493]],
        },
        {
          name: "kernos context: DELETE FROM fs_files deletes only kernos (1 row)",
          context: "kernos",
          run: (c) => c.query("DELETE FROM fs_files RETURNING workspace_id, mode"),
          expectRows: [["kernos", 420]],
        },
        {
          name: "context unset: DELETE FROM fs_files deletes 0 rows",
          context: null,
          run: (c) => c.query("DELETE FROM fs_files RETURNING workspace_id, mode"),
          expectRows: [],
        },
        {
          name: "fresh-ws context: INSERT fs_workspaces ('fresh-ws') inserts 1 row",
          context: "fresh-ws",
          run: (c) =>
            c.query(
              "INSERT INTO fs_workspaces (workspace_id) VALUES ('fresh-ws') RETURNING workspace_id, NULL::int AS mode",
            ),
          expectRows: [["fresh-ws", null]],
        },
        {
          name: "kernos context: INSERT fs_commit_changes with rival commit C_r is rejected with 23503",
          context: "kernos",
          run: (c) =>
            c.query(
              "INSERT INTO fs_commit_changes (commit_id, workspace_id, path, op) VALUES ($1, 'kernos', 'x', 'write')",
              [rivalCommit],
            ),
          expectState: "23503",
        },
      ];

      for (const [i, tc] of cases.entries()) {
        it(`BFS-9 AC3.${i + 1}: ${tc.name}`, async () => {
          await inTx(tc.context, async (c) => {
            if (tc.expectState) {
              await expectSqlState(tc.run(c), tc.expectState);
            } else {
              const res = (await tc.run(c)) as pg.QueryResult;
              expect(res.rows.map((r) => [r.workspace_id, r.mode])).toEqual(tc.expectRows);
              expect(res.rowCount).toBe(tc.expectRows?.length);
            }
          });
          expect(await rivalCounts()).toEqual(rivalBaseline);
        });
      }
    });

    it("BFS-9 AC4.1: brainfs migrate --with-search --with-rls twice on a NOSUPERUSER CREATEROLE migrator", async () => {
      const fx = await ensureMainFixture();
      for (const report of fx.rlsReports) {
        expect(report).toEqual({ ok: true, withSearch: true, withRls: true, rlsEnabled: true });
      }
      await expectRlsOn(migratorUrl, K1_TABLES);
      const roles = await sql(
        migratorUrl,
        "SELECT rolname, rolsuper, rolcreaterole FROM pg_roles WHERE rolname = 'rls_migrator'",
      );
      expect(roles[0]).toMatchObject({ rolsuper: false, rolcreaterole: true });
    });

    it("BFS-9 AC4.2: withRls on core-only, then deferred withSearch protects fs_chunks, then a no-op", async () => {
      await ensureMainFixture();
      const DB = "rls_ac42";
      await createDatabase(main, DB, "rls_migrator");
      const url = roleUrl(main, "rls_migrator", DB);
      await BrainFs.open({ workspaceId: "kernos", databaseUrl: url, migrate: true, withRls: true });
      await expectRlsOn(url, CORE_K1_TABLES);
      expect((await rlsState(url)).has("fs_chunks")).toBe(false);

      await BrainFs.open({
        workspaceId: "kernos",
        databaseUrl: url,
        migrate: true,
        withSearch: true,
      });
      await expectRlsOn(url, K1_TABLES);
      const fns = await sql(
        url,
        "SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('app_index_file_chunks','app_search_fts','app_search_vec','app_search_hybrid')",
      );
      expect(fns[0]?.n).toBe(4);
      await withClient(url, async (c) => {
        expect(Number((await c.query("SELECT count(*)::int AS n FROM fs_chunks")).rows[0]?.n)).toBe(
          0,
        );
        await c.query("BEGIN");
        await c.query("SET LOCAL app.workspace_id = 'kernos'");
        await expectSqlState(
          c.query(
            "INSERT INTO fs_chunks (workspace_id, path, chunk_index, sha256, content) VALUES ('rival', 'x.md', 0, 'abc', 'x')",
          ),
          "42501",
        );
        await c.query("ROLLBACK");
      });
      const ledgerBefore = await sql(
        url,
        "SELECT version FROM fs_schema_migrations ORDER BY version",
      );
      await BrainFs.open({
        workspaceId: "kernos",
        databaseUrl: url,
        migrate: true,
        withSearch: true,
      });
      expect(await sql(url, "SELECT version FROM fs_schema_migrations ORDER BY version")).toEqual(
        ledgerBefore,
      );
      await expectRlsOn(url, K1_TABLES);
    });

    it("BFS-9 AC4.3: dbAdapter migration with withSearch and withRls succeeds twice", async () => {
      await ensureMainFixture();
      const DB = "rls_ac43";
      await createDatabase(main, DB, "rls_migrator");
      const url = roleUrl(main, "rls_migrator", DB);
      await withClient(url, async (client) => {
        for (let i = 0; i < 2; i += 1) {
          const fs = await BrainFs.open({
            workspaceId: "kernos",
            dbAdapter: pgAdapter(client),
            migrate: true,
            withSearch: true,
            withRls: true,
          });
          expect((await fs.stat()).workspaceId).toBe("kernos");
        }
      });
      const ledger = await sql(url, "SELECT version FROM fs_schema_migrations");
      const versions = ledger.map((r) => String(r.version));
      expect(versions).toEqual(
        expect.arrayContaining(["20261207145518_workspace_rpcs", "20261207145519_workspace_rls"]),
      );
      await expectRlsOn(url, K1_TABLES);
    });

    it("BFS-9 AC4.6: CLI push, ls, cat, log, index, search, and exec work on kernos and show no rival items", async () => {
      await ensureMainFixture();
      const dir = mkdtempSync(join(tmpdir(), "bfs9-cli-"));
      try {
        const local = join(dir, "cli-note.md");
        writeFileSync(local, "kernos cli invoice note\n");
        const base = ["--database-url", migratorUrl, "-w", "kernos"];
        const outputs: string[] = [];
        const ok = (args: string[]) => {
          const res = runCli([...base, ...args]);
          expect(res.status, `${args.join(" ")}: ${res.stderr}`).toBe(0);
          outputs.push(res.stdout);
          return res.stdout;
        };
        ok(["push", local, "cli/note.md"]);
        const ls = ok(["ls", "/"]);
        expect(ls).toContain("secret.txt");
        expect(ok(["cat", "secret.txt"])).toContain(KERNOS_SECRET);
        expect(ok(["log", "shared/config.json"]).length).toBeGreaterThan(0);
        ok(["index", "cli/note.md"]);
        const search = ok(["search", "invoice", "--json"]);
        expect(search).toContain("kernos");
        expect(ok(["exec", "cat secret.txt"])).toContain(KERNOS_SECRET);
        for (const out of outputs) {
          expect(out).not.toContain(RIVAL_SECRET);
          expect(out).not.toContain("rival invoice");
          expect(out).not.toContain('"owner":"rival"');
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("BFS-9 AC4.7: a runtime login without brainfs_app fails naming the GRANT", async () => {
      await ensureMainFixture();
      await expect(
        BrainFs.open({ workspaceId: "kernos", databaseUrl: ungrantedUrl }),
      ).rejects.toThrow("GRANT brainfs_app TO rls_ungranted WITH INHERIT FALSE, SET TRUE;");
    });

    it("BFS-9 AC14.3: deferred withSearch in default mode installs search RPCs and keeps RLS off", async () => {
      await ensureMainFixture();
      const DB = "rls_ac143";
      await createDatabase(main, DB, "rls_migrator");
      const url = roleUrl(main, "rls_migrator", DB);
      await BrainFs.open({ workspaceId: "kernos", databaseUrl: url, migrate: true });
      expect((await rlsState(url)).has("fs_chunks")).toBe(false);
      const fs = await BrainFs.open({
        workspaceId: "kernos",
        databaseUrl: url,
        migrate: true,
        withSearch: true,
      });
      const fns = await sql(
        url,
        "SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('app_index_file_chunks','app_search_fts','app_search_vec','app_search_hybrid')",
      );
      expect(fns[0]?.n).toBe(4);
      await fs.writeFile("notes/today.md", "kernos invoice reconciliation\n");
      await fs.indexFile("notes/today.md", { embedding: angleEmbedding(0.3) });
      const hits = await fs.search("invoice", { embedding: angleEmbedding(0.3), limit: 5 });
      expect(hits.map((h) => h.path)).toContain("notes/today.md");
      await expectRlsOffEverywhere(url);
    });

    it("BFS-9 AC14.4: --with-rls upgrades a seeded default database in place and plain migrate keeps RLS on", async () => {
      const fx = await ensureMainFixture();
      expect(fx.offReport).toEqual({
        ok: true,
        withSearch: true,
        withRls: false,
        rlsEnabled: false,
      });
      expect(fx.rlsReports[0]).toEqual({
        ok: true,
        withSearch: true,
        withRls: true,
        rlsEnabled: true,
      });
      expect(fx.plainReportAfterRls).toEqual({
        ok: true,
        withSearch: false,
        withRls: false,
        rlsEnabled: true,
      });
      await expectRlsOn(migratorUrl, K1_TABLES);
      const k = await BrainFs.open({
        workspaceId: "kernos",
        databaseUrl: migratorUrl,
        objectStore: sharedObjects,
      });
      const r = await BrainFs.open({
        workspaceId: "rival",
        databaseUrl: migratorUrl,
        objectStore: sharedObjects,
      });
      expect((await k.readFile("secret.txt")).toString("utf8")).toBe(KERNOS_SECRET);
      expect((await r.readFile("secret.txt")).toString("utf8")).toBe(RIVAL_SECRET);
      expect((await r.readFile("same/object.bin")).equals(S_OBJ_BYTES)).toBe(true);
      const rHits = await r.search("invoice", { limit: 5 });
      expect(rHits.length).toBeGreaterThan(0);
      expect(rHits.every((h) => h.content.includes("rival"))).toBe(true);
    });

    it("BFS-9 AC14.5: disabling RLS on fs_files makes open and gcBlobs fail closed until --with-rls repairs it", async () => {
      await ensureMainFixture();
      const DB = "rls_ac145";
      await createDatabase(main, DB, "rls_migrator");
      const url = roleUrl(main, "rls_migrator", DB);
      cliMigrate(url, ["--with-search", "--with-rls"]);
      const handle = await BrainFs.open({ workspaceId: "kernos", databaseUrl: url });
      await handle.writeFile("doc.txt", "kernos doc\n");

      await sql(superUrl(main, DB), "ALTER TABLE fs_files DISABLE ROW LEVEL SECURITY");
      await expect(BrainFs.open({ workspaceId: "kernos", databaseUrl: url })).rejects.toThrow(
        "RLS state inconsistent",
      );
      await expect(handle.gcBlobs({ retainCommits: 0 })).rejects.toThrow("RLS state inconsistent");
      await withClient(url, async (c) => {
        await c.query("BEGIN");
        await expectSqlState(c.query("SELECT app_enter_workspace('kernos')"), "42501");
        await c.query("ROLLBACK");
        await expectSqlState(c.query("SELECT app_gc_prune_and_collect('kernos', 0)"), "42501");
      });

      const repair = cliMigrate(url, ["--with-rls"]);
      expect(repair.rlsEnabled).toBe(true);
      await expectRlsOn(url, K1_TABLES);
      const reopened = await BrainFs.open({ workspaceId: "kernos", databaseUrl: url });
      expect((await reopened.readFile("doc.txt")).toString("utf8")).toBe("kernos doc\n");
      await handle.gcBlobs({ retainCommits: 0 });
    });

    it("BFS-9 AC14.6: a custom BrainFsStore that overrides only migrate rejects withRls", () => {
      const res = spawnSync(
        "cargo",
        [
          "test",
          "-p",
          "brainfs-core",
          "--lib",
          "--locked",
          "bfs_9_ac14_6_custom_store_rejects_with_rls",
        ],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${process.env.HOME ?? ""}/.cargo/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
          },
        },
      );
      const out = `${res.stdout}\n${res.stderr}`;
      expect(res.status, out).toBe(0);
      expect(out).toContain("bfs_9_ac14_6_custom_store_rejects_with_rls ... ok");
      expect(out).toMatch(/test result: ok\. 1 passed/);
    }, 600_000);
  });

  describe("R2: store RPCs scope every transaction", () => {
    it("BFS-9 AC5.1: SDK over a superuser databaseUrl operates cleanly on kernos", async () => {
      await ensureMainFixture();
      const fs = await BrainFs.open({
        workspaceId: "kernos",
        databaseUrl: superUrl(main, MAIN_DB),
        objectStore: sharedObjects,
        withSearch: true,
      });
      await exerciseKernos(fs, "superuser");
    });

    it("BFS-9 AC5.2: SDK over a NOINHERIT zero-grant brainfs_app login operates cleanly on kernos", async () => {
      await ensureMainFixture();
      const grants = await sql(
        superUrl(main, MAIN_DB),
        "SELECT count(*)::int AS n FROM information_schema.role_table_grants WHERE grantee = 'rls_tenant_app'",
      );
      expect(grants[0]?.n).toBe(0);
      await exerciseKernos(await openTenant("kernos"), "tenant");
    });

    it("BFS-9 AC5.3: SDK over dbAdapter on the zero-grant login, inside a caller transaction and with dirty session state", async () => {
      await ensureMainFixture();
      await withClient(tenantUrl, async (client) => {
        const fs = await BrainFs.open({
          workspaceId: "kernos",
          dbAdapter: pgAdapter(client),
          objectStore: sharedObjects,
          withSearch: true,
        });
        await exerciseKernos(fs, "adapter");

        await client.query("BEGIN");
        expect((await fs.readFile("secret.txt")).toString("utf8")).toBe(KERNOS_SECRET);
        await fs.writeFile("flows/adapter-tx/x.txt", "inside caller tx\n");
        await client.query("COMMIT");
        expect((await fs.readFile("flows/adapter-tx/x.txt")).toString("utf8")).toBe(
          "inside caller tx\n",
        );

        await client.query("SET app.workspace_id = 'rival'");
        expect((await fs.readFile("secret.txt")).toString("utf8")).toBe(KERNOS_SECRET);
        expect((await fs.listFiles()).every((e) => e.workspaceId === "kernos")).toBe(true);
        const after = await client.query(
          "SELECT current_user AS u, current_setting('role') AS r, current_setting('app.workspace_id', true) AS ws",
        );
        expect(after.rows[0]).toEqual({ u: "rls_tenant_app", r: "none", ws: "rival" });
        await client.query("RESET app.workspace_id");
      });
    });

    it("BFS-9 AC12: Mount Gateway routes enforce workspace row-level security", async () => {
      await ensureMainFixture();
      const gateway = createGatewayHandler({ databaseUrl: tenantUrl, signingSecret: GW_SECRET });
      const sessionId = `gw-ac12-${randomUUID().slice(0, 6)}`;
      const tok = await gateway.mintToken({ workspaceId: "kernos", sessionId, ttlSecs: 300 });
      expect(tok.workspaceId).toBe("kernos");
      const headers = { Authorization: `Bearer ${tok.accessToken}` };

      const treeRes = await gateway(new Request("http://gw.local/v1/tree", { headers }));
      expect(treeRes.status).toBe(200);
      const tree = (await treeRes.json()) as {
        entries: Array<{ path: string; sha256: string }>;
      };
      const secretEntry = tree.entries.find((e) => e.path === "secret.txt");
      expect(secretEntry?.sha256).toBe(sha256Hex(KERNOS_SECRET));
      expect(tree.entries.some((e) => e.sha256 === sha256Hex(RIVAL_SECRET))).toBe(false);

      const blobRes = await gateway(
        new Request(`http://gw.local/v1/blobs/${sha256Hex(KERNOS_SECRET)}`, { headers }),
      );
      expect(blobRes.status).toBe(200);
      expect(Buffer.from(await blobRes.arrayBuffer()).toString("utf8")).toBe(KERNOS_SECRET);
      const rivalBlob = await gateway(
        new Request(`http://gw.local/v1/blobs/${sha256Hex(RIVAL_SECRET)}`, { headers }),
      );
      expect(rivalBlob.status).toBe(404);

      const commitRes = await gateway(
        new Request("http://gw.local/v1/commits", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({
            turnId: `ac12-${sessionId}`,
            message: "gateway write",
            mutations: [
              {
                op: "write",
                path: "gw/ac12.txt",
                contentUtf8: "written over the gateway",
                checkExpected: true,
                expectedSha256: null,
              },
            ],
          }),
        }),
      );
      expect(commitRes.status).toBe(200);
      const commitBody = (await commitRes.json()) as { commitId: number };

      const abort = new AbortController();
      const sseRes = await gateway(
        new Request(`http://gw.local/v1/events?since_commit=${commitBody.commitId - 1}`, {
          headers,
          signal: abort.signal,
        }),
      );
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body?.getReader();
      let sseText = "";
      const deadline = Date.now() + 5_000;
      while (reader && Date.now() < deadline && !sseText.includes("gw/ac12.txt")) {
        const chunk = await reader.read();
        if (chunk.done) break;
        sseText += new TextDecoder().decode(chunk.value);
      }
      abort.abort();
      await reader?.cancel().catch(() => undefined);
      expect(sseText).toContain("workspace=kernos");
      expect(sseText).toContain("gw/ac12.txt");
      expect(sseText).not.toContain("rival");

      const refresh = () =>
        gateway(
          new Request("http://gw.local/v1/token/refresh", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ refreshToken: tok.refreshToken }),
          }),
        );
      const ok = await refresh();
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { workspaceId: string }).workspaceId).toBe("kernos");
      expect(await gateway.revokeSession("kernos", sessionId)).toBe(true);
      expect((await refresh()).status).toBe(401);

      const su = superUrl(main, MAIN_DB);
      const rivalSessions = await sql(
        su,
        "SELECT revoked_at FROM fs_gateway_sessions WHERE workspace_id = 'rival'",
      );
      expect(rivalSessions.length).toBeGreaterThan(0);
      expect(rivalSessions.every((r) => r.revoked_at === null)).toBe(true);
      const rivalFile = await sql(
        su,
        "SELECT count(*)::int AS n FROM fs_files WHERE workspace_id = 'rival' AND path = 'gw/ac12.txt'",
      );
      expect(rivalFile[0]?.n).toBe(0);
      const kernos = await openTenant("kernos");
      expect((await kernos.readFile("gw/ac12.txt")).toString("utf8")).toBe(
        "written over the gateway",
      );
    });

    it("BFS-9 AC6: a single multiplexed backend connection never leaks workspace or role state", async () => {
      await ensureMainFixture();
      await withClient(migratorUrl, async (client) => {
        let chain: Promise<unknown> = Promise.resolve();
        const locked = <T>(fn: () => Promise<T>): Promise<T> => {
          const run = chain.then(fn, fn);
          chain = run.then(
            () => undefined,
            () => undefined,
          );
          return run;
        };
        const adapter = {
          query: (text: string, params?: unknown[]) =>
            locked(async () => {
              const res = await client.query(text, params);
              return { rows: res.rows as Record<string, unknown>[] };
            }),
        };
        const kernos = await BrainFs.open({ workspaceId: "kernos", dbAdapter: adapter });
        const rival = await BrainFs.open({ workspaceId: "rival", dbAdapter: adapter });

        const tasks: Array<() => Promise<void>> = [];
        for (let i = 0; i < 32; i += 1) {
          tasks.push(async () => {
            if (i % 4 === 3) {
              await kernos.writeFile(`mux/k-${i}.txt`, `k${i}`);
            } else {
              expect((await kernos.readFile("secret.txt")).toString("utf8")).toBe(KERNOS_SECRET);
            }
          });
          tasks.push(async () => {
            if (i === 7) {
              const t = rival.beginTurn({ sessionId: "mux", turnId: `cas-fail-${i}` });
              await expect(
                (async () => {
                  await t.writeFile("secret.txt", "overwrite", { expectedHash: "0".repeat(64) });
                  await t.commit("cas conflict");
                })(),
              ).rejects.toMatchObject({ code: "cas_conflict" });
            } else if (i % 4 === 1) {
              await rival.writeFile(`mux/r-${i}.txt`, `r${i}`);
            } else {
              expect((await rival.readFile("secret.txt")).toString("utf8")).toBe(RIVAL_SECRET);
            }
          });
          if (i % 8 === 0) {
            tasks.push(async () => {
              await locked(async () => {
                await client.query("BEGIN");
                await client.query("SET LOCAL app.workspace_id = 'rival'");
                await client.query("COMMIT");
              });
              expect((await kernos.readFile("secret.txt")).toString("utf8")).toBe(KERNOS_SECRET);
            });
          }
          if (i % 2 === 0) {
            tasks.push(async () => {
              const res = await locked(() => client.query("SELECT * FROM fs_files"));
              expect(res.rows.length).toBe(0);
            });
          }
        }
        expect(tasks.length).toBe(32 + 32 + 4 + 16);
        await Promise.all(tasks.map((t) => t()));

        const idle = await client.query(
          "SELECT current_user AS u, COALESCE(current_setting('app.workspace_id', true), '') AS ws",
        );
        expect(idle.rows[0]).toEqual({ u: "rls_migrator", ws: "" });
      });
    });
  });

  describe("R3: global fs_blobs isolation", () => {
    const S_IN = sha256Hex(S_IN_BYTES);
    const S_OBJ = sha256Hex(S_OBJ_BYTES);

    async function assertDedupedBlobs(): Promise<void> {
      const su = superUrl(main, MAIN_DB);
      const rls = await sql(
        su,
        "SELECT relname, relrowsecurity FROM pg_class WHERE relname IN ('fs_blobs','fs_schema_migrations') AND relkind = 'r' ORDER BY relname",
      );
      expect(rls).toEqual([
        { relname: "fs_blobs", relrowsecurity: false },
        { relname: "fs_schema_migrations", relrowsecurity: false },
      ]);
      const counts = await sql(
        su,
        "SELECT sha256, count(*)::int AS n FROM fs_blobs WHERE sha256 = ANY($1) GROUP BY sha256 ORDER BY sha256",
        [[S_IN, S_OBJ]],
      );
      expect(counts.map((r) => r.n)).toEqual([1, 1]);
      const refs = await sql(
        su,
        "SELECT count(DISTINCT workspace_id)::int AS n FROM fs_files WHERE sha256 = $1",
        [S_OBJ],
      );
      expect(refs[0]?.n).toBe(2);
    }

    it("BFS-9 AC7.1: outsider cannot read or inspect S_in and S_obj via BrainFs, brainfs cat, or the gateway", async () => {
      await ensureMainFixture();
      await assertDedupedBlobs();
      const outsider = await openTenant("outsider");
      expect(await outsider.inspectBlob(S_IN)).toBeNull();
      expect(await outsider.inspectBlob(S_OBJ)).toBeNull();
      await expect(outsider.readFile("same/inline.txt")).rejects.toThrow();
      await expect(outsider.readFile("same/object.bin")).rejects.toThrow();
      for (const p of ["same/inline.txt", "same/object.bin"]) {
        const res = runCli(["--database-url", tenantUrl, "-w", "outsider", "cat", p]);
        expect(res.status).not.toBe(0);
        expect(res.stdout).toBe("");
      }
      const gateway = createGatewayHandler({ databaseUrl: tenantUrl, signingSecret: GW_SECRET });
      const tok = await gateway.mintToken({ workspaceId: "outsider", sessionId: "gw-outsider" });
      for (const sha of [S_IN, S_OBJ]) {
        const res = await gateway(
          new Request(`http://gw.local/v1/blobs/${sha}`, {
            headers: { Authorization: `Bearer ${tok.accessToken}` },
          }),
        );
        expect(res.status).toBe(404);
      }
      // Naming a digest is no proof of its bytes: a write that only references S_in or S_obj
      // by sha256 is refused, so the outsider cannot authorize itself for content it never held.
      for (const sha of [S_IN, S_OBJ]) {
        const res = await gateway(
          new Request("http://gw.local/v1/commits", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${tok.accessToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              turnId: `ac71-${sha.slice(0, 8)}`,
              message: "reference a digest it never held",
              mutations: [{ op: "write", path: `stolen/${sha.slice(0, 8)}`, sha256: sha }],
            }),
          }),
        );
        expect(res.status, await res.clone().text()).not.toBe(200);
      }
      expect(await outsider.listFiles("stolen")).toEqual([]);
      expect(await outsider.inspectBlob(S_OBJ)).toBeNull();
    });

    it("BFS-9 AC7.6: a definer call in kernos context cannot clear the staging lease of a rival-only blob", async () => {
      await ensureMainFixture();
      const su = superUrl(main, MAIN_DB);
      const rivalSha = sha256Hex(RIVAL_SECRET);
      const lease = async () =>
        (
          await sql(
            su,
            `SELECT pending_until IS NOT NULL AS leased FROM fs_blobs WHERE sha256 = '${rivalSha}'`,
          )
        )[0]?.leased;
      await sql(
        su,
        `UPDATE fs_blobs SET pending_until = now() + interval '1 hour' WHERE sha256 = '${rivalSha}'`,
      );
      expect(await lease()).toBe(true);
      const recomputeAs = (ws: string) =>
        withClient(tenantUrl, async (c) => {
          await c.query("BEGIN");
          await c.query("SET LOCAL ROLE brainfs_app");
          await c.query("SELECT set_config('app.workspace_id', $1, true)", [ws]);
          await c.query(
            "SELECT _brainfs_definer_recompute_blob_ref_counts($1::text[], $1::text[])",
            [[rivalSha]],
          );
          await c.query("COMMIT");
        });
      await recomputeAs("kernos");
      expect(await lease()).toBe(true);
      await recomputeAs("rival");
      expect(await lease()).toBe(false);
    });

    const directDml: Array<[string, string]> = [
      ["SELECT content FROM fs_blobs", "AC7.2"],
      ["INSERT INTO fs_blobs (sha256, byte_size) VALUES ('x', 0)", "AC7.3"],
      ["UPDATE fs_blobs SET ref_count = 0", "AC7.4"],
      ["DELETE FROM fs_blobs", "AC7.5"],
    ];
    for (const [stmt, id] of directDml) {
      it(`BFS-9 ${id}: SET LOCAL ROLE brainfs_app; ${stmt} is rejected with 42501`, async () => {
        await ensureMainFixture();
        await assertDedupedBlobs();
        await withClient(migratorUrl, async (c) => {
          await c.query("BEGIN");
          await c.query("SET LOCAL ROLE brainfs_app");
          await expectSqlState(c.query(stmt), "42501");
          await c.query("ROLLBACK");
        });
      });
    }

    it("BFS-9 AC7.6: the NOINHERIT app login cannot call _brainfs_definer_read_blob_slice directly", async () => {
      await ensureMainFixture();
      await withClient(tenantUrl, async (c) => {
        await expectSqlState(
          c.query("SELECT * FROM _brainfs_definer_read_blob_slice('outsider', $1, NULL, NULL)", [
            S_IN,
          ]),
          "42501",
        );
      });
    });

    it("BFS-9 AC7.7: grants held before --with-rls on fs_blobs columns and helpers are revoked", async () => {
      const fx = await ensureMainFixture();
      expect(fx.legacyReadBeforeUpgrade).toBeGreaterThan(0);
      await withClient(legacyUrl, async (c) => {
        await expectSqlState(c.query("SELECT content FROM fs_blobs LIMIT 1"), "42501");
        await expectSqlState(
          c.query("SELECT * FROM _brainfs_definer_read_blob_slice('kernos', $1, NULL, NULL)", [
            S_IN,
          ]),
          "42501",
        );
      });
      const acl = await sql(
        superUrl(main, MAIN_DB),
        `SELECT count(*)::int AS n FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
          WHERE c.relname = 'fs_blobs' AND a.attacl IS NOT NULL
            AND EXISTS (SELECT 1 FROM aclexplode(a.attacl) x
                         WHERE pg_get_userbyid(x.grantee) <> 'brainfs_admin')`,
      );
      expect(acl[0]?.n).toBe(0);
    });

    it("BFS-9 AC7.8: app_stage_inline_blob with a payload that does not match its digest fails with 22023", async () => {
      await ensureMainFixture();
      await withClient(tenantUrl, async (c) => {
        await expectSqlState(
          c.query("SELECT app_stage_inline_blob('outsider', $1, $2)", [
            S_IN,
            Buffer.from("wrong-bytes"),
          ]),
          "22023",
        );
      });
    });
  });

  describe("R3b: blob pins stay global and admin-only under RLS", () => {
    const DB = "rls_pins";
    let url = "";
    let tenantPinsUrl = "";
    let gcPinsUrl = "";
    let ungrantedPinsUrl = "";
    const objects = new InMemoryObjectStore();

    beforeAll(async () => {
      await ensureMainFixture();
      await createDatabase(main, DB, "rls_migrator");
      url = roleUrl(main, "rls_migrator", DB);
      tenantPinsUrl = roleUrl(main, "rls_tenant_app", DB);
      gcPinsUrl = roleUrl(main, "rls_gc_worker", DB);
      ungrantedPinsUrl = roleUrl(main, "rls_ungranted", DB);
      cliMigrate(url, ["--with-rls"]);
    });

    const open = (ws: string, conn: string) =>
      BrainFs.open({ workspaceId: ws, databaseUrl: conn, objectStore: objects });

    it("BFS-9 AC7.9: fs_blob_pins has no row-level security and no privilege outside brainfs_admin", async () => {
      const su = superUrl(main, DB);
      const rel = await sql(
        su,
        "SELECT relrowsecurity, pg_get_userbyid(relowner) AS owner FROM pg_class WHERE relname = 'fs_blob_pins' AND relkind = 'r'",
      );
      expect(rel).toEqual([{ relrowsecurity: false, owner: "brainfs_admin" }]);
      const acl = await sql(
        su,
        `SELECT count(*)::int AS n FROM pg_class c
           CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) x
          WHERE c.relname = 'fs_blob_pins' AND pg_get_userbyid(x.grantee) <> 'brainfs_admin'`,
      );
      expect(acl[0]?.n).toBe(0);
      const definers = await sql(
        su,
        `SELECT proname, prosecdef FROM pg_proc
          WHERE proname IN ('_brainfs_definer_pin_blobs', '_brainfs_definer_stage_pinned_blobs',
                            '_brainfs_definer_unpin_blobs', '_brainfs_definer_unpin_scope',
                            '_brainfs_definer_list_pinned_blobs', '_brainfs_definer_read_pinned_blob')
          ORDER BY proname`,
      );
      expect(definers).toHaveLength(6);
      expect(definers.every((r) => r.prosecdef === true)).toBe(true);
      await withClient(url, async (c) => {
        for (const [stmt, params] of [
          ["SELECT * FROM fs_blob_pins", []],
          ["INSERT INTO fs_blob_pins (scope_id, sha256) VALUES ('s', $1)", ["a".repeat(64)]],
          ["DELETE FROM fs_blob_pins", []],
        ] as const) {
          await c.query("BEGIN");
          await c.query("SET LOCAL ROLE brainfs_app");
          await expectSqlState(c.query(stmt, [...params]), "42501");
          await c.query("ROLLBACK");
        }
      });
    });

    it("BFS-9 AC7.10: a brainfs_app login pins, lists, reads, stages, and unpins through the RPCs", async () => {
      const bytes = patternBytes(300_000, 901);
      const sha = sha256Hex(bytes);
      const kernos = await open("kernos-pins", tenantPinsUrl);
      await kernos.writeFile("pinned.bin", bytes);
      expect(await kernos.pinBlobs("kernos-scope", [sha])).toMatchObject({ pinned: 1 });
      const list = await kernos.listPinnedBlobs("kernos-scope");
      expect(list.map((p) => p.sha256)).toEqual([sha]);
      expect((await kernos.readPinnedBlob("kernos-scope", sha)).equals(bytes)).toBe(true);

      const outsider = await open("outsider-pins", tenantPinsUrl);
      // A workspace that never referenced the digest cannot pin it under a scope of its own.
      await expect(outsider.pinBlobs("outsider-scope", [sha])).rejects.toMatchObject({
        code: "blob_not_found",
      });
      expect(await outsider.stagePinnedBlobs("kernos-scope", [sha])).toMatchObject({ staged: 1 });
      expect(await kernos.unpinScope("kernos-scope")).toMatchObject({ unpinned: 1 });
      expect(await kernos.listPinnedBlobs("kernos-scope")).toEqual([]);
    });

    it("BFS-9 AC7.11: pin helpers refuse a login without brainfs_app and a workspace that is not the active context", async () => {
      await withClient(ungrantedPinsUrl, async (c) => {
        const err = await expectSqlState(
          c.query("SELECT app_list_pinned_blobs('kernos-scope', NULL, 10)"),
          "42501",
        );
        expect(err.message).toContain("GRANT brainfs_app TO");
        await expectSqlState(
          c.query("SELECT * FROM app_read_pinned_blob('kernos-scope', $1)", ["a".repeat(64)]),
          "42501",
        );
      });
      await withClient(tenantPinsUrl, async (c) => {
        // NOINHERIT: the login itself holds no EXECUTE on the definer helpers.
        await expectSqlState(
          c.query("SELECT _brainfs_definer_list_pinned_blobs('kernos-scope', NULL, 10)"),
          "42501",
        );
        await c.query("BEGIN");
        await c.query("SET LOCAL ROLE brainfs_app");
        await c.query("SELECT set_config('app.workspace_id', 'outsider-pins', true)");
        await expectSqlState(
          c.query("SELECT _brainfs_definer_pin_blobs('kernos-pins', 'x-scope', ARRAY[$1])", [
            "a".repeat(64),
          ]),
          "42501",
        );
        await c.query("ROLLBACK");
      });
    });

    it("BFS-9 AC7.12: gcBlobs as brainfs_admin keeps a pinned blob and reclaims it once unpinned", async () => {
      for (const [n, size] of [
        [1, 4_096],
        [2, 300_000],
      ] as const) {
        const bytes = patternBytes(size, 950 + n);
        const sha = sha256Hex(bytes);
        const ws = `kernos-pingc${n}`;
        const writer = await open(ws, tenantPinsUrl);
        await writer.writeFile("keep.bin", bytes);
        await writer.pinBlobs(`gc-scope-${n}`, [sha]);
        const del = writer.beginTurn({ sessionId: "pins", turnId: `del-${n}` });
        await del.deleteFile("keep.bin");
        await del.commit("delete pinned file");
        const gc = await open(ws, gcPinsUrl);
        const kept = await gc.gcBlobs({ retainCommits: 0 });
        expect(kept.deletedBlobs).not.toContain(sha);
        expect((await writer.readPinnedBlob(`gc-scope-${n}`, sha)).equals(bytes)).toBe(true);
        await writer.unpinBlobs(`gc-scope-${n}`, [sha]);
        const reclaimed = await gc.gcBlobs({ retainCommits: 0 });
        expect(reclaimed.deletedBlobs).toContain(sha);
        const rows = await sql(superUrl(main, DB), "SELECT 1 FROM fs_blobs WHERE sha256 = $1", [
          sha,
        ]);
        expect(rows).toHaveLength(0);
      }
    });

    it("BFS-9 AC7.13: a brainfs_app login moves the storage key of a GC-locked blob only", async () => {
      const bytes = patternBytes(300_000, 970);
      const sha = sha256Hex(bytes);
      const su = superUrl(main, DB);
      const row = async () =>
        (
          await sql(su, "SELECT storage_key, gc_locked_until FROM fs_blobs WHERE sha256 = $1", [
            sha,
          ])
        )[0];
      const rotate = (key: string) =>
        withClient(tenantPinsUrl, (c) =>
          c.query("SELECT app_rotate_gc_locked_blob($1, $2, $3, $4)", [
            "outsider",
            sha,
            bytes.length,
            key,
          ]),
        );
      await (await open("kernos-rotate", tenantPinsUrl)).writeFile("live.bin", bytes);
      const live = await row();
      expect(live?.storage_key).toBeTruthy();
      expect(live?.gc_locked_until).toBeNull();

      await rotate("missing-key");
      expect((await row())?.storage_key).toBe(live?.storage_key);
      const reader = await open("kernos-rotate", tenantPinsUrl);
      expect((await reader.readFile("live.bin")).equals(bytes)).toBe(true);

      await sql(
        su,
        "UPDATE fs_blobs SET gc_locked_until = now() + interval '60 seconds' WHERE sha256 = $1",
        [sha],
      );
      await rotate("fresh-key");
      expect(await row()).toEqual({ storage_key: "fresh-key", gc_locked_until: null });
    });
  });

  describe("R4: garbage collection under brainfs_admin", () => {
    const DB = "rls_gc";
    let url = "";

    beforeAll(async () => {
      await ensureMainFixture();
      await createDatabase(main, DB, "rls_migrator");
      url = roleUrl(main, "rls_migrator", DB);
      cliMigrate(url, ["--with-search", "--with-rls"]);
    });

    type Conn = "databaseUrl" | "dbAdapter";
    type Tier = "inline" | "object";
    type Behavior = "normal" | "delete-throws-once" | "reopen-without-store";

    async function gcExample(n: number, conn: Conn, tier: Tier, behavior: Behavior): Promise<void> {
      const objects = new InMemoryObjectStore();
      const clients: pg.Client[] = [];
      const open = async (ws: string, withStore = true) => {
        if (conn === "databaseUrl") {
          return BrainFs.open({
            workspaceId: ws,
            databaseUrl: url,
            ...(withStore ? { objectStore: objects } : {}),
          });
        }
        const client = new pg.Client({ connectionString: url });
        await client.connect();
        clients.push(client);
        return BrainFs.open({
          workspaceId: ws,
          dbAdapter: pgAdapter(client),
          ...(withStore ? { objectStore: objects } : {}),
        });
      };
      try {
        const kId = `kernos-gc${n}`;
        const rId = `rival-gc${n}`;
        const size = tier === "inline" ? 4_096 : 300_000;
        const sBytes = patternBytes(size, 100 + n);
        const uBytes = patternBytes(size, 200 + n);
        const S = sha256Hex(sBytes);
        const U = sha256Hex(uBytes);

        const kernos = await open(kId);
        const rival = await open(rId);
        await kernos.writeFile("doc.bin", sBytes);
        await rival.writeFile("doc.bin", sBytes);
        await kernos.writeFile("orphan.bin", uBytes);
        const sKey = (await kernos.inspectBlob(S))?.storageKey ?? null;
        const uKey = (await kernos.inspectBlob(U))?.storageKey ?? null;
        if (tier === "object") {
          expect(sKey).toBeTruthy();
          expect(uKey).toBeTruthy();
          expect(objects.objects.has(sKey ?? "")).toBe(true);
          expect(objects.objects.has(uKey ?? "")).toBe(true);
        }
        const del = kernos.beginTurn({ sessionId: "gc", turnId: `del-${n}` });
        await del.deleteFile("doc.bin");
        await del.deleteFile("orphan.bin");
        await del.commit("delete both");

        const su = superUrl(main, DB);
        if (behavior === "normal") {
          const res = await kernos.gcBlobs({ retainCommits: 0 });
          expect(res.deletedBlobs).toContain(U);
          expect(res.deletedBlobs).not.toContain(S);
          const sRow = await sql(su, "SELECT ref_count FROM fs_blobs WHERE sha256 = $1", [S]);
          expect(Number(sRow[0]?.ref_count)).toBeGreaterThanOrEqual(1);
          if (tier === "object") {
            expect(objects.objects.has(sKey ?? "")).toBe(true);
            expect(objects.objects.has(uKey ?? "")).toBe(false);
          }
        } else if (behavior === "delete-throws-once") {
          objects.failDeleteOnce.add(uKey ?? "");
          await expect(kernos.gcBlobs({ retainCommits: 0 })).rejects.toThrow();
          const uRow = await sql(
            su,
            "SELECT gc_locked_until, storage_key FROM fs_blobs WHERE sha256 = $1",
            [U],
          );
          expect(uRow).toHaveLength(1);
          expect(uRow[0]?.gc_locked_until).toBeNull();
          const retry = await kernos.gcBlobs({ retainCommits: 0 });
          expect(retry.deletedBlobs).toContain(U);
          expect(retry.deletedBlobs).not.toContain(S);
          expect(objects.objects.has(uKey ?? "")).toBe(false);
          expect(objects.objects.has(sKey ?? "")).toBe(true);
        } else {
          const bare = await open(kId, false);
          const skipped = await bare.gcBlobs({ retainCommits: 0 });
          expect(skipped.deletedBlobs).not.toContain(U);
          expect(skipped.deletedBlobs).not.toContain(S);
          const uRow = await sql(
            su,
            "SELECT gc_locked_until, storage_key FROM fs_blobs WHERE sha256 = $1",
            [U],
          );
          expect(uRow).toHaveLength(1);
          expect(uRow[0]?.storage_key).toBe(uKey);
          expect(uRow[0]?.gc_locked_until).toBeNull();
          const later = await kernos.gcBlobs({ retainCommits: 0 });
          expect(later.deletedBlobs).toContain(U);
          expect(objects.objects.has(uKey ?? "")).toBe(false);
        }
        expect((await rival.readFile("doc.bin")).equals(sBytes)).toBe(true);
      } finally {
        for (const c of clients) await c.end().catch(() => undefined);
      }
    }

    const examples: Array<[Conn, Tier, Behavior]> = [
      ["databaseUrl", "inline", "normal"],
      ["databaseUrl", "object", "normal"],
      ["dbAdapter", "inline", "normal"],
      ["dbAdapter", "object", "normal"],
      ["databaseUrl", "object", "delete-throws-once"],
      ["databaseUrl", "object", "reopen-without-store"],
    ];
    for (const [i, [conn, tier, behavior]] of examples.entries()) {
      it(`BFS-9 AC8.${i + 1}: gcBlobs(0) over ${conn} on ${tier} blobs (${behavior}) keeps the shared digest`, async () => {
        await gcExample(i + 1, conn, tier, behavior);
      });
    }

    describe("AC9 bypass role", () => {
      const DB9 = "rls_ac9";
      let url9 = "";
      const orphans: Record<string, string> = {};

      beforeAll(async () => {
        await ensureMainFixture();
        await createDatabase(main, DB9, "rls_migrator");
        url9 = roleUrl(main, "rls_migrator", DB9);
        cliMigrate(url9, ["--with-search", "--with-rls"]);
        for (const ws of ["kernos", "rival"]) {
          const fs = await BrainFs.open({ workspaceId: ws, databaseUrl: url9 });
          await fs.writeFile("file.txt", `${ws} invoice file\n`);
          const orphanBytes = `${ws} orphan ${randomUUID()}\n`;
          await fs.writeFile("orphan.txt", orphanBytes);
          orphans[ws] = sha256Hex(orphanBytes);
          const t = fs.beginTurn({ sessionId: "s", turnId: "del" });
          await t.deleteFile("orphan.txt");
          await t.commit("delete orphan");
        }
      });

      it("BFS-9 AC9.1: the migration role can SET LOCAL ROLE brainfs_admin to count across workspaces", async () => {
        await withClient(url9, async (c) => {
          await c.query("BEGIN");
          await c.query("SET LOCAL ROLE brainfs_admin");
          const all = await c.query("SELECT count(*)::int AS n FROM fs_files");
          expect(Number(all.rows[0]?.n)).toBe(2);
          await c.query("COMMIT");
          const after = await c.query("SELECT count(*)::int AS n FROM fs_files");
          expect(Number(after.rows[0]?.n)).toBe(0);
        });
      });

      it("BFS-9 AC9.2: a dedicated GC login runs gcBlobs and leaves current_user restored", async () => {
        await withClient(roleUrl(main, "rls_gc_worker", DB9), async (client) => {
          const fs = await BrainFs.open({ workspaceId: "kernos", dbAdapter: pgAdapter(client) });
          const res = await fs.gcBlobs({ retainCommits: 0 });
          expect(res.deletedBlobs).toContain(orphans.kernos);
          expect(res.deletedBlobs).not.toContain(orphans.rival);
          const who = await client.query(
            "SELECT current_user AS u, current_setting('role') AS r, COALESCE(current_setting('app.workspace_id', true), '') AS ws",
          );
          expect(who.rows[0]).toEqual({ u: "rls_gc_worker", r: "none", ws: "" });
        });
      });

      it("BFS-9 AC9.3: a tenant-only login writes, reads, and searches kernos only", async () => {
        const fs = await BrainFs.open({
          workspaceId: "kernos",
          databaseUrl: roleUrl(main, "rls_tenant_app", DB9),
          withSearch: true,
        });
        await fs.writeFile("tenant.txt", "tenant invoice write\n");
        expect((await fs.readFile("tenant.txt")).toString("utf8")).toBe("tenant invoice write\n");
        await fs.indexFile("file.txt");
        const hits = await fs.search("invoice", { limit: 10 });
        expect(hits.length).toBeGreaterThan(0);
        expect(hits.every((h) => h.content.includes("kernos"))).toBe(true);
        expect((await fs.listFiles()).every((e) => e.workspaceId === "kernos")).toBe(true);
      });

      it("BFS-9 AC9.4: a tenant-only login cannot SET LOCAL ROLE brainfs_admin", async () => {
        await withClient(roleUrl(main, "rls_tenant_app", DB9), async (c) => {
          await c.query("BEGIN");
          await expectSqlState(c.query("SET LOCAL ROLE brainfs_admin"), "42501");
          await c.query("ROLLBACK");
        });
      });

      it("BFS-9 AC9.5: a tenant-only login running gcBlobs fails naming brainfs_admin", async () => {
        const fs = await BrainFs.open({
          workspaceId: "rival",
          databaseUrl: roleUrl(main, "rls_tenant_app", DB9),
        });
        await expect(fs.gcBlobs({ retainCommits: 0 })).rejects.toThrow("brainfs_admin");
        const still = await sql(superUrl(main, DB9), "SELECT 1 FROM fs_blobs WHERE sha256 = $1", [
          orphans.rival,
        ]);
        expect(still).toHaveLength(1);
      });
    });
  });

  describe("R5: wire budgets and index plans", () => {
    it("BFS-9 AC10: readFiles and writeFiles + commit keep their wire budgets with RLS active", async () => {
      await ensureMainFixture();
      const proxy = await startPgWireCounterProxy(main.host, main.port);
      try {
        const proxied = `postgresql://rls_tenant_app:${PW}@127.0.0.1:${proxy.port}/${MAIN_DB}`;
        const fs = await BrainFs.open({ workspaceId: "kernos-wire", databaseUrl: proxied });
        const filePath = (i: number) =>
          `packages/pkg_${Math.floor(i / 200)}/src/mod_${String(i).padStart(4, "0")}.ts`;
        await Promise.all(
          Array.from({ length: 12 }, async (_, w) => {
            const turn = fs.beginTurn({ sessionId: `seed-${w}`, turnId: `seed-${w}` });
            const batch = [];
            for (let i = w * 500; i < (w + 1) * 500; i += 1) {
              batch.push({ path: filePath(i), content: `export const MOD_${i} = ${i};\n` });
            }
            await turn.writeFiles(batch);
            await turn.commit(`seed ${w}`);
          }),
        );
        await fs.readFiles([filePath(0), filePath(1)]);
        const warm = fs.beginTurn({ sessionId: "warm", turnId: "warm" });
        await warm.writeFiles([{ path: "tmp/warm.txt", content: "warm\n" }]);
        await warm.commit("warm");

        const r0 = proxy.roundTrips();
        const paths = Array.from({ length: 100 }, (_, i) => filePath(i * 53));
        const bufs = await fs.readFiles(paths);
        const readTrips = proxy.roundTrips() - r0;
        expect(bufs).toHaveLength(100);
        expect(bufs[99]?.toString("utf8")).toBe(`export const MOD_${99 * 53} = ${99 * 53};\n`);
        expect(readTrips).toBeLessThanOrEqual(2);

        const w0 = proxy.roundTrips();
        const turn = fs.beginTurn({ sessionId: "w", turnId: "w-100" });
        await turn.writeFiles(
          Array.from({ length: 100 }, (_, i) => ({
            path: `generated/batch_${String(i).padStart(3, "0")}.ts`,
            content: `export const BATCH_${i} = ${i};\n`,
          })),
        );
        const out = await turn.commit("100 files");
        const writeTrips = proxy.roundTrips() - w0;
        expect(out.commitId).toBeGreaterThan(0);
        expect(writeTrips).toBeLessThanOrEqual(3);
      } finally {
        await proxy.close();
      }
    });

    describe("AC11 plans", () => {
      async function seedPlanDb(db: SuiteDb, withRls: boolean): Promise<string> {
        await createDatabase(main, db, "rls_migrator");
        const url = roleUrl(main, "rls_migrator", db);
        cliMigrate(url, withRls ? ["--with-search", "--with-rls"] : ["--with-search"]);
        const fs = await BrainFs.open({
          workspaceId: "kernos",
          databaseUrl: url,
          withSearch: true,
        });
        for (let w = 0; w < 10; w += 1) {
          const turn = fs.beginTurn({ sessionId: "seed", turnId: `seed-${w}` });
          const batch = [];
          for (let i = w * 500; i < (w + 1) * 500; i += 1) {
            batch.push({
              path: `dir_${i % 50}/file_${String(i).padStart(5, "0")}.md`,
              content: `file ${i}\n`,
            });
          }
          await turn.writeFiles(batch);
          await turn.commit(`seed ${w}`);
        }
        await BrainFs.open({ workspaceId: "rival", databaseUrl: url, withSearch: true });
        const su = superUrl(main, db);
        await sql(
          su,
          `INSERT INTO fs_chunks (workspace_id, path, chunk_index, sha256, content, embedding)
           SELECT CASE WHEN g % 10 = 0 THEN 'rival' ELSE 'kernos' END,
                  'dir_' || (g % 50) || '/file_' || lpad(g::text, 5, '0') || '.md',
                  0,
                  encode(sha256(convert_to('file ' || g || E'\n', 'UTF8')), 'hex'),
                  CASE WHEN g % 500 = 25 THEN 'invoice ledger ' ELSE 'routine note ' END || g,
                  ('[' || cos(g / 100.0) || ',' || sin(g / 100.0) || repeat(',0', 1534) || ']')::vector
             FROM generate_series(0, 5499) g`,
        );
        await sql(su, "ANALYZE");
        return su;
      }

      // `forceIndexOrder` turns off explicit sorts, the BFS-8 AC8 method that models the
      // large production tables where an HNSW index scan beats a top-N sort.
      async function explainNested(
        su: string,
        callSql: string,
        forceIndexOrder = false,
      ): Promise<{ plans: string; rows: number }> {
        return withClient(su, async (c) => {
          const notices: string[] = [];
          c.on("notice", (n) => notices.push(String(n.message)));
          await c.query("LOAD 'auto_explain'");
          await c.query("SET auto_explain.log_min_duration = 0");
          await c.query("SET auto_explain.log_nested_statements = on");
          await c.query("SET auto_explain.log_level = notice");
          await c.query("SET client_min_messages = notice");
          if (forceIndexOrder) await c.query("SET enable_sort = off");
          const res = await c.query(`SELECT count(*)::int AS n FROM (${callSql}) _q`);
          return { plans: notices.join("\n"), rows: Number(res.rows[0]?.n) };
        });
      }

      // `args` are SQL literals for the statement's parameters, in `$n` order.
      async function explainPrepared(
        su: string,
        statement: string,
        args: string,
        forceIndexOrder = false,
      ): Promise<string> {
        return withClient(su, async (c) => {
          if (forceIndexOrder) await c.query("SET enable_sort = off");
          await c.query(`PREPARE inline_q AS ${statement}`);
          const res = await c.query(`EXPLAIN (FORMAT TEXT) EXECUTE inline_q(${args})`);
          return res.rows.map((r) => String(r["QUERY PLAN"])).join("\n");
        });
      }

      const modes: Array<[string, boolean]> = [
        ["withRls: false (default)", false],
        ["withRls: true (RLS active)", true],
      ];
      for (const [i, [label, withRls]] of modes.entries()) {
        it(`BFS-9 AC11.${i + 1}: tenant queries and search RPCs keep indexed plans with ${label}`, async () => {
          await ensureMainFixture();
          const su = await seedPlanDb(withRls ? "rls_plan_on" : "rls_plan_off", withRls);
          const q = vecLiteral(angleEmbedding(0.5));

          const point = await explainNested(
            su,
            "SELECT * FROM app_get_files_batch('kernos', ARRAY['dir_7/file_00007.md'])",
          );
          expect(point.rows).toBe(1);
          expect(point.plans, point.plans).toMatch(/fs_files_pkey|idx_fs_files_ws_path_pattern/);
          expect(point.plans, point.plans).not.toContain("Seq Scan on fs_files");

          const prefix = await explainNested(
            su,
            "SELECT * FROM app_list_files('kernos', 'dir_7', 'dir_7/', 'dir_70')",
          );
          expect(prefix.rows).toBe(100);
          expect(prefix.plans, prefix.plans).toMatch(/fs_files_pkey|idx_fs_files_ws_path_pattern/);
          expect(prefix.plans, prefix.plans).not.toContain("Seq Scan on fs_files");

          const fts = await explainNested(
            su,
            "SELECT * FROM app_search_fts('kernos', 'invoice', 10, NULL)",
          );
          expect(fts.rows).toBeGreaterThan(0);
          expect(fts.plans, fts.plans).toContain("idx_fs_chunks_ws_tsv");

          const unscoped = await explainNested(
            su,
            `SELECT * FROM app_search_vec('kernos', '${q}', 10, NULL)`,
            true,
          );
          expect(unscoped.rows).toBe(10);
          expect(unscoped.plans, unscoped.plans).toContain("idx_fs_chunks_embedding_hnsw");

          const scoped = await explainNested(
            su,
            `SELECT * FROM app_search_vec('kernos', '${q}', 10, ARRAY['dir_7'])`,
            true,
          );
          expect(scoped.rows).toBeGreaterThan(0);
          expect(scoped.plans, scoped.plans).toContain("fs_chunks");
          expect(scoped.plans, scoped.plans).not.toContain("idx_fs_chunks_embedding_hnsw");

          if (withRls) {
            // The workspace policy is part of the plan, so the plans above ran under RLS.
            expect(point.plans, point.plans).toContain("current_setting('app.workspace_id'");
          } else {
            expect(point.plans, point.plans).not.toContain("current_setting('app.workspace_id'");
            const proxy = await startPgWireCounterProxy(main.host, main.port);
            try {
              const proxied = `postgresql://rls_migrator:${PW}@127.0.0.1:${proxy.port}/rls_plan_off`;
              const fs = await BrainFs.open({
                workspaceId: "kernos",
                databaseUrl: proxied,
                withSearch: true,
              });
              const scopedFs = await BrainFs.open({
                workspaceId: "kernos",
                databaseUrl: proxied,
                withSearch: true,
                readRoots: ["/dir_7"],
              });
              expect((await fs.readFile("dir_7/file_00007.md")).toString("utf8")).toBe("file 7\n");
              expect(await fs.listFiles("dir_7")).toHaveLength(100);
              expect((await fs.search("invoice", { limit: 10 })).length).toBeGreaterThan(0);
              const emb = angleEmbedding(0.5);
              expect(await fs.search("", { embedding: emb, limit: 10 })).toHaveLength(10);
              const scopedHits = await scopedFs.search("", { embedding: emb, limit: 10 });
              expect(scopedHits.length).toBeGreaterThan(0);
              expect(scopedHits.every((h) => h.path.startsWith("dir_7/"))).toBe(true);
            } finally {
              await proxy.close();
            }
            // With RLS off the store runs inline SQL (Q5), so the statements it sent are explained
            // with the values it bound. A search with limit 10 binds a candidate cap of 40.
            const inline = proxy.sqlTexts().filter((s) => s.includes("_brainfs_inline_mode()"));
            const sent = (needle: string): string => {
              const text = inline.find((s) => s.includes(needle));
              expect(text, `no inline statement with ${needle}`).toBeDefined();
              return text ?? "";
            };

            const inlinePoint = await explainPrepared(
              su,
              sent("LEFT JOIN fs_blobs b"),
              "'kernos', 'dir_7/file_00007.md'",
            );
            expect(inlinePoint, inlinePoint).toMatch(/fs_files_pkey|idx_fs_files_ws_path_pattern/);
            expect(inlinePoint, inlinePoint).not.toContain("Seq Scan on fs_files");

            const inlinePrefix = await explainPrepared(
              su,
              sent("path ~>=~ $3"),
              "'kernos', 'dir_7', 'dir_7/', 'dir_70'",
            );
            expect(inlinePrefix, inlinePrefix).toMatch(
              /fs_files_pkey|idx_fs_files_ws_path_pattern/,
            );
            expect(inlinePrefix, inlinePrefix).not.toContain("Seq Scan on fs_files");

            const inlineFts = await explainPrepared(
              su,
              sent("websearch_to_tsquery"),
              "'kernos', 'invoice', 40",
            );
            expect(inlineFts, inlineFts).toContain("idx_fs_chunks_ws_tsv");

            const inlineUnscoped = await explainPrepared(
              su,
              sent("c.embedding <=> $2::text::vector ASC"),
              `'kernos', '${q}', 40`,
              true,
            );
            expect(inlineUnscoped, inlineUnscoped).toContain("idx_fs_chunks_embedding_hnsw");

            const inlineScoped = await explainPrepared(
              su,
              sent("unnest($4::text[])"),
              `'kernos', '${q}', 40, ARRAY['dir_7']`,
              true,
            );
            expect(inlineScoped, inlineScoped).toContain("fs_chunks");
            expect(inlineScoped, inlineScoped).not.toContain("idx_fs_chunks_embedding_hnsw");
          }
        });
      }
    });
  });
});

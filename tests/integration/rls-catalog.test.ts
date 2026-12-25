import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { BrainFs } from "@braingrid/brainfs";
import { mintGatewayToken } from "@braingrid/brainfs/gateway";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { CLI_BIN } from "./helpers/fsck.js";
import { ident } from "./helpers/global-setup-postgres.js";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";
import { releaseRlsSuiteLock, takeRlsSuiteLock } from "./helpers/rls-suite-lock.js";
import {
  jsonRefusal,
  PROBES,
  type ProbeEntry,
  probeProblems,
  type Rows,
  VEC,
} from "./rls-probes.js";

// BFS-51 R7 and R8: a check generated from the catalog gives every table and every `app_` function
// a verdict, and a probe of each scoped function keeps another workspace out. This file turns RLS
// on, so it creates the cluster roles brainfs_app and brainfs_admin under the RLS suite lock
// (BFS-9), and drops them at the end.

const SUITE_MARK = "brainfs-bfs9-rls-suite";
const BRAINFS_ROLES = ["brainfs_app", "brainfs_admin"] as const;
const SIGNING_SECRET = "bfs51-rls-catalog-signing-secret-0123456789";

/** K4: the host-wide tables, each with its rule. */
const HOST_WIDE: Record<string, string> = {
  fs_blobs: "content deduplicates across workspaces; brainfs_app has no INSERT, UPDATE or DELETE",
  fs_blob_pins: "a pin scope spans workspaces; brainfs_app has no INSERT, UPDATE or DELETE",
  fs_schema_migrations: "the migration ledger; brainfs_app has no INSERT, UPDATE or DELETE",
};

/** R7: the policies of every tenant table, as the migration installs them on fs_files. */
const POLICY_TEXT =
  "(workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))";
const EXPECTED_POLICIES = JSON.stringify([
  {
    name: "brainfs_workspace_isolation",
    cmd: "*",
    permissive: true,
    roles: "{0}",
    using: POLICY_TEXT,
    check: POLICY_TEXT,
  },
  {
    name: "brainfs_workspace_isolation_strict",
    cmd: "*",
    permissive: false,
    roles: "{0}",
    using: POLICY_TEXT,
    check: POLICY_TEXT,
  },
]);

let lockClient: pg.Client | null = null;
let db: TestDatabase | null = null;
let createdRoles = false;
let hasVector = false;
const rows: Record<"a" | "b", Rows> = {} as Record<"a" | "b", Rows>;

function adminUrl(): string {
  const shared = inject("brainfsTestPg");
  if (!shared) throw new Error("no shared test Postgres: run this file in the integration project");
  return shared.adminUrl;
}

function database(): TestDatabase {
  if (!db) throw new Error("the RLS database did not start");
  return db;
}

async function withClient<T>(url: string, body: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  c.on("error", () => {});
  await c.connect();
  try {
    return await body(c);
  } finally {
    await c.end();
  }
}

async function sql(url: string, text: string, params: unknown[] = []) {
  return withClient(url, async (c) => (await c.query(text, params)).rows);
}

/** Rows with each bytea value as its UTF-8 text, so a check can look for content. */
function plain(result: Record<string, unknown>[]): Record<string, unknown>[] {
  return JSON.parse(
    JSON.stringify(result, (_k, v) =>
      v && typeof v === "object" && v.type === "Buffer" && Array.isArray(v.data)
        ? Buffer.from(v.data).toString("utf8")
        : v,
    ),
  );
}

/** `SELECT * FROM fn($1::t1, ...)` with the types of the identity arguments. */
function callSql(e: ProbeEntry): string {
  const types = e.args
    .split(", ")
    .filter(Boolean)
    .map((a) => a.slice(a.indexOf(" ") + 1));
  return `SELECT * FROM ${e.name}(${types.map((t, i) => `$${i + 1}::${t}`).join(", ")})`;
}

/** R7: every failure of the catalog check, each naming its object. */
async function catalogCheck(
  c: pg.ClientBase,
  probes: readonly ProbeEntry[] = PROBES,
): Promise<{ failures: string[]; verdicts: string[] }> {
  const failures: string[] = [];
  const verdicts: string[] = [];
  const bypass =
    (await c.query("SELECT rolbypassrls FROM pg_roles WHERE rolname = 'brainfs_admin'")).rows[0]
      ?.rolbypassrls === true;
  const def = (
    await c.query("SELECT pg_get_functiondef('_brainfs_assert_rls_consistent'::regproc) AS d")
  ).rows[0]?.d as string;
  const consistent = new Set(
    [...(/relname IN \(([^)]*)\)/.exec(def)?.[1] ?? "").matchAll(/'([a-z_]+)'/g)].map((m) => m[1]),
  );
  const tables = (
    await c.query(`
      SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity,
        EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
                AND a.attname = 'workspace_id' AND NOT a.attisdropped) AS tenant,
        pg_catalog.has_table_privilege('brainfs_app', c.oid, 'INSERT, UPDATE, DELETE') AS app_writes
      FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace
        AND c.relkind IN ('r', 'p') ORDER BY c.relname`)
  ).rows;
  const tenantNames: string[] = [];
  for (const t of tables) {
    if (t.tenant) {
      tenantNames.push(t.relname);
      const policies = (
        await c.query(
          `SELECT polname AS name, polcmd AS cmd, polpermissive AS permissive, polroles::text AS roles,
             pg_get_expr(polqual, polrelid) AS using, pg_get_expr(polwithcheck, polrelid) AS check
           FROM pg_policy WHERE polrelid = $1 ORDER BY polname`,
          [t.oid],
        )
      ).rows;
      const bad: string[] = [];
      if (!t.relrowsecurity) bad.push("row security is off");
      if (t.relforcerowsecurity !== bypass)
        bad.push(`FORCE is ${t.relforcerowsecurity}, BYPASSRLS ${bypass}`);
      if (JSON.stringify(policies) !== EXPECTED_POLICIES)
        bad.push(`policies ${JSON.stringify(policies)}`);
      if (!consistent.has(t.relname)) bad.push("not in _brainfs_assert_rls_consistent()");
      if (bad.length > 0) failures.push(`${t.relname}: tenant table: ${bad.join("; ")}`);
      else verdicts.push(`${t.relname}: tenant`);
    } else if (HOST_WIDE[t.relname]) {
      if (t.app_writes) failures.push(`${t.relname}: host-wide table that brainfs_app may write`);
      else verdicts.push(`${t.relname}: host-wide (${HOST_WIDE[t.relname]})`);
    } else {
      failures.push(`${t.relname}: no workspace_id column and not a host-wide table of K4`);
    }
  }

  const fns = (
    await c.query(`
      SELECT p.oid, p.proname, pg_get_function_identity_arguments(p.oid) AS args,
        pg_catalog.has_function_privilege('brainfs_app', p.oid, 'EXECUTE') AS app_runs
      FROM pg_proc p WHERE p.pronamespace = current_schema()::regnamespace
        AND p.proname LIKE 'app\\_%' ORDER BY 2, 3`)
  ).rows;
  const key = (name: string, args: string) => `${name}(${args})`;
  // One entry per function: a second entry of one signature is a failure, not a lost key.
  const entries = new Map<string, ProbeEntry>();
  for (const e of probes) {
    const k = key(e.name, e.args);
    if (entries.has(k)) failures.push(`${k}: two entries in rls-probes.ts`);
    else entries.set(k, e);
  }
  /** Every function of the schema, so a callee of any name is followed (R8). */
  const schemaFns = new Set(
    (
      await c.query(
        "SELECT DISTINCT p.proname FROM pg_proc p WHERE p.pronamespace = current_schema()::regnamespace",
      )
    ).rows.map((r) => r.proname as string),
  );
  const seen = new Set<string>();
  for (const f of fns) {
    const k = key(f.proname, f.args);
    const e = entries.get(k);
    if (!e) {
      failures.push(`${k}: no entry in rls-probes.ts`);
      continue;
    }
    seen.add(k);
    if ((e.kind === "admin") === f.app_runs) {
      failures.push(
        `${k}: kind ${e.kind}, but brainfs_app ${f.app_runs ? "may" : "may not"} execute it`,
      );
    }
    if (e.kind === "global") {
      const why = await touchesTenant(c, f.proname, tenantNames, schemaFns, new Set());
      if (why) failures.push(`${k}: global, but ${why}`);
    }
  }
  for (const k of entries.keys()) {
    if (!seen.has(k)) failures.push(`${k}: entry of rls-probes.ts with no function`);
  }
  return { failures, verdicts };
}

/**
 * Functions that name tenant tables only to read their flags in pg_class, never their rows. The
 * exemption covers the table names only: such a function may not read or write a tenant table
 * (FROM, JOIN, INTO, UPDATE, TABLE, USING), and its callees are checked as any other.
 */
const CATALOG_ONLY: Record<string, string> = {
  _brainfs_assert_rls_consistent: "reads relrowsecurity of the tenant tables in pg_class",
};

/** A read or a write of the rows of `table` in SQL text. */
const rowAccess = (table: string) =>
  new RegExp(
    `\\b(?:FROM|JOIN|INTO|UPDATE|TABLE|USING)\\s+(?:ONLY\\s+)?(?:[a-z_]+\\.)?${table}\\b`,
    "i",
  );

/**
 * R8: why the function touches a tenant table, through its definition or any function of the
 * schema that it calls, whatever the callee's name.
 */
async function touchesTenant(
  c: pg.ClientBase,
  name: string,
  tenant: string[],
  schemaFns: Set<string>,
  visited: Set<string>,
): Promise<string | null> {
  if (visited.has(name)) return null;
  visited.add(name);
  const defs = (
    await c.query(
      `SELECT pg_get_functiondef(p.oid) AS d FROM pg_proc p
        WHERE p.proname = $1 AND p.prokind = 'f' AND p.pronamespace = current_schema()::regnamespace`,
      [name],
    )
  ).rows.map((r) => r.d as string);
  const catalogOnly = CATALOG_ONLY[name] !== undefined;
  for (const d of defs) {
    const table = catalogOnly
      ? tenant.find((t) => rowAccess(t).test(d))
      : tenant.find((t) => new RegExp(`\\b${t}\\b`).test(d));
    if (table) {
      return `${name} ${catalogOnly ? "reads or writes" : "names"} the tenant table ${table}`;
    }
    const called = new Set(
      [...d.matchAll(/\b([a-z_][a-z0-9_]*)\s*\(/gi)]
        .map((m) => (m[1] as string).toLowerCase())
        .filter((n) => schemaFns.has(n)),
    );
    for (const callee of called) {
      if (callee === name) continue;
      const why = await touchesTenant(c, callee, tenant, schemaFns, visited);
      if (why) return `it calls ${callee}: ${why}`;
    }
  }
  return null;
}

/** B's rows in every tenant table, and B's pins, read as the owner. */
async function snapshotB(c: pg.ClientBase): Promise<string> {
  const tenant = (
    await c.query(`
      SELECT c.relname FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace
        AND c.relkind IN ('r', 'p') AND EXISTS (SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = c.oid AND a.attname = 'workspace_id' AND NOT a.attisdropped)
      ORDER BY 1`)
  ).rows.map((r) => r.relname as string);
  const out: Record<string, unknown> = {};
  for (const t of tenant) {
    out[t] = (
      await c.query(
        `SELECT to_jsonb(t)::text AS r FROM ${ident(t)} t WHERE workspace_id = $1 ORDER BY 1`,
        [rows.b.ws],
      )
    ).rows.map((r) => r.r);
  }
  out.fs_blob_pins = (
    await c.query(
      "SELECT to_jsonb(p)::text AS r FROM fs_blob_pins p WHERE scope_id = $1 ORDER BY 1",
      [rows.b.scope],
    )
  ).rows.map((r) => r.r);
  return JSON.stringify(out);
}

/** The strings that only B's rows hold, less those the call itself names. */
function markersOfB(params: unknown[]): string[] {
  const b = rows.b;
  const named = JSON.stringify(plain([{ params }] as Record<string, unknown>[]));
  return [b.ws, b.path, b.sha, b.content.toString("utf8"), b.claimId, b.sessionId, b.scope].filter(
    (m) => !named.includes(m),
  );
}

/**
 * RR4 FND116: the holds of workspace A, or of a pin scope that is not B's, on B's digest: a
 * staging row, a file and a pin. A probe that adds one has let A use B's bytes, whether or not
 * its answer names them.
 */
async function holdsOfB(c: pg.ClientBase): Promise<string[]> {
  return (
    await c.query(
      `SELECT 'fs_workspace_blobs' AS h FROM fs_workspace_blobs WHERE workspace_id = $1 AND sha256 = $2
       UNION ALL SELECT 'fs_files ' || path FROM fs_files WHERE workspace_id = $1 AND sha256 = $2
       UNION ALL SELECT 'fs_blob_pins ' || scope_id FROM fs_blob_pins WHERE sha256 = $2 AND scope_id <> $3
       ORDER BY 1`,
      [rows.a.ws, rows.b.sha, rows.b.scope],
    )
  ).rows.map((r) => r.h as string);
}

type Outcome = {
  rows?: Record<string, unknown>[];
  error?: string;
  snapshotBefore: string;
  snapshotAfter: string;
  holdsBefore: string[];
  holdsAfter: string[];
};

/** One call as brainfs_app in the context of workspace A, in a transaction that rolls back. */
async function callAsApp(e: ProbeEntry, params: unknown[]): Promise<Outcome> {
  return withClient(database().url, async (c) => {
    await c.query("BEGIN");
    try {
      const snapshotBefore = await snapshotB(c);
      const holdsBefore = await holdsOfB(c);
      await c.query("SET LOCAL ROLE brainfs_app");
      await c.query("SELECT app_enter_workspace($1)", [rows.a.ws]);
      await c.query("SAVEPOINT probe");
      let result: Record<string, unknown>[] | undefined;
      let error: string | undefined;
      try {
        result = plain((await c.query(callSql(e), params)).rows);
      } catch (err) {
        const pgErr = err as { code?: string; message?: string };
        error = `${pgErr.code ?? ""} ${pgErr.message ?? String(err)}`;
        await c.query("ROLLBACK TO SAVEPOINT probe");
      }
      await c.query("RESET ROLE");
      const snapshotAfter = await snapshotB(c);
      const holdsAfter = await holdsOfB(c);
      return { rows: result, error, snapshotBefore, snapshotAfter, holdsBefore, holdsAfter };
    } finally {
      await c.query("ROLLBACK");
    }
  });
}

beforeAll(async () => {
  lockClient = await takeRlsSuiteLock(adminUrl());
  const present = await sql(adminUrl(), "SELECT rolname FROM pg_roles WHERE rolname = ANY($1)", [
    [...BRAINFS_ROLES],
  ]);
  if (present.length > 0) {
    throw new Error(
      `this file turns RLS on and must create ${BRAINFS_ROLES.join(", ")}; the server already has ${present.map((r) => r.rolname).join(", ")}`,
    );
  }
  db = await startTestPostgresContainer();
  hasVector =
    (await sql(db.url, "SELECT 1 FROM pg_available_extensions WHERE name = 'vector'")).length > 0;
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.BRAINFS_DATABASE_URL;
  delete env.BRAINFS_WORKSPACE;
  const res = spawnSync(
    CLI_BIN,
    ["--database-url", db.url, "migrate", "--with-rls", ...(hasVector ? ["--with-search"] : [])],
    { encoding: "utf8", env },
  );
  createdRoles = true;
  for (const role of BRAINFS_ROLES) {
    const exists = await sql(adminUrl(), "SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
    if (exists.length > 0)
      await sql(adminUrl(), `COMMENT ON ROLE ${ident(role)} IS '${SUITE_MARK}'`);
  }
  if (res.status !== 0) throw new Error(`migrate --with-rls failed: ${res.stderr}`);

  // R8: kernos-a and kernos-b with one row in each tenant table each.
  for (const x of ["a", "b"] as const) {
    const ws = `kernos-${x}`;
    const fs = await BrainFs.open({ workspaceId: ws, databaseUrl: db.url });
    const sessionId = `session-${x}`;
    // A pruned history first, so fs_path_tombstones holds a row.
    const t1 = fs.beginTurn({ sessionId, turnId: "t-old" });
    await t1.writeFile(`${x}-old.txt`, `old ${x}`);
    await t1.commit("old");
    const t2 = fs.beginTurn({ sessionId, turnId: "t-delete" });
    await t2.deleteFile(`${x}-old.txt`);
    await t2.commit("delete");
    await fs.gcBlobs({ retainCommits: 1 });
    const content = Buffer.from(`kernos-${x} secret ${x}${x}${x}`);
    const path = `${x}-only.txt`;
    const turn = fs.beginTurn({ sessionId, turnId: "t1" });
    await turn.writeFile(path, content);
    await turn.commit("seed");
    const commitId = (await fs.stat()).headCommitId;
    const [claim] = await fs.claimPaths(sessionId, [path], 3600);
    await mintGatewayToken({
      databaseUrl: db.url,
      signingSecret: SIGNING_SECRET,
      workspaceId: ws,
      sessionId,
    });
    const sha = createHash("sha256").update(content).digest("hex");
    await fs.pinBlobs(`scope-${x}`, [sha]);
    if (hasVector) {
      await sql(
        db.url,
        "SELECT app_index_file_chunks($1, $2, $3, $4::int[], $5::text[], $6::text[])",
        [ws, path, sha, [0], [content.toString("utf8")], [VEC]],
      );
    }
    rows[x] = {
      ws,
      path,
      sha,
      content,
      size: content.length,
      commitId,
      claimId: (claim as { claimId: string }).claimId,
      sessionId,
      turnId: "t1",
      scope: `scope-${x}`,
    };
  }
  const empty = await withClient(db.url, async (c) => {
    const tenant = (
      await c.query(`SELECT c.relname FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace
        AND c.relkind IN ('r','p') AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
        AND a.attname = 'workspace_id' AND NOT a.attisdropped)`)
    ).rows.map((r) => r.relname as string);
    const missing: string[] = [];
    for (const t of tenant) {
      for (const x of ["a", "b"] as const) {
        const n = (
          await c.query(`SELECT count(*)::int AS n FROM ${ident(t)} WHERE workspace_id = $1`, [
            rows[x].ws,
          ])
        ).rows[0]?.n;
        if (n === 0) missing.push(`${t} ${rows[x].ws}`);
      }
    }
    return missing;
  });
  if (empty.length > 0) throw new Error(`the fixture has no row in: ${empty.join(", ")}`);
}, 300_000);

afterAll(async () => {
  try {
    await dropTestDatabase(db);
    if (createdRoles) {
      for (const role of BRAINFS_ROLES) {
        const found = await sql(
          adminUrl(),
          "SELECT shobj_description(oid, 'pg_authid') AS mark FROM pg_roles WHERE rolname = $1",
          [role],
        );
        if (found[0]?.mark === SUITE_MARK) await sql(adminUrl(), `DROP ROLE ${ident(role)}`);
      }
    }
  } finally {
    await releaseRlsSuiteLock(lockClient);
  }
}, 180_000);

describe("BFS-51 R7 and R8 the RLS catalog check and probes", () => {
  it("BFS-51 AC14: every table has a verdict and every function matches one probe entry", async () => {
    const { failures, verdicts } = await withClient(database().url, catalogCheck);
    process.stdout.write(`[RLS] ${verdicts.length} tables: ${verdicts.join(" · ")}\n`);
    expect(failures, failures.join("\n")).toEqual([]);
  });

  const glob = PROBES.find((p) => p.name === "app_glob_matches") as ProbeEntry;
  const AC15: Array<{ label: string; ddl: string; name: string; probes?: ProbeEntry[] }> = [
    {
      label: "a table kernos_extra with a workspace_id column and no RLS",
      ddl: "CREATE TABLE kernos_extra (workspace_id text)",
      name: "kernos_extra",
    },
    {
      label: "a table kernos_host with no workspace_id column",
      ddl: "CREATE TABLE kernos_host (id int)",
      name: "kernos_host",
    },
    {
      label: "a function app_kernos_probe() with no probe entry",
      ddl: "CREATE FUNCTION app_kernos_probe() RETURNS int LANGUAGE sql AS 'SELECT 1'",
      name: "app_kernos_probe",
    },
    {
      label: "a second app_get_workspace with an extra text argument",
      ddl: "CREATE FUNCTION app_get_workspace(p_workspace_id text, p_extra text) RETURNS int LANGUAGE sql AS 'SELECT 1'",
      name: "app_get_workspace",
    },
    {
      label: "a USING (true) permissive policy on fs_files",
      ddl: "CREATE POLICY kernos_open ON fs_files AS PERMISSIVE USING (true)",
      name: "fs_files",
    },
    {
      label: "a global app_glob_matches that calls kernos_read_all, which reads fs_files",
      ddl: [
        "CREATE FUNCTION kernos_read_all() RETURNS bigint LANGUAGE sql AS 'SELECT count(*) FROM fs_files'",
        "CREATE OR REPLACE FUNCTION app_glob_matches(p_pattern text, p_abs_path text) RETURNS boolean LANGUAGE sql AS 'SELECT kernos_read_all() > 0'",
      ].join(";\n"),
      name: "app_glob_matches",
    },
    {
      label: "a catalog-only _brainfs_assert_rls_consistent that reads the rows of fs_files",
      ddl: [
        "CREATE OR REPLACE FUNCTION _brainfs_assert_rls_consistent() RETURNS boolean LANGUAGE sql AS 'SELECT EXISTS (SELECT 1 FROM fs_files)'",
        "CREATE OR REPLACE FUNCTION app_glob_matches(p_pattern text, p_abs_path text) RETURNS boolean LANGUAGE sql AS 'SELECT _brainfs_assert_rls_consistent()'",
      ].join(";\n"),
      name: "app_glob_matches",
    },
    {
      label: "two probe entries of app_glob_matches",
      ddl: "SELECT 1",
      name: "app_glob_matches",
      probes: [...PROBES, glob],
    },
  ];
  for (const [i, row] of AC15.entries()) {
    it(`BFS-51 AC15.${i + 1}: the check fails on ${row.label}`, async () => {
      const failures = await withClient(database().url, async (c) => {
        await c.query("BEGIN");
        try {
          await c.query(row.ddl);
          return (await catalogCheck(c, row.probes)).failures;
        } finally {
          await c.query("ROLLBACK");
        }
      });
      expect(
        failures.filter((f) => f.startsWith(row.name)),
        failures.join("\n"),
      ).not.toEqual([]);
    });
  }

  it("BFS-51 AC16: each scoped probe keeps kernos-b out and serves kernos-a", async () => {
    const problems: string[] = [];
    const skipped: string[] = [];
    let probed = 0;
    for (const e of PROBES.filter((p) => p.kind === "scoped")) {
      if (e.needsVector && !hasVector) {
        skipped.push(e.name);
        continue;
      }
      if (!e.call || !e.success) {
        problems.push(`${e.name}: a scoped entry needs call and success`);
        continue;
      }
      probed += 1;
      const params = e.call(rows.a.ws, rows.b);
      const probe = await callAsApp(e, params);
      if (probe.snapshotAfter !== probe.snapshotBefore) {
        const before = JSON.parse(probe.snapshotBefore) as Record<string, unknown>;
        const after = JSON.parse(probe.snapshotAfter) as Record<string, unknown>;
        const changed = Object.keys(before).filter(
          (t) =>
            JSON.stringify(before[t]) !== JSON.stringify(after[t]) &&
            !(e.scopeCapability && t === "fs_blob_pins"),
        );
        if (changed.length > 0)
          problems.push(`${e.name}: changed the rows of kernos-b in ${changed.join(", ")}`);
      }
      problems.push(...probeProblems(e, probe, markersOfB(params)));
      const control = await callAsApp(e, (e.controlCall ?? e.call)(rows.a.ws, rows.a));
      if (e.controlRefusal) {
        if (!e.controlRefusal.test(control.error ?? "")) {
          problems.push(
            `${e.name}: control expected ${e.controlRefusal}, got ${control.error ?? "no error"}`,
          );
        }
      } else if (control.error !== undefined) {
        problems.push(`${e.name}: control raised ${control.error}`);
      } else if (jsonRefusal(control.rows) !== undefined) {
        problems.push(`${e.name}: control refused with ${jsonRefusal(control.rows)}`);
      } else if (!e.success(control.rows ?? [], rows.a)) {
        problems.push(`${e.name}: control returned ${JSON.stringify(control.rows).slice(0, 300)}`);
      }
    }
    process.stdout.write(
      `[RLS] ${probed} scoped probes, ${skipped.length} skipped without pgvector${skipped.length ? ` (${skipped.join(", ")})` : ""}\n`,
    );
    expect(problems, problems.join("\n")).toEqual([]);
  }, 300_000);

  // RR4 FND116: app_authorize_workspace_blob stages a digest with no proof of possession. That
  // grants a brainfs_app login nothing it lacks: the login names kernos-b and reads its bytes
  // (docs/architecture.md, Threat model), and the host stages only a digest it hashed from the
  // bytes it stored. This test pins that threat model, so a change to it shows here.
  it("BFS-51 AC16 FND116: a brainfs_app login that names kernos-b reads its bytes with no staging", async () => {
    const read = await withClient(database().url, async (c) => {
      await c.query("BEGIN");
      try {
        await c.query("SET LOCAL ROLE brainfs_app");
        return plain(
          (
            await c.query("SELECT * FROM app_read_blob_slice($1::text, $2::text, 0, 1000)", [
              rows.b.ws,
              rows.b.sha,
            ])
          ).rows,
        );
      } finally {
        await c.query("ROLLBACK");
      }
    });
    expect(JSON.stringify(read)).toContain(rows.b.content.toString("utf8"));
  });

  it("BFS-51 AC31.1: each admin entry is refused to brainfs_app with permission denied", async () => {
    const admin = PROBES.filter((p) => p.kind === "admin");
    const problems: string[] = [];
    for (const e of admin) {
      const out = await callAsApp(e, e.call?.(rows.a.ws, rows.a) ?? []);
      if (!out.error?.startsWith("42501")) problems.push(`${e.name}: ${out.error ?? "ran"}`);
    }
    // The catalog check holds the other half: an entry is admin exactly when brainfs_app may not
    // execute its function.
    process.stdout.write(`[RLS] ${admin.length} admin entries\n`);
    expect(problems, problems.join("\n")).toEqual([]);
  });

  it("BFS-51 AC31.2: the definition of each global function names no tenant table", async () => {
    const global = PROBES.filter((p) => p.kind === "global");
    const problems = await withClient(database().url, async (c) => {
      const tenant = (
        await c.query(`SELECT c.relname FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace
          AND c.relkind IN ('r','p') AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
          AND a.attname = 'workspace_id' AND NOT a.attisdropped)`)
      ).rows.map((r) => r.relname as string);
      const schemaFns = new Set(
        (
          await c.query(
            "SELECT DISTINCT p.proname FROM pg_proc p WHERE p.pronamespace = current_schema()::regnamespace",
          )
        ).rows.map((r) => r.proname as string),
      );
      const out: string[] = [];
      for (const e of global) {
        const why = await touchesTenant(c, e.name, tenant, schemaFns, new Set());
        if (why) out.push(`${e.name}: ${why}`);
      }
      return out;
    });
    process.stdout.write(`[RLS] ${global.length} global entries name no tenant table\n`);
    expect(global.length).toBeGreaterThan(0);
    expect(problems, problems.join("\n")).toEqual([]);
  });
});

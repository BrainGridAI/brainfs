import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { BrainFs } from "@braingrid/brainfs";
import * as fc from "fast-check";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  checkProperty,
  describeFailure,
  type Op,
  opsArb,
  QUOTA_BYTES,
  readFvConfig,
  runAgainstModel,
} from "../support/commit-model.js";
import { CLI_BIN, fsckWorkspace, runFsck } from "./helpers/fsck.js";
import { ident } from "./helpers/global-setup-postgres.js";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";
import { releaseRlsSuiteLock, takeRlsSuiteLock } from "./helpers/rls-suite-lock.js";

// BFS-44: the RLS-on store. This file turns RLS on, so it creates the cluster roles
// brainfs_app and brainfs_admin under the RLS suite lock (BFS-9), and drops them at the end.

/** The RLS suite's mark: this file turns RLS on, which creates the cluster roles. */
const SUITE_MARK = "brainfs-bfs9-rls-suite";
const BRAINFS_ROLES = ["brainfs_app", "brainfs_admin"] as const;
const PW = randomBytes(18).toString("hex");
const ROLE_VALID_UNTIL = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
const APP_LOGIN = `brainfs_fsck_app_${process.pid}`;
const FV = readFvConfig();

let lockClient: pg.Client | null = null;
let rlsDb: TestDatabase | null = null;
let createdRoles = false;
let createdLogin = false;

function adminUrl(): string {
  const shared = inject("brainfsTestPg");
  if (!shared) throw new Error("no shared test Postgres: run this file in the integration project");
  return shared.adminUrl;
}

async function sql(
  url: string,
  text: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>[]> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  try {
    return (await client.query(text, params)).rows;
  } finally {
    await client.end();
  }
}

/** The database URL of the RLS database with another login. */
function loginUrl(db: TestDatabase, user: string, password: string): string {
  const u = new URL(db.url);
  u.username = user;
  u.password = password;
  return u.toString();
}

function rlsDatabase(): TestDatabase {
  if (!rlsDb) throw new Error("the RLS database did not start");
  return rlsDb;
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
  rlsDb = await startTestPostgresContainer();
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.BRAINFS_DATABASE_URL;
  delete env.BRAINFS_WORKSPACE;
  const res = spawnSync(CLI_BIN, ["--database-url", rlsDb.url, "migrate", "--with-rls"], {
    encoding: "utf8",
    env,
  });
  createdRoles = true;
  for (const role of BRAINFS_ROLES) {
    const exists = await sql(adminUrl(), "SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
    if (exists.length > 0)
      await sql(adminUrl(), `COMMENT ON ROLE ${ident(role)} IS '${SUITE_MARK}'`);
  }
  if (res.status !== 0) throw new Error(`migrate --with-rls failed: ${res.stderr}`);
}, 180_000);

afterAll(async () => {
  try {
    await dropTestDatabase(rlsDb);
    if (createdLogin) await sql(adminUrl(), `DROP ROLE IF EXISTS ${ident(APP_LOGIN)}`);
    if (createdRoles) {
      for (const role of BRAINFS_ROLES) {
        const rows = await sql(
          adminUrl(),
          "SELECT shobj_description(oid, 'pg_authid') AS mark FROM pg_roles WHERE rolname = $1",
          [role],
        );
        if (rows[0]?.mark === SUITE_MARK) await sql(adminUrl(), `DROP ROLE ${ident(role)}`);
      }
    }
  } finally {
    await releaseRlsSuiteLock(lockClient);
  }
}, 180_000);

describe("BFS-44 the RLS-on store", () => {
  it(`BFS-44 AC2.3: the databaseUrl store with RLS on agrees with the model (seed ${FV.seed}, ${FV.runs.rls} runs)`, async () => {
    const db = rlsDatabase();
    const rls = await sql(db.url, "SELECT _brainfs_rls_on() AS on");
    expect(rls[0]?.on).toBe(true);
    let workspaceNo = 0;
    const stats = new Map<string, number>();
    const started = Date.now();
    const prop = fc.asyncProperty(opsArb, async (ops: Op[]) => {
      workspaceNo += 1;
      const workspaceId = `kernos-model-rls-${workspaceNo}`;
      const fs = await BrainFs.open({
        workspaceId,
        databaseUrl: db.url,
        maxBytes: QUOTA_BYTES,
        withRls: true,
      });
      await runAgainstModel(fs, ops, {
        audit: async () => fsckWorkspace(db.url, workspaceId),
        stats,
      });
    });
    const details = await checkProperty(prop, { seed: FV.seed, numRuns: FV.runs.rls });
    const ms = Date.now() - started;
    const reached = [...stats].sort().map(([k, n]) => `${k}=${n}`);
    process.stdout.write(
      `[FV] rls: ${details.numRuns} runs, ${ms} ms\n[FV]   ${reached.join(", ")}\n`,
    );
    expect(details.failed, details.failed ? describeFailure(details) : "").toBe(false);
  }, 600_000);

  it("BFS-44 AC23.4: with RLS on, fsck as a login without brainfs_admin stops with exit 2 and the grant", async () => {
    const db = rlsDatabase();
    const fs = await BrainFs.open({ workspaceId: "kernos", databaseUrl: db.url });
    const t = fs.beginTurn({ sessionId: "s", turnId: "t1" });
    await t.writeFile("a.txt", "rls on\n");
    await t.commit("one file");

    await sql(
      adminUrl(),
      `CREATE ROLE ${ident(APP_LOGIN)} LOGIN PASSWORD '${PW}' VALID UNTIL '${ROLE_VALID_UNTIL}'`,
    );
    createdLogin = true;
    await sql(adminUrl(), `COMMENT ON ROLE ${ident(APP_LOGIN)} IS '${SUITE_MARK}'`);
    await sql(adminUrl(), `GRANT CONNECT ON DATABASE ${ident(db.dbName)} TO ${ident(APP_LOGIN)}`);
    await sql(adminUrl(), `GRANT brainfs_app TO ${ident(APP_LOGIN)} WITH INHERIT FALSE, SET TRUE`);

    const denied = runFsck([
      "--database-url",
      loginUrl(db, APP_LOGIN, PW),
      "--workspace",
      "kernos",
    ]);
    expect(denied.status, denied.stdout).toBe(2);
    expect(denied.stderr).toContain("requires brainfs_admin");
    expect(denied.stderr).toContain(`GRANT brainfs_admin TO ${APP_LOGIN}`);

    // Positive control: the migration login can assume brainfs_admin, and the workspace is clean.
    const allowed = runFsck(["--database-url", db.url, "--workspace", "kernos"]);
    expect(allowed.stdout.trim(), allowed.stderr).toBe("kernos: 8 invariants checked, 0 broken");
    expect(allowed.status).toBe(0);
  });
});

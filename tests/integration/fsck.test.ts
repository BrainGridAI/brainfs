import { createHash, randomBytes } from "node:crypto";
import { BrainFs } from "@braingrid/brainfs";
import { createGatewayHandler } from "@braingrid/brainfs/gateway";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { runFsck } from "./helpers/fsck.js";
import { ident, withDatabase } from "./helpers/global-setup-postgres.js";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-44 J3: `brainfs fsck` checks the stored invariants of one workspace (R7, R8, R9).

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

let db: TestDatabase;

beforeAll(async () => {
  db = await startTestPostgresContainer();
});

afterAll(async () => {
  await dropTestDatabase(db);
});

async function sql<T extends Record<string, unknown> = Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
  url = db.url,
): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  try {
    return (await client.query<T>(text, params)).rows;
  } finally {
    await client.end();
  }
}

const open = (workspaceId: string) => BrainFs.open({ workspaceId, databaseUrl: db.url });

/** A workspace with 3 committed files and a history of 4 commits; contents unique to it. */
async function seed(workspaceId: string) {
  const fs = await open(workspaceId);
  const t = (n: string) => fs.beginTurn({ sessionId: "seed", turnId: n });
  const body = (name: string, v: number) => `${workspaceId} ${name} version ${v}\n`;
  const t1 = t("t1");
  await t1.writeFile("a.txt", body("a", 1));
  await t1.writeFile("b.txt", body("b", 1));
  await t1.commit("c1");
  const t2 = t("t2");
  await t2.writeFile("c.txt", body("c", 1));
  await t2.commit("c2");
  const t3 = t("t3");
  await t3.readFile("a.txt");
  await t3.writeFile("a.txt", body("a", 2));
  await t3.commit("c3");
  const t4 = t("t4");
  await t4.renameFile("b.txt", "d.txt");
  await t4.commit("c4");
  return {
    fs,
    a1: sha(body("a", 1)),
    a2: sha(body("a", 2)),
    b1: sha(body("b", 1)),
    c1: sha(body("c", 1)),
    aLen: body("a", 2).length,
  };
}

const json = (workspaceId: string) => [
  "--database-url",
  db.url,
  "--workspace",
  workspaceId,
  "--json",
];

type Seeded = Awaited<ReturnType<typeof seed>>;

const DAMAGE: [string, string, (ws: string, s: Seeded) => Promise<unknown>][] = [
  [
    "used_bytes raised by 1",
    "I1-used-bytes",
    (ws) =>
      sql("UPDATE fs_workspaces SET used_bytes = used_bytes + 1 WHERE workspace_id = $1", [ws]),
  ],
  [
    "max_bytes set below used_bytes",
    "I2-quota",
    (ws) =>
      sql("UPDATE fs_workspaces SET max_bytes = used_bytes - 1 WHERE workspace_id = $1", [ws]),
  ],
  [
    "head_commit_id set to 0",
    "I3-head",
    (ws) => sql("UPDATE fs_workspaces SET head_commit_id = 0 WHERE workspace_id = $1", [ws]),
  ],
  [
    "one blob row whose byte_size differs from its file",
    "I4-blob-present",
    (_ws, s) => sql("UPDATE fs_blobs SET byte_size = byte_size + 1 WHERE sha256 = $1", [s.a2]),
  ],
  [
    "one blob ref_count raised by 1",
    "I5-ref-count",
    (_ws, s) => sql("UPDATE fs_blobs SET ref_count = ref_count + 1 WHERE sha256 = $1", [s.c1]),
  ],
  [
    "a file row below another file",
    "I6-file-or-directory",
    (ws, s) =>
      sql(
        `INSERT INTO fs_files (workspace_id, path, sha256, byte_size, commit_id)
         SELECT workspace_id, 'a.txt/below', sha256, byte_size, commit_id FROM fs_files
         WHERE workspace_id = $1 AND sha256 = $2`,
        [ws, s.a2],
      ),
  ],
  [
    "a file row whose newest change is a delete",
    "I7-state-equals-history",
    (ws) =>
      sql(
        `UPDATE fs_commit_changes SET op = 'delete', physical_op = NULL, sha256 = NULL
         WHERE workspace_id = $1 AND path = 'c.txt'`,
        [ws],
      ),
  ],
  [
    "a write row with a wrong previous digest",
    "I8-hash-chain",
    (ws, s) =>
      sql(
        `UPDATE fs_commit_changes SET previous_sha256 = $2
         WHERE workspace_id = $1 AND path = 'a.txt' AND sha256 = $3`,
        [ws, s.c1, s.a2],
      ),
  ],
  [
    "a rename row with a wrong previous digest",
    "I8-hash-chain",
    (ws, s) =>
      sql(
        `UPDATE fs_commit_changes SET previous_sha256 = $2
         WHERE workspace_id = $1 AND path = 'd.txt'`,
        [ws, s.c1],
      ),
  ],
  [
    "inline bytes of one blob replaced, same length",
    "I4-blob-present",
    (_ws, s) =>
      sql(
        "UPDATE fs_blobs SET content = convert_to(repeat('z', $2::int), 'UTF8') WHERE sha256 = $1",
        [s.a2, s.aLen],
      ),
  ],
  // RR1 FND2: a blob that only the history names is checked too.
  [
    "inline bytes of a blob only the history names replaced, same length",
    "I4-blob-present",
    (_ws, s) =>
      sql(
        "UPDATE fs_blobs SET content = convert_to(repeat('z', $2::int), 'UTF8') WHERE sha256 = $1",
        [s.a1, s.aLen],
      ),
  ],
  // RR1 FND4: a rename source is absent or holds its old content, never other content.
  [
    "a rename source brought back with the content of another file",
    "I7-state-equals-history",
    async (ws, s) => {
      await sql(
        `INSERT INTO fs_files (workspace_id, path, sha256, byte_size, commit_id)
         SELECT workspace_id, 'b.txt', sha256, byte_size, commit_id FROM fs_files
         WHERE workspace_id = $1 AND path = 'c.txt'`,
        [ws],
      );
      await sql("UPDATE fs_blobs SET ref_count = ref_count + 1 WHERE sha256 = $1", [s.c1]);
      await sql(`UPDATE fs_workspaces SET used_bytes = used_bytes + $2 WHERE workspace_id = $1`, [
        ws,
        s.aLen,
      ]);
    },
  ],
];

describe("BFS-44 J3: brainfs fsck checks one workspace", { timeout: 120_000 }, () => {
  DAMAGE.forEach(([damage, id], i) => {
    it(`BFS-44 AC12.${i + 1}: fsck finds ${id} after ${damage}`, async () => {
      const ws = `kernos-damage-${i + 1}`;
      const seeded = await seed(ws);
      const before = runFsck(json(ws));
      expect(before.status, before.stderr).toBe(0);
      await DAMAGE[i][2](ws, seeded);
      const run = runFsck(json(ws));
      expect(run.status, run.stderr).toBe(1);
      expect(run.report?.ok).toBe(false);
      expect(run.report?.broken.map((b) => b.id)).toContain(id);
      const broken = run.report?.broken.find((b) => b.id === id);
      expect(broken?.rows.length).toBeGreaterThan(0);
      expect(broken?.rows.length).toBeLessThanOrEqual(3);
    });
  });

  it("BFS-44 AC13.2: fsck of a clean workspace after a write of A, a checkpoint of B and a final commit of C", async () => {
    const ws = "kernos-clean-checkpoint";
    const fs = await open(ws);
    const t0 = fs.beginTurn({ sessionId: "s", turnId: "t0" });
    await t0.writeFile("n.txt", "A\n");
    await t0.commit("A");
    const t1 = fs.beginTurn({ sessionId: "s", turnId: "t1" });
    await t1.writeFile("n.txt", "B\n");
    await t1.checkpoint(true);
    await t1.writeFile("n.txt", "C\n");
    await t1.commit("C");
    const run = runFsck(["--database-url", db.url, "--workspace", ws]);
    expect(run.stderr).toBe("");
    expect(run.stdout.trim()).toBe(`${ws}: 8 invariants checked, 0 broken`);
    expect(run.status).toBe(0);
  });

  it("BFS-44 AC13.3: fsck of a clean workspace after a rename of x to y, a new x, and gcBlobs with retainCommits 1", async () => {
    const ws = "kernos-clean-rename-gc";
    const fs = await open(ws);
    const t0 = fs.beginTurn({ sessionId: "s", turnId: "t0" });
    await t0.writeFile("x", "one\n");
    await t0.commit("x");
    const t1 = fs.beginTurn({ sessionId: "s", turnId: "t1" });
    await t1.renameFile("x", "y");
    await t1.commit("x to y");
    const t2 = fs.beginTurn({ sessionId: "s", turnId: "t2" });
    await t2.writeFile("x", "two\n");
    await t2.commit("new x");
    const t3 = fs.beginTurn({ sessionId: "s", turnId: "t3" });
    await t3.writeFile("x", "three\n");
    await t3.commit("x again");
    await fs.gcBlobs({ retainCommits: 1 });
    const run = runFsck(["--database-url", db.url, "--workspace", ws]);
    expect(run.stdout.trim(), run.stderr).toBe(`${ws}: 8 invariants checked, 0 broken`);
    expect(run.status).toBe(0);
  });

  it("BFS-44 AC13.4: fsck of a clean workspace after a copySource rename of x to y, then a write of y", async () => {
    const ws = "kernos-clean-copy";
    const fs = await open(ws);
    const t0 = fs.beginTurn({ sessionId: "s", turnId: "t0" });
    await t0.writeFile("x", "one\n");
    await t0.commit("x");
    const t1 = fs.beginTurn({ sessionId: "s", turnId: "t1" });
    await t1.renameFile("x", "y", { copySource: true });
    await t1.commit("copy x to y");
    const t2 = fs.beginTurn({ sessionId: "s", turnId: "t2" });
    await t2.writeFile("y", "changed\n");
    await t2.commit("write y");
    const run = runFsck(["--database-url", db.url, "--workspace", ws]);
    expect(run.stdout.trim(), run.stderr).toBe(`${ws}: 8 invariants checked, 0 broken`);
    expect(run.status).toBe(0);
  });

  // Found by the model test (BFS-44 AC2): a rename onto an existing file names the
  // destination's old content as its previous digest, and fsck read the source's.
  it("BFS-44 AC13.6: fsck of a clean workspace after a rename of a onto an existing c", async () => {
    const ws = "kernos-clean-rename-onto";
    const fs = await open(ws);
    const t0 = fs.beginTurn({ sessionId: "s", turnId: "t0" });
    await t0.writeFile("a", "pppppppp");
    await t0.writeFile("c", "qqqqqqqq");
    await t0.commit("a and c");
    const t1 = fs.beginTurn({ sessionId: "s", turnId: "t1" });
    await t1.renameFile("a", "c");
    await t1.commit("rename a onto c");
    const run = runFsck(["--database-url", db.url, "--workspace", ws]);
    expect(run.stdout.trim(), run.stderr).toBe(`${ws}: 8 invariants checked, 0 broken`);
    expect(run.status).toBe(0);
  });

  // RR1 FND3: a checkpoint rename folded into a later write keeps no logical previous_path.
  it("BFS-44 AC13.7: fsck checks x after a checkpoint rename of x to y, a new x and a final write of y", async () => {
    const ws = "kernos-checkpoint-rename";
    const fs = await open(ws);
    const t0 = fs.beginTurn({ sessionId: "s", turnId: "t0" });
    await t0.writeFile("x", "aaaa\n");
    await t0.commit("x");
    const t1 = fs.beginTurn({ sessionId: "s", turnId: "t1" });
    await t1.renameFile("x", "y");
    await t1.checkpoint(true);
    const other = fs.beginTurn({ sessionId: "other", turnId: "o1" });
    await other.writeFile("x", "bbbb\n");
    await other.commit("new x");
    await t1.writeFile("y", "cccc\n");
    await t1.commit("write y");
    const clean = runFsck(["--database-url", db.url, "--workspace", ws]);
    expect(clean.stdout.trim(), clean.stderr).toBe(`${ws}: 8 invariants checked, 0 broken`);
    expect(clean.status).toBe(0);
    // Damage: x points at its first content again, with counts kept consistent.
    await sql("UPDATE fs_files SET sha256 = $2 WHERE workspace_id = $1 AND path = 'x'", [
      ws,
      sha("aaaa\n"),
    ]);
    await sql("UPDATE fs_blobs SET ref_count = ref_count + 1 WHERE sha256 = $1", [sha("aaaa\n")]);
    await sql("UPDATE fs_blobs SET ref_count = ref_count - 1 WHERE sha256 = $1", [sha("bbbb\n")]);
    const run = runFsck(json(ws));
    expect(run.status, run.stderr).toBe(1);
    expect(run.report?.broken.map((b) => b.id)).toContain("I7-state-equals-history");
  });

  it("BFS-44 AC13.5: fsck of a clean workspace after gcBlobs with retainCommits 0", async () => {
    const ws = "kernos-clean-gc0";
    const seeded = await seed(ws);
    await seeded.fs.gcBlobs({ retainCommits: 0 });
    const run = runFsck(["--database-url", db.url, "--workspace", ws]);
    expect(run.stdout.trim(), run.stderr).toBe(`${ws}: 8 invariants checked, 0 broken`);
    expect(run.status).toBe(0);
  });

  it("BFS-44 AC14: a broken workspace of another tenant does not show", async () => {
    const kernos = await open("kernos-tenant");
    const rival = await open("rival");
    for (const fs of [kernos, rival]) {
      const t = fs.beginTurn({ sessionId: "s", turnId: "shared" });
      await t.writeFile("shared.txt", "one digest in two workspaces\n");
      await t.commit("shared");
    }
    await sql("UPDATE fs_workspaces SET used_bytes = used_bytes + 1 WHERE workspace_id = 'rival'");
    const snapshot = async () => {
      const out: unknown[] = [];
      for (const table of [
        "fs_workspaces",
        "fs_files",
        "fs_commits",
        "fs_commit_changes",
        "fs_workspace_blobs",
        "fs_blobs",
        "fs_blob_pins",
      ]) {
        out.push(await sql(`SELECT to_jsonb(t)::text AS r FROM ${table} t ORDER BY 1`));
      }
      return out;
    };
    const before = await snapshot();
    const run = runFsck(json("kernos-tenant"));
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).not.toContain("rival");
    expect(await snapshot()).toEqual(before);
    // Positive control: the same damage is found in its own workspace.
    expect(runFsck(json("rival")).status).toBe(1);
  });

  describe("BFS-44 AC23: fsck stops with exit 2 when it cannot check", { timeout: 120_000 }, () => {
    let emptyDbUrl = "";
    // A random suffix, and a drop only of a database this file created (RR5 FND35).
    const emptyDbName = `brainfs_fsck_empty_${process.pid}_${randomBytes(6).toString("hex")}`;
    let created = false;

    beforeAll(async () => {
      const shared = inject("brainfsTestPg");
      if (!shared)
        throw new Error("no shared test Postgres: run this file in the integration project");
      await sql(`CREATE DATABASE ${ident(emptyDbName)}`, [], shared.adminUrl);
      created = true;
      emptyDbUrl = withDatabase(shared.adminUrl, emptyDbName);
    });

    afterAll(async () => {
      const shared = inject("brainfsTestPg");
      if (shared && created) {
        await sql(
          `DROP DATABASE IF EXISTS ${ident(emptyDbName)} WITH (FORCE)`,
          [],
          shared.adminUrl,
        );
      }
    });

    it("BFS-44 AC23.1: no Postgres URL anywhere", () => {
      const run = runFsck(["--workspace", "kernos"]);
      expect(run.status).toBe(2);
      expect(run.stderr).toContain("missing Postgres URL");
    });

    it("BFS-44 AC23.2: a database URL and no workspace", () => {
      const run = runFsck(["--database-url", db.url]);
      expect(run.status).toBe(2);
      expect(run.stderr).toContain("missing --workspace");
    });

    it("BFS-44 AC23.3: a workspace that does not exist", async () => {
      const run = runFsck(["--database-url", db.url, "--workspace", "nobody"]);
      expect(run.status).toBe(2);
      expect(run.stderr).toContain("workspace nobody not found");
      // fsck created nothing.
      expect(await sql("SELECT 1 FROM fs_workspaces WHERE workspace_id = 'nobody'")).toEqual([]);
    });

    it("BFS-44 AC23.5: a database URL to a closed port", () => {
      const run = runFsck(["--workspace", "kernos"], {
        BRAINFS_DATABASE_URL: "postgres://brainfs:x@127.0.0.1:1/brainfs",
      });
      expect(run.status).toBe(2);
      expect(run.stderr).toContain("cannot connect to Postgres");
    });

    it("BFS-44 AC23.6: a database with no brainfs tables", () => {
      const run = runFsck(["--database-url", emptyDbUrl, "--workspace", "kernos"]);
      expect(run.status).toBe(2);
      expect(run.stderr).toContain("no brainfs schema");
    });

    // RR6 FND38: a column of an unexpected type is a query error with exit 2, never a panic.
    it("BFS-44 AC23.7: a database whose fs_workspaces has a column of another type", async () => {
      const shared = inject("brainfsTestPg");
      if (!shared) throw new Error("no shared test Postgres");
      const name = `brainfs_fsck_int4_${process.pid}_${randomBytes(6).toString("hex")}`;
      await sql(`CREATE DATABASE ${ident(name)}`, [], shared.adminUrl);
      try {
        const url = withDatabase(shared.adminUrl, name);
        await sql(
          "CREATE TABLE fs_workspaces (workspace_id text, pruned_through_commit_id integer)",
          [],
          url,
        );
        await sql("INSERT INTO fs_workspaces VALUES ('kernos', 0)", [], url);
        const run = runFsck(["--database-url", url, "--workspace", "kernos"]);
        expect(run.stderr).not.toContain("panicked");
        expect(run.stderr).toContain("fsck query failed: column pruned_through_commit_id");
        expect(run.status).toBe(2);
      } finally {
        await sql(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`, [], shared.adminUrl);
      }
    });
  });

  it("BFS-44 AC21: the gateway has no fsck route", async () => {
    const fs = await open("kernos-gateway");
    const gateway = createGatewayHandler({
      fs,
      signingSecret: "brainfs-test-gateway-hmac-secret-2026-32bytes",
    });
    const tok = await gateway.mintToken({ sessionId: "s-fsck" });
    const headers = { Authorization: `Bearer ${tok.accessToken}` };
    // Positive control: the token works on a real route.
    expect((await gateway(new Request("http://gw.local/v1/tree", { headers }))).status).toBe(200);
    for (const path of ["/v1/fsck", "/v1/workspaces/kernos-gateway/fsck"]) {
      for (const method of ["GET", "POST"]) {
        const res = await gateway(
          new Request(`http://gw.local${path}`, {
            method,
            headers,
            ...(method === "POST" ? { body: "{}" } : {}),
          }),
        );
        expect(res.status, `${method} ${path}`).toBe(404);
      }
    }
  });
});

import { BrainFs } from "@braingrid/brainfs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-51 R1 (RR8 FND51): a prune before the tombstone migration removed change rows and left
// no tombstone. A turn whose base is older than that prune must still meet a delete it removed.
// The test builds that state: the migration gives an existing workspace a NULL
// tombstones_from_commit_id, and the old prune deleted the change rows and moved
// pruned_through_commit_id.

let testDb: TestDatabase;
let databaseUrl = "";
let pool: pg.Pool;

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "ok";
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
    throw err;
  }
}

/** The state an old prune leaves in a workspace that existed before the migration. */
async function pruneAsBeforeTheMigration(workspaceId: string): Promise<void> {
  await pool.query(
    `DELETE FROM fs_commit_changes cc
     WHERE cc.workspace_id = $1
       AND NOT EXISTS (
         SELECT 1 FROM fs_files f
         WHERE f.workspace_id = cc.workspace_id AND f.path = cc.path AND f.sha256 = cc.sha256
       )`,
    [workspaceId],
  );
  await pool.query("DELETE FROM fs_path_tombstones WHERE workspace_id = $1", [workspaceId]);
  await pool.query(
    "UPDATE fs_workspaces SET pruned_through_commit_id = head_commit_id WHERE workspace_id = $1",
    [workspaceId],
  );
  // A schema with no such column has no fix to test: the commit below then shows the gap.
  const col = await pool.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'fs_workspaces'
       AND column_name = 'tombstones_from_commit_id'`,
  );
  if (col.rowCount) {
    await pool.query(
      "UPDATE fs_workspaces SET tombstones_from_commit_id = NULL WHERE workspace_id = $1",
      [workspaceId],
    );
  }
}

describe("BFS-51 R1 a prune before the tombstone migration", () => {
  beforeAll(async () => {
    testDb = await startTestPostgresContainer();
    databaseUrl = testDb.url;
    pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
    await BrainFs.open({ workspaceId: "bootstrap-tombstone-upgrade", databaseUrl, migrate: true });
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(testDb);
  });

  it("BFS-51 AC1 FND51: a turn whose base is older than a prune before the migration meets the pruned delete", async () => {
    const ws = "kernos-upgrade-a";
    const fs = await BrainFs.open({ workspaceId: ws, databaseUrl });
    const old = fs.beginTurn({ sessionId: "s1", turnId: "old" });
    await old.deleteFile("z");
    const t1 = fs.beginTurn({ sessionId: "s0", turnId: "create" });
    await t1.writeFile("a", "created");
    await t1.commit("create");
    const t2 = fs.beginTurn({ sessionId: "s0", turnId: "remove" });
    await t2.deleteFile("a");
    await t2.commit("remove");
    await pruneAsBeforeTheMigration(ws);
    await old.writeFile("a", "late");
    expect(await codeOf(() => old.commit("late"))).toBe("cas_conflict");

    // The first prune after the migration keeps the old horizon, and records tombstones.
    await fs.gcBlobs({ retainCommits: 0 });
    const row = await pool.query(
      "SELECT tombstones_from_commit_id::text AS t, pruned_through_commit_id::text AS p FROM fs_workspaces WHERE workspace_id = $1",
      [ws],
    );
    expect(row.rows[0]?.t).not.toBeNull();
    expect(Number(row.rows[0]?.t)).toBeLessThanOrEqual(Number(row.rows[0]?.p));
    const again = fs.beginTurn({ sessionId: "s1", turnId: "old-2" });
    await again.deleteFile("z");
    await again.writeFile("a", "late");
    // Its base is newer than the old prune: the path is free again.
    expect(await codeOf(() => again.commit("late"))).toBe("ok");
  });

  it("BFS-51 AC1 FND51: a workspace made after the migration refuses nothing for the old horizon", async () => {
    const ws = "kernos-upgrade-b";
    const fs = await BrainFs.open({ workspaceId: ws, databaseUrl });
    const row = await pool.query(
      "SELECT tombstones_from_commit_id::text AS t FROM fs_workspaces WHERE workspace_id = $1",
      [ws],
    );
    expect(row.rows[0]?.t).toBe("0");
    const old = fs.beginTurn({ sessionId: "s1", turnId: "old" });
    await old.deleteFile("z");
    const t1 = fs.beginTurn({ sessionId: "s0", turnId: "elsewhere" });
    await t1.writeFile("b", "b");
    await t1.commit("elsewhere");
    await fs.gcBlobs({ retainCommits: 0 });
    await old.writeFile("a", "late");
    expect(await codeOf(() => old.commit("late"))).toBe("ok");
  });
});

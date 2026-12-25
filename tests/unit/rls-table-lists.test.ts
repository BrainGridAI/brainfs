import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const RPCS = "20261207145518_workspace_rpcs";
const RLS = "20261207145519_workspace_rls";
/** BFS-53: the newest definition of the guard, with the tombstone table. */
const TOMBSTONES = "20261224160822_path_tombstones";

function read(version: string): string {
  return readFileSync(resolve(REPO_ROOT, "migrations", `${version}.sql`), "utf8");
}

function quoted(list: string): string[] {
  return [...list.matchAll(/'([a-z_]+)'/g)].map((m) => m[1] as string);
}

/** The tenant tables `_brainfs_assert_rls_consistent()` compares against the ledger. */
function guardTables(sql: string): string[] {
  const start = sql.indexOf("FUNCTION _brainfs_assert_rls_consistent(");
  expect(start, "guard not found").toBeGreaterThanOrEqual(0);
  const list = /c\.relname IN \(([^)]*)\)/.exec(sql.slice(start));
  expect(list, "guard table list not found").not.toBeNull();
  return quoted(list?.[1] ?? "");
}

/** The tenant tables `app_ensure_brainfs_rls` enables row-level security on. */
function migrationTables(sql: string): string[] {
  const list = /v_tenant_tables text\[\] := ARRAY\[([^\]]*)\]/.exec(sql);
  expect(list, "v_tenant_tables not found").not.toBeNull();
  return quoted(list?.[1] ?? "");
}

describe("BFS-9 RLS table lists", () => {
  it("BFS-9 AC14.5: the RPC guard and the RLS migration name the same tenant tables and ledger version", () => {
    const rpcs = read(TOMBSTONES);
    const rls = read(RLS);
    const guard = guardTables(rpcs);
    expect(guard).toHaveLength(9);
    expect(guard).toContain("fs_path_tombstones");
    expect([...migrationTables(rls)].sort()).toEqual([...guard].sort());
    // The first guard lists the 8 tables of its time; the newest one adds the tombstones.
    expect(guardTables(read(RPCS))).toEqual(guard.filter((t) => t !== "fs_path_tombstones"));

    const guardBody = rpcs.slice(rpcs.indexOf("FUNCTION _brainfs_assert_rls_consistent("));
    expect(guardBody).toContain(`version = '${RLS}'`);
    const storeRs = readFileSync(resolve(REPO_ROOT, "crates/brainfs-core/src/store.rs"), "utf8");
    expect(storeRs).toContain(`RLS_MIGRATION_VERSION: &str = "${RLS}"`);
    // The shared test template is migrated without --with-rls, so its check skips this version.
    const setup = readFileSync(
      resolve(REPO_ROOT, "tests/integration/helpers/global-setup-postgres.ts"),
      "utf8",
    );
    expect(setup).toContain(`OPT_IN_MIGRATIONS: readonly string[] = ["${RLS}"]`);
  });
});

describe("BFS-9 R3: a rotate moves the storage key of a GC-locked blob only", () => {
  const GUARD =
    /ON CONFLICT \(sha256\) DO UPDATE\s+SET storage_key = [^;]*?\s+WHERE fs_blobs\.gc_locked_until IS NOT NULL/;

  it("BFS-9 AC7.13: the definer rotate and the inline rotate update a row only while GC holds its lock", () => {
    const rpcs = read(RPCS);
    const start = rpcs.indexOf("FUNCTION _brainfs_definer_rotate_object_blob(");
    expect(start, "definer rotate not found").toBeGreaterThanOrEqual(0);
    expect(rpcs.slice(start, rpcs.indexOf("$$;", start))).toMatch(GUARD);
    const store = readFileSync(resolve(REPO_ROOT, "crates/brainfs-core/src/store.rs"), "utf8");
    const rotates = [...store.matchAll(/SET storage_key = \$3,[^"]*"/g)].map((m) => m[0]);
    expect(rotates, "inline rotate not found").toHaveLength(1);
    const at = store.indexOf(rotates[0] as string);
    expect(store.slice(store.lastIndexOf("INSERT INTO fs_blobs", at), at + 400)).toMatch(GUARD);
  });
});

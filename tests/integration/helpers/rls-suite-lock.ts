import pg from "pg";
import { withDatabase } from "./global-setup-postgres.js";

// BFS-9: the files that turn RLS on create and drop the cluster-wide brainfs_app and
// brainfs_admin roles, so runs of them on one server take this lock in turn. An advisory lock
// belongs to one database: every file takes it in the postgres database, whatever database the
// server URL names.

export const RLS_SUITE_LOCK_KEY = "brainfs-bfs9-postgres-rls-suite";

export function rlsSuiteLockUrl(adminUrl: string): string {
  return withDatabase(adminUrl, "postgres");
}

/** Takes the lock on a connection that stays open until releaseRlsSuiteLock. */
export async function takeRlsSuiteLock(adminUrl: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: rlsSuiteLockUrl(adminUrl) });
  client.on("error", () => {});
  await client.connect();
  await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [RLS_SUITE_LOCK_KEY]);
  return client;
}

export async function releaseRlsSuiteLock(client: pg.Client | null): Promise<void> {
  if (!client) return;
  await client
    .query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [RLS_SUITE_LOCK_KEY])
    .catch(() => undefined);
  await client.end().catch(() => undefined);
}

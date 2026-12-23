import type { ChangelogEntry } from "../changelog-data.ts";

export default {
  slug: "database-workspace-isolation",
  kind: "improvement",
  title: "Opt-in database-enforced workspace isolation",
  date: "2026-12-21",
  body: [
    "**Opt-in database-enforced workspace isolation.** Pass `withRls: true` to `BrainFs.open({ migrate: true, withRls: true })` or `--with-rls` to `brainfs migrate` on Postgres 16+ to lock every workspace table to the active `workspaceId` inside each database transaction, so a custom query that leaves out a workspace filter returns zero rows instead of another tenant's files. Default `migrate` keeps direct table access unchanged for single-role and managed Postgres setups without role-creation privileges. With RLS on, every store call runs an `app_*` SQL function: in our benchmark, this cost 0.1 to 0.25 ms per read round trip and about 1 ms per commit, and search queries stayed within 5%. With RLS off, the store keeps its previous inline SQL for most calls. If you open with `migrate: false`, run `brainfs migrate` before you deploy the new package.",
  ],
} satisfies ChangelogEntry;

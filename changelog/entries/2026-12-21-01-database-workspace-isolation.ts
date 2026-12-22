import type { ChangelogEntry } from "../changelog-data.ts";

export default {
  slug: "database-workspace-isolation",
  kind: "improvement",
  title: "Opt-in database-enforced workspace isolation",
  date: "2026-12-21",
  body: [
    "**Opt-in database-enforced workspace isolation.** Pass `withRls: true` to `BrainFs.open({ migrate: true, withRls: true })` or `--with-rls` to `brainfs migrate` on Postgres 16+ to lock every workspace table to the active `workspaceId` inside each database transaction, so a custom query that leaves out a workspace filter returns zero rows instead of another tenant's files. Default `migrate` keeps direct table access unchanged for single-role and managed Postgres setups without role-creation privileges. This release moves every store call to new `app_*` SQL functions: if you open with `migrate: false`, run `brainfs migrate` before you deploy the new package.",
  ],
} satisfies ChangelogEntry;

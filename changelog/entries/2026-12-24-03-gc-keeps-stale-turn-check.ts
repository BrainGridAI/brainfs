import type { ChangelogEntry } from "../changelog-data.ts";

export default {
  slug: "gc-keeps-stale-turn-check",
  kind: "fix",
  title: "A turn that began before gcBlobs no longer overwrites newer changes",
  date: "2026-12-24",
  body: [
    "**A turn that began before `gcBlobs` no longer overwrites newer changes.** `gcBlobs` removes old history. Before this fix, a turn that began before it could commit a path that another turn created or deleted after the turn began, and the commit succeeded. Now that commit is refused with `cas_conflict`, as it is when `gcBlobs` has not run. The fix adds one table, which `migrate` creates.",
  ],
} satisfies ChangelogEntry;

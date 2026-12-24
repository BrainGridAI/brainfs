import type { ChangelogEntry } from "../changelog-data.ts";

export default {
  slug: "brainfs-fsck",
  kind: "feature",
  title: "Check a workspace with brainfs fsck",
  date: "2026-12-24",
  body: [
    "**Check a workspace with `brainfs fsck`.** Run `brainfs fsck --workspace <id>` after a load test or an incident. It checks that the stored byte count, the blobs and the history agree with the files, prints each broken rule with sample rows, and exits 1 when it finds one. It only reads, and it reads one workspace. The in-memory store now refuses a commit that breaks both the quota and a path rule with `quota_exceeded`, as Postgres does.",
  ],
} satisfies ChangelogEntry;

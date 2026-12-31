import type { ChangelogEntry } from "../changelog-data.ts";

export default {
  slug: "rename-checks-its-source",
  kind: "fix",
  title: "A rename no longer removes a newer commit of its source",
  date: "2026-12-24",
  body: [
    "**A rename no longer removes a newer commit of its source.** When a turn writes a file without reading it and then renames it, the commit now fails with `cas_conflict` if another turn committed that file after the turn started. Before this fix, the commit was accepted and the other turn's version of the file was lost. The fix applies to the Postgres store and to the in-memory store.",
  ],
} satisfies ChangelogEntry;

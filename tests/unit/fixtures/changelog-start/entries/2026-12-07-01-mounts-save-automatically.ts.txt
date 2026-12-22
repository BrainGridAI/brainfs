import type { ChangelogEntry } from "../changelog-data.ts";

export default {
  slug: "mounts-save-automatically",
  kind: "improvement",
  title: "Mounts save your work automatically",
  date: "2026-12-07",
  body: [
    "**Mounts save your work automatically.** `brainfs mount` on Linux and macOS now saves each",
    "closed file to your workspace 1 second after writes stop, so your host app reads sandbox edits",
    "without `brainfs flush`, and a killed sandbox keeps the files it already saved. Pass",
    "`--auto-sync-ms <ms>` to change the wait, or `--auto-sync-ms 0` to save only on",
    "`brainfs flush`.",
  ],
} satisfies ChangelogEntry;

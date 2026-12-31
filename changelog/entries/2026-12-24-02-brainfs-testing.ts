import type { ChangelogEntry } from "../changelog-data.ts";

export default {
  slug: "brainfs-testing",
  kind: "feature",
  title: "Test your app against brainfs with @braingrid/brainfs/testing",
  date: "2026-12-24",
  body: [
    "**Test your app against brainfs with `@braingrid/brainfs/testing`.** Import the model runner, the history checker, fault wrappers for `dbAdapter` and `objectStore`, and `fsck` into your own tests. A failing run gives you its seed, the smallest failing steps and a replay command. A new page, `docs/guarantees.md`, lists what brainfs guarantees, what it does not, and the test that proves each line. On the Linux mount, `fsync` and `close` now report a local write error, and `rename` with `RENAME_NOREPLACE` no longer replaces an existing file.",
  ],
} satisfies ChangelogEntry;

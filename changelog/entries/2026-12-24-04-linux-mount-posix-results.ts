import type { ChangelogEntry } from "../changelog-data.ts";

export default {
  slug: "linux-mount-posix-results",
  kind: "fix",
  title: "The Linux mount reports fsync errors and honours rename flags",
  date: "2026-12-24",
  body: [
    "**The Linux mount reports fsync errors and honours rename flags.** On a Linux FUSE3 mount, a write that fails on the local staging disk (for example `ENOSPC`) is now returned once by the next `fsync`, `fdatasync` or `close` of that file. Before this fix, those calls returned `0`. `rename` with `RENAME_NOREPLACE` now returns `EEXIST` when the destination exists, also when another process creates it at the same moment. Any other rename flag returns `EINVAL` and changes nothing; before, the flags were ignored and the destination was replaced. A name longer than 255 bytes now gives `ENAMETOOLONG` instead of `ENOENT`.",
  ],
} satisfies ChangelogEntry;

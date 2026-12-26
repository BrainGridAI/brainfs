import type { ChangelogEntry } from "../changelog-data.ts";

export default {
  slug: "claims-refuse-parent-segments",
  kind: "fix",
  title: "A claim pattern with a `..` segment is refused",
  date: "2026-12-24",
  body: [
    "**A claim pattern with a `..` segment is refused.** `claimPaths` now refuses a pattern that holds a `..` segment anywhere, for example `/src/*/../billing`, with `invalid_argument`. Before this fix, a `..` after a wildcard was accepted, and the claim did not cover the paths that the pattern seemed to name.",
  ],
} satisfies ChangelogEntry;

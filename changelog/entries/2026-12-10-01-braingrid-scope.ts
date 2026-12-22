import type { ChangelogEntry } from "../changelog-data.ts";

export default {
  slug: "braingrid-scope",
  kind: "improvement",
  title: "Install from the @braingrid scope",
  date: "2026-12-10",
  body: [
    "**Install from the `@braingrid` scope.** The npm package is `@braingrid/brainfs`. Run",
    "`pnpm add @braingrid/brainfs` and import from `@braingrid/brainfs`, `@braingrid/brainfs/ai`",
    "and `@braingrid/brainfs/gateway`. The CLI binary and the Rust crates keep their names.",
  ],
} satisfies ChangelogEntry;

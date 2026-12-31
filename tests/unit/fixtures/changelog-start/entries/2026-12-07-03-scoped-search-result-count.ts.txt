import type { ChangelogEntry } from "../changelog-data.ts";

export default {
  slug: "scoped-search-result-count",
  kind: "fix",
  title: "Scoped search returns your full result count",
  date: "2026-12-07",
  body: [
    "- **Scoped search returns your full result count.** Search on a handle opened with `readRoots` now returns up to `limit` matches from the files that handle can read, and ranks count only those files. A file reached through a symlink is found under its real path, and only by handles that can read it; re-index existing symlinks so chunks move to the target path. If you implement `BrainFsStore` in Rust, `search_hybrid` now takes a `scope` argument (`brainfs_core::search::SearchScope`).",
  ],
} satisfies ChangelogEntry;

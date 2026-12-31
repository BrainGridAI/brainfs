import type { ChangelogEntry } from "../changelog-data.ts";

export default {
  slug: "mount-commit-id-after-save",
  kind: "fix",
  title: "The mount reports the commit of a saved file",
  date: "2026-12-24",
  body: [
    "**The mount reports the commit of a saved file.** After `brainfs mount` saves a file that you changed, the `user.brainfs.commit_id` extended attribute of that file now gives the commit of that save, also for a file that you created on the mount. Before this fix, it kept the commit id of the earlier version until a remote change of the file or a new mount, and a new file gave no commit id. The other attributes of a saved file (`user.brainfs.sha256`, `user.brainfs.tier`) now match the saved content too. A file that no save has written yet answers `ENODATA` for `user.brainfs.commit_id`, as for any attribute it does not have.",
  ],
} satisfies ChangelogEntry;

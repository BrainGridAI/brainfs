import type { ChangelogEntry } from "../changelog-data.ts";

export default {
  slug: "postgres-claim-glob-symlink",
  kind: "fix",
  title: "Claims and symlinks give the same result on Postgres and in memory",
  date: "2026-12-24",
  body: [
    "**Claims and symlinks give the same result on Postgres and in memory.** On a Postgres workspace, a claim pattern with `**` inside a path segment, such as `/src/a**.ts`, now matches only within that segment, as it does on the in-memory store. Before this fix, it also matched paths in subdirectories, so a commit could be refused for a claim that did not cover the path. A `**` that is a whole segment, such as `/src/**`, is unchanged. A commit that writes a symlink whose target ends in two or more slashes, such as `a//`, is now refused on Postgres, as it is in memory. In memory, a claim such as `/*/**` no longer matches a file whose name is a literal `*`, such as `/*`, as it does not on Postgres.",
  ],
} satisfies ChangelogEntry;

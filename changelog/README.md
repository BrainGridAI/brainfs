# The changelog

Each changelog entry is its own file in `changelog/entries/`. `CHANGELOG.md`,
`docs/changelog.md` and the list of entries `changelog/index.generated.ts` are generated from these
files. Never edit them by hand. Two pull requests that each add an entry add two files, so they
never conflict on the changelog.

The changelog commands need Node 22.18 or later, which runs the `.ts` entry files directly.

## Add an entry

Add one file to `changelog/entries/`, named `<YYYY-MM-DD>-<nn>-<slug>.ts`:

- `<YYYY-MM-DD>`: the day your pull request merges, or today.
- `<nn>`: `01`, or the next free number for that day. Within a day, a higher number shows first.
- `<slug>`: lowercase kebab-case, unique across all entries.

The file default-exports one entry with the fields `slug`, `kind`, `title`, `date` and `body`,
and ends with `} satisfies ChangelogEntry;`:

```ts
import type { ChangelogEntry } from "../changelog-data.ts";

export default {
  slug: "faster-mounts",
  kind: "improvement",
  title: "Mounts start faster",
  date: "2026-12-11",
  body: [
    "**Mounts start faster.** `brainfs mount` now opens a workspace of 10,000 files in under one",
    "second.",
  ],
} satisfies ChangelogEntry;
```

An entry is plain data: each value is a string, strings joined with `+`, or a list of those. The
check refuses any other code, so an entry can never import a package or run at release time.

- `slug` and `date` repeat the file name.
- `kind` is `feature`, `improvement` or `fix`. It picks the `### Feature`, `### Improvement` or
  `### Fix` subsection.
- `title` names the change in a few words. The changelog does not print it.
- `body` is the markdown the changelog prints, one string for each line, wrapped at 100 columns.
  Start with a bold lead, and add bullets when they help. No heading lines, and no blank first or
  last line.

Write for the users of the npm package: what they can now do, in plain words, with real commands
and numbers. No tracker ids (`BFS-38`), no internal jargon (the check run, CI, the kit), no em
dashes; the check refuses an id and an em dash. An internal-only change gets no entry.

## See your entry

`CHANGELOG.md` and `docs/changelog.md` list released versions only, so your pull request does not
change them. To see the changelog with your entry under `## Unreleased`, run:

```sh
pnpm changelog preview
```

## Check

```sh
pnpm changelog check
```

The check fails when `CHANGELOG.md` or `docs/changelog.md` differs from what the entries render,
when an entry file is malformed, when `changelog/releases.json` lists a missing entry, or when the
repository holds another changelog file. The unit tests run it, so it runs in the CI checks and in
the check run (`pnpm verify`).

After you edit the body of a released entry, run `pnpm changelog generate` and commit both
markdown files.

## Release the entries

The version pull request runs:

```sh
pnpm changelog release <version>
```

It adds the release, dated today in UTC (or `--date YYYY-MM-DD`), with every entry no release
lists, to the top of `changelog/releases.json`, then renders both markdown files. The release
workflow fails a tag `v<version>` whose release the changelog does not list.

## Files

| File | What it is | Edit it? |
|---|---|---|
| `changelog/entries/*.ts` | One entry each | Yes: add a file |
| `changelog/changelog-data.ts` | The `ChangelogEntry` type and the renderer | Only to change the format |
| `changelog/releases.json` | Each release and its entries | Only through `pnpm changelog release` |
| `changelog/index.generated.ts` | The list of entries, newest first | Never: generated and gitignored |
| `CHANGELOG.md`, `docs/changelog.md` | The rendered changelog | Never: `pnpm changelog generate` |

# BFS-38: A pull request adds its changelog entry as its own file and never conflicts on the changelog

**Type:** improvement · **Size (predicted):** large (T3: over a T2 size limit (19 files of 12, ? lines of 600; 6 subsystems)) · **Parent:** BFS-38

## Goal

A maintainer adds the changelog entry of a change as one new typed file, as in Plansmith, so two
pull requests that each add an entry never conflict on a changelog. The list of entries is
generated, and `CHANGELOG.md` and `docs/changelog.md` are rendered from the entries; a check
refuses a hand edit of either one. Today every pull request with a customer-facing change edits
the same `## Unreleased` lines of `docs/changelog.md`, and the two hand-kept files have already
drifted apart (`CHANGELOG.md` lacks 3 of the 6 entries).

**Fails if:**

- two pull requests that each add an entry, merged one after the other, conflict.
- the rendered `## 0.1.0 (2026-12-06)` section differs by one byte from today's.
- a hand edit of `docs/changelog.md` or `CHANGELOG.md` passes the CI checks.

**Prototype:** skipped. The change has no reviewable surface: it changes how maintainers write
the changelog, and no person sees or calls anything new on the SDK, the gateway or the CLI. The
entry type and the commands are in Contracts below.

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Maintainer | none (a local shell in a checkout) | J1 Add a changelog entry · J2 Release the entries |

Starting state of every scenario: a checkout with the 6 entry files of today's changelog, one
release `0.1.0` dated 2026-12-06 that lists the entry `2026-12-06-01-shared-workspace`, the
generated index current and the rendered files current. A `Given` of a scenario replaces the part
of the starting state that it names. A scenario that writes runs in a temporary directory, never
in the checkout.

## Surfaces

| Job | Node SDK | Mount Gateway | CLI and Mount |
|---|---|---|---|
| J1 Add a changelog entry | no change | no change | no change |
| J2 Release the entries | no change | no change | no change |

The jobs run in the repository and its workflows: `changelog/`, `scripts/gen-changelog-index.mjs`,
`scripts/changelog.mjs`, the unit project of vitest and `.github/workflows/release.yml`. Every
scenario runs against those, with no surface tag. The npm package ships neither changelog file
(`files` of `packages/brainfs/package.json`), so the package does not change.

## Maintainer

### J1 Add a changelog entry

When my pull request ships a change a customer sees, I want to add its changelog entry as one new
typed file, so my pull request never conflicts with another one on the changelog.

#### R1 One typed file per entry

The app must read every changelog entry from its own file in `changelog/entries/`, named as an
entry name (K1), whose source has one `export default {` line, ends with
`} satisfies ChangelogEntry;`, holds no other `satisfies`, and imports nothing but types
(`import type`), and that default-exports one entry (K2): its `slug` and `date` equal the slug and date of the file name, the date is a
calendar day (K5), no other entry has its `slug`, its `kind` is one of K3, its `title` is not
blank, and its `body` is a list of lines with no newline in a line, a first and a last line that
are not blank, and no line that markdown reads as a heading (up to 3 spaces, then `#`, or a line
of only `=` or only `-`). The title and the body are customer text: they hold no tracker id of
this workspace (K7) and no em dash.
If an entry file breaks any of these, then the check must fail and name the file and the field.

**Scope:** each file directly in `changelog/entries/` whose name is an entry name (K1). Out: any
other file or folder there (R2) · the type of a field, which `pnpm type-check` checks through
`satisfies` (D2) · two announcements written in one body (Q2).

```gherkin
@AC1 @unit
Scenario Outline: An entry file passes only when it is well formed
  Given the entries folder holds "2026-12-11-01-faster-mounts.ts" whose default export has <field>
  When the maintainer runs "node scripts/changelog.mjs check"
  Then the command <result>

  Examples:
    | field                                   | result                                                       |
    | every field as the file name says       | exits 0                                                      |
    | slug "quick-mounts"                     | exits 1 and names the file and "slug"                        |
    | date "2026-12-12"                       | exits 1 and names the file and "date"                        |
    | kind "bugfix"                           | exits 1 and names the file and "kind"                        |
    | a body of 2 spaces                      | exits 1 and names the file and "body"                        |
    | a body whose last line is empty         | exits 1 and names the file and "body"                        |
    | a body line "## Unreleased"             | exits 1 and names the file and "body"                        |
    | a body line "  ## Unreleased"           | exits 1 and names the file and "body"                        |
    | a body line "---" under a text line     | exits 1 and names the file and "body"                        |
    | date "2026-02-30" in a file 2026-02-30-01-faster-mounts.ts | exits 1 and names the file and "date"     |
    | a title of an empty string              | exits 1 and names the file and "title"                       |
    | a body line "Fixed in BFS-38."          | exits 1 and names the file and "BFS-38"                      |
    | a title "Faster mounts — 2x"            | exits 1 and names the file and "em dash"                     |
    | a body line "Hashes use SHA-256."       | exits 0                                                      |
    | the slug of another entry file          | exits 1 and names both files and "slug"                      |
    | no "satisfies ChangelogEntry"           | exits 1 and names the file and "satisfies ChangelogEntry"    |
    | a second declaration that ends "} satisfies ChangelogEntry;" | exits 1 and names the file and "satisfies" |
    | an `import { parse } from "yaml"` line  | exits 1 and names the file and "import type"                 |
    | a body line "-" under a text line       | exits 1 and names the file and "body"                        |
```

#### R2 The list of entries is generated

When the index is generated, the app must list every entry file in `changelog/index.generated.ts`,
newest date first, a higher `<nn>` first within a day, and a tie broken by slug in plain character
order. The index must be gitignored, written to a temporary file and renamed over the old one,
and left untouched when its text is unchanged.
If a name in `changelog/entries/` is a folder or a link, or a file that is not an entry name
(K1), then a strict run
(`pnpm gen:changelog`, `pnpm type-check`, `pnpm changelog <command>`) must fail and name it and
the pattern, and a lenient run (on load of `vitest.config.ts`) must skip it with a warning that
names it, so the index test fails on it.
When the index test compares an index text with the folder, it must report a file the text omits,
a file it lists that does not exist, a file it lists twice, and an order that is not newest
first, each with "run pnpm gen:changelog"; it must report nothing for the text the generator
writes.

**Scope:** each directory entry of `changelog/entries/`: a file, a folder or a link, at the top
level, but a dot file (`.DS_Store`); and, for the index test, the index text the generator
writes, where any other text counts as not listing its entries. Out: a missing or stale index on
disk, which every entry point regenerates before it reads
it (D2) · a tracked index (R5).

```gherkin
@AC2 @unit
Scenario Outline: The index lists the entry files newest first
  Given the entries folder holds <files>
  When the maintainer runs "pnpm gen:changelog"
  Then the index exports the entries in the order <order>

  Examples:
    | files                                                                      | order                                       |
    | 2026-12-06-01-a.ts, 2026-12-10-01-b.ts                                     | 2026-12-10-01-b, 2026-12-06-01-a            |
    | 2026-12-07-01-a.ts, 2026-12-07-03-c.ts, 2026-12-07-02-b.ts                  | 2026-12-07-03-c, 2026-12-07-02-b, 2026-12-07-01-a |
    | 2026-12-07-01-zeta.ts, 2026-12-07-01-Alpha-wrong.ts                         | refused: names 2026-12-07-01-Alpha-wrong.ts |
    | 2026-12-07-01-zeta.ts, 2026-12-07-01-notes.md                               | refused: names 2026-12-07-01-notes.md       |
    | 2026-12-07-01-zeta.ts, a folder 2026-12-07-02-nested                         | refused: names 2026-12-07-02-nested         |
    | 2026-12-07-01-zeta.ts, a folder 2026-12-07-02-nested.ts                      | refused: names 2026-12-07-02-nested.ts      |
    | 2026-12-07-01-beta.ts, 2026-12-07-01-alpha.ts                               | 2026-12-07-01-alpha, 2026-12-07-01-beta     |
    | none                                                                       | an empty list                               |

@AC3 @unit
Scenario Outline: The index test refuses an index that disagrees with the folder
  Given the entries folder holds 2026-12-10-01-b.ts and 2026-12-06-01-a.ts
  And the index <defect>
  When the index test runs
  Then it reports <problem> and "run pnpm gen:changelog"

  Examples:
    | defect                                  | problem                                         |
    | none: the generator's own text          | nothing                                         |
    | omits 2026-12-06-01-a                   | "2026-12-06-01-a.ts is missing from the index"  |
    | lists 2026-12-01-01-gone                | "lists 2026-12-01-01-gone.ts, which no longer exists" |
    | lists 2026-12-10-01-b twice             | "lists 2026-12-10-01-b.ts more than once"       |
    | lists 2026-12-06-01-a first             | "not in newest-first order"                     |

@AC4 @unit
Scenario: Every run of the generator leaves the index whole and the repository clean
  Given the checkout as committed
  When the index test reads .gitignore, package.json and vitest.config.ts
  Then .gitignore ignores changelog/index.generated.ts and its temporary files
  And the scripts "gen:changelog" and "type-check" run the generator strictly
  And vitest.config.ts runs it leniently on load
  And a second run of the generator over an unchanged folder does not write the index
  And changelog/changelog-data.ts sets CHANGELOG to the generated list and holds no entry of its own
```

#### R3 The rendered files reproduce today's changelog

When the app renders, it must write `docs/changelog.md` as `# Changelog`, a blank line and the
release sections, and `CHANGELOG.md` as `# Changelog`, a blank line, the line that points to
`docs/changelog.md`, a blank line and the same release sections. A release section is
`## <version> (<date>)`, then one `### <kind>` subsection for each kind (K3) that has an entry,
in the order Feature, Improvement, Fix, and in each subsection the bodies of its entries in the
order of the index. Releases appear newest first by date, and two releases of one date by the
higher version first, compared part by part as whole numbers of any size. Bodies are separated by one blank line, and each file ends with one newline.

```gherkin
@AC5 @unit
Scenario: Today's released section comes back byte for byte
  Given the starting state
  When the maintainer runs "pnpm changelog generate"
  Then docs/changelog.md equals the lines 1 to 2 and 50 to 58 of docs/changelog.md at 499aebe
  And CHANGELOG.md equals the lines 1 to 4 and 19 to 27 of CHANGELOG.md at 499aebe
  And both files at 499aebe are read from fixtures in the repository, not from git history
  And a second "pnpm changelog generate" changes no byte

@AC6 @unit
Scenario: Entries of one kind keep the index order
  Given release "0.2.0" dated 2026-12-20 lists "2026-12-07-02-shared-file-contents" and "2026-12-10-02-install-from-npm", both of kind feature
  When the maintainer runs "pnpm changelog generate"
  Then the "### Feature" subsection of "## 0.2.0 (2026-12-20)" holds "**Install brainfs from npm.**" before "**Keep shared file contents alive across workspaces.**"
  And "## 0.2.0 (2026-12-20)" comes before "## 0.1.0 (2026-12-06)"
```

#### R4 An entry stays out of the rendered files until its release

While no release lists an entry, the app must leave it out of `CHANGELOG.md` and
`docs/changelog.md`, so a pull request that adds an entry changes neither file. When the
maintainer asks for a preview, the app must print the full changelog with every such entry under
`## Unreleased`, above the releases, to standard output, and change no tracked file (it may
write the gitignored index). If git tracks `changelog/index.generated.ts`, then every
`pnpm changelog` command must refuse before it writes anything (R5).

```gherkin
@AC7 @unit
Scenario: Two pull requests that each add an entry merge without a conflict
  Given a git repository at the starting state
  And branch "a" adds "2026-12-11-01-faster-mounts.ts" and branch "b" adds "2026-12-11-02-smaller-blobs.ts"
  When the maintainer merges "a" and then "b" into the base
  Then both merges succeed with no conflict
  And "node scripts/changelog.mjs check" passes on the merged tree
  And CHANGELOG.md and docs/changelog.md are byte for byte the files of the starting state

@AC8 @unit
Scenario: The preview shows the entries that no release lists
  Given the starting state
  When the maintainer runs "pnpm changelog preview"
  Then the output equals docs/changelog.md at 499aebe byte for byte, kept as a test fixture
  And "git status --porcelain" prints nothing
```

#### R5 A hand edit fails the check

When the check runs, the app must pass if `CHANGELOG.md` and `docs/changelog.md` equal what the
entries and the releases render, every release lists only entries that exist, and no entry is
listed twice.
If a rendered file differs from the render, then the app must fail, name the file, and say to add
an entry file and run `pnpm changelog generate`. If a release lists an entry that does not exist,
an entry is listed twice, two releases share a version, a release has no entry, or a release's
version or date is malformed (K5), then the app must fail and name the release or the entry. If
the repository tracks or holds unignored any other changelog file (K4), or tracks
`changelog/index.generated.ts`, then the app must fail and name it.
The check must run in the unit project of vitest, so it runs in the CI checks of every pull
request into `dev` or `main` (`pnpm test:unit`) and in the kit check run (`pnpm verify`). Where
the root has git metadata, the check must read the file list NUL-separated, so a name with any
character is compared as written. Where the root has no git metadata, the check must look for K4 files among all files but `.git`,
`node_modules`, `target`, `dist`, `coverage` and `.context`, and treat the index as untracked.

**Scope:** the two rendered files, `changelog/releases.json`, the index's tracked state, and each
file whose name is a changelog name (K4). Out: a changelog under another name (Q3) · a pull
request into another branch, which `checks.yml` does not run on (D1).

```gherkin
@AC9 @unit
Scenario Outline: The check passes a generated change and refuses a hand-made one
  Given the starting state
  And the maintainer <change>
  When the maintainer runs "node scripts/changelog.mjs check"
  Then the command <result>

  Examples:
    | change                                                                                   | result                                                                    |
    | adds the entry file "2026-12-11-01-faster-mounts.ts" and changes nothing else             | exits 0                                                                   |
    | edits the body of the 0.1.0 entry and runs "pnpm changelog generate"                      | exits 0                                                                   |
    | appends "**Faster mounts.** Mounts start 2 times faster." under "### Feature" of docs/changelog.md | exits 1 and names docs/changelog.md and "pnpm changelog generate" |
    | adds a "## Unreleased" section to CHANGELOG.md                                            | exits 1 and names CHANGELOG.md and "pnpm changelog generate"              |
    | adds "2026-12-11-09-missing" to the entries of release 0.1.0                              | exits 1 and names "2026-12-11-09-missing" as an entry that does not exist |
    | lists "2026-12-06-01-shared-workspace" twice in changelog/releases.json                   | exits 1 and names "2026-12-06-01-shared-workspace" as listed twice        |
    | adds a tracked file packages/brainfs/CHANGELOG.md                                         | exits 1 and names packages/brainfs/CHANGELOG.md                           |
    | adds a tracked file docs/release-notes.md                                                 | exits 1 and names docs/release-notes.md                                   |
    | adds a tracked file docs/changes.md                                                       | exits 1 and names docs/changes.md                                         |
    | force-adds changelog/index.generated.ts to git                                            | exits 1 and names changelog/index.generated.ts                            |
    | adds a second release "0.1.0" dated 2026-12-08 with no entry                              | exits 1 and names release 0.1.0 as listed twice and as having no entry    |
    | sets the date of release 0.1.0 to "2026-02-30"                                            | exits 1 and names release 0.1.0 and its date                              |

@AC10 @unit
Scenario: The repository's own changelog passes the check
  Given the checkout as committed
  When the unit project of vitest runs
  Then the check of the checkout reports no problem
```

### J2 Release the entries

When I prepare a release, I want one command to move every unlisted entry into the new version,
so the rendered files show that version and the release workflow can trust them.

#### R6 One command releases the entries

When the maintainer runs `pnpm changelog release <version> [--date <date>]`, the app must add a
release with that version, the date (today in UTC, or the `--date` value), and every entry that
no release lists, at the top of `changelog/releases.json`, and render both files.
If the arguments are not one version and at most one `--date` with its value, the version is not
K5 or is already released, the date is not K5 or is earlier than the newest release's date, no
entry is unlisted, or the check of R1 or R5 finds a malformed entry or release list, then the app
must refuse, name the reason, and change no tracked file.
If a write fails part way, then the app must exit 1, and a rerun of the same command with the
same `--date` must complete the release. Every write replaces its file whole (a temporary file,
then a rename).

**Scope:** the arguments after `release` (one positional version and one optional `--date` with
a value), and the state of the entries and the release list before the write. Out: two release
commands run at once in one checkout (Q4).

```gherkin
@AC11 @unit
Scenario: A release takes every unlisted entry
  Given the starting state
  When the maintainer runs "pnpm changelog release 0.2.0 --date 2026-12-20"
  Then changelog/releases.json lists release "0.2.0" dated 2026-12-20 first, with the 5 entries that 0.1.0 does not list
  And docs/changelog.md holds "## 0.2.0 (2026-12-20)" with "### Feature", "### Improvement" and "### Fix" in that order, before "## 0.1.0 (2026-12-06)"
  And "pnpm changelog preview" prints no "## Unreleased" section

@AC12 @unit
Scenario Outline: A release that cannot be made changes no file
  Given <state>
  When the maintainer runs "pnpm changelog release <args>"
  Then the command exits 1 and names <reason>
  And "git status --porcelain" prints nothing

  Examples:
    | state                                   | args                     | reason                      |
    | the starting state                      | 0.1.0                    | "0.1.0 is already released" |
    | the starting state                      | v0.2.0                   | the version form            |
    | the starting state                      | 0.2.0 --date 2026-12-32  | the date form               |
    | every entry is listed by a release      | 0.3.0                    | "no unreleased entry"       |
    | the starting state                      | 0.2.0 --date 2026-12-01  | "earlier than 0.1.0"        |
    | the starting state                      | 0.2.0 --date             | the usage line              |
    | the starting state                      | 0.2.0 0.3.0              | the usage line              |
    | the starting state                      | 0.2.0 --force            | the usage line              |
```

#### R7 The release workflow refuses a release without its changelog

When the release workflow checks the tag `v<version>`, it must fail if `changelog/releases.json`
has no release `<version>`, or if the check of R5 fails on the tagged commit, before the checks
job or any publish starts. The command must need no installed dependency, because the tag job
installs none.

```gherkin
@AC13 @unit
Scenario Outline: The tag check needs the version's changelog release
  Given a git checkout of the starting state with no node_modules and no generated index
  When the tag job runs "node scripts/changelog.mjs check-release <tag>"
  Then the command <result>

  Examples:
    | tag    | result                                           |
    | v0.1.0 | exits 0                                          |
    | v0.2.0 | exits 1 and says "changelog has no release 0.2.0" |
    | 0.1.0  | exits 1 and names the tag form "v<version>"       |

@AC14 @unit
Scenario: The tag job runs the changelog check
  Given .github/workflows/release.yml
  When the test reads the tag job with a YAML parser
  Then a step of the tag job has the run line `node scripts/changelog.mjs check-release "$TAG"` and nothing else, with TAG set to the release's tag name
  And that step has no "if" and no "continue-on-error", and neither has the tag job
  And the job "checks" needs the job "tag" and has no "if"
```

## Always

#### R8 The contributor docs say how to add an entry

The app must say in `CLAUDE.md` (Where things live, and the hand-edit mistake with its check) and
in `changelog/README.md` how to add an entry (the name of K1, the fields of K2, the kinds of K3),
that `CHANGELOG.md`, `docs/changelog.md` and the index are generated and never edited by hand,
how to preview, and how to release the entries; that an entry is written for the users of the
npm package (what they can now do, no tracker ids, no internal jargon); and that an internal-only
change gets no entry.

```gherkin
@AC15 @unit
Scenario Outline: The docs name the entry folder and the commands
  Given <doc>
  When the test reads it
  Then its changelog section (CLAUDE.md: `### Changelog`; the README: the whole file) names "changelog/entries/", "<YYYY-MM-DD>-<nn>-<slug>.ts", "satisfies ChangelogEntry", "slug", "kind", "title", "date", "body", "feature", "improvement" and "fix"
  And it names "never edit" with "CHANGELOG.md", "docs/changelog.md" and "changelog/index.generated.ts"
  And it names "pnpm changelog generate", "pnpm changelog preview" and "pnpm changelog release"
  And it names "internal-only" and "no entry"

  Examples:
    | doc                 |
    | CLAUDE.md           |
    | changelog/README.md |
```

#### R9 Entries keep the scoped package name

The app must scan every file in `changelog/` but `changelog/index.generated.ts`, and the text that
`pnpm changelog preview` prints, with the living-docs check of the scoped package name, as it
scans `docs/changelog.md`, so an unreleased entry that names the unscoped package fails before its
release, even when the entry computes its text.

```gherkin
@AC16 @unit
Scenario Outline: The living-docs scan reads the entries
  Given the entry file "2026-12-11-01-faster-mounts.ts" holds the body line <line>
  When the living-docs test of the scoped package name runs
  Then it <result>

  Examples:
    | line                                            | result                                       |
    | "Run `pnpm add @braingrid/brainfs`."            | passes                                       |
    | "Run `pnpm add brainfs`."                       | fails and names the entry file and its line  |
    | "Run `pnpm add " + "brainfs`." (computed)       | fails and names the preview line             |
```

## Docs and changelog

**Changelog:** none, internal. The change moves how maintainers write the changelog; the text a
customer reads in the 0.1.0 section stays byte for byte the same.

**Docs**

- `CLAUDE.md`: the changelog folder in Where things live, and the hand-edit mistake with its check.
- `changelog/README.md`: how to add an entry, preview it, and release the entries.
- `docs/changelog.md`, `CHANGELOG.md`: rendered. The `## Unreleased` section leaves both files
  until the next release lists its entries (D1, Q1).

## Constraints

- **K1 entry name:** `<YYYY-MM-DD>-<nn>-<slug>.ts`, `<nn>` two digits, `<slug>` lowercase
  kebab-case (`^(\d{4}-\d{2}-\d{2})-(\d{2})-([a-z0-9]+(?:-[a-z0-9]+)*)\.ts$`). Source: `ENTRY_FILE_RE`
  in Plansmith `scripts/gen-changelog-index.mjs`.
- **K2 entry type:** `ChangelogEntry` = `slug`, `kind`, `title`, `date`, `body`, exported from
  `changelog/changelog-data.ts`; each entry file ends `} satisfies ChangelogEntry;`. Source:
  Plansmith `src/lib/marketing/changelog-data.ts` (`slug`, `kind`, `title`, `date`), with `body`
  for its `label`, `summary`, `items` and `image` (D2, Planner's call in Approach).
- **K3 kinds:** `feature` → `### Feature`, `improvement` → `### Improvement`, `fix` → `### Fix`.
  Source: Plansmith `KIND_LABELS`, and the subsection headings of `docs/changelog.md` at 499aebe.
- **K4 changelog name:** a file whose base name, case ignored, is `changelog`, `changes`,
  `history`, `news`, `releases`, `release-notes`, `release_notes` or `releasenotes`, with no
  extension or one of `.md`, `.mdx`, `.markdown`, `.txt`, `.rst`, `.adoc`. The allowed ones are
  `CHANGELOG.md` and `docs/changelog.md`. `crates/brainfs-core/src/history.rs`,
  `changelog/releases.json` and `scripts/changelog.mjs` are not changelog names. Source:
  planner's list of the names of hand-kept changelogs.
- **K5 version and date:** a version is `<major>.<minor>.<patch>`, each part `0` or digits with
  no leading zero (`0.02.0` is not); a date is a calendar day `YYYY-MM-DD` (`2026-02-30` is not). Source: the tags `v<version>` that
  `scripts/npm-release.mjs check-tag` accepts, and the `## 0.1.0 (2026-12-06)` heading.
- **K7 tracker id:** a word `<KEY>-<n>` whose `<KEY>` is a team key of the Radial workspace
  `braingrid` (`ONE`, `BRA`, `RAD`, `SKL`, `PSM`, `BGB`, `SCR`, `WRT`, `GBT`, `BFS`, `GTF`, `FSM`,
  `ATL`, `BGIT`, `GTT`); `SHA-256` is not one. Source: `radial workspace show --json` on
  2026-12-11.
- **K6 Node for repository tooling:** 22.18 or later, the first Node 22 that runs `.ts` files
  with no flag. Source: Node 22.18.0 release notes; `.nvmrc` is `22`, which CI resolves to the
  newest 22.

## Assumptions

- The npm package ships neither changelog file. Checked: `files` of
  `packages/brainfs/package.json` at 499aebe is `dist`, `docs/assets/logo.png`, `README.md`,
  `LICENSE`, and `packages/brainfs/` holds no `CHANGELOG.md`.
- No workflow or script reads or writes a changelog today. Checked: `grep -rni changelog` over
  `.github/`, `scripts/` and `package.json` at 499aebe finds none.
- Node runs the typed entry files with no build step. Checked: Node 22.23.4 (`.nvmrc` 22)
  imported a `.ts` index of `.ts` entries with `satisfies` and printed the data, with no flag and
  no warning. An older Node 22 than K6 gets a clear refusal from the scripts (Approach).
- The CI checks of a pull request run the vitest unit project and `pnpm type-check`. Checked:
  `.github/workflows/checks.yml`; `.kit/kit.env` sets `KIT_TEST=pnpm test:all` under `pnpm verify`.
- The entry dates are the merge dates of the pull requests that added the text. Checked:
  `git log --first-parent -S` on `docs/changelog.md`: #1 2026-12-06, #4, #5, #6 2026-12-07,
  #12, #13 2026-12-10.

## Decisions

- **D1** (made): entries live one per file under `changelog/entries/`; `CHANGELOG.md` and
  `docs/changelog.md` are generated, committed, and list released versions only, so a pull request
  that adds an entry never touches them. Asked: "we want to move all changelogs to a plansmith
  style changelog so we reduce conflicts".
- **D2** (made): follow the Plansmith model: typed `.ts` entries that default-export an object
  that `satisfies ChangelogEntry`, a gitignored `index.generated.ts` from
  `scripts/gen-changelog-index.mjs` (newest first, strict in CI, lenient on config load, temp file
  and rename), and the markdown twins rendered from the entries. Asked: "they should all follow the
  plansmith changelog model".
- **Q2** (open): a body that holds two announcements passes the check. Default: the reviewer of
  the pull request splits it; a script cannot tell one announcement from two.
- **Q3** (open): a hand-kept changelog under a name outside K4 passes the check. Default: K4 as
  listed; a reviewer catches another name.
- **Q4** (open): two changelog writers (`release`, `generate`) run at once in one checkout can
  interleave their writes. Default: no lock; one maintainer runs one release in the version pull
  request, and `pnpm changelog check` fails a mixed result.
- **D3** (made): the `## Unreleased` section leaves the committed files until the next release
  (R4); both files stay committed and list released versions only. Asked: "Go, released-only
  committed (all 3)".
- **D4** (made): the changelog is customer-facing: an entry is a title and customer text, with no
  tracker id and no em dash; an internal-only change gets no entry. Asked: "its the customer
  facing changelogs".
- **Q1** (answered by D3): the `## Unreleased` section leaves the committed files until the next
  release (R4). Default: as planned. A committed `## Unreleased` changes in every entry's pull request and
  conflicts; gitignored twins, as Plansmith serves its `.md` twin at build time, leave the README
  link to `docs/changelog.md` dead on GitHub. `pnpm changelog preview` prints the unreleased
  entries.

## Technical design

**Approach.** Plansmith's layout under a root `changelog/` folder:
`changelog/changelog-data.ts` (the `ChangelogEntry` type, `KIND_LABELS`, `CHANGELOG` from the
generated index, and the pure `buildChangelogMd`), `changelog/entries/<K1>.ts` (one entry each),
`changelog/index.generated.ts` (gitignored). `scripts/gen-changelog-index.mjs` is Plansmith's
script with this repository's paths and a `.ts` import suffix, which Node needs to load the index
without a bundler. `scripts/changelog.mjs` holds the commands: `generate` (index, then both
markdown twins), `check`, `preview`, `release`, `check-release`; it imports
`changelog/changelog-data.ts` directly (Node strips the types). `changelog/releases.json` lists
each release with its entries. `tests/unit/changelog-index.test.ts` pins the index (Plansmith's
test, adapted) and `tests/unit/changelog.test.ts` pins entries, twins, check and release. The
release workflow's tag job runs `check-release` before the checks.

Planner's call: an entry carries its markdown `body` verbatim instead of Plansmith's `summary`,
`items`, `label` and `image`, because the history mixes forms (an untitled 0.1.0 paragraph with
plain bullets, a fix written as a bullet) and the 0.1.0 section must render byte for byte.

Planner's call: release membership lives in `changelog/releases.json`, not in the entries: an
author writes no release, and a release is one file write by `pnpm changelog release`.

Planner's call: `CHANGELOG.md` keeps its pointer line and carries the same sections as
`docs/changelog.md`; today's drift (3 entries missing, `0.2.0 (unreleased)` against `Unreleased`)
ends when the `## Unreleased` section leaves both files.

Planner's call: `tsconfig.json` gains `allowImportingTsExtensions` (it already has `noEmit`) and
`allowJs` with `checkJs` off, and includes `changelog/**/*.ts`, so `pnpm type-check` checks every
entry against `ChangelogEntry` and the typed config and tests import the `.mjs` scripts without
TS7016.

Planner's call: the index on disk is never trusted. `vitest.config.ts`, `pnpm type-check` and
every `pnpm changelog` command regenerate it before they read it, as Plansmith does; the index
test proves `checkIndex` on index texts, and R5 refuses a tracked index.

Planner's call: `release` renders both markdown files from the new release list in memory,
writes them, and writes `changelog/releases.json` last, so a crash between the writes leaves a
release that a rerun of the same command completes (no all-or-nothing write across three files);
a lost answer is read back with
`pnpm changelog check` and `git diff`.

Planner's call: an entry may compute its text; the checks read what the entry exports and what
the preview renders, never the source alone (R9). The AC16 test lives in
`tests/unit/npm-package-name.test.ts`, the one file that scan skips, so its negative example does
not trip the scan.

Planner's call: R9 reuses the living-docs patterns of `tests/unit/npm-package-name.test.ts` as
they are; widening them is outside this goal.

Planner's call: a rerun of a partial release passes the same `--date`, and the error of a partial
release names it; the date is not stored between runs.

Planner's call: the scripts refuse a Node older than K6 with "needs Node 22.18 or later", and
the root `package.json` (private) declares `engines.node` `>=22.18`; the published package keeps
`>=22`.

**Data and state.** Files only. An entry file:

```ts
import type { ChangelogEntry } from "../changelog-data.ts";

export default {
  slug: "install-from-npm",
  kind: "feature",
  title: "Install brainfs from npm",
  date: "2026-12-10",
  body: [
    "**Install brainfs from npm.** Run `npm install @braingrid/brainfs` on Linux (x64 and arm64 with",
    "glibc, and x64 with musl) or macOS (Apple Silicon and Intel). npm installs the prebuilt native",
  ],
} satisfies ChangelogEntry;
```

`changelog/releases.json`, newest first:

```json
[{ "version": "0.1.0", "date": "2026-12-06", "entries": ["2026-12-06-01-shared-workspace"] }]
```

**Contracts.** No SDK, gateway or CLI contract changes. The maintainer contract:

| Command | Does | Exit |
|---|---|---|
| `pnpm gen:changelog` | writes `changelog/index.generated.ts` (R2), strict | 0, or 1 naming the file |
| `pnpm changelog generate` | the index, then `CHANGELOG.md` and `docs/changelog.md` | 0, or 1 with the problems |
| `pnpm changelog check` | R1 and R5 | 0, or 1 with each problem on a line |
| `pnpm changelog preview` | prints the full changelog with `## Unreleased` | 0 |
| `pnpm changelog release <version> [--date YYYY-MM-DD]` | R6 | 0, or 1 and no write |
| `node scripts/changelog.mjs check-release v<version>` | R7, run by `release.yml` | 0, or 1 |

**Service boundaries.** none: repository scripts and unit tests.

**Replace or coexist.** Replace. The hand-edited `docs/changelog.md` and `CHANGELOG.md` become
rendered files in this pull request; no hand-kept changelog remains.

**UI library.** no UI surface.

**Events.** none: no user action in a product.

**Proof needs.** none: no live write, and no unmerged pull request.

**Rollout.** none: no production step. The next release prep runs
`pnpm changelog release <version>` in the version pull request.

**Files**

- modify: `CHANGELOG.md`, `docs/changelog.md`, `package.json`, `tsconfig.json`,
  `vitest.config.ts`, `.gitignore`, `.github/workflows/release.yml`, `CLAUDE.md`,
  `tests/unit/npm-package-name.test.ts`
- create: `changelog/changelog-data.ts`, `changelog/README.md`, `changelog/releases.json`,
  `changelog/entries/2026-12-06-01-shared-workspace.ts`,
  `changelog/entries/2026-12-07-01-mounts-save-automatically.ts`,
  `changelog/entries/2026-12-07-02-shared-file-contents.ts`,
  `changelog/entries/2026-12-07-03-scoped-search-result-count.ts`,
  `changelog/entries/2026-12-10-01-braingrid-scope.ts`,
  `changelog/entries/2026-12-10-02-install-from-npm.ts`, `scripts/gen-changelog-index.mjs`,
  `scripts/changelog.mjs`, `tests/unit/changelog-index.test.ts`, `tests/unit/changelog.test.ts`,
  `tests/unit/fixtures/changelog-499aebe/docs-changelog.md`,
  `tests/unit/fixtures/changelog-499aebe/root-changelog.md`

## Record

- Agent: Claude Code (claude-opus-5-5). Session ID: 5b5f6c40-7530-4bcd-9b0a-3543da6dde1b.
- Build agent: Claude Code (claude-opus-5-5). Build session: 5b5f6c40-7530-4bcd-9b0a-3543da6dde1b.
- Baseline: origin/dev @ 499aebec85ad6e801cde940cee722e89014a7572 fetched 2026-12-11T22:26:18Z.
- Inputs checked: an empty entries folder → AC2.5, AC12.4 · malformed entry name → AC2.3 ·
  malformed fields → AC1 · concurrent entry pull requests → AC7 · concurrent generator runs → AC4 ·
  hand edit and stale rendered file → AC9 · stale index → AC3 · stale release list → AC9.5,
  AC9.6 · partial failure of a release → AC12 · huge none (checked: the folder holds tens of
  small files).
- Plan review: P1 → AC1 · P2 → R1 · P3 → Q2 · P4 → R2 · P5 → Planner's call · P6 → R5 · P7 → AC3 · P8 → Planner's call · P9 → R3 · P10 → AC8 · P11 → AC1 · P12 → R4 · P13 → not a problem (one date, number and slug name one change twice, and git's add/add conflict is the right answer) · P14 → K4 · P15 → Q3 · P16 → R5 · P17 → R5 · P18 → R9 · P19 → Planner's call · P20 → Planner's call · P21 → Q4 · P22 → R6 · P23 → R6 · P24 → R7 · P25 → K6 · P26 → R7 · P27 → R8 · P28 → R2 · P29 → R6 · B1 → Q2 · B2 → R1 · B3 → Planner's call · B4 → R5 · B5 → R6 · P30 → R1 · P31 → R1 · P32 → K5 · P33 → AC7 · P34 → not a problem (the check of R5 fails the pull request whatever wrote a tracked index; the refusal before a write covers the changelog commands) · P35 → AC4 · P36 → R5 · P37 → R6 · P38 → R9 · P39 → Planner's call · B6 → R9 · B7 → R6 · B8 → R5 · P40 → R3 · P41 → R5 · P42 → AC5 · P43 → Planner's call · P44 → Q4 · P45 → R1 · P46 → Planner's call · P47 → R9 · B9 → R1 · B10 → Planner's call · B11 → Q4 · B12 → Planner's call

## Tree

| Child | Title | Proves | Blocked by |
|---|---|---|---|
| BFS-39 | The list of changelog entries is generated, newest first | AC2, AC3, AC4 | none |
| BFS-40 | Maintainers add, check and release customer changelog entries | AC1, AC5, AC6, AC7, AC8, AC9, AC10, AC11, AC12, AC13, AC14, AC16 | BFS-39 |
| BFS-41 | Contributors know how to add a customer changelog entry | AC15 | BFS-40 |

Scenario → child: AC1 BFS-40 · AC2 BFS-39 · AC3 BFS-39 · AC4 BFS-39 · AC5 BFS-40 · AC6 BFS-40 · AC7 BFS-40 · AC8 BFS-40 · AC9 BFS-40 · AC10 BFS-40 · AC11 BFS-40 · AC12 BFS-40 · AC13 BFS-40 · AC14 BFS-40 · AC15 BFS-41 · AC16 BFS-40.
Docs and changelog: `CLAUDE.md`, `changelog/README.md` → BFS-41 · `docs/changelog.md`, `CHANGELOG.md` → BFS-40 · changelog entry: none, internal.
Surfaces: every cell is `no change`; nothing to own.

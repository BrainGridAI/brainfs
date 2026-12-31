/**
 * The changelog, as data: one source for `docs/changelog.md` and `CHANGELOG.md`, the two
 * markdown files a reader opens. Both are RENDERED from the entries by
 * `pnpm changelog generate` and never edited by hand; a unit test fails a pull request whose
 * markdown differs from the render.
 *
 * Each entry is its OWN FILE: `changelog/entries/<YYYY-MM-DD>-<nn>-<slug>.ts`, default-exporting
 * one entry with `satisfies ChangelogEntry`. Add a file; never add an array here and never edit
 * the markdown. The list is GENERATED (`scripts/gen-changelog-index.mjs` writes
 * `changelog/index.generated.ts`, gitignored), so two pull requests that each add an entry add
 * two files and never conflict. Order: newest date first; within a day a higher `<nn>` first.
 *
 * An entry reaches the markdown when a release in `changelog/releases.json` lists it
 * (`pnpm changelog release <version>`). Until then `pnpm changelog preview` shows it under
 * `## Unreleased`. See `changelog/README.md`.
 */

import { GENERATED_CHANGELOG, GENERATED_CHANGELOG_FILES } from "./index.generated.ts";

export type ChangelogKind = "feature" | "improvement" | "fix";

/** The subsection heading of each kind, in the order a release section prints them. */
export const KIND_LABELS: Record<ChangelogKind, string> = {
  feature: "Feature",
  improvement: "Improvement",
  fix: "Fix",
};

export interface ChangelogEntry {
  /** The `<slug>` of the file name: stable kebab-case id, unique across all entries. */
  slug: string;
  kind: ChangelogKind;
  /** What the reader can now do, in a few words. Not printed: the body carries its own lead. */
  title: string;
  /** The `<YYYY-MM-DD>` of the file name: the day the change merged. */
  date: string;
  /**
   * The markdown the changelog prints for this entry, one string per line, wrapped at 100
   * columns. Usually a bold lead (`**Install brainfs from npm.** Run ...`), then optional
   * bullets. No blank first or last line.
   */
  body: readonly string[];
}

/** A shipped version and the entries it lists, from `changelog/releases.json`. */
export interface ChangelogRelease {
  /** `<major>.<minor>.<patch>`. */
  version: string;
  /** `YYYY-MM-DD`: the day of the release. */
  date: string;
  /** Entry file names without `.ts`, e.g. `2026-12-06-01-shared-workspace`. */
  entries: readonly string[];
}

/** The markdown file a render is for. */
export type ChangelogFile = "docs" | "root";

const ROOT_POINTER =
  "All notable changes to `brainfs` are documented in this file and in [docs/changelog.md](docs/changelog.md).";

/** Every entry, newest first: by date, then the higher `<nn>` of the file name within a day. */
export const CHANGELOG: readonly ChangelogEntry[] = GENERATED_CHANGELOG;

/** The entry file each entry above came from, in the same order. */
export const CHANGELOG_FILES: readonly string[] = GENERATED_CHANGELOG_FILES;

const byChars = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Semantic order of two `<major>.<minor>.<patch>` versions, whole numbers of any size. */
function byVersion(a: string, b: string): number {
  const pa = a.split(".").map(BigInt);
  const pb = b.split(".").map(BigInt);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

function section(heading: string, entries: readonly ChangelogEntry[]): string[] {
  const lines = [`## ${heading}`];
  for (const kind of Object.keys(KIND_LABELS) as ChangelogKind[]) {
    const ofKind = entries.filter((e) => e.kind === kind);
    if (ofKind.length === 0) continue;
    lines.push("", `### ${KIND_LABELS[kind]}`);
    for (const entry of ofKind) lines.push("", ...entry.body);
  }
  return lines;
}

/**
 * The markdown of one changelog file.
 *
 * @param ordered every entry with its id (file name without `.ts`), in index order
 * @param releases in any order: printed newest first by date, then by the higher version
 * @param options.unreleased print the entries no release lists under `## Unreleased`
 */
export function buildChangelogMd(
  ordered: readonly { id: string; entry: ChangelogEntry }[],
  releases: readonly ChangelogRelease[],
  options: { file: ChangelogFile; unreleased?: boolean },
): string {
  const lines = ["# Changelog", ""];
  if (options.file === "root") lines.push(ROOT_POINTER, "");
  const sections: string[][] = [];
  if (options.unreleased) {
    const listed = new Set(releases.flatMap((r) => r.entries));
    const open = ordered.filter((o) => !listed.has(o.id)).map((o) => o.entry);
    if (open.length > 0) sections.push(section("Unreleased", open));
  }
  const byDate = [...releases].sort(
    (a, b) => byChars(b.date, a.date) || byVersion(b.version, a.version),
  );
  for (const release of byDate) {
    const ids = new Set(release.entries);
    const entries = ordered.filter((o) => ids.has(o.id)).map((o) => o.entry);
    sections.push(section(`${release.version} (${release.date})`, entries));
  }
  lines.push(...sections.flatMap((s, i) => (i === 0 ? s : ["", ...s])));
  return `${lines.join("\n")}\n`;
}

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// BFS-44: seeded bugs. Each one is one text edit of a real SQL function of the commit path. The
// seeded bug test loads the edited function into its own test database only; no product file
// changes. The active definition of a function is the text from `CREATE OR REPLACE FUNCTION
// <name>(` to the next line `$$;` in the last migration file, by file name, that defines it.

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const MIGRATIONS = join(REPO_ROOT, "migrations");

export const MUTATED_FUNCTIONS = [
  "app_commit_fs_turn_impl",
  "app_acquire_fs_claims",
  "app_patterns_overlap",
  "app_glob_matches",
  "app_is_valid_rel_symlink",
  "app_ancestor_prefixes",
] as const;
export type MutatedFunction = (typeof MUTATED_FUNCTIONS)[number];

export interface SqlMutant {
  id: string;
  fn: MutatedFunction;
  /** What the seeded bug breaks, in one sentence. */
  breaks: string;
  find: string;
  replace: string;
}

export const MUTANTS: SqlMutant[] = [
  {
    id: "M01-blind-write-unchecked",
    fn: "app_commit_fs_turn_impl",
    breaks: "A blind write no longer conflicts when another turn changed the path after the base.",
    find: "ELSIF p_base_commit_id IS NOT NULL AND v_ws.head_commit_id > p_base_commit_id THEN",
    replace: "ELSIF false THEN",
  },
  {
    id: "M02-stale-read-unchecked",
    fn: "app_commit_fs_turn_impl",
    breaks: "A write after a read no longer conflicts when the file changed after the read.",
    find: "IF v_expected_hash IS DISTINCT FROM (v_cur_json->>'sha256') THEN",
    replace: "IF false THEN",
  },
  {
    id: "M03-quota-no-give-back",
    fn: "app_commit_fs_turn_impl",
    breaks: "An overwrite or a delete no longer gives back the bytes of the old content.",
    find: "v_new_used_bytes := v_ws.used_bytes - v_old_touched_bytes + v_new_upsert_bytes;",
    replace: "v_new_used_bytes := v_ws.used_bytes + v_new_upsert_bytes;",
  },
  {
    id: "M04-file-below-a-file",
    fn: "app_commit_fs_turn_impl",
    breaks: "A file can be created below a path that is already a file.",
    find: "AND f.path = ANY(v_ancestors)",
    replace: "AND false",
  },
  {
    id: "M05-file-above-a-file",
    fn: "app_commit_fs_turn_impl",
    breaks: "A file can be created at a path that already has a file below it.",
    find: "SELECT p || '/' AS lo, p || '0' AS hi",
    replace: "SELECT p || '/' AS lo, p || '/' AS hi",
  },
  {
    id: "M06-quota-unchecked",
    fn: "app_commit_fs_turn_impl",
    breaks: "A commit that passes max_bytes is accepted.",
    find: "IF v_new_used_bytes > v_ws.max_bytes THEN",
    replace: "IF false THEN",
  },
  {
    id: "M07-claims-unchecked",
    fn: "app_commit_fs_turn_impl",
    breaks: "A commit no longer checks the claims of other sessions.",
    find: "IF v_has_other_claims THEN",
    replace: "IF false THEN",
  },
  {
    id: "M08-copy-source-claimed",
    fn: "app_commit_fs_turn_impl",
    breaks: "A copySource rename is refused when another session claims its source.",
    find: "      WHERE (m.val->>'op') = 'rename'\n        AND NOT COALESCE((m.val->>'copySource')::boolean, false)\n",
    replace: "      WHERE (m.val->>'op') = 'rename'\n",
  },
  {
    id: "M09-rename-source-hash-unchecked",
    fn: "app_commit_fs_turn_impl",
    breaks: "A rename no longer conflicts when another turn changed its source after the read.",
    find: "IF v_src_expected_present AND v_src_expected_hash IS DISTINCT FROM (v_src_json->>'sha256') THEN",
    replace: "IF false THEN",
  },
  {
    id: "M10-copy-deletes-source",
    fn: "app_commit_fs_turn_impl",
    breaks: "A copySource rename deletes its source.",
    find: "              AND NOT COALESCE((m.value->>'copySource')::boolean, false)\n              AND (m.value->>'fromPath') IS NOT NULL\n              AND NOT EXISTS (",
    replace: "              AND (m.value->>'fromPath') IS NOT NULL\n              AND NOT EXISTS (",
  },
  {
    id: "M11-write-history-forgets-old-content",
    fn: "app_commit_fs_turn_impl",
    breaks: "The change row of an overwrite names no previous content.",
    find: "          WHEN (m.value->>'op') = 'write'\n            THEN (v_pre_files->(m.value->>'path'))->>'sha256'",
    replace: "          WHEN (m.value->>'op') = 'write'\n            THEN NULL",
  },
  {
    id: "M12-ref-count-skips-previous-content",
    fn: "app_commit_fs_turn_impl",
    breaks: "A blob's ref_count no longer counts the change rows that name it as previous content.",
    // The main path, not the empty-commit path (16 spaces there).
    find: "\n              WHERE cc.sha256 = s OR cc.previous_sha256 = s",
    replace: "\n              WHERE cc.sha256 = s",
  },
  {
    id: "M13-head-not-advanced",
    fn: "app_commit_fs_turn_impl",
    breaks: "A commit no longer moves the workspace head.",
    find: "        head_commit_id = v_commit_id,",
    replace: "        head_commit_id = v_ws.head_commit_id,",
  },
  {
    id: "M14-claims-never-overlap",
    fn: "app_acquire_fs_claims",
    breaks: "A session can claim a pattern that overlaps a claim of another session.",
    find: "IF v_held.session_id <> p_session_id AND app_patterns_overlap(v_req_pat, v_held.pattern) THEN",
    replace: "IF false THEN",
  },
  {
    id: "M15-wild-patterns-never-overlap",
    fn: "app_patterns_overlap",
    breaks: "Two wildcard patterns at the root no longer overlap.",
    find: "IF v_pref_a = '/' OR v_pref_b = '/' OR v_pref_a = v_pref_b THEN",
    replace: "IF false THEN",
  },
  {
    id: "M16-star-crosses-slash",
    fn: "app_glob_matches",
    breaks: "A `*` in a claim pattern matches across `/`.",
    find: "v_rx := v_rx || '[^/]*';",
    replace: "v_rx := v_rx || '.*';",
  },
  {
    id: "M17-ancestor-is-the-path",
    fn: "app_ancestor_prefixes",
    breaks: "The ancestors of a path include the path itself, so a nested write is refused.",
    find: "SELECT DISTINCT regexp_replace(x, '/[^/]+$', '')",
    replace: "SELECT DISTINCT x",
  },
];

/** The migration files, by file name. */
function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort();
}

/** The active definition of `fn`: the last migration by file name that defines it. */
export function activeDefinition(fn: string): { file: string; text: string } {
  return lastDefinition(
    fn,
    migrationFiles().map((file) => ({ file, sql: readFileSync(join(MIGRATIONS, file), "utf8") })),
  );
}

/**
 * `sql` with every comment blanked, newlines kept, so positions stay the same. Block comments
 * nest, as in Postgres; a `--` comment runs to the end of its line.
 */
export function blankComments(sql: string): string {
  const out = sql.split("");
  let depth = 0;
  for (let i = 0; i < sql.length; i++) {
    if (sql.startsWith("/*", i)) {
      depth += 1;
      out[i] = " ";
      out[i + 1] = " ";
      i += 1;
    } else if (depth > 0 && sql.startsWith("*/", i)) {
      depth -= 1;
      out[i] = " ";
      out[i + 1] = " ";
      i += 1;
    } else if (depth > 0) {
      if (sql[i] !== "\n") out[i] = " ";
    } else if (sql.startsWith("--", i)) {
      while (i < sql.length && sql[i] !== "\n") out[i++] = " ";
    }
  }
  return out.join("");
}

/**
 * The last definition of `fn` in `sources`, in order. A definition starts at the beginning of a
 * line outside a block comment, so a header inside a line or block comment is not one
 * (RR3 FND26).
 */
export function lastDefinition(
  fn: string,
  sources: ReadonlyArray<{ file: string; sql: string }>,
): { file: string; text: string } {
  const header = new RegExp(`^CREATE OR REPLACE FUNCTION ${fn}\\(`, "gm");
  let found: { file: string; text: string } | null = null;
  for (const { file, sql } of sources) {
    const code = blankComments(sql);
    for (const m of code.matchAll(header)) {
      const end = code.indexOf("\n$$;", m.index);
      if (end < 0) throw new Error(`${file}: the definition of ${fn} has no closing $$;`);
      found = { file, text: sql.slice(m.index, end + "\n$$;".length) };
    }
  }
  if (!found) throw new Error(`no migration defines ${fn}`);
  return found;
}

/** The positions of `find` in `text` that are not inside a `--` comment. */
function activeSites(text: string, find: string): number[] {
  const sites: number[] = [];
  let at = text.indexOf(find);
  while (at >= 0) {
    const lineStart = text.lastIndexOf("\n", at) + 1;
    if (!text.slice(lineStart, at).includes("--")) sites.push(at);
    at = text.indexOf(find, at + 1);
  }
  return sites;
}

/** The function with one seeded bug. Fails when the edit site does not occur exactly once. */
export function mutantSql(mutant: SqlMutant): string {
  const { file, text } = activeDefinition(mutant.fn);
  const sites = activeSites(text, mutant.find);
  if (sites.length !== 1) {
    throw new Error(
      `${mutant.id}: the edit site occurs ${sites.length} times outside comments in ${mutant.fn} (${file}), expected 1`,
    );
  }
  const at = sites[0] ?? 0;
  return text.slice(0, at) + mutant.replace + text.slice(at + mutant.find.length);
}

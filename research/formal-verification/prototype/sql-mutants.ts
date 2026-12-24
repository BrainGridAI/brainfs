import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Seeded bugs. Each mutant is one text edit of the REAL commit function
// (`app_commit_fs_turn_impl` in migrations/20261207145518_workspace_rpcs.sql). The test loads the
// edited function into its own test database only. No product file changes.

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const MIGRATION = join(REPO_ROOT, "migrations/20261207145518_workspace_rpcs.sql");
const FUNCTION_START = "CREATE OR REPLACE FUNCTION app_commit_fs_turn_impl(";
const FUNCTION_END = "\n$$;";

export interface SqlMutant {
  id: string;
  /** What the seeded bug breaks, in one sentence. */
  breaks: string;
  find: string;
  replace: string;
}

export const MUTANTS: SqlMutant[] = [
  {
    id: "M1-lost-update-blind-write",
    breaks:
      "A blind write no longer conflicts when another turn changed the path after the turn's base commit.",
    find: "ELSIF p_base_commit_id IS NOT NULL AND v_ws.head_commit_id > p_base_commit_id THEN",
    replace: "ELSIF false THEN",
  },
  {
    id: "M2-lost-update-stale-read",
    breaks: "A write after a read no longer conflicts when the file changed after the read.",
    find: "IF v_expected_hash IS DISTINCT FROM (v_cur_json->>'sha256') THEN",
    replace: "IF false THEN",
  },
  {
    id: "M3-quota-drift",
    breaks: "An overwrite or a delete no longer gives back the bytes of the old content.",
    find: "v_new_used_bytes := v_ws.used_bytes - v_old_touched_bytes + v_new_upsert_bytes;",
    replace: "v_new_used_bytes := v_ws.used_bytes + v_new_upsert_bytes;",
  },
  {
    id: "M4-file-and-directory-at-one-path",
    breaks: "A file can be created below a path that is already a file.",
    find: "AND f.path = ANY(v_ancestors)",
    replace: "AND false",
  },
];

/** The text of the real commit function, cut from the migration. */
export function commitFunctionSql(): string {
  const text = readFileSync(MIGRATION, "utf8");
  const start = text.indexOf(FUNCTION_START);
  if (start < 0) throw new Error(`commit function not found in ${MIGRATION}`);
  const end = text.indexOf(FUNCTION_END, start);
  if (end < 0) throw new Error("end of the commit function not found");
  return text.slice(start, end + FUNCTION_END.length);
}

/** The commit function with one seeded bug. Fails when the edit site is not there exactly once. */
export function mutantSql(mutant: SqlMutant): string {
  const original = commitFunctionSql();
  const parts = original.split(mutant.find);
  if (parts.length !== 2) {
    throw new Error(
      `mutant ${mutant.id}: the edit site occurs ${parts.length - 1} times, expected 1; the migration changed`,
    );
  }
  return parts.join(mutant.replace);
}

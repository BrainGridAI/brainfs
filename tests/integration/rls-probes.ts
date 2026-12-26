// BFS-51 R7 and R8: one entry for each `app_` function of the migrated schema, matched by name and
// identity arguments (pg_get_function_identity_arguments). rls-catalog.test.ts fails when a
// function has no entry or an entry has no function, and runs each entry by its kind (K4):
//
// - scoped: called as brainfs_app in the context of workspace A, with the workspace argument set
//   to A and each row argument set to a row of B. It must return its refusal or no row of B,
//   leave B's rows as they were, and give A no hold on B's digest. The control call with A's rows
//   must return its success, and a jsonb answer {ok: false} is a refusal, never a success.
// - admin: its EXECUTE grant is to brainfs_admin only; brainfs_app is refused.
// - global: it touches no tenant table; its definition names none and calls only global functions.

/** The rows of one workspace that the probes use as arguments. */
export interface Rows {
  ws: string;
  path: string;
  sha: string;
  content: Buffer;
  size: number;
  commitId: number;
  claimId: string;
  sessionId: string;
  turnId: string;
  scope: string;
}

export type ProbeKind = "scoped" | "admin" | "global";

export interface ProbeEntry {
  name: string;
  /** pg_get_function_identity_arguments of the function. */
  args: string;
  kind: ProbeKind;
  /** The function needs pgvector (fs_chunks); without it the entry is counted as skipped. */
  needsVector?: boolean;
  /** scoped: the arguments, with the workspace `ws` and the rows `r`. */
  call?: (ws: string, r: Rows) => unknown[];
  /**
   * scoped: the entry acts on a pin scope by its id, and a scope id is a capability that the host
   * holds (docs/sdk.md: "unpinScope and listPinnedBlobs act on any scope"). The probe still fails
   * on a change to B's tenant rows, but not on a change to the pins of B's scope.
   */
  scopeCapability?: true;
  /**
   * scoped: the refusal the probe with B's rows may give instead of returning no row of B: a
   * raised error, or a jsonb answer `{ok: false, code}` (matched as `<code> <answer>`).
   */
  refusal?: RegExp;
  /**
   * scoped: why the probe may give workspace A a hold on B's digest (a staging row, a file or a
   * pin): the call proves possession, or the host's word is the proof. Every other entry fails
   * when it does (RR4 FND116).
   */
  holdsDigest?: string;
  /** scoped: the control with A's rows succeeds when this returns true (rows of the call). */
  success?: (rows: Record<string, unknown>[], a: Rows) => boolean;
  /**
   * scoped: the error the control with A's rows raises instead, for a function that brainfs_app
   * may execute but that refuses it whatever the rows (the reason is on the entry).
   */
  controlRefusal?: RegExp;
  /**
   * scoped: the control call with A's rows, when it needs other arguments than `call` gives
   * (for example an object-tier blob that A's inline fixture does not hold).
   */
  controlCall?: (ws: string, a: Rows) => unknown[];
}

/**
 * RR4 FND117: a jsonb refusal in an answer, `{ok: false, code}`, as `<code> <answer>`, so that it
 * is judged as a refusal and never as a success.
 */
export function jsonRefusal(result: Record<string, unknown>[] | undefined): string | undefined {
  for (const row of result ?? []) {
    for (const v of Object.values(row)) {
      let o: unknown = v;
      if (typeof v === "string" && v.startsWith("{")) {
        try {
          o = JSON.parse(v);
        } catch {
          continue;
        }
      }
      if (o && typeof o === "object" && (o as { ok?: unknown }).ok === false) {
        return `${String((o as { code?: unknown }).code ?? "")} ${JSON.stringify(o)}`;
      }
    }
  }
  return undefined;
}

/** What one probe with B's rows did, as rls-catalog.test.ts reads it. */
export interface ProbeOutcome {
  rows?: Record<string, unknown>[];
  error?: string;
  /** A's holds on B's digest before and after the call (staging rows, files, pins). */
  holdsBefore: string[];
  holdsAfter: string[];
}

/**
 * The problems of one scoped probe with B's rows (RR4 FND116, FND117): a new hold of A on B's
 * digest (unless the entry trusts the host's digest), a refusal its entry does not name, raised
 * or as jsonb, and a marker of B in an answer that is no refusal.
 */
export function probeProblems(e: ProbeEntry, out: ProbeOutcome, markers: string[]): string[] {
  const problems: string[] = [];
  const gained = out.holdsAfter.filter((h) => !out.holdsBefore.includes(h));
  if (gained.length > 0 && !e.holdsDigest) {
    problems.push(`${e.name}: gave kernos-a a hold on kernos-b's digest (${gained.join(", ")})`);
  }
  const refused = out.error ?? jsonRefusal(out.rows);
  if (refused !== undefined) {
    if (!e.refusal?.test(refused)) problems.push(`${e.name}: probe refused with ${refused}`);
  } else {
    const text = JSON.stringify(out.rows);
    const leaked = markers.filter((m) => text.includes(m));
    if (leaked.length > 0)
      problems.push(`${e.name}: returned rows of kernos-b (${leaked.join(", ")})`);
  }
  return problems;
}

// RR6 FND120: SQL text as the catalog check reads it. Each line comment and each block comment
// becomes a space, and each quoted identifier loses its quotes, so a comment or quotes between
// FROM and fs_files no longer hide the table. A string literal keeps its text.
export function sqlForScan(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i] as string;
    const next = sql[i + 1];
    if (c === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
      out += " ";
    } else if (c === "/" && next === "*") {
      // Postgres block comments nest.
      let depth = 0;
      do {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      } while (i < sql.length && depth > 0);
      out += " ";
    } else if (c === "'") {
      let j = i + 1;
      while (j < sql.length && !(sql[j] === "'" && sql[j + 1] !== "'")) j += sql[j] === "'" ? 2 : 1;
      out += sql.slice(i, j + 1);
      i = j + 1;
    } else if (c === '"') {
      let j = i + 1;
      while (j < sql.length && !(sql[j] === '"' && sql[j + 1] !== '"')) j += sql[j] === '"' ? 2 : 1;
      out += sql.slice(i + 1, j).replaceAll('""', '"');
      i = j + 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/** A read or a write of the rows of `table`, in SQL text that sqlForScan has read. */
export const rowAccess = (table: string) =>
  new RegExp(
    `\\b(?:FROM|JOIN|INTO|UPDATE|TABLE|USING)\\s+(?:ONLY\\s+)?(?:[a-z_]+\\.)?${table}\\b`,
    "i",
  );

/**
 * RR7 FND122: the strings that only B's rows hold, as leak markers of a probe whose arguments
 * are `named` (their JSON). A marker that the call names is dropped, since an answer may echo
 * it, except B's digest: an answer that holds it is a row about B's blob, unless it is a
 * refusal, which probeProblems reads first.
 */
export function leakMarkers(b: Rows, named: string): string[] {
  return [
    b.sha,
    ...[b.ws, b.path, b.content.toString("utf8"), b.claimId, b.sessionId, b.scope].filter(
      (m) => !named.includes(m),
    ),
  ];
}

/** RR7 FND123: the lowercased names that SQL text (read by sqlForScan) calls as functions. */
export function calledNames(text: string): string[] {
  return [...text.matchAll(/\b([a-z_][a-z0-9_]*)\s*\(/gi)].map((m) =>
    (m[1] as string).toLowerCase(),
  );
}

/**
 * RR8 FND124: the tenant table that SQL text (read by sqlForScan) names, or for a catalog-only
 * function reads or writes. Postgres folds an unquoted name to lower case, so FS_FILES is
 * fs_files: the match ignores case.
 */
export function tenantNamed(
  text: string,
  tenant: string[],
  catalogOnly: boolean,
): string | undefined {
  return catalogOnly
    ? tenant.find((t) => rowAccess(t).test(text))
    : tenant.find((t) => new RegExp(`\\b${t}\\b`, "i").test(text));
}

/**
 * RR8 FND124: the functions of the schema that SQL text calls. `schemaFns` holds lowercased
 * names, as calledNames gives them, so a quoted mixed-case helper is followed too.
 */
export function schemaCallees(text: string, schemaFns: Set<string>): string[] {
  return calledNames(text).filter((n) => schemaFns.has(n));
}

/** A 1536-dimension embedding, as text. */
export const VEC = `[${Array(1536).fill("0.01").join(",")}]`;
const MAX_BYTES = 1 << 30;
const OBJECT_SIZE = 300_000;

/** One write of the content `r.sha` to `path`, as the store sends it. */
function writeOf(r: Rows, path: string): string {
  return JSON.stringify([
    { op: "write", path, check_expected: false, sha256: r.sha, byte_size: r.size, mode: 0o100644 },
  ]);
}

const json = (rows: Record<string, unknown>[]) => JSON.stringify(rows);
const some = (rows: Record<string, unknown>[]) => rows.length > 0;
const noError = () => true;
const mentions = (needle: string) => (rows: Record<string, unknown>[]) =>
  json(rows).includes(needle);
/** The one value of a scalar call. */
const value = (rows: Record<string, unknown>[]) => Object.values(rows[0] ?? {})[0];
const BLOB_REFUSAL = /blob|authori[sz]|not.?found|sha256/i;

export const PROBES: ProbeEntry[] = [
  {
    name: "app_acquire_fs_claims",
    args: "p_workspace_id text, p_session_id text, p_patterns jsonb, p_ttl_secs bigint",
    kind: "scoped",
    call: (ws, r) => [ws, "session-probe", JSON.stringify([r.path]), 60],
    // RR4 FND117: A's fixture holds a claim on its path for its own session, so the control asks
    // as that session; another session gets the jsonb conflict {ok: false}, a refusal.
    controlCall: (ws, a) => [ws, a.sessionId, JSON.stringify([a.path]), 60],
    success: (rows, a) => mentions(a.path)(rows),
  },
  { name: "app_ancestor_prefixes", args: "p_paths text[]", kind: "global" },
  {
    name: "app_authorize_workspace_blob",
    args: "p_workspace_id text, p_sha256 text",
    kind: "scoped",
    call: (ws, r) => [ws, r.sha],
    // RR4 FND116: it stages the digest for the workspace and checks no possession: the host
    // calls it only for a digest it hashed from the bytes it just stored (store.rs stage_blob,
    // lib.rs), and a brainfs_app login may enter any workspace (docs/architecture.md, Threat
    // model). The probe still fails on a change to B's rows or a row of B in the answer.
    holdsDigest:
      "the host hashes the bytes it stores; a brainfs_app login may enter any workspace (docs/architecture.md)",
    success: noError,
  },
  {
    name: "app_commit_changes",
    args: "p_workspace_id text, p_commit_id bigint",
    kind: "scoped",
    call: (ws, r) => [ws, r.commitId],
    success: (rows, a) => mentions(a.path)(rows),
  },
  {
    name: "app_commit_fs_turn",
    args: "p_workspace_id text, p_session_id text, p_turn_id text, p_checkpoint_seq integer, p_is_checkpoint boolean, p_message text, p_default_max_bytes bigint, p_mutations jsonb, p_base_commit_id bigint",
    kind: "scoped",
    call: (ws, r) => [
      ws,
      "session-probe",
      "probe",
      0,
      false,
      "probe",
      MAX_BYTES,
      writeOf(r, "probe.txt"),
      null,
    ],
    refusal: BLOB_REFUSAL,
    success: (rows) => /"ok":\s*true|commit_id|commitId/.test(json(rows)),
  },
  {
    name: "app_commit_fs_turn_impl",
    args: "p_workspace_id text, p_session_id text, p_turn_id text, p_checkpoint_seq integer, p_is_checkpoint boolean, p_message text, p_default_max_bytes bigint, p_mutations jsonb, p_preauthorized_shas text[], p_blob_shas text[], p_blob_contents bytea[], p_base_commit_id bigint",
    kind: "scoped",
    // The probe also names B's digest as preauthorized: the argument must not authorize it.
    call: (ws, r) => [
      ws,
      "session-probe",
      "probe",
      0,
      false,
      "probe",
      MAX_BYTES,
      writeOf(r, "probe.txt"),
      [r.sha],
      [],
      [],
      null,
    ],
    refusal: BLOB_REFUSAL,
    success: (rows) => /"ok":\s*true|commit_id|commitId/.test(json(rows)),
  },
  {
    name: "app_commits_since",
    args: "p_workspace_id text, p_since_commit_id bigint, p_limit bigint",
    kind: "scoped",
    call: (ws, r) => [ws, r.commitId - 1, 100],
    success: some,
  },
  {
    name: "app_ensure_brainfs_rls",
    args: "p_caller_role text",
    kind: "scoped",
    // The migration step: brainfs_app may not take ownership of the tables.
    call: () => ["brainfs_app"],
    refusal: /^42501 .*cannot assume brainfs_admin/,
    success: noError,
    controlRefusal: /^42501 .*cannot assume brainfs_admin/,
  },
  {
    name: "app_ensure_workspace",
    args: "p_workspace_id text, p_max_bytes bigint",
    kind: "scoped",
    call: (ws) => [ws, MAX_BYTES],
    success: noError,
  },
  {
    name: "app_enter_workspace",
    args: "p_workspace_id text",
    kind: "scoped",
    call: (ws) => [ws],
    success: noError,
  },
  {
    name: "app_file_history_page",
    args: "p_workspace_id text, p_path text, p_before_commit bigint, p_limit bigint",
    kind: "scoped",
    call: (ws, r) => [ws, r.path, r.commitId + 1, 50],
    success: (rows, a) => mentions(a.sha)(rows),
  },
  {
    name: "app_gc_claim_blob",
    args: "p_workspace_id text, p_sha256 text, p_allow_external boolean",
    kind: "scoped",
    call: (ws, r) => [ws, r.sha, false],
    refusal: BLOB_REFUSAL,
    success: noError,
  },
  {
    name: "app_gc_finish_blob",
    args: "p_workspace_id text, p_sha256 text, p_storage_key text, p_external_deleted boolean",
    kind: "scoped",
    call: (ws, r) => [ws, r.sha, null, false],
    refusal: BLOB_REFUSAL,
    success: noError,
  },
  {
    name: "app_gc_prune_and_collect",
    args: "p_workspace_id text, p_retain_commits bigint",
    kind: "scoped",
    call: (ws) => [ws, 1],
    success: noError,
  },
  {
    name: "app_get_file_hashes_batch",
    args: "p_workspace_id text, p_paths text[]",
    kind: "scoped",
    call: (ws, r) => [ws, [r.path]],
    success: (rows, a) => mentions(a.sha)(rows),
  },
  {
    name: "app_get_files_batch",
    args: "p_workspace_id text, p_paths text[]",
    kind: "scoped",
    call: (ws, r) => [ws, [r.path]],
    success: (rows, a) => mentions(a.sha)(rows),
  },
  {
    name: "app_get_gateway_session",
    args: "p_workspace_id text, p_session_id text",
    kind: "scoped",
    call: (ws, r) => [ws, r.sessionId],
    success: (rows, a) => mentions(a.sessionId)(rows),
  },
  {
    name: "app_get_workspace",
    args: "p_workspace_id text",
    kind: "scoped",
    call: (ws) => [ws],
    success: some,
  },
  { name: "app_glob_matches", args: "p_pattern text, p_abs_path text", kind: "global" },
  {
    name: "app_index_file_chunks",
    args: "p_workspace_id text, p_path text, p_sha256 text, p_chunk_indices integer[], p_contents text[], p_embeddings text[]",
    kind: "scoped",
    needsVector: true,
    call: (ws, r) => [ws, r.path, r.sha, [1], ["probe chunk"], [VEC]],
    refusal: /path|stale|not.?found|sha256|exist/i,
    success: noError,
  },
  {
    name: "app_inspect_blob",
    args: "p_workspace_id text, p_sha256 text",
    kind: "scoped",
    call: (ws, r) => [ws, r.sha],
    refusal: BLOB_REFUSAL,
    success: some,
  },
  { name: "app_is_valid_rel_symlink", args: "p_link_rel_path text, p_target text", kind: "global" },
  {
    name: "app_list_active_claims",
    args: "p_workspace_id text",
    kind: "scoped",
    call: (ws) => [ws],
    success: (rows, a) => mentions(a.claimId)(rows),
  },
  {
    name: "app_list_commits",
    args: "p_workspace_id text, p_limit bigint",
    kind: "scoped",
    call: (ws) => [ws, 100],
    success: some,
  },
  {
    name: "app_list_dir_entries",
    args: "p_workspace_id text, p_prefix text, p_upper text",
    kind: "scoped",
    call: (ws) => [ws, "", null],
    success: (rows, a) => mentions(a.path)(rows),
  },
  {
    name: "app_list_files",
    args: "p_workspace_id text, p_exact text, p_lower text, p_upper text",
    kind: "scoped",
    call: (ws, r) => [ws, r.path, null, null],
    success: (rows, a) => mentions(a.path)(rows),
  },
  {
    name: "app_list_paths_for_blob",
    args: "p_workspace_id text, p_sha256 text",
    kind: "scoped",
    call: (ws, r) => [ws, r.sha],
    success: (rows, a) => mentions(a.path)(rows),
  },
  {
    name: "app_list_pinned_blobs",
    args: "p_scope_id text, p_after text, p_limit integer",
    kind: "global",
  },
  {
    name: "app_max_checkpoint_seq",
    args: "p_workspace_id text, p_session_id text, p_turn_id text",
    kind: "scoped",
    call: (ws, r) => [ws, r.sessionId, r.turnId],
    success: noError,
  },
  { name: "app_patterns_overlap", args: "p_a text, p_b text", kind: "global" },
  { name: "app_pin_batch_error", args: "p_shas text[]", kind: "global" },
  {
    name: "app_pin_blobs",
    args: "p_workspace_id text, p_scope_id text, p_shas text[]",
    kind: "scoped",
    call: (ws, r) => [ws, `${r.scope}-probe`, [r.sha]],
    refusal: BLOB_REFUSAL,
    success: noError,
  },
  { name: "app_pin_scope_error", args: "p_scope_id text", kind: "global" },
  {
    name: "app_read_blob_slice",
    args: "p_workspace_id text, p_sha256 text, p_start integer, p_len integer",
    kind: "scoped",
    call: (ws, r) => [ws, r.sha, 0, 1000],
    refusal: BLOB_REFUSAL,
    success: (rows, a) => mentions(a.content.toString("utf8"))(rows),
  },
  {
    name: "app_read_files_batch",
    args: "p_workspace_id text, p_paths text[]",
    kind: "scoped",
    call: (ws, r) => [ws, [r.path]],
    success: (rows, a) => mentions(a.sha)(rows),
  },
  {
    name: "app_read_gateway_blob_slice",
    args: "p_workspace_id text, p_session_id text, p_sha256 text, p_start integer, p_len integer",
    kind: "scoped",
    call: (ws, r) => [ws, r.sessionId, r.sha, 0, 1000],
    refusal: BLOB_REFUSAL,
    success: (rows, a) => mentions(a.content.toString("utf8"))(rows),
  },
  { name: "app_read_pinned_blob", args: "p_scope_id text, p_sha256 text", kind: "global" },
  {
    name: "app_reconcile_blob_refs",
    args: "p_shas text[]",
    kind: "scoped",
    call: (_ws, r) => [[r.sha]],
    // A maintenance step for the owner: it writes fs_blobs, which brainfs_app may not.
    refusal: /^42501 permission denied for table fs_blobs/,
    success: noError,
    controlRefusal: /^42501 permission denied for table fs_blobs/,
  },
  {
    name: "app_release_claim",
    args: "p_workspace_id text, p_claim_id uuid, p_session_id text",
    kind: "scoped",
    call: (ws, r) => [ws, r.claimId, r.sessionId],
    // The count of released claims.
    success: (rows) => String(value(rows)) === "1",
  },
  {
    name: "app_revoke_gateway_session",
    args: "p_workspace_id text, p_session_id text",
    kind: "scoped",
    call: (ws, r) => [ws, r.sessionId],
    success: noError,
  },
  {
    name: "app_rotate_gc_locked_blob",
    args: "p_workspace_id text, p_sha256 text, p_byte_size bigint, p_storage_key text",
    kind: "scoped",
    call: (ws, r) => [ws, r.sha, r.size, "probe-key"],
    refusal: BLOB_REFUSAL,
    success: noError,
    // A's fixture blob is inline, so the control rotates an object-tier digest of its own: the
    // rotation writes its fs_blobs row with no error.
    controlCall: (ws) => [ws, "c0".repeat(32), OBJECT_SIZE, "probe-key-object"],
  },
  {
    name: "app_search_fts",
    args: "p_workspace_id text, p_query text, p_cap bigint, p_roots text[]",
    kind: "scoped",
    needsVector: true,
    call: (ws) => [ws, "secret", 10, null],
    success: some,
  },
  {
    name: "app_search_hybrid",
    args: "p_workspace_id text, p_query text, p_vec text, p_cap bigint, p_roots text[]",
    kind: "scoped",
    needsVector: true,
    call: (ws) => [ws, "secret", VEC, 10, null],
    success: some,
  },
  {
    name: "app_search_vec",
    args: "p_workspace_id text, p_vec text, p_cap bigint, p_roots text[]",
    kind: "scoped",
    needsVector: true,
    call: (ws) => [ws, VEC, 10, null],
    success: some,
  },
  {
    name: "app_stage_and_commit_fs_turn",
    args: "p_workspace_id text, p_session_id text, p_turn_id text, p_checkpoint_seq integer, p_is_checkpoint boolean, p_message text, p_default_max_bytes bigint, p_mutations jsonb, p_blob_shas text[], p_blob_contents bytea[], p_base_commit_id bigint",
    kind: "scoped",
    call: (ws, r) => [
      ws,
      "session-probe",
      "probe",
      0,
      false,
      "probe",
      MAX_BYTES,
      writeOf(r, "probe.txt"),
      [],
      [],
      null,
    ],
    refusal: BLOB_REFUSAL,
    success: (rows) => /"ok":\s*true|commit_id|commitId/.test(json(rows)),
  },
  {
    name: "app_stage_inline_blob",
    args: "p_workspace_id text, p_sha256 text, p_content bytea",
    kind: "scoped",
    // Staging B's bytes proves possession: A may hold the same content (blobs deduplicate).
    call: (ws, r) => [ws, r.sha, r.content],
    holdsDigest: "the call carries the bytes, and the SQL checks that they hash to the digest",
    success: noError,
  },
  {
    name: "app_stage_inline_blobs_batch",
    args: "p_workspace_id text, p_shas text[], p_contents bytea[]",
    kind: "scoped",
    call: (ws, r) => [ws, [r.sha], [r.content]],
    holdsDigest: "the call carries the bytes, and the SQL checks that they hash to the digest",
    success: noError,
  },
  {
    name: "app_stage_object_blob_prep",
    args: "p_workspace_id text, p_sha256 text, p_byte_size bigint, p_storage_key text",
    kind: "scoped",
    // An object-tier size: the step reserves a blob over the 256 KiB inline tier.
    call: (ws, r) => [ws, r.sha, OBJECT_SIZE, "probe-key"],
    refusal: BLOB_REFUSAL,
    success: noError,
  },
  {
    name: "app_stage_pinned_blobs",
    args: "p_workspace_id text, p_scope_id text, p_shas text[]",
    kind: "scoped",
    call: (ws, r) => [ws, r.scope, [r.sha]],
    // The pin scope id is a capability that the host holds (docs/sdk.md): staging from it is how
    // a scope hands its blobs to a workspace.
    holdsDigest: "a pin scope id is a capability of the host (docs/sdk.md)",
    refusal: BLOB_REFUSAL,
    success: noError,
  },
  {
    name: "app_stat_path_or_dir",
    args: "p_workspace_id text, p_exact text, p_lower text, p_upper text",
    kind: "scoped",
    call: (ws, r) => [ws, r.path, null, null],
    success: (rows, a) => mentions(a.path)(rows),
  },
  { name: "app_static_glob_prefix", args: "p_pat text", kind: "global" },
  {
    name: "app_unpin_blobs",
    args: "p_scope_id text, p_shas text[]",
    // Scoped: it recounts blob references in the tenant tables (app_reconcile_blob_refs).
    kind: "scoped",
    scopeCapability: true,
    call: (_ws, r) => [r.scope, [r.sha]],
    refusal: /scope|pin|42501/i,
    success: noError,
  },
  {
    name: "app_unpin_scope",
    args: "p_scope_id text, p_batch integer, p_before text",
    kind: "scoped",
    scopeCapability: true,
    call: (_ws, r) => [r.scope, 100, null],
    refusal: /scope|pin|42501/i,
    success: noError,
  },
  {
    name: "app_upsert_gateway_session",
    args: "p_workspace_id text, p_session_id text, p_max_expires_at timestamp with time zone",
    kind: "scoped",
    call: (ws, r) => [ws, r.sessionId, new Date(Date.now() + 3_600_000).toISOString()],
    success: noError,
  },
];

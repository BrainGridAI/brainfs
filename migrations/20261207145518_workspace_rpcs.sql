-- BrainFS workspace-scoped RPC layer (always applied, default OFF mode).
--
-- Every tenant store method in PostgresStore and JsDbAdapterStore calls one public
-- SECURITY INVOKER `app_*` function. Each function enters the workspace through
-- `app_enter_workspace(p_workspace_id)`, which sets `app.workspace_id` with
-- `set_config(..., true)` (SET LOCAL semantics) and, only when the opt-in
-- `20261207145519_workspace_rls` migration has enabled row-level security, also runs
-- `SET LOCAL ROLE brainfs_app`. Each function restores the caller's previous role and
-- `app.workspace_id` before it returns, so a pooled connection keeps no tenant state.
--
-- Access to the global `fs_blobs` table goes through private `_brainfs_definer_*`
-- helpers. In this default mode they stay SECURITY INVOKER, so no function grants a
-- caller more than its own table privileges. The RLS migration promotes them to
-- SECURITY DEFINER owned by `brainfs_admin` and restricts EXECUTE to
-- `brainfs_app` and `brainfs_admin`.

-- ---------------------------------------------------------------------------
-- Composite (workspace_id, commit_id) foreign keys: a row can only point at a
-- commit of its own workspace.
--
-- These ALTERs lock fs_commits, fs_files and fs_commit_changes. A lock request that
-- waits also blocks every later query on the table, so the wait is bounded: when a live
-- transaction holds a table for 5 s, the whole migrate fails (nothing is applied) and
-- names the retry. Later migrates skip this step through its ledger row.
-- ---------------------------------------------------------------------------
DO $bfs_fk$
DECLARE
  v_prev_lock_timeout text := pg_catalog.current_setting('lock_timeout');
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
  BEGIN
  IF EXISTS (
    SELECT 1 FROM fs_files f JOIN fs_commits c ON c.commit_id = f.commit_id
    WHERE c.workspace_id <> f.workspace_id
  ) OR EXISTS (
    SELECT 1 FROM fs_commit_changes cc JOIN fs_commits c ON c.commit_id = cc.commit_id
    WHERE c.workspace_id <> cc.workspace_id
  ) THEN
    RAISE EXCEPTION 'brainfs: rows reference a commit of another workspace; fix them before migrating'
      USING ERRCODE = '23503';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'fs_commits'::regclass AND conname = 'fs_commits_workspace_commit_key'
  ) THEN
    ALTER TABLE fs_commits
      ADD CONSTRAINT fs_commits_workspace_commit_key UNIQUE (workspace_id, commit_id);
  END IF;

  ALTER TABLE fs_files DROP CONSTRAINT IF EXISTS fs_files_commit_id_fkey;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'fs_files'::regclass AND conname = 'fs_files_workspace_commit_fkey'
  ) THEN
    ALTER TABLE fs_files
      ADD CONSTRAINT fs_files_workspace_commit_fkey
      FOREIGN KEY (workspace_id, commit_id) REFERENCES fs_commits (workspace_id, commit_id);
  END IF;

  ALTER TABLE fs_commit_changes DROP CONSTRAINT IF EXISTS fs_commit_changes_commit_id_fkey;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'fs_commit_changes'::regclass AND conname = 'fs_commit_changes_workspace_commit_fkey'
  ) THEN
    ALTER TABLE fs_commit_changes
      ADD CONSTRAINT fs_commit_changes_workspace_commit_fkey
      FOREIGN KEY (workspace_id, commit_id) REFERENCES fs_commits (workspace_id, commit_id)
      ON DELETE CASCADE;
  END IF;
  EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION USING
      ERRCODE = '55P03',
      MESSAGE = 'brainfs: migrate could not lock fs_commits, fs_files and fs_commit_changes '
        'within 5 s because a live transaction holds them. Nothing was changed. '
        'Run brainfs migrate again when no long transaction is open.';
  END;
  PERFORM pg_catalog.set_config('lock_timeout', v_prev_lock_timeout, true);
END
$bfs_fk$;

-- The unique (workspace_id, commit_id) constraint index covers the old non-unique index.
DROP INDEX IF EXISTS idx_fs_commits_workspace_commit;

-- The legacy 8-argument overload is dead code and makes 8-argument calls ambiguous.
DROP FUNCTION IF EXISTS app_commit_fs_turn(text, text, text, integer, boolean, text, bigint, jsonb);

-- ---------------------------------------------------------------------------
-- Inline-SQL gate. With RLS off the stores skip the app_* RPCs and run inline SQL, and
-- every inline statement carries the predicate `_brainfs_inline_mode()`. This version is
-- a one-line SQL function with no SET clause and no SECURITY DEFINER, so the planner
-- inlines it to the constant true: the hot path pays no call. Postgres records an inlined
-- function as a plan dependency, so when the RLS migration replaces it with a version
-- that raises (SQLSTATE 55000, message prefix `brainfs_inline_sql_off:`), every cached
-- inline plan is invalidated and a store that cached "RLS off" fails closed on its next
-- inline statement, a superuser login included. The store then reads the mode again and
-- retries on the RPC path.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION _brainfs_inline_mode()
RETURNS boolean
LANGUAGE sql
STABLE
AS $$ SELECT true $$;

-- RLS-mode marker for the commit RPCs. `SELECT false` inlines to a constant, so the commit
-- learns "RLS off" with no catalog query; the RLS migration replaces it with `SELECT true`
-- (which also invalidates every cached plan that used it). With RLS off the commit does its
-- blob staging, authorization and reference counting inline, as origin/dev did, with the
-- BFS-9 isolation checks; with RLS on it enters the workspace and calls the
-- _brainfs_definer_* helpers.
CREATE OR REPLACE FUNCTION _brainfs_rls_on()
RETURNS boolean
LANGUAGE sql
STABLE
AS $$ SELECT false $$;

-- ---------------------------------------------------------------------------
-- RLS consistency guard. The schema name is bound when the function is created, so
-- the function still works after the RLS migration pins its search_path.
-- Returns true when RLS is enabled; raises 42501 when the ledger and the tables
-- disagree (for example after `ALTER TABLE fs_files DISABLE ROW LEVEL SECURITY`).
-- ---------------------------------------------------------------------------
DO $bfs_guard$
DECLARE
  v_schema text := current_schema();
BEGIN
  EXECUTE format($fn$
CREATE OR REPLACE FUNCTION _brainfs_assert_rls_consistent()
RETURNS boolean
LANGUAGE plpgsql
STABLE
AS $body$
DECLARE
  v_expected boolean;
  v_any boolean;
  v_all boolean;
BEGIN
  SELECT bool_or(c.relrowsecurity), bool_and(c.relrowsecurity)
  INTO v_any, v_all
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = %1$L
    AND c.relkind IN ('r', 'p')
    AND c.relname IN (
      'fs_workspaces', 'fs_workspace_blobs', 'fs_files', 'fs_commits',
      'fs_commit_changes', 'fs_path_claims', 'fs_gateway_sessions', 'fs_chunks'
    );

  -- Default mode: a runtime login without ledger access, or a schema applied without the
  -- ledger, sees the table flags only.
  v_expected := COALESCE(v_any, false);
  IF pg_catalog.to_regclass(%2$L) IS NOT NULL THEN
    IF pg_catalog.has_table_privilege(%2$L, 'SELECT') THEN
      SELECT EXISTS (
        SELECT 1 FROM %1$I.fs_schema_migrations WHERE version = '20261207145519_workspace_rls'
      ) INTO v_expected;
    END IF;
  END IF;

  IF COALESCE(v_any, false) <> v_expected OR COALESCE(v_all, false) <> v_expected THEN
    RAISE EXCEPTION 'brainfs RLS state inconsistent across schema tables; re-run brainfs migrate --with-rls'
      USING ERRCODE = '42501';
  END IF;
  RETURN v_expected;
END;
$body$;
$fn$, v_schema, quote_ident(v_schema) || '.fs_schema_migrations');
END
$bfs_guard$;

-- ---------------------------------------------------------------------------
-- Workspace entry and exit.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_enter_workspace(p_workspace_id text)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_workspace_id IS NULL OR btrim(p_workspace_id) = '' THEN
    RAISE EXCEPTION 'brainfs: workspace id must not be blank' USING ERRCODE = '22023';
  END IF;
  IF _brainfs_assert_rls_consistent() THEN
    IF NOT pg_catalog.pg_has_role(session_user, 'brainfs_app', 'SET') THEN
      RAISE EXCEPTION 'brainfs: role % cannot assume brainfs_app; run: GRANT brainfs_app TO % WITH INHERIT FALSE, SET TRUE;',
        session_user, quote_ident(session_user)
        USING ERRCODE = '42501';
    END IF;
    PERFORM pg_catalog.set_config('role', 'brainfs_app', true);
  END IF;
  PERFORM pg_catalog.set_config('app.workspace_id', p_workspace_id, true);
END;
$$;

CREATE OR REPLACE FUNCTION _brainfs_leave_workspace(p_prev_role text, p_prev_workspace_id text)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM pg_catalog.set_config('app.workspace_id', COALESCE(p_prev_workspace_id, ''), true);
  IF pg_catalog.current_setting('role') IS DISTINCT FROM p_prev_role THEN
    PERFORM pg_catalog.set_config('role', p_prev_role, true);
  END IF;
END;
$$;

-- Switches to brainfs_admin for global blob maintenance when RLS is enabled.
CREATE OR REPLACE FUNCTION _brainfs_enter_admin(p_rls boolean)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_rls THEN
    IF NOT pg_catalog.pg_has_role(session_user, 'brainfs_admin', 'SET') THEN
      RAISE EXCEPTION 'brainfs: gcBlobs requires brainfs_admin; run: GRANT brainfs_admin TO % WITH INHERIT FALSE, SET TRUE;',
        quote_ident(session_user)
        USING ERRCODE = '42501';
    END IF;
    PERFORM pg_catalog.set_config('role', 'brainfs_admin', true);
  END IF;
END;
$$;

-- Definer helpers accept a workspace only when it matches the active workspace context.
CREATE OR REPLACE FUNCTION _brainfs_require_workspace(p_workspace_id text)
RETURNS void
LANGUAGE plpgsql
STABLE
AS $$
BEGIN
  IF p_workspace_id IS NULL
     OR btrim(p_workspace_id) = ''
     OR NULLIF(pg_catalog.current_setting('app.workspace_id', true), '') IS DISTINCT FROM p_workspace_id THEN
    RAISE EXCEPTION 'brainfs: workspace % is not the active workspace context', p_workspace_id
      USING ERRCODE = '42501';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- _brainfs_definer_* helpers: with RLS on, the only code paths that touch fs_blobs. With
-- RLS off the commit RPCs run the same blob steps inline (see _brainfs_rls_on).
-- ---------------------------------------------------------------------------

-- Stages verified inline blobs and authorizes them for the workspace.
-- p_commit_mode = true keeps the commit-time semantics: an existing row is only
-- refreshed when GC locked it.
CREATE OR REPLACE FUNCTION _brainfs_definer_stage_inline_blobs(
  p_workspace_id text,
  p_shas text[],
  p_contents bytea[],
  p_commit_mode boolean
) RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM _brainfs_require_workspace(p_workspace_id);
  IF COALESCE(array_length(p_shas, 1), 0) = 0 THEN
    RETURN;
  END IF;
  IF COALESCE(array_length(p_shas, 1), 0) <> COALESCE(array_length(p_contents, 1), 0) THEN
    RAISE EXCEPTION 'brainfs: blob digest and content arrays differ in length' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(p_shas, p_contents) AS t(sha, c)
    WHERE t.sha IS NULL OR t.c IS NULL OR t.sha <> encode(sha256(t.c), 'hex')
  ) THEN
    RAISE EXCEPTION 'brainfs: inline blob content does not match its sha256 digest' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(p_contents) AS c WHERE octet_length(c) > 262144) THEN
    RAISE EXCEPTION 'brainfs: inline blob exceeds the 256 KiB inline tier' USING ERRCODE = '22023';
  END IF;

  IF p_commit_mode THEN
    INSERT INTO fs_blobs (sha256, byte_size, content, storage_key, ref_count, pending_until, gc_locked_until)
    SELECT u.sha, octet_length(u.c)::bigint, u.c, NULL, 0, now() + interval '15 minutes', NULL
    FROM (
      SELECT DISTINCT ON (t.sha) t.sha, t.c
      FROM unnest(p_shas, p_contents) AS t(sha, c)
      ORDER BY t.sha
    ) u
    ORDER BY u.sha
    ON CONFLICT (sha256) DO UPDATE
    SET content = EXCLUDED.content,
        gc_locked_until = NULL,
        pending_until = GREATEST(
          COALESCE(fs_blobs.pending_until, '-infinity'::timestamptz),
          now() + interval '15 minutes'
        )
    WHERE fs_blobs.gc_locked_until IS NOT NULL
      AND fs_blobs.storage_key IS NULL;
  ELSE
    INSERT INTO fs_blobs (sha256, byte_size, content, storage_key, ref_count, pending_until, gc_locked_until)
    SELECT u.sha, octet_length(u.c)::bigint, u.c, NULL, 0, now() + interval '15 minutes', NULL
    FROM (
      SELECT DISTINCT ON (t.sha) t.sha, t.c
      FROM unnest(p_shas, p_contents) AS t(sha, c)
      ORDER BY t.sha
    ) u
    ORDER BY u.sha
    ON CONFLICT (sha256) DO UPDATE
    SET content = EXCLUDED.content,
        gc_locked_until = NULL,
        pending_until = GREATEST(
          COALESCE(fs_blobs.pending_until, '-infinity'::timestamptz),
          now() + interval '15 minutes'
        );
  END IF;

  IF p_commit_mode THEN
    -- The commit links these digests in this transaction and then clears every staging
    -- lease it wrote, so a new row starts with no lease, and an existing row keeps its own
    -- lease for the commit to clear.
    INSERT INTO fs_workspace_blobs (workspace_id, sha256, staged_at, pending_until)
    SELECT p_workspace_id, s.sha, now(), NULL
    FROM (SELECT DISTINCT unnest(p_shas) AS sha) s
    ORDER BY s.sha
    ON CONFLICT (workspace_id, sha256) DO NOTHING;
  ELSE
    INSERT INTO fs_workspace_blobs (workspace_id, sha256, staged_at, pending_until)
    SELECT p_workspace_id, s.sha, now(), now() + interval '15 minutes'
    FROM (SELECT DISTINCT unnest(p_shas) AS sha) s
    ORDER BY s.sha
    ON CONFLICT (workspace_id, sha256) DO UPDATE
    SET staged_at = now(),
        pending_until = now() + interval '15 minutes';
  END IF;
END;
$$;

-- Reserves an object-tier blob row. Returns only the storage key to write, whether GC
-- locked the row, and this workspace's reference count: never bytes or global counts.
CREATE OR REPLACE FUNCTION _brainfs_definer_reserve_object_blob(
  p_workspace_id text,
  p_sha256 text,
  p_byte_size bigint,
  p_storage_key text
) RETURNS TABLE (target_storage_key text, is_gc_locked boolean, ws_refs bigint)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
BEGIN
  PERFORM _brainfs_require_workspace(p_workspace_id);
  IF p_byte_size IS NULL OR p_byte_size <= 262144 THEN
    RAISE EXCEPTION 'brainfs: object-tier blobs must exceed the 256 KiB inline tier' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  WITH ins_b AS (
    INSERT INTO fs_blobs (sha256, byte_size, content, storage_key, ref_count, pending_until, gc_locked_until)
    VALUES (p_sha256, p_byte_size, NULL, p_storage_key, 0, now() + interval '15 minutes', NULL)
    ON CONFLICT (sha256) DO UPDATE
    SET pending_until = GREATEST(
          COALESCE(fs_blobs.pending_until, '-infinity'::timestamptz),
          now() + interval '15 minutes'
        )
    RETURNING fs_blobs.storage_key AS k, (fs_blobs.gc_locked_until IS NOT NULL) AS locked
  )
  SELECT b.k,
         b.locked,
         (
           (SELECT count(*) FROM fs_files f WHERE f.workspace_id = p_workspace_id AND f.sha256 = p_sha256)
           + (
             SELECT count(*) FROM (
               SELECT cc.commit_id, cc.path FROM fs_commit_changes cc
               WHERE cc.workspace_id = p_workspace_id AND cc.sha256 IS NOT NULL AND cc.sha256 = p_sha256
               UNION
               SELECT cc.commit_id, cc.path FROM fs_commit_changes cc
               WHERE cc.workspace_id = p_workspace_id AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = p_sha256
             ) u
           )
         )::bigint
  FROM ins_b b;
END;
$$;

-- Points a GC-locked object-tier blob at a freshly written storage key. A row that GC has not
-- locked keeps its key: any caller can name any digest here.
CREATE OR REPLACE FUNCTION _brainfs_definer_rotate_object_blob(
  p_workspace_id text,
  p_sha256 text,
  p_byte_size bigint,
  p_storage_key text
) RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM _brainfs_require_workspace(p_workspace_id);
  INSERT INTO fs_blobs (sha256, byte_size, content, storage_key, ref_count, pending_until, gc_locked_until)
  VALUES (p_sha256, p_byte_size, NULL, p_storage_key, 0, now() + interval '15 minutes', NULL)
  ON CONFLICT (sha256) DO UPDATE
  SET storage_key = EXCLUDED.storage_key,
      gc_locked_until = NULL,
      pending_until = now() + interval '15 minutes'
  WHERE fs_blobs.gc_locked_until IS NOT NULL;
END;
$$;

-- Blob metadata for a digest this workspace references or has staged.
CREATE OR REPLACE FUNCTION _brainfs_definer_inspect_blob(p_workspace_id text, p_sha256 text)
RETURNS TABLE (sha256 text, byte_size bigint, inline_bytes integer, storage_key text, ws_refs bigint)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
BEGIN
  PERFORM _brainfs_require_workspace(p_workspace_id);
  RETURN QUERY
  SELECT b.sha256,
         b.byte_size,
         COALESCE(octet_length(b.content), 0)::integer,
         b.storage_key,
         (
           (SELECT count(*) FROM fs_files f WHERE f.workspace_id = p_workspace_id AND f.sha256 = p_sha256)
           + (
             SELECT count(*) FROM (
               SELECT cc.commit_id, cc.path FROM fs_commit_changes cc
               WHERE cc.workspace_id = p_workspace_id AND cc.sha256 IS NOT NULL AND cc.sha256 = p_sha256
               UNION
               SELECT cc.commit_id, cc.path FROM fs_commit_changes cc
               WHERE cc.workspace_id = p_workspace_id AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = p_sha256
             ) u
           )
         )::bigint
  FROM fs_blobs b
  WHERE b.sha256 = p_sha256
    AND b.gc_locked_until IS NULL
    AND (
      EXISTS (SELECT 1 FROM fs_workspace_blobs wb WHERE wb.workspace_id = p_workspace_id AND wb.sha256 = p_sha256)
      OR EXISTS (SELECT 1 FROM fs_files f WHERE f.workspace_id = p_workspace_id AND f.sha256 = p_sha256)
      OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = p_workspace_id AND cc.sha256 IS NOT NULL AND cc.sha256 = p_sha256)
      OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = p_workspace_id AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = p_sha256)
    );
END;
$$;

-- Blob bytes (whole, or the 1-based slice p_start/p_len) for a digest this workspace
-- references through a live file or its change history.
CREATE OR REPLACE FUNCTION _brainfs_definer_read_blob_slice(
  p_workspace_id text,
  p_sha256 text,
  p_start integer,
  p_len integer
) RETURNS TABLE (byte_size bigint, content bytea, storage_key text)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
BEGIN
  PERFORM _brainfs_require_workspace(p_workspace_id);
  RETURN QUERY
  SELECT b.byte_size,
         CASE
           WHEN b.content IS NULL THEN NULL
           WHEN p_start IS NULL THEN b.content
           ELSE substring(b.content FROM p_start FOR p_len)
         END,
         b.storage_key
  FROM fs_blobs b
  WHERE b.sha256 = p_sha256
    AND b.gc_locked_until IS NULL
    AND (
      EXISTS (SELECT 1 FROM fs_files f WHERE f.workspace_id = p_workspace_id AND f.sha256 = p_sha256)
      OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = p_workspace_id AND cc.sha256 IS NOT NULL AND cc.sha256 = p_sha256)
      OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = p_workspace_id AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = p_sha256)
    );
END;
$$;

-- Live files of a workspace joined with their blob payloads.
-- Point lookups take a text[] of paths. Postgres cannot size that array in a generic plan,
-- so without this setting plpgsql plans the query again on every call (about 60 us).
CREATE OR REPLACE FUNCTION _brainfs_definer_read_files(p_workspace_id text, p_paths text[])
RETURNS TABLE (
  workspace_id text,
  path text,
  sha256 text,
  byte_size bigint,
  mode integer,
  symlink_target text,
  commit_id bigint,
  updated_at timestamptz,
  content bytea,
  storage_key text,
  has_blob boolean
)
LANGUAGE plpgsql
SET plan_cache_mode = force_generic_plan
AS $$
#variable_conflict use_column
BEGIN
  PERFORM _brainfs_require_workspace(p_workspace_id);
  RETURN QUERY
  SELECT f.workspace_id, f.path, f.sha256, f.byte_size, f.mode,
         f.symlink_target, f.commit_id, f.updated_at,
         b.content, b.storage_key, (b.sha256 IS NOT NULL)
  FROM fs_files f
  LEFT JOIN fs_blobs b
    ON b.sha256 = f.sha256
   AND b.gc_locked_until IS NULL
  WHERE f.workspace_id = p_workspace_id
    AND f.path = ANY(p_paths);
END;
$$;

-- Locks touched blobs in sha256 order and returns {sha: {byte_size, auth}} for the
-- digests this workspace may reference: staged in it, or referenced by its files or
-- history. Digests of other workspaces are left out.
-- One EXISTS over a UNION ALL, not an OR of EXISTS: the planner cannot hash a UNION ALL
-- subquery, so every plan probes the indexes once per locked digest. The generic plan of
-- the OR form hashed every fs_workspace_blobs row of the workspace on each commit.
CREATE OR REPLACE FUNCTION _brainfs_definer_lock_authorized_blobs(p_workspace_id text, p_shas text[])
RETURNS jsonb
LANGUAGE plpgsql
SET plan_cache_mode = force_generic_plan
AS $$
DECLARE
  v_out jsonb;
BEGIN
  PERFORM _brainfs_require_workspace(p_workspace_id);
  WITH locked_blobs AS (
    SELECT b.sha256, b.byte_size
    FROM fs_blobs b
    WHERE b.sha256 = ANY(COALESCE(p_shas, ARRAY[]::text[]))
      AND b.gc_locked_until IS NULL
    ORDER BY b.sha256
    FOR NO KEY UPDATE OF b
  )
  SELECT COALESCE(
    jsonb_object_agg(lb.sha256, jsonb_build_object('byte_size', lb.byte_size, 'auth', true)),
    '{}'::jsonb
  )
  INTO v_out
  FROM locked_blobs lb
  WHERE EXISTS (
    SELECT 1 FROM fs_workspace_blobs wb
    WHERE wb.workspace_id = p_workspace_id AND wb.sha256 = lb.sha256
    UNION ALL
    SELECT 1 FROM fs_files f
    WHERE f.workspace_id = p_workspace_id AND f.sha256 = lb.sha256
    UNION ALL
    SELECT 1 FROM fs_commit_changes cc
    WHERE cc.workspace_id = p_workspace_id AND cc.sha256 IS NOT NULL AND cc.sha256 = lb.sha256
    UNION ALL
    SELECT 1 FROM fs_commit_changes cc
    WHERE cc.workspace_id = p_workspace_id AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = lb.sha256
  );
  RETURN v_out;
END;
$$;

-- Recounts live references (files, changes and blob pins) across all workspaces for the
-- touched digests and clears
-- `pending_until` on digests a commit just wrote, so committed-then-deleted blobs are
-- collectable at once.
-- With a long history the plan cache kept custom plans and replanned on every call (about
-- 0.2 ms); the generic plan probes the same indexes.
CREATE OR REPLACE FUNCTION _brainfs_definer_recompute_blob_ref_counts(
  p_touched_shas text[],
  p_clear_pending_shas text[]
) RETURNS void
LANGUAGE plpgsql
SET plan_cache_mode = force_generic_plan
AS $$
DECLARE
  v_shas text[];
BEGIN
  IF NULLIF(pg_catalog.current_setting('app.workspace_id', true), '') IS NULL THEN
    RAISE EXCEPTION 'brainfs: blob reference counts change only inside a workspace context'
      USING ERRCODE = '42501';
  END IF;
  SELECT ARRAY(
    SELECT DISTINCT s FROM unnest(COALESCE(p_touched_shas, ARRAY[]::text[])) AS s
    WHERE s IS NOT NULL ORDER BY s
  ) INTO v_shas;
  IF array_length(v_shas, 1) IS NULL THEN
    RETURN;
  END IF;

  PERFORM 1
  FROM fs_blobs
  WHERE sha256 = ANY(v_shas)
  ORDER BY sha256
  FOR NO KEY UPDATE;

  -- MATERIALIZED: each count runs once per digest, not once in the filter and again in SET.
  WITH computed AS MATERIALIZED (
    SELECT
      s AS sha256,
      (
        (SELECT count(*) FROM fs_files f WHERE f.sha256 = s)
        -- Each change row counts once: (commit_id, path) is the primary key, so one scan
        -- with OR (a BitmapOr of the two partial indexes) equals the UNION of both sides.
        + (
          SELECT count(*) FROM fs_commit_changes cc
          WHERE cc.sha256 = s OR cc.previous_sha256 = s
        )
        + (SELECT count(*) FROM fs_blob_pins p WHERE p.sha256 = s)
      ) AS new_refs,
      -- Only a digest the active workspace authorized or references may lose its staging
      -- lease: another workspace's in-flight blob keeps its lease against GC.
      (
        s = ANY(COALESCE(p_clear_pending_shas, ARRAY[]::text[]))
        AND EXISTS (
          SELECT 1 FROM fs_workspace_blobs wb
          WHERE wb.workspace_id = pg_catalog.current_setting('app.workspace_id', true)
            AND wb.sha256 = s
          UNION ALL
          SELECT 1 FROM fs_files f
          WHERE f.workspace_id = pg_catalog.current_setting('app.workspace_id', true)
            AND f.sha256 = s
        )
      ) AS clear_pending
    FROM unnest(v_shas) AS s
  )
  UPDATE fs_blobs b
  SET ref_count = c.new_refs,
      pending_until = CASE WHEN c.clear_pending THEN NULL ELSE b.pending_until END
  FROM computed c
  WHERE b.sha256 = ANY(v_shas)
    AND b.sha256 = c.sha256
    AND (
      b.ref_count <> c.new_refs
      OR (c.clear_pending AND b.pending_until IS NOT NULL)
    );
END;
$$;

-- Hybrid search over live, non-symlink files of one workspace. Runs as the table owner
-- when RLS is enabled so the full-text `@@` operator keeps its GIN index; the explicit
-- workspace predicates below keep it to one workspace.
CREATE OR REPLACE FUNCTION _brainfs_definer_search(
  p_workspace_id text,
  p_mode text,
  p_query text,
  p_vec text,
  p_cap bigint,
  p_roots text[]
) RETURNS TABLE (src integer, path text, chunk_index integer, sha256 text, content text)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
BEGIN
  PERFORM _brainfs_require_workspace(p_workspace_id);
  IF to_regclass('fs_chunks') IS NULL THEN
    RAISE EXCEPTION 'brainfs: search is not migrated; run brainfs migrate --with-search'
      USING ERRCODE = '42P01';
  END IF;

  IF p_mode = 'fts' AND p_roots IS NULL THEN
    RETURN QUERY
    SELECT 1, c.path, c.chunk_index, c.sha256, c.content
    FROM fs_chunks c
    INNER JOIN fs_files f
      ON f.workspace_id = c.workspace_id
     AND f.path = c.path
     AND f.sha256 = c.sha256
     AND f.symlink_target IS NULL
    WHERE c.workspace_id = p_workspace_id
      AND c.tsv @@ websearch_to_tsquery('english', p_query)
    ORDER BY ts_rank_cd(c.tsv, websearch_to_tsquery('english', p_query)) DESC, c.path ASC, c.chunk_index ASC
    LIMIT p_cap;
  ELSIF p_mode = 'fts' THEN
    RETURN QUERY
    SELECT 1, c.path, c.chunk_index, c.sha256, c.content
    FROM unnest(p_roots) AS r(root)
    INNER JOIN fs_files f
      ON f.workspace_id = p_workspace_id
     AND f.symlink_target IS NULL
     AND (
       f.path = r.root
       OR (f.path ~>=~ (r.root || '/') AND f.path ~<~ (r.root || '0'))
     )
    INNER JOIN fs_chunks c
      ON c.workspace_id = f.workspace_id
     AND c.path = f.path
     AND c.sha256 = f.sha256
    WHERE c.tsv @@ websearch_to_tsquery('english', p_query)
    ORDER BY ts_rank_cd(c.tsv, websearch_to_tsquery('english', p_query)) DESC, c.path ASC, c.chunk_index ASC
    LIMIT p_cap;
  ELSIF p_mode = 'vec' AND p_roots IS NULL THEN
    RETURN QUERY
    SELECT 2, c.path, c.chunk_index, c.sha256, c.content
    FROM fs_chunks c
    INNER JOIN fs_files f
      ON f.workspace_id = c.workspace_id
     AND f.path = c.path
     AND f.sha256 = c.sha256
     AND f.symlink_target IS NULL
    WHERE c.workspace_id = p_workspace_id
      AND c.embedding IS NOT NULL
    ORDER BY c.embedding <=> p_vec::vector ASC, c.path ASC, c.chunk_index ASC
    LIMIT p_cap;
  ELSIF p_mode = 'vec' THEN
    RETURN QUERY
    SELECT 2, c.path, c.chunk_index, c.sha256, c.content
    FROM unnest(p_roots) AS r(root)
    INNER JOIN fs_files f
      ON f.workspace_id = p_workspace_id
     AND f.symlink_target IS NULL
     AND (
       f.path = r.root
       OR (f.path ~>=~ (r.root || '/') AND f.path ~<~ (r.root || '0'))
     )
    INNER JOIN fs_chunks c
      ON c.workspace_id = f.workspace_id
     AND c.path = f.path
     AND c.sha256 = f.sha256
    WHERE c.embedding IS NOT NULL
    ORDER BY (c.embedding <=> p_vec::vector) + 0 ASC, c.path ASC, c.chunk_index ASC
    LIMIT p_cap;
  ELSIF p_mode = 'hybrid' AND p_roots IS NULL THEN
    RETURN QUERY
    SELECT combined.src, combined.path, combined.chunk_index, combined.sha256, combined.content FROM (
      (
        SELECT 1::int4 AS src,
               row_number() OVER (ORDER BY ts_rank_cd(c.tsv, websearch_to_tsquery('english', p_query)) DESC, c.path ASC, c.chunk_index ASC) AS ord,
               c.path, c.chunk_index, c.sha256, c.content
        FROM fs_chunks c
        INNER JOIN fs_files f
          ON f.workspace_id = c.workspace_id
         AND f.path = c.path
         AND f.sha256 = c.sha256
         AND f.symlink_target IS NULL
        WHERE c.workspace_id = p_workspace_id
          AND c.tsv @@ websearch_to_tsquery('english', p_query)
        ORDER BY ts_rank_cd(c.tsv, websearch_to_tsquery('english', p_query)) DESC, c.path ASC, c.chunk_index ASC
        LIMIT p_cap
      )
      UNION ALL
      (
        SELECT 2::int4 AS src,
               row_number() OVER (ORDER BY c.embedding <=> p_vec::vector ASC, c.path ASC, c.chunk_index ASC) AS ord,
               c.path, c.chunk_index, c.sha256, c.content
        FROM fs_chunks c
        INNER JOIN fs_files f
          ON f.workspace_id = c.workspace_id
         AND f.path = c.path
         AND f.sha256 = c.sha256
         AND f.symlink_target IS NULL
        WHERE c.workspace_id = p_workspace_id
          AND c.embedding IS NOT NULL
        ORDER BY c.embedding <=> p_vec::vector ASC, c.path ASC, c.chunk_index ASC
        LIMIT p_cap
      )
    ) combined
    ORDER BY combined.src ASC, combined.ord ASC;
  ELSIF p_mode = 'hybrid' THEN
    RETURN QUERY
    WITH scoped_files AS (
      SELECT f.path, f.sha256
      FROM unnest(p_roots) AS r(root)
      INNER JOIN fs_files f
        ON f.workspace_id = p_workspace_id
       AND f.symlink_target IS NULL
       AND (
         f.path = r.root
         OR (f.path ~>=~ (r.root || '/') AND f.path ~<~ (r.root || '0'))
       )
    )
    SELECT combined.src, combined.path, combined.chunk_index, combined.sha256, combined.content FROM (
      (
        SELECT 1::int4 AS src,
               row_number() OVER (ORDER BY ts_rank_cd(c.tsv, websearch_to_tsquery('english', p_query)) DESC, c.path ASC, c.chunk_index ASC) AS ord,
               c.path, c.chunk_index, c.sha256, c.content
        FROM scoped_files sf
        INNER JOIN fs_chunks c
          ON c.workspace_id = p_workspace_id
         AND c.path = sf.path
         AND c.sha256 = sf.sha256
        WHERE c.tsv @@ websearch_to_tsquery('english', p_query)
        ORDER BY ts_rank_cd(c.tsv, websearch_to_tsquery('english', p_query)) DESC, c.path ASC, c.chunk_index ASC
        LIMIT p_cap
      )
      UNION ALL
      (
        SELECT 2::int4 AS src,
               row_number() OVER (ORDER BY (c.embedding <=> p_vec::vector) + 0 ASC, c.path ASC, c.chunk_index ASC) AS ord,
               c.path, c.chunk_index, c.sha256, c.content
        FROM scoped_files sf
        INNER JOIN fs_chunks c
          ON c.workspace_id = p_workspace_id
         AND c.path = sf.path
         AND c.sha256 = sf.sha256
        WHERE c.embedding IS NOT NULL
        ORDER BY (c.embedding <=> p_vec::vector) + 0 ASC, c.path ASC, c.chunk_index ASC
        LIMIT p_cap
      )
    ) combined
    ORDER BY combined.src ASC, combined.ord ASC;
  ELSE
    RAISE EXCEPTION 'brainfs: unknown search mode %', p_mode USING ERRCODE = '22023';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Public app_* entry points (SECURITY INVOKER). Each enters the workspace, runs one
-- query, and restores the caller's role and workspace context.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION app_ensure_workspace(p_workspace_id text, p_max_bytes bigint)
RETURNS TABLE (
  workspace_id text,
  max_bytes bigint,
  used_bytes bigint,
  head_commit_id bigint,
  pruned_through_commit_id bigint,
  updated_at timestamptz
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  INSERT INTO fs_workspaces AS w (workspace_id, max_bytes)
  VALUES (p_workspace_id, p_max_bytes)
  ON CONFLICT (workspace_id) DO UPDATE SET max_bytes = w.max_bytes
  RETURNING w.workspace_id, w.max_bytes, w.used_bytes, w.head_commit_id, w.pruned_through_commit_id, w.updated_at;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

CREATE OR REPLACE FUNCTION app_get_workspace(p_workspace_id text)
RETURNS TABLE (
  workspace_id text,
  max_bytes bigint,
  used_bytes bigint,
  head_commit_id bigint,
  pruned_through_commit_id bigint,
  updated_at timestamptz
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  SELECT w.workspace_id, w.max_bytes, w.used_bytes, w.head_commit_id, w.pruned_through_commit_id, w.updated_at
  FROM fs_workspaces w
  WHERE w.workspace_id = p_workspace_id;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

-- Stages one inline blob (<= 256 KiB). Returns this workspace's reference count.
CREATE OR REPLACE FUNCTION app_stage_inline_blob(p_workspace_id text, p_sha256 text, p_content bytea)
RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  v_refs bigint;
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  INSERT INTO fs_workspaces (workspace_id)
  SELECT p_workspace_id
  WHERE NOT EXISTS (SELECT 1 FROM fs_workspaces WHERE workspace_id = p_workspace_id)
  ON CONFLICT (workspace_id) DO NOTHING;
  PERFORM _brainfs_definer_stage_inline_blobs(p_workspace_id, ARRAY[p_sha256], ARRAY[p_content], false);
  SELECT (
    (SELECT count(*) FROM fs_files f WHERE f.workspace_id = p_workspace_id AND f.sha256 = p_sha256)
    + (
      SELECT count(*) FROM (
        SELECT cc.commit_id, cc.path FROM fs_commit_changes cc
        WHERE cc.workspace_id = p_workspace_id AND cc.sha256 IS NOT NULL AND cc.sha256 = p_sha256
        UNION
        SELECT cc.commit_id, cc.path FROM fs_commit_changes cc
        WHERE cc.workspace_id = p_workspace_id AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = p_sha256
      ) u
    )
  ) INTO v_refs;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
  RETURN v_refs;
END;
$$;

CREATE OR REPLACE FUNCTION app_stage_inline_blobs_batch(p_workspace_id text, p_shas text[], p_contents bytea[])
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  INSERT INTO fs_workspaces (workspace_id)
  SELECT p_workspace_id
  WHERE NOT EXISTS (SELECT 1 FROM fs_workspaces WHERE workspace_id = p_workspace_id)
  ON CONFLICT (workspace_id) DO NOTHING;
  PERFORM _brainfs_definer_stage_inline_blobs(p_workspace_id, p_shas, p_contents, false);
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

CREATE OR REPLACE FUNCTION app_stage_object_blob_prep(
  p_workspace_id text,
  p_sha256 text,
  p_byte_size bigint,
  p_storage_key text
) RETURNS TABLE (target_storage_key text, is_gc_locked boolean, ws_refs bigint)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  SELECT r.target_storage_key, r.is_gc_locked, r.ws_refs
  FROM _brainfs_definer_reserve_object_blob(p_workspace_id, p_sha256, p_byte_size, p_storage_key) r;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

CREATE OR REPLACE FUNCTION app_rotate_gc_locked_blob(
  p_workspace_id text,
  p_sha256 text,
  p_byte_size bigint,
  p_storage_key text
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  PERFORM _brainfs_definer_rotate_object_blob(p_workspace_id, p_sha256, p_byte_size, p_storage_key);
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

CREATE OR REPLACE FUNCTION app_authorize_workspace_blob(p_workspace_id text, p_sha256 text)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  INSERT INTO fs_workspaces (workspace_id)
  SELECT p_workspace_id
  WHERE NOT EXISTS (SELECT 1 FROM fs_workspaces WHERE workspace_id = p_workspace_id)
  ON CONFLICT (workspace_id) DO NOTHING;
  INSERT INTO fs_workspace_blobs (workspace_id, sha256, staged_at, pending_until)
  VALUES (p_workspace_id, p_sha256, now(), now() + interval '15 minutes')
  ON CONFLICT (workspace_id, sha256) DO UPDATE
  SET staged_at = now(),
      pending_until = now() + interval '15 minutes';
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

CREATE OR REPLACE FUNCTION app_inspect_blob(p_workspace_id text, p_sha256 text)
RETURNS TABLE (sha256 text, byte_size bigint, inline_bytes integer, storage_key text, ws_refs bigint)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  SELECT i.sha256, i.byte_size, i.inline_bytes, i.storage_key, i.ws_refs
  FROM _brainfs_definer_inspect_blob(p_workspace_id, p_sha256) i;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

CREATE OR REPLACE FUNCTION app_read_blob_slice(
  p_workspace_id text,
  p_sha256 text,
  p_start integer,
  p_len integer
) RETURNS TABLE (byte_size bigint, content bytea, storage_key text)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  SELECT s.byte_size, s.content, s.storage_key
  FROM _brainfs_definer_read_blob_slice(p_workspace_id, p_sha256, p_start, p_len) s;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

CREATE OR REPLACE FUNCTION app_list_paths_for_blob(p_workspace_id text, p_sha256 text)
RETURNS TABLE (path text)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  SELECT f.path FROM fs_files f WHERE f.workspace_id = p_workspace_id AND f.sha256 = p_sha256;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

-- Session check plus blob bytes for the Mount Gateway in one round trip. Returns no row
-- when the session does not exist; blob columns are NULL when the blob is not visible.
CREATE OR REPLACE FUNCTION app_read_gateway_blob_slice(
  p_workspace_id text,
  p_session_id text,
  p_sha256 text,
  p_start integer,
  p_len integer
) RETURNS TABLE (
  revoked_at timestamptz,
  max_expires_at timestamptz,
  byte_size bigint,
  content bytea,
  storage_key text
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  SELECT s.revoked_at, s.max_expires_at, b.byte_size, b.content, b.storage_key
  FROM fs_gateway_sessions s
  LEFT JOIN LATERAL _brainfs_definer_read_blob_slice(p_workspace_id, p_sha256, p_start, p_len) b ON true
  WHERE s.workspace_id = p_workspace_id
    AND s.session_id = p_session_id;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

-- Point lookups take a text[] of paths. Postgres cannot size that array in a generic plan,
-- so without this setting plpgsql plans the query again on every call (about 60 us).
CREATE OR REPLACE FUNCTION app_get_files_batch(p_workspace_id text, p_paths text[])
RETURNS TABLE (
  workspace_id text,
  path text,
  sha256 text,
  byte_size bigint,
  mode integer,
  symlink_target text,
  commit_id bigint,
  updated_at timestamptz
)
LANGUAGE plpgsql
SET plan_cache_mode = force_generic_plan
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  SELECT f.workspace_id, f.path, f.sha256, f.byte_size, f.mode, f.symlink_target, f.commit_id, f.updated_at
  FROM fs_files f
  WHERE f.workspace_id = p_workspace_id AND f.path = ANY(p_paths);
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

-- Point lookups take a text[] of paths. Postgres cannot size that array in a generic plan,
-- so without this setting plpgsql plans the query again on every call (about 60 us).
CREATE OR REPLACE FUNCTION app_get_file_hashes_batch(p_workspace_id text, p_paths text[])
RETURNS TABLE (path text, sha256 text)
LANGUAGE plpgsql
SET plan_cache_mode = force_generic_plan
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  SELECT f.path, f.sha256
  FROM fs_files f
  WHERE f.workspace_id = p_workspace_id AND f.path = ANY(p_paths);
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

-- Point lookups take a text[] of paths. Postgres cannot size that array in a generic plan,
-- so without this setting plpgsql plans the query again on every call (about 60 us).
CREATE OR REPLACE FUNCTION app_read_files_batch(p_workspace_id text, p_paths text[])
RETURNS TABLE (
  workspace_id text,
  path text,
  sha256 text,
  byte_size bigint,
  mode integer,
  symlink_target text,
  commit_id bigint,
  updated_at timestamptz,
  content bytea,
  storage_key text,
  has_blob boolean
)
LANGUAGE plpgsql
SET plan_cache_mode = force_generic_plan
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  SELECT r.workspace_id, r.path, r.sha256, r.byte_size, r.mode, r.symlink_target,
         r.commit_id, r.updated_at, r.content, r.storage_key, r.has_blob
  FROM _brainfs_definer_read_files(p_workspace_id, p_paths) r;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

-- kind 1 = exact file, kind 2 = first descendant (the path is a directory).
CREATE OR REPLACE FUNCTION app_stat_path_or_dir(
  p_workspace_id text,
  p_exact text,
  p_lower text,
  p_upper text
) RETURNS TABLE (
  kind integer,
  workspace_id text,
  path text,
  sha256 text,
  byte_size bigint,
  mode integer,
  symlink_target text,
  commit_id bigint,
  updated_at timestamptz
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  (
    SELECT 1::int4, f.workspace_id, f.path, f.sha256, f.byte_size, f.mode, f.symlink_target, f.commit_id, f.updated_at
    FROM fs_files f
    WHERE f.workspace_id = p_workspace_id AND f.path = p_exact
    LIMIT 1
  )
  UNION ALL
  (
    SELECT 2::int4, f.workspace_id, f.path, f.sha256, f.byte_size, f.mode, f.symlink_target, f.commit_id, f.updated_at
    FROM fs_files f
    WHERE f.workspace_id = p_workspace_id AND f.path ~>=~ p_lower AND f.path ~<~ p_upper
    ORDER BY f.path USING ~<~
    LIMIT 1
  );
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

-- Direct children of a directory through a B-tree skip scan. p_prefix = '' lists the
-- workspace root; otherwise p_prefix is 'dir/' and p_upper is 'dir0'.
CREATE OR REPLACE FUNCTION app_list_dir_entries(p_workspace_id text, p_prefix text, p_upper text)
RETURNS TABLE (
  workspace_id text,
  path text,
  sha256 text,
  byte_size bigint,
  mode integer,
  symlink_target text,
  commit_id bigint,
  updated_at timestamptz,
  child_name text,
  is_dir boolean
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  IF COALESCE(p_prefix, '') = '' THEN
    RETURN QUERY
    WITH RECURSIVE skip_scan AS (
      (
        SELECT
          f.workspace_id AS ws, f.path AS p, f.sha256 AS sha, f.byte_size AS sz, f.mode AS md,
          f.symlink_target AS st, f.commit_id AS cid, f.updated_at AS ua,
          f.path AS rest,
          CASE
            WHEN strpos(f.path, '/') > 0 THEN split_part(f.path, '/', 1) || '0'
            ELSE f.path || chr(1)
          END AS next_lower
        FROM fs_files f
        WHERE f.workspace_id = p_workspace_id
        ORDER BY f.path USING ~<~
        LIMIT 1
      )
      UNION ALL
      SELECT
        nxt.workspace_id, nxt.path, nxt.sha256, nxt.byte_size, nxt.mode,
        nxt.symlink_target, nxt.commit_id, nxt.updated_at,
        nxt.path,
        CASE
          WHEN strpos(nxt.path, '/') > 0 THEN split_part(nxt.path, '/', 1) || '0'
          ELSE nxt.path || chr(1)
        END
      FROM skip_scan cur
      CROSS JOIN LATERAL (
        SELECT f.workspace_id, f.path, f.sha256, f.byte_size, f.mode, f.symlink_target, f.commit_id, f.updated_at
        FROM fs_files f
        WHERE f.workspace_id = cur.ws
          AND f.path ~>=~ cur.next_lower
        ORDER BY f.path USING ~<~
        LIMIT 1
      ) nxt
    )
    SELECT ws, p, sha, sz, md, st, cid, ua,
           CASE WHEN strpos(rest, '/') > 0 THEN split_part(rest, '/', 1) ELSE rest END,
           (strpos(rest, '/') > 0)
    FROM skip_scan;
  ELSE
    RETURN QUERY
    WITH RECURSIVE skip_scan AS (
      (
        SELECT
          f.workspace_id AS ws, f.path AS p, f.sha256 AS sha, f.byte_size AS sz, f.mode AS md,
          f.symlink_target AS st, f.commit_id AS cid, f.updated_at AS ua,
          substring(f.path FROM char_length(p_prefix) + 1) AS rest,
          CASE
            WHEN strpos(substring(f.path FROM char_length(p_prefix) + 1), '/') > 0
              THEN p_prefix || split_part(substring(f.path FROM char_length(p_prefix) + 1), '/', 1) || '0'
            ELSE f.path || chr(1)
          END AS next_lower
        FROM fs_files f
        WHERE f.workspace_id = p_workspace_id
          AND f.path ~>=~ p_prefix
          AND f.path ~<~ p_upper
        ORDER BY f.path USING ~<~
        LIMIT 1
      )
      UNION ALL
      SELECT
        nxt.workspace_id, nxt.path, nxt.sha256, nxt.byte_size, nxt.mode,
        nxt.symlink_target, nxt.commit_id, nxt.updated_at,
        substring(nxt.path FROM char_length(p_prefix) + 1),
        CASE
          WHEN strpos(substring(nxt.path FROM char_length(p_prefix) + 1), '/') > 0
            THEN p_prefix || split_part(substring(nxt.path FROM char_length(p_prefix) + 1), '/', 1) || '0'
          ELSE nxt.path || chr(1)
        END
      FROM skip_scan cur
      CROSS JOIN LATERAL (
        SELECT f.workspace_id, f.path, f.sha256, f.byte_size, f.mode, f.symlink_target, f.commit_id, f.updated_at
        FROM fs_files f
        WHERE f.workspace_id = cur.ws
          AND f.path ~>=~ cur.next_lower
          AND f.path ~<~ p_upper
        ORDER BY f.path USING ~<~
        LIMIT 1
      ) nxt
    )
    SELECT ws, p, sha, sz, md, st, cid, ua,
           CASE WHEN strpos(rest, '/') > 0 THEN split_part(rest, '/', 1) ELSE rest END,
           (strpos(rest, '/') > 0)
    FROM skip_scan;
  END IF;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

-- Files of a workspace in bytewise path order. p_exact NULL lists every file;
-- otherwise the exact path plus its descendants in [p_lower, p_upper).
CREATE OR REPLACE FUNCTION app_list_files(
  p_workspace_id text,
  p_exact text,
  p_lower text,
  p_upper text
) RETURNS TABLE (
  path text,
  sha256 text,
  byte_size bigint,
  mode integer,
  symlink_target text,
  commit_id bigint,
  updated_at timestamptz
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  IF p_exact IS NULL THEN
    RETURN QUERY
    SELECT f.path, f.sha256, f.byte_size, f.mode, f.symlink_target, f.commit_id, f.updated_at
    FROM fs_files f
    WHERE f.workspace_id = p_workspace_id
    ORDER BY f.path USING ~<~;
  ELSE
    RETURN QUERY
    (SELECT f.path, f.sha256, f.byte_size, f.mode, f.symlink_target, f.commit_id, f.updated_at
     FROM fs_files f
     WHERE f.workspace_id = p_workspace_id AND f.path = p_exact)
    UNION ALL
    (SELECT f.path, f.sha256, f.byte_size, f.mode, f.symlink_target, f.commit_id, f.updated_at
     FROM fs_files f
     WHERE f.workspace_id = p_workspace_id AND f.path ~>=~ p_lower AND f.path ~<~ p_upper
     ORDER BY f.path USING ~<~);
  END IF;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

CREATE OR REPLACE FUNCTION app_max_checkpoint_seq(p_workspace_id text, p_session_id text, p_turn_id text)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  v_seq integer;
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  SELECT COALESCE(MAX(c.checkpoint_seq), 0) INTO v_seq
  FROM fs_commits c
  WHERE c.workspace_id = p_workspace_id AND c.session_id = p_session_id AND c.turn_id = p_turn_id;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
  RETURN v_seq;
END;
$$;

CREATE OR REPLACE FUNCTION app_release_claim(p_workspace_id text, p_claim_id uuid, p_session_id text)
RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  v_count bigint;
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  DELETE FROM fs_path_claims c
  WHERE c.workspace_id = p_workspace_id
    AND c.claim_id = p_claim_id
    AND (p_session_id IS NULL OR c.session_id = p_session_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION app_list_active_claims(p_workspace_id text)
RETURNS TABLE (
  claim_id uuid,
  workspace_id text,
  session_id text,
  pattern text,
  expires_at timestamptz,
  created_at timestamptz
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  SELECT c.claim_id, c.workspace_id, c.session_id, c.pattern, c.expires_at, c.created_at
  FROM fs_path_claims c
  WHERE c.workspace_id = p_workspace_id AND c.expires_at > now()
  ORDER BY c.created_at ASC;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

CREATE OR REPLACE FUNCTION app_list_commits(p_workspace_id text, p_limit bigint)
RETURNS TABLE (
  commit_id bigint,
  workspace_id text,
  parent_commit_id bigint,
  session_id text,
  turn_id text,
  checkpoint_seq integer,
  is_checkpoint boolean,
  superseded_by bigint,
  message text,
  created_at timestamptz
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  SELECT c.commit_id, c.workspace_id, c.parent_commit_id, c.session_id, c.turn_id,
         c.checkpoint_seq, c.is_checkpoint, c.superseded_by, c.message, c.created_at
  FROM fs_commits c
  WHERE c.workspace_id = p_workspace_id AND c.superseded_by IS NULL
  ORDER BY c.commit_id DESC
  LIMIT p_limit;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

-- One page of a path's history before p_before_commit (rename hops are followed by the
-- caller). p_limit NULL returns the whole page.
CREATE OR REPLACE FUNCTION app_file_history_page(
  p_workspace_id text,
  p_path text,
  p_before_commit bigint,
  p_limit bigint
) RETURNS TABLE (
  commit_id bigint,
  path text,
  previous_path text,
  op text,
  sha256 text,
  byte_size bigint,
  mode integer,
  message text,
  created_at timestamptz
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  SELECT cc.commit_id, cc.path, cc.previous_path, cc.op, cc.sha256,
         cc.byte_size, cc.mode, c.message, c.created_at
  FROM fs_commit_changes cc
  JOIN fs_commits c ON c.workspace_id = cc.workspace_id AND c.commit_id = cc.commit_id
  WHERE cc.workspace_id = p_workspace_id
    AND cc.path = p_path
    AND cc.commit_id < p_before_commit
    AND (
      c.superseded_by IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM fs_commit_changes cc2
        WHERE cc2.workspace_id = cc.workspace_id
          AND cc2.commit_id = c.superseded_by
          AND cc2.path = cc.path
      )
    )
  ORDER BY cc.commit_id DESC
  LIMIT p_limit;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

CREATE OR REPLACE FUNCTION app_commit_changes(p_workspace_id text, p_commit_id bigint)
RETURNS TABLE (
  commit_id bigint,
  workspace_id text,
  path text,
  previous_path text,
  op text,
  sha256 text,
  previous_sha256 text,
  mode integer,
  symlink_target text,
  byte_size bigint
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  SELECT cc.commit_id, cc.workspace_id, cc.path, cc.previous_path, cc.op, cc.sha256,
         cc.previous_sha256, cc.mode, cc.symlink_target, cc.byte_size
  FROM fs_commit_changes cc
  WHERE cc.workspace_id = p_workspace_id AND cc.commit_id = p_commit_id
  ORDER BY cc.path ASC;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

CREATE OR REPLACE FUNCTION app_commits_since(p_workspace_id text, p_since_commit_id bigint, p_limit bigint)
RETURNS TABLE (
  commit_id bigint,
  workspace_id text,
  session_id text,
  turn_id text,
  message text,
  created_at timestamptz,
  path text,
  previous_path text,
  op text,
  sha256 text,
  previous_sha256 text,
  mode integer,
  symlink_target text,
  byte_size bigint
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  WITH target_commits AS (
    SELECT c.commit_id AS cid, c.workspace_id AS ws, c.session_id AS sid, c.turn_id AS tid,
           c.message AS msg, c.created_at AS cat
    FROM fs_commits c
    WHERE c.workspace_id = p_workspace_id
      AND c.commit_id > p_since_commit_id
      AND EXISTS (
        SELECT 1 FROM fs_commit_changes ch
        WHERE ch.workspace_id = c.workspace_id
          AND ch.commit_id = c.commit_id
          AND NOT ch.is_coalesced
      )
    ORDER BY c.commit_id ASC
    LIMIT p_limit
  )
  SELECT tc.cid, tc.ws, tc.sid, tc.tid, tc.msg, tc.cat,
         ch.path,
         CASE WHEN ch.physical_op IS NOT NULL THEN NULL ELSE ch.previous_path END,
         COALESCE(ch.physical_op, ch.op),
         ch.sha256, ch.previous_sha256, ch.mode, ch.symlink_target, ch.byte_size
  FROM target_commits tc
  JOIN fs_commit_changes ch
    ON ch.workspace_id = tc.ws
   AND ch.commit_id = tc.cid
   AND NOT ch.is_coalesced
  ORDER BY tc.cid ASC, ch.path ASC;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

CREATE OR REPLACE FUNCTION app_upsert_gateway_session(
  p_workspace_id text,
  p_session_id text,
  p_max_expires_at timestamptz
) RETURNS TABLE (
  workspace_id text,
  session_id text,
  max_expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  INSERT INTO fs_workspaces (workspace_id)
  SELECT p_workspace_id
  WHERE NOT EXISTS (SELECT 1 FROM fs_workspaces WHERE workspace_id = p_workspace_id)
  ON CONFLICT (workspace_id) DO NOTHING;
  RETURN QUERY
  INSERT INTO fs_gateway_sessions AS s (workspace_id, session_id, max_expires_at)
  VALUES (p_workspace_id, p_session_id, p_max_expires_at)
  ON CONFLICT (workspace_id, session_id) DO UPDATE
  SET max_expires_at = CASE
        WHEN s.revoked_at IS NULL THEN EXCLUDED.max_expires_at
        ELSE s.max_expires_at
      END,
      revoked_at = s.revoked_at
  RETURNING s.workspace_id, s.session_id, s.max_expires_at, s.revoked_at, s.created_at;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

CREATE OR REPLACE FUNCTION app_get_gateway_session(p_workspace_id text, p_session_id text)
RETURNS TABLE (
  workspace_id text,
  session_id text,
  max_expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  SELECT s.workspace_id, s.session_id, s.max_expires_at, s.revoked_at, s.created_at
  FROM fs_gateway_sessions s
  WHERE s.workspace_id = p_workspace_id AND s.session_id = p_session_id;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

CREATE OR REPLACE FUNCTION app_revoke_gateway_session(p_workspace_id text, p_session_id text)
RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  v_count bigint;
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  UPDATE fs_gateway_sessions s
  SET revoked_at = COALESCE(s.revoked_at, now())
  WHERE s.workspace_id = p_workspace_id AND s.session_id = p_session_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION app_search_fts(p_workspace_id text, p_query text, p_cap bigint, p_roots text[])
RETURNS TABLE (path text, chunk_index integer, sha256 text, content text)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  SELECT s.path, s.chunk_index, s.sha256, s.content
  FROM _brainfs_definer_search(p_workspace_id, 'fts', p_query, NULL, p_cap, p_roots) s;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

CREATE OR REPLACE FUNCTION app_search_vec(p_workspace_id text, p_vec text, p_cap bigint, p_roots text[])
RETURNS TABLE (path text, chunk_index integer, sha256 text, content text)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  SELECT s.path, s.chunk_index, s.sha256, s.content
  FROM _brainfs_definer_search(p_workspace_id, 'vec', NULL, p_vec, p_cap, p_roots) s;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

CREATE OR REPLACE FUNCTION app_search_hybrid(
  p_workspace_id text,
  p_query text,
  p_vec text,
  p_cap bigint,
  p_roots text[]
) RETURNS TABLE (src integer, path text, chunk_index integer, sha256 text, content text)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  RETURN QUERY
  SELECT s.src, s.path, s.chunk_index, s.sha256, s.content
  FROM _brainfs_definer_search(p_workspace_id, 'hybrid', p_query, p_vec, p_cap, p_roots) s;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

-- Single-RPC chunk replacement for one live file version.
CREATE OR REPLACE FUNCTION app_index_file_chunks(
  p_workspace_id text,
  p_path text,
  p_sha256 text,
  p_chunk_indices integer[],
  p_contents text[],
  p_embeddings text[]
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  v_len integer := COALESCE(array_length(p_chunk_indices, 1), 0);
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  IF to_regclass('fs_chunks') IS NULL THEN
    PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
    RETURN;
  END IF;

  IF v_len <> COALESCE(array_length(p_contents, 1), 0)
     OR v_len <> COALESCE(array_length(p_embeddings, 1), 0) THEN
    RAISE EXCEPTION 'app_index_file_chunks array length mismatch' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_workspace_id, 1));

  EXECUTE 'DELETE FROM fs_chunks WHERE workspace_id = $1 AND path = $2'
    USING p_workspace_id, p_path;

  IF v_len > 0 AND EXISTS (
    SELECT 1 FROM fs_files f
    WHERE f.workspace_id = p_workspace_id
      AND f.path = p_path
      AND f.sha256 = p_sha256
  ) THEN
    EXECUTE $sql$
      INSERT INTO fs_chunks (workspace_id, path, chunk_index, sha256, content, embedding, updated_at)
      SELECT
        $1,
        $2,
        t.chunk_index,
        $3,
        t.content,
        CASE WHEN t.embedding IS NULL THEN NULL ELSE t.embedding::vector END,
        now()
      FROM unnest($4::integer[], $5::text[], $6::text[]) AS t(chunk_index, content, embedding)
    $sql$
    USING p_workspace_id, p_path, p_sha256, p_chunk_indices, p_contents, p_embeddings;
  END IF;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

-- Path claims: same logic as before, now entered through the workspace context.
CREATE OR REPLACE FUNCTION app_acquire_fs_claims(
  p_workspace_id text,
  p_session_id text,
  p_patterns jsonb,
  p_ttl_secs bigint
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  v_req_pat text;
  v_held record;
  v_expires_at timestamptz;
  v_created jsonb := '[]'::jsonb;
  v_row fs_path_claims%ROWTYPE;
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  PERFORM pg_advisory_xact_lock(hashtextextended(p_workspace_id, 0));

  INSERT INTO fs_workspaces (workspace_id)
  SELECT p_workspace_id
  WHERE NOT EXISTS (SELECT 1 FROM fs_workspaces WHERE workspace_id = p_workspace_id)
  ON CONFLICT (workspace_id) DO NOTHING;

  DELETE FROM fs_path_claims
  WHERE workspace_id = p_workspace_id AND expires_at <= now();

  FOR v_req_pat IN SELECT jsonb_array_elements_text(COALESCE(p_patterns, '[]'::jsonb))
  LOOP
    FOR v_held IN
      SELECT session_id, pattern
      FROM fs_path_claims
      WHERE workspace_id = p_workspace_id AND expires_at > now()
    LOOP
      IF v_held.session_id <> p_session_id AND app_patterns_overlap(v_req_pat, v_held.pattern) THEN
        PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
        RETURN jsonb_build_object(
          'ok', false,
          'path', v_req_pat,
          'sessionId', v_held.session_id,
          'pattern', v_held.pattern
        );
      END IF;
    END LOOP;
  END LOOP;

  v_expires_at := now() + make_interval(secs => GREATEST(p_ttl_secs, 1)::double precision);
  FOR v_req_pat IN SELECT jsonb_array_elements_text(COALESCE(p_patterns, '[]'::jsonb))
  LOOP
    INSERT INTO fs_path_claims (workspace_id, session_id, pattern, expires_at)
    VALUES (p_workspace_id, p_session_id, v_req_pat, v_expires_at)
    RETURNING * INTO v_row;

    v_created := v_created || jsonb_build_array(jsonb_build_object(
      'claimId', v_row.claim_id::text,
      'workspaceId', v_row.workspace_id,
      'sessionId', v_row.session_id,
      'pattern', v_row.pattern,
      'expiresAt', to_json(v_row.expires_at)#>>'{}',
      'createdAt', to_json(v_row.created_at)#>>'{}'
    ));
  END LOOP;

  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
  RETURN jsonb_build_object('ok', true, 'claims', v_created);
END;
$$;

-- ---------------------------------------------------------------------------
-- Garbage collection. Workspace pruning runs inside the workspace context (as
-- brainfs_app when RLS is enabled); the global zero-reference sweep, claims, and
-- deletes run as brainfs_admin when RLS is enabled and as the caller otherwise.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_gc_prune_and_collect(p_workspace_id text, p_retain_commits bigint)
RETURNS text[]
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  v_rls boolean;
  v_cutoff bigint;
  v_cands text[] := ARRAY[]::text[];
  v_more text[];
BEGIN
  v_rls := _brainfs_assert_rls_consistent();
  IF v_rls AND NOT pg_catalog.pg_has_role(session_user, 'brainfs_admin', 'SET') THEN
    RAISE EXCEPTION 'brainfs: gcBlobs requires brainfs_admin; run: GRANT brainfs_admin TO % WITH INHERIT FALSE, SET TRUE;',
      quote_ident(session_user)
      USING ERRCODE = '42501';
  END IF;

  PERFORM app_enter_workspace(p_workspace_id);
  PERFORM pg_advisory_xact_lock(hashtextextended(p_workspace_id, 0));

  SELECT c.commit_id INTO v_cutoff
  FROM fs_commits c
  WHERE c.workspace_id = p_workspace_id AND c.superseded_by IS NULL
  ORDER BY c.commit_id DESC
  OFFSET GREATEST(p_retain_commits, 0)
  LIMIT 1;

  IF v_cutoff IS NOT NULL THEN
    UPDATE fs_workspaces
    SET pruned_through_commit_id = GREATEST(pruned_through_commit_id, v_cutoff)
    WHERE workspace_id = p_workspace_id;

    WITH pruned AS (
      DELETE FROM fs_commit_changes cc
      WHERE cc.workspace_id = p_workspace_id
        AND cc.commit_id <= v_cutoff
        AND NOT EXISTS (
          SELECT 1 FROM fs_files f
          WHERE f.workspace_id = cc.workspace_id
            AND f.path = cc.path
            AND f.sha256 = cc.sha256
        )
      RETURNING cc.sha256, cc.previous_sha256
    )
    SELECT COALESCE(array_agg(x.s), ARRAY[]::text[]) INTO v_more
    FROM (
      SELECT sha256 AS s FROM pruned WHERE sha256 IS NOT NULL
      UNION
      SELECT previous_sha256 FROM pruned WHERE previous_sha256 IS NOT NULL
    ) x;
    v_cands := v_cands || v_more;
  END IF;

  WITH pruned_wb AS (
    DELETE FROM fs_workspace_blobs wb
    WHERE wb.workspace_id = p_workspace_id
      AND wb.staged_at <= now() - interval '15 minutes'
      AND NOT EXISTS (
        SELECT 1 FROM fs_files f WHERE f.workspace_id = p_workspace_id AND f.sha256 = wb.sha256
      )
      AND NOT EXISTS (
        SELECT 1 FROM fs_commit_changes cc
        WHERE cc.workspace_id = p_workspace_id AND (cc.sha256 = wb.sha256 OR cc.previous_sha256 = wb.sha256)
      )
    RETURNING wb.sha256
  )
  SELECT COALESCE(array_agg(sha256), ARRAY[]::text[]) INTO v_more FROM pruned_wb;
  v_cands := v_cands || v_more;

  PERFORM _brainfs_enter_admin(v_rls);

  SELECT COALESCE(array_agg(b.sha256), ARRAY[]::text[]) INTO v_more
  FROM fs_blobs b
  WHERE b.ref_count <= 0
    AND (b.pending_until IS NULL OR b.pending_until <= now());
  v_cands := v_cands || v_more;

  SELECT ARRAY(SELECT DISTINCT s FROM unnest(v_cands) AS s WHERE s IS NOT NULL ORDER BY s) INTO v_cands;

  IF array_length(v_cands, 1) IS NOT NULL THEN
    PERFORM _brainfs_definer_recompute_blob_ref_counts(v_cands, ARRAY[]::text[]);
  END IF;

  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
  RETURN v_cands;
END;
$$;

-- Leases one zero-reference candidate for deletion (60 s). With p_allow_external =
-- false, object-tier blobs are skipped and keep their unlocked row.
CREATE OR REPLACE FUNCTION app_gc_claim_blob(p_workspace_id text, p_sha256 text, p_allow_external boolean)
RETURNS TABLE (storage_key text)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  v_rls boolean;
BEGIN
  v_rls := _brainfs_assert_rls_consistent();
  PERFORM _brainfs_enter_admin(v_rls);
  PERFORM pg_catalog.set_config('app.workspace_id', p_workspace_id, true);
  RETURN QUERY
  UPDATE fs_blobs b
  SET gc_locked_until = now() + interval '60 seconds'
  WHERE b.sha256 = p_sha256
    AND (p_allow_external OR b.storage_key IS NULL)
    AND b.ref_count <= 0
    AND (b.pending_until IS NULL OR b.pending_until <= now())
    AND (b.gc_locked_until IS NULL OR b.gc_locked_until <= now())
    AND NOT EXISTS (
      SELECT 1 FROM fs_workspace_blobs wb
      WHERE wb.sha256 = b.sha256
        AND wb.pending_until IS NOT NULL
        AND wb.pending_until > now()
    )
    AND NOT EXISTS (SELECT 1 FROM fs_files f WHERE f.sha256 = b.sha256)
    AND NOT EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.sha256 IS NOT NULL AND cc.sha256 = b.sha256)
    AND NOT EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = b.sha256)
    AND NOT EXISTS (SELECT 1 FROM fs_blob_pins bp WHERE bp.sha256 = b.sha256)
  RETURNING b.storage_key;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
END;
$$;

-- Finishes one claimed candidate: deletes the row when the external object is gone
-- (or the blob is inline), else releases the lease so a later run retries.
CREATE OR REPLACE FUNCTION app_gc_finish_blob(
  p_workspace_id text,
  p_sha256 text,
  p_storage_key text,
  p_external_deleted boolean
) RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  v_rls boolean;
  v_deleted boolean := false;
BEGIN
  v_rls := _brainfs_assert_rls_consistent();
  PERFORM _brainfs_enter_admin(v_rls);
  PERFORM pg_catalog.set_config('app.workspace_id', p_workspace_id, true);
  IF p_external_deleted THEN
    DELETE FROM fs_blobs b
    WHERE b.sha256 = p_sha256
      AND b.gc_locked_until IS NOT NULL
      AND b.storage_key IS NOT DISTINCT FROM p_storage_key
      AND NOT EXISTS (SELECT 1 FROM fs_files f WHERE f.sha256 = b.sha256)
      AND NOT EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.sha256 IS NOT NULL AND cc.sha256 = b.sha256)
      AND NOT EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = b.sha256)
      AND NOT EXISTS (SELECT 1 FROM fs_blob_pins bp WHERE bp.sha256 = b.sha256);
    v_deleted := FOUND;
  ELSE
    UPDATE fs_blobs
    SET gc_locked_until = NULL
    WHERE sha256 = p_sha256 AND storage_key IS NOT DISTINCT FROM p_storage_key;
  END IF;
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
  RETURN v_deleted;
END;
$$;

-- ---------------------------------------------------------------------------
-- Atomic turn commit: the commit body below delegates every fs_blobs access to the
-- _brainfs_definer_* helpers above.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION app_commit_fs_turn_impl(
  p_workspace_id text,
  p_session_id text,
  p_turn_id text,
  p_checkpoint_seq integer,
  p_is_checkpoint boolean,
  p_message text,
  p_default_max_bytes bigint,
  p_mutations jsonb,
  p_preauthorized_shas text[],
  p_blob_shas text[] DEFAULT NULL,
  p_blob_contents bytea[] DEFAULT NULL,
  p_base_commit_id bigint DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_ws fs_workspaces%ROWTYPE;
  v_existing_commit fs_commits%ROWTYPE;
  v_muts jsonb := COALESCE(p_mutations, '[]'::jsonb);
  v_mut jsonb;
  v_op text;
  v_path text;
  v_from_path text;
  v_copy_source boolean;
  v_expected_present boolean;
  v_expected_hash text;
  v_src_expected_present boolean;
  v_src_expected_hash text;
  v_cur_json jsonb;
  v_src_json jsonb;
  v_blob_json jsonb;
  v_sha256 text;
  v_client_byte_size bigint;
  v_actual_byte_size bigint;
  v_symlink_target text;
  v_commit_id bigint;
  v_old_touched_bytes bigint;
  v_new_upsert_bytes bigint;
  v_new_used_bytes bigint;
  v_pre_files jsonb;
  v_blobs jsonb;
  v_req_sha text;
  v_has_other_claims boolean;
  v_claim_conflict jsonb;
  v_early_err jsonb;
  v_cp_change record;
  v_upsert_paths text[];
  v_ancestors text[];
  v_ckpt_commit_ids bigint[];
  v_written_shas text[];
  v_ref_shas text[];
  v_cp_shas text[];
  v_touched_shas text[];
  v_rls boolean := _brainfs_rls_on();
  -- RLS off: the digests this call stages. The wrapper verified each one against its bytes,
  -- so the commit may reference them (the RLS-on helper records the same authorization as
  -- fs_workspace_blobs rows).
  v_staged_shas text[] := COALESCE(p_blob_shas, ARRAY[]::text[]);
BEGIN
  IF v_rls THEN
    PERFORM _brainfs_require_workspace(p_workspace_id);
  ELSIF p_workspace_id IS NULL OR btrim(p_workspace_id) = '' THEN
    RAISE EXCEPTION 'brainfs: workspace id must not be blank' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_workspace_id, 0));

  v_req_sha := encode(
    sha256(
      convert_to(
        COALESCE(p_message, '') || E'\n' || v_muts::text,
        'UTF8'
      )
    ),
    'hex'
  );

  INSERT INTO fs_workspaces (workspace_id, max_bytes)
  SELECT p_workspace_id, COALESCE(p_default_max_bytes, 1073741824)
  WHERE NOT EXISTS (
    SELECT 1 FROM fs_workspaces WHERE workspace_id = p_workspace_id
  )
  ON CONFLICT (workspace_id) DO NOTHING;

  SELECT * INTO v_ws
  FROM fs_workspaces
  WHERE workspace_id = p_workspace_id
  FOR NO KEY UPDATE;

  -- Idempotency check for exact (workspace_id, session_id, turn_id, checkpoint_seq)
  SELECT * INTO v_existing_commit
  FROM fs_commits
  WHERE workspace_id = p_workspace_id
    AND session_id = p_session_id
    AND turn_id = p_turn_id
    AND checkpoint_seq = p_checkpoint_seq;

  IF FOUND THEN
    IF v_existing_commit.request_sha256 IS NOT NULL AND v_existing_commit.request_sha256 <> v_req_sha THEN
      RETURN jsonb_build_object(
        'ok', false,
        'code', 'invalid_argument',
        'path', '',
        'message', format(
          'turn %L for session %L was already committed with different mutations; use a distinct turnId',
          p_turn_id,
          p_session_id
        )
      );
    END IF;
    RETURN jsonb_build_object(
      'ok', true,
      'idempotent', true,
      'commitId', v_existing_commit.commit_id,
      'parentCommitId', v_existing_commit.parent_commit_id,
      'headCommitId', v_ws.head_commit_id,
      'usedBytes', v_ws.used_bytes
    );
  END IF;

  -- Fast path for empty mutation commits
  IF jsonb_array_length(v_muts) = 0 THEN
    INSERT INTO fs_commits (
      workspace_id, parent_commit_id, session_id, turn_id,
      checkpoint_seq, is_checkpoint, message, request_sha256
    ) VALUES (
      p_workspace_id, v_ws.head_commit_id, p_session_id, p_turn_id,
      p_checkpoint_seq, p_is_checkpoint, COALESCE(p_message, ''), v_req_sha
    )
    RETURNING commit_id INTO v_commit_id;

    IF p_checkpoint_seq = 0 AND EXISTS (
      SELECT 1 FROM fs_commits
      WHERE workspace_id = p_workspace_id
        AND session_id = p_session_id
        AND turn_id = p_turn_id
        AND checkpoint_seq >= 1
        AND superseded_by IS NULL
    ) THEN
      FOR v_cp_change IN
        SELECT cc.*
        FROM fs_commit_changes cc
        JOIN fs_commits c ON c.commit_id = cc.commit_id
        WHERE c.workspace_id = p_workspace_id
          AND c.session_id = p_session_id
          AND c.turn_id = p_turn_id
          AND c.checkpoint_seq >= 1
          AND c.superseded_by IS NULL
          AND NOT EXISTS (
            SELECT 1
            FROM fs_commit_changes ext_cc
            JOIN fs_commits ext_c ON ext_c.workspace_id = ext_cc.workspace_id AND ext_c.commit_id = ext_cc.commit_id
            WHERE ext_cc.workspace_id = p_workspace_id
              AND (ext_cc.path = cc.path OR ext_cc.previous_path = cc.path)
              AND ext_cc.commit_id > cc.commit_id
              AND NOT (ext_c.session_id = p_session_id AND ext_c.turn_id = p_turn_id)
          )
          AND NOT EXISTS (
            SELECT 1
            FROM fs_commit_changes self_cc
            JOIN fs_commits self_c ON self_c.workspace_id = self_cc.workspace_id AND self_c.commit_id = self_cc.commit_id
            WHERE self_cc.workspace_id = p_workspace_id
              AND self_c.session_id = p_session_id
              AND self_c.turn_id = p_turn_id
              AND self_cc.commit_id > cc.commit_id
              AND (
                self_cc.previous_path = cc.path
                OR (self_cc.path = cc.path AND self_cc.op = 'delete')
              )
          )
        ORDER BY c.checkpoint_seq DESC, cc.path ASC
      LOOP
        INSERT INTO fs_commit_changes (
          commit_id, workspace_id, path, previous_path, op, sha256, previous_sha256, mode, symlink_target, byte_size, is_coalesced, physical_op
        ) VALUES (
          v_commit_id, p_workspace_id, v_cp_change.path, v_cp_change.previous_path,
          v_cp_change.op, v_cp_change.sha256, v_cp_change.previous_sha256,
          v_cp_change.mode, v_cp_change.symlink_target, v_cp_change.byte_size, true, NULL
        )
        ON CONFLICT (commit_id, path) DO NOTHING;
      END LOOP;

      UPDATE fs_commits
      SET superseded_by = v_commit_id
      WHERE workspace_id = p_workspace_id
        AND session_id = p_session_id
        AND turn_id = p_turn_id
        AND checkpoint_seq >= 1
        AND superseded_by IS NULL;

      SELECT ARRAY(
        SELECT DISTINCT s FROM (
          SELECT cc.sha256 AS s FROM fs_commit_changes cc WHERE cc.commit_id = v_commit_id AND cc.sha256 IS NOT NULL
          UNION ALL
          SELECT cc.previous_sha256 AS s FROM fs_commit_changes cc WHERE cc.commit_id = v_commit_id AND cc.previous_sha256 IS NOT NULL
        ) t
        WHERE s IS NOT NULL
        ORDER BY s
      ) INTO v_cp_shas;

      IF v_rls THEN
        PERFORM _brainfs_definer_recompute_blob_ref_counts(v_cp_shas, ARRAY[]::text[]);
      ELSIF array_length(v_cp_shas, 1) IS NOT NULL THEN
        -- RLS off: the helper's recount, inline, with no digest to clear. v_cp_shas is
        -- distinct and sorted.
        PERFORM 1
        FROM fs_blobs
        WHERE sha256 = ANY(v_cp_shas)
        ORDER BY sha256
        FOR NO KEY UPDATE;

        WITH computed AS (
          SELECT
            s AS sha256,
            (
              (SELECT count(*) FROM fs_files f WHERE f.sha256 = s)
              -- Each change row counts once: (commit_id, path) is the primary key, so one scan
              -- with OR (a BitmapOr of the two partial indexes) equals the UNION of both sides.
              + (
                SELECT count(*) FROM fs_commit_changes cc
                WHERE cc.sha256 = s OR cc.previous_sha256 = s
              )
              + (SELECT count(*) FROM fs_blob_pins p WHERE p.sha256 = s)
            ) AS new_refs
          FROM unnest(v_cp_shas) AS s
        )
        UPDATE fs_blobs b
        SET ref_count = c.new_refs
        FROM computed c
        WHERE b.sha256 = ANY(v_cp_shas)
          AND b.sha256 = c.sha256
          AND b.ref_count <> c.new_refs;
      END IF;
    END IF;

    UPDATE fs_workspaces
    SET head_commit_id = v_commit_id,
        updated_at = now()
    WHERE workspace_id = p_workspace_id;

    PERFORM pg_notify(
      'brainfs_commits',
      json_build_object('workspaceId', p_workspace_id, 'commitId', v_commit_id)::text
    );

    RETURN jsonb_build_object(
      'ok', true,
      'idempotent', false,
      'commitId', v_commit_id,
      'parentCommitId', v_ws.head_commit_id,
      'headCommitId', v_commit_id,
      'usedBytes', v_ws.used_bytes
    );
  END IF;

  -- Reject duplicate target paths in a single commit batch
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_muts) m
    GROUP BY m.value->>'path'
    HAVING count(*) > 1
  ) THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'invalid_argument',
      'path', '',
      'message', 'duplicate target path in commit mutations'
    );
  END IF;

  -- Single probe for whether any other session holds an active path claim in this workspace
  SELECT EXISTS (
    SELECT 1
    FROM fs_path_claims
    WHERE workspace_id = p_workspace_id
      AND session_id <> p_session_id
      AND expires_at > now()
  ) INTO v_has_other_claims;

  -- Single pre-batch snapshot of all touched target + source paths in fs_files
  SELECT COALESCE(
    jsonb_object_agg(
      f.path,
      jsonb_build_object(
        'sha256', f.sha256,
        'byte_size', f.byte_size,
        'mode', f.mode,
        'symlink_target', f.symlink_target,
        'commit_id', f.commit_id
      )
    ),
    '{}'::jsonb
  )
  INTO v_pre_files
  FROM fs_files f
  WHERE f.workspace_id = p_workspace_id
    AND f.path = ANY(
      ARRAY(
        SELECT DISTINCT p FROM (
          SELECT m.value->>'path' AS p
          FROM jsonb_array_elements(v_muts) m
          WHERE (m.value->>'path') IS NOT NULL
          UNION ALL
          SELECT m.value->>'fromPath' AS p
          FROM jsonb_array_elements(v_muts) m
          WHERE (m.value->>'fromPath') IS NOT NULL
        ) touched
      )
    );

  -- Single set-based path claim check when another session holds active claims in this workspace
  IF v_has_other_claims THEN
    WITH mut_paths AS (
      SELECT
        m.ord,
        1 AS sub_ord,
        m.val->>'path' AS path
      FROM jsonb_array_elements(v_muts) WITH ORDINALITY AS m(val, ord)
      WHERE (m.val->>'path') IS NOT NULL
      UNION ALL
      SELECT
        m.ord,
        2 AS sub_ord,
        m.val->>'fromPath' AS path
      FROM jsonb_array_elements(v_muts) WITH ORDINALITY AS m(val, ord)
      WHERE (m.val->>'op') = 'rename'
        AND NOT COALESCE((m.val->>'copySource')::boolean, false)
        AND (m.val->>'fromPath') IS NOT NULL
    )
    SELECT jsonb_build_object(
      'ok', false,
      'code', 'path_claimed',
      'path', mp.path,
      'claimedBySession', c.session_id,
      'pattern', c.pattern
    )
    INTO v_claim_conflict
    FROM mut_paths mp
    JOIN fs_path_claims c
      ON c.workspace_id = p_workspace_id
     AND c.session_id <> p_session_id
     AND c.expires_at > now()
     AND app_glob_matches(c.pattern, '/' || mp.path)
    ORDER BY mp.ord ASC, mp.sub_ord ASC, c.claim_id ASC
    LIMIT 1;

    IF v_claim_conflict IS NOT NULL THEN
      RETURN v_claim_conflict;
    END IF;
  END IF;

  -- Stage inline blobs, acquire ordered FOR NO KEY UPDATE blob locks, validate Pass 1, and apply Pass 2
  -- inside one subtransaction so any validation/quota/prefix rejection rolls back staged rows cleanly.
  BEGIN
    IF p_blob_shas IS NOT NULL AND array_length(p_blob_shas, 1) IS NOT NULL THEN
      IF v_rls THEN
        -- Verifies each digest, stages the bytes, and authorizes them for this workspace.
        PERFORM _brainfs_definer_stage_inline_blobs(p_workspace_id, p_blob_shas, p_blob_contents, true);
      ELSE
        -- RLS off: origin/dev's staging. app_stage_and_commit_fs_turn verified every digest,
        -- length and size first; an existing row is refreshed only when GC locked it.
        INSERT INTO fs_blobs (
          sha256, byte_size, content, storage_key, ref_count, pending_until, gc_locked_until
        )
        SELECT u.sha, octet_length(u.c)::bigint, u.c, NULL, 0, now() + interval '15 minutes', NULL
        FROM (
          SELECT DISTINCT ON (t.sha) t.sha, t.c
          FROM unnest(p_blob_shas, p_blob_contents) AS t(sha, c)
          ORDER BY t.sha
        ) u
        ORDER BY u.sha
        ON CONFLICT (sha256) DO UPDATE
        SET content = EXCLUDED.content,
            gc_locked_until = NULL,
            pending_until = GREATEST(
              COALESCE(fs_blobs.pending_until, '-infinity'::timestamptz),
              now() + interval '15 minutes'
            )
        WHERE fs_blobs.gc_locked_until IS NOT NULL
          AND fs_blobs.storage_key IS NULL;
      END IF;
    END IF;

    -- Single ordered FOR NO KEY UPDATE lock across ALL blobs touched by Pass 1 or Pass 2
    -- (written digests, pre-existing digests on touched paths, and superseded checkpoint digests)
    -- so multi-workspace commits sharing digests never upgrade FOR SHARE -> FOR NO KEY UPDATE.
    -- The open checkpoint commits of this turn are read first, so the change rows are found
    -- by commit id and never by a scan of every change row of the workspace.
    v_ckpt_commit_ids := ARRAY[]::bigint[];
    IF p_checkpoint_seq = 0 THEN
      SELECT COALESCE(array_agg(c.commit_id), ARRAY[]::bigint[]) INTO v_ckpt_commit_ids
      FROM fs_commits c
      WHERE c.workspace_id = p_workspace_id
        AND c.session_id = p_session_id
        AND c.turn_id = p_turn_id
        AND c.checkpoint_seq >= 1
        AND c.superseded_by IS NULL;
    END IF;
    SELECT ARRAY(
      SELECT DISTINCT s FROM (
        SELECT m.value->>'sha256' AS s
        FROM jsonb_array_elements(v_muts) m
        WHERE (m.value->>'sha256') IS NOT NULL
        UNION ALL
        SELECT kv.value->>'sha256' AS s
        FROM jsonb_each(v_pre_files) kv
        WHERE (kv.value->>'sha256') IS NOT NULL
        UNION ALL
        SELECT cc.sha256 AS s
        FROM fs_commit_changes cc
        WHERE cc.commit_id = ANY(v_ckpt_commit_ids)
          AND cc.workspace_id = p_workspace_id
          AND cc.sha256 IS NOT NULL
        UNION ALL
        SELECT cc.previous_sha256 AS s
        FROM fs_commit_changes cc
        WHERE cc.commit_id = ANY(v_ckpt_commit_ids)
          AND cc.workspace_id = p_workspace_id
          AND cc.previous_sha256 IS NOT NULL
      ) raw_s
      WHERE s IS NOT NULL
    ) INTO v_touched_shas;

    IF v_rls THEN
      SELECT _brainfs_definer_lock_authorized_blobs(p_workspace_id, v_touched_shas)
      INTO v_blobs;
    ELSE
      -- RLS off: the helper's ordered lock and workspace authorization, inline. A digest is
      -- authorized when this call staged it (one array test) or the workspace staged it or
      -- references it (one indexed probe each, in that order, only for the other digests).
      WITH locked_blobs AS (
        SELECT b.sha256, b.byte_size
        FROM fs_blobs b
        WHERE b.sha256 = ANY(v_touched_shas)
          AND b.gc_locked_until IS NULL
        ORDER BY b.sha256
        FOR NO KEY UPDATE OF b
      )
      SELECT COALESCE(
        jsonb_object_agg(lb.sha256, jsonb_build_object('byte_size', lb.byte_size, 'auth', true)),
        '{}'::jsonb
      )
      INTO v_blobs
      FROM locked_blobs lb
      WHERE lb.sha256 = ANY(v_staged_shas)
        OR EXISTS (
          SELECT 1 FROM fs_workspace_blobs wb
          WHERE wb.workspace_id = p_workspace_id AND wb.sha256 = lb.sha256
          UNION ALL
          SELECT 1 FROM fs_files f
          WHERE f.workspace_id = p_workspace_id AND f.sha256 = lb.sha256
          UNION ALL
          SELECT 1 FROM fs_commit_changes cc
          WHERE cc.workspace_id = p_workspace_id AND cc.sha256 IS NOT NULL AND cc.sha256 = lb.sha256
          UNION ALL
          SELECT 1 FROM fs_commit_changes cc
          WHERE cc.workspace_id = p_workspace_id AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = lb.sha256
        );
    END IF;

    -- Pass 1: pure in-memory validation over pre-fetched v_pre_files and v_blobs
    FOR v_mut IN SELECT value FROM jsonb_array_elements(v_muts)
    LOOP
      v_op := v_mut->>'op';
      v_path := v_mut->>'path';
      v_expected_present := COALESCE((v_mut->>'checkExpected')::boolean, false);
      v_expected_hash := v_mut->>'expectedSha256';
      v_cur_json := v_pre_files->v_path;

      IF v_expected_present THEN
        IF v_cur_json IS NULL THEN
          IF v_expected_hash IS NOT NULL THEN
            v_early_err := jsonb_build_object(
              'ok', false,
              'code', 'cas_conflict',
              'path', v_path,
              'expectedSha256', v_expected_hash,
              'actualSha256', NULL
            );
            RAISE EXCEPTION 'BRAINFS_EARLY_RETURN';
          END IF;
        ELSE
          IF v_expected_hash IS DISTINCT FROM (v_cur_json->>'sha256') THEN
            v_early_err := jsonb_build_object(
              'ok', false,
              'code', 'cas_conflict',
              'path', v_path,
              'expectedSha256', v_expected_hash,
              'actualSha256', v_cur_json->>'sha256'
            );
            RAISE EXCEPTION 'BRAINFS_EARLY_RETURN';
          END IF;
        END IF;
      ELSIF p_base_commit_id IS NOT NULL AND v_ws.head_commit_id > p_base_commit_id THEN
        IF (
             v_cur_json IS NOT NULL
             AND (v_cur_json->>'commit_id')::bigint > p_base_commit_id
             AND NOT EXISTS (
               SELECT 1
               FROM fs_commits own_c
               WHERE own_c.commit_id = (v_cur_json->>'commit_id')::bigint
                 AND own_c.session_id = p_session_id
                 AND own_c.turn_id = p_turn_id
             )
           )
           OR EXISTS (
             SELECT 1
             FROM fs_commit_changes cc
             JOIN fs_commits c ON c.commit_id = cc.commit_id
             WHERE cc.workspace_id = p_workspace_id
               AND cc.commit_id > p_base_commit_id
               AND (cc.path = v_path OR cc.previous_path = v_path)
               AND NOT (c.session_id = p_session_id AND c.turn_id = p_turn_id)
           )
        THEN
          v_early_err := jsonb_build_object(
            'ok', false,
            'code', 'cas_conflict',
            'path', v_path,
            'expectedSha256', NULL,
            'actualSha256', CASE WHEN v_cur_json IS NULL THEN NULL ELSE v_cur_json->>'sha256' END
          );
          RAISE EXCEPTION 'BRAINFS_EARLY_RETURN';
        END IF;
      END IF;

      IF v_op = 'rename' THEN
        v_from_path := v_mut->>'fromPath';
        v_src_json := v_pre_files->v_from_path;
        IF v_from_path IS NULL OR v_src_json IS NULL THEN
          v_early_err := jsonb_build_object(
            'ok', false,
            'code', 'not_found',
            'path', COALESCE(v_from_path, '')
          );
          RAISE EXCEPTION 'BRAINFS_EARLY_RETURN';
        END IF;

        v_src_expected_present := COALESCE((v_mut->>'checkSourceExpected')::boolean, false);
        v_src_expected_hash := v_mut->>'sourceExpectedSha256';
        IF v_src_expected_present AND v_src_expected_hash IS DISTINCT FROM (v_src_json->>'sha256') THEN
          v_early_err := jsonb_build_object(
            'ok', false,
            'code', 'cas_conflict',
            'path', v_from_path,
            'expectedSha256', v_src_expected_hash,
            'actualSha256', v_src_json->>'sha256'
          );
          RAISE EXCEPTION 'BRAINFS_EARLY_RETURN';
        END IF;

        v_symlink_target := COALESCE(v_mut->>'symlinkTarget', v_src_json->>'symlink_target');
        IF v_symlink_target IS NOT NULL AND NOT app_is_valid_rel_symlink(v_path, v_symlink_target) THEN
          v_early_err := jsonb_build_object(
            'ok', false,
            'code', 'invalid_argument',
            'path', v_path,
            'message', format('symlink target %L escapes workspace root at destination %L', v_symlink_target, v_path)
          );
          RAISE EXCEPTION 'BRAINFS_EARLY_RETURN';
        END IF;

        IF (v_mut->>'sha256') IS NULL THEN
          IF (v_blobs->(v_src_json->>'sha256')) IS NULL THEN
            v_early_err := jsonb_build_object(
              'ok', false,
              'code', 'not_found',
              'path', v_from_path
            );
            RAISE EXCEPTION 'BRAINFS_EARLY_RETURN';
          END IF;
        END IF;
      END IF;

      IF v_op = 'write' OR (v_op = 'rename' AND (v_mut->>'sha256') IS NOT NULL) THEN
        v_symlink_target := v_mut->>'symlinkTarget';
        IF v_symlink_target IS NOT NULL AND NOT app_is_valid_rel_symlink(v_path, v_symlink_target) THEN
          v_early_err := jsonb_build_object(
            'ok', false,
            'code', 'invalid_argument',
            'path', v_path,
            'message', format('symlink target %L escapes workspace root at %L', v_symlink_target, v_path)
          );
          RAISE EXCEPTION 'BRAINFS_EARLY_RETURN';
        END IF;

        v_sha256 := v_mut->>'sha256';
        IF v_sha256 IS NULL THEN
          v_early_err := jsonb_build_object(
            'ok', false,
            'code', 'invalid_argument',
            'path', v_path,
            'message', 'write mutation requires sha256'
          );
          RAISE EXCEPTION 'BRAINFS_EARLY_RETURN';
        END IF;

        v_blob_json := v_blobs->v_sha256;
        IF v_blob_json IS NULL OR NOT COALESCE((v_blob_json->>'auth')::boolean, false) THEN
          v_early_err := jsonb_build_object(
            'ok', false,
            'code', 'not_found',
            'path', v_path
          );
          RAISE EXCEPTION 'BRAINFS_EARLY_RETURN';
        END IF;

        IF (v_mut->>'byteSize') IS NOT NULL THEN
          v_client_byte_size := (v_mut->>'byteSize')::bigint;
          v_actual_byte_size := (v_blob_json->>'byte_size')::bigint;
          IF v_client_byte_size <> v_actual_byte_size THEN
            v_early_err := jsonb_build_object(
              'ok', false,
              'code', 'invalid_argument',
              'path', v_path,
              'message', format('byteSize mismatch for %s: got %s, actual %s', v_sha256, v_client_byte_size, v_actual_byte_size)
            );
            RAISE EXCEPTION 'BRAINFS_EARLY_RETURN';
          END IF;
        END IF;
      END IF;
    END LOOP;

    -- Pass 2: set-based apply
    INSERT INTO fs_commits (
      workspace_id, parent_commit_id, session_id, turn_id,
      checkpoint_seq, is_checkpoint, message, request_sha256
    ) VALUES (
      p_workspace_id, v_ws.head_commit_id, p_session_id, p_turn_id,
      p_checkpoint_seq, p_is_checkpoint, COALESCE(p_message, ''), v_req_sha
    )
    RETURNING commit_id INTO v_commit_id;

    -- Exact pre-commit bytes over the partition T = target_paths UNION non_copy_from_paths
    SELECT COALESCE(SUM(((v_pre_files->t.p)->>'byte_size')::bigint), 0)::bigint
    INTO v_old_touched_bytes
    FROM (
      SELECT DISTINCT m.value->>'path' AS p
      FROM jsonb_array_elements(v_muts) m
      WHERE (m.value->>'path') IS NOT NULL
      UNION
      SELECT DISTINCT m.value->>'fromPath' AS p
      FROM jsonb_array_elements(v_muts) m
      WHERE (m.value->>'op') = 'rename'
        AND NOT COALESCE((m.value->>'copySource')::boolean, false)
        AND (m.value->>'fromPath') IS NOT NULL
    ) t
    WHERE v_pre_files ? t.p;

    -- Delete explicit 'delete' targets plus non-copy rename sources not overwritten in this batch
    DELETE FROM fs_files f
    WHERE f.workspace_id = p_workspace_id
      AND f.path = ANY(
        ARRAY(
          SELECT DISTINCT d.p
          FROM (
            SELECT m.value->>'path' AS p
            FROM jsonb_array_elements(v_muts) m
            WHERE (m.value->>'op') = 'delete'
            UNION ALL
            SELECT m.value->>'fromPath' AS p
            FROM jsonb_array_elements(v_muts) m
            WHERE (m.value->>'op') = 'rename'
              AND NOT COALESCE((m.value->>'copySource')::boolean, false)
              AND (m.value->>'fromPath') IS NOT NULL
              AND NOT EXISTS (
                SELECT 1
                FROM jsonb_array_elements(v_muts) m2
                WHERE (m2.value->>'op') IN ('write', 'rename')
                  AND (m2.value->>'path') = (m.value->>'fromPath')
              )
          ) d
          WHERE d.p IS NOT NULL
        )
      );

    -- Bulk upsert all 'write' and 'rename' target rows into fs_files and compute new bytes
    WITH upserted_rows AS (
      SELECT
        m.value->>'op' AS op,
        m.value->>'path' AS path,
        m.value->>'fromPath' AS from_path,
        CASE
          WHEN (m.value->>'op') = 'write' OR (m.value->>'sha256') IS NOT NULL
            THEN m.value->>'sha256'
          ELSE (v_pre_files->(m.value->>'fromPath'))->>'sha256'
        END AS sha256,
        CASE
          WHEN (m.value->>'op') = 'write' OR (m.value->>'sha256') IS NOT NULL
            THEN ((v_blobs->(m.value->>'sha256'))->>'byte_size')::bigint
          ELSE ((v_pre_files->(m.value->>'fromPath'))->>'byte_size')::bigint
        END AS byte_size,
        CASE
          WHEN (m.value->>'op') = 'write' THEN
            COALESCE(
              (m.value->>'mode')::integer,
              CASE WHEN (m.value->>'symlinkTarget') IS NOT NULL THEN 41471 ELSE 420 END
            )
          ELSE
            COALESCE(
              (m.value->>'mode')::integer,
              ((v_pre_files->(m.value->>'fromPath'))->>'mode')::integer,
              420
            )
        END AS mode,
        CASE
          WHEN (m.value->>'op') = 'write' THEN m.value->>'symlinkTarget'
          ELSE COALESCE(m.value->>'symlinkTarget', (v_pre_files->(m.value->>'fromPath'))->>'symlink_target')
        END AS symlink_target
      FROM jsonb_array_elements(v_muts) m
      WHERE (m.value->>'op') IN ('write', 'rename')
    ),
    ins_files AS (
      INSERT INTO fs_files (
        workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
      )
      SELECT
        p_workspace_id, u.path, u.sha256, u.byte_size, u.mode, u.symlink_target, v_commit_id, now()
      FROM upserted_rows u
      ORDER BY u.path
      ON CONFLICT (workspace_id, path) DO UPDATE SET
        sha256 = EXCLUDED.sha256,
        byte_size = EXCLUDED.byte_size,
        mode = EXCLUDED.mode,
        symlink_target = EXCLUDED.symlink_target,
        commit_id = EXCLUDED.commit_id,
        updated_at = now()
      RETURNING path, sha256, byte_size
    )
    SELECT
      COALESCE(SUM(byte_size), 0)::bigint,
      COALESCE(array_agg(path), ARRAY[]::text[]),
      COALESCE(array_agg(DISTINCT sha256), ARRAY[]::text[])
    INTO v_new_upsert_bytes, v_upsert_paths, v_written_shas
    FROM ins_files;

    v_new_used_bytes := v_ws.used_bytes - v_old_touched_bytes + v_new_upsert_bytes;

    IF v_new_used_bytes > v_ws.max_bytes THEN
      RAISE EXCEPTION 'BRAINFS_QUOTA_EXCEEDED:%:%', v_new_used_bytes, v_ws.max_bytes;
    END IF;

    -- Clear any pre-existing staging lease rows in fs_workspace_blobs without inserting redundant rows
    IF array_length(v_written_shas, 1) IS NOT NULL THEN
      UPDATE fs_workspace_blobs wb
      SET pending_until = NULL
      WHERE wb.workspace_id = p_workspace_id
        AND wb.sha256 = ANY(v_written_shas)
        AND wb.pending_until IS NOT NULL;
    END IF;

    -- Bulk insert commit change log rows for writes, renames, and existing-file deletes
    INSERT INTO fs_commit_changes (
      commit_id, workspace_id, path, previous_path, op, sha256, previous_sha256,
      mode, symlink_target, byte_size, is_coalesced, physical_op
    )
    SELECT
      v_commit_id,
      p_workspace_id,
      c.path,
      c.previous_path,
      c.op,
      c.sha256,
      c.previous_sha256,
      c.mode,
      c.symlink_target,
      c.byte_size,
      false,
      NULL
    FROM (
      SELECT
        m.value->>'path' AS path,
        CASE WHEN (m.value->>'op') = 'rename' THEN m.value->>'fromPath' ELSE NULL END AS previous_path,
        m.value->>'op' AS op,
        CASE
          WHEN (m.value->>'op') = 'write' OR (m.value->>'sha256') IS NOT NULL
            THEN m.value->>'sha256'
          ELSE (v_pre_files->(m.value->>'fromPath'))->>'sha256'
        END AS sha256,
        CASE
          WHEN (m.value->>'op') = 'write'
            THEN (v_pre_files->(m.value->>'path'))->>'sha256'
          ELSE COALESCE(
            (v_pre_files->(m.value->>'path'))->>'sha256',
            (v_pre_files->(m.value->>'fromPath'))->>'sha256'
          )
        END AS previous_sha256,
        CASE
          WHEN (m.value->>'op') = 'write' THEN
            COALESCE(
              (m.value->>'mode')::integer,
              CASE WHEN (m.value->>'symlinkTarget') IS NOT NULL THEN 41471 ELSE 420 END
            )
          ELSE
            COALESCE(
              (m.value->>'mode')::integer,
              ((v_pre_files->(m.value->>'fromPath'))->>'mode')::integer,
              420
            )
        END AS mode,
        CASE
          WHEN (m.value->>'op') = 'write' THEN m.value->>'symlinkTarget'
          ELSE COALESCE(m.value->>'symlinkTarget', (v_pre_files->(m.value->>'fromPath'))->>'symlink_target')
        END AS symlink_target,
        CASE
          WHEN (m.value->>'op') = 'write' OR (m.value->>'sha256') IS NOT NULL
            THEN ((v_blobs->(m.value->>'sha256'))->>'byte_size')::bigint
          ELSE ((v_pre_files->(m.value->>'fromPath'))->>'byte_size')::bigint
        END AS byte_size
      FROM jsonb_array_elements(v_muts) m
      WHERE (m.value->>'op') IN ('write', 'rename')

      UNION ALL

      SELECT
        m.value->>'path' AS path,
        NULL AS previous_path,
        'delete' AS op,
        NULL AS sha256,
        (v_pre_files->(m.value->>'path'))->>'sha256' AS previous_sha256,
        COALESCE(((v_pre_files->(m.value->>'path'))->>'mode')::integer, 420) AS mode,
        (v_pre_files->(m.value->>'path'))->>'symlink_target' AS symlink_target,
        0::bigint AS byte_size
      FROM jsonb_array_elements(v_muts) m
      WHERE (m.value->>'op') = 'delete'
        AND (v_pre_files ? (m.value->>'path'))
    ) c
    ORDER BY c.path;

    -- B-tree index-only POSIX file/directory prefix-exclusivity check:
    --   (1) Ancestor file/symlink collision via exact PK ANY lookup on app_ancestor_prefixes
    --   (2) Descendant file/symlink collision via bytewise text_pattern_ops B-tree range scan
    IF array_length(v_upsert_paths, 1) IS NOT NULL THEN
      v_ancestors := app_ancestor_prefixes(v_upsert_paths);
      IF (
        array_length(v_ancestors, 1) IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM fs_files f
          WHERE f.workspace_id = p_workspace_id
            AND f.path = ANY(v_ancestors)
        )
      ) OR EXISTS (
        -- The bounds are computed first: under row-level security a join condition that
        -- calls textcat (not leakproof) cannot become an index condition.
        WITH bounds AS MATERIALIZED (
          SELECT p || '/' AS lo, p || '0' AS hi
          FROM unnest(v_upsert_paths) AS p
        )
        SELECT 1
        FROM bounds bd
        WHERE EXISTS (
          -- OFFSET 0 keeps this a per-bound sub-plan: each bound is a parameter of one
          -- index range probe instead of a join filter over every file of the workspace.
          SELECT 1
          FROM fs_files other
          WHERE other.workspace_id = p_workspace_id
            AND other.path ~>=~ bd.lo
            AND other.path ~<~ bd.hi
          OFFSET 0
        )
      ) THEN
        RAISE EXCEPTION 'BRAINFS_INVALID_ARGUMENT:%', 'path conflicts with an existing file or symlink prefix in workspace';
      END IF;
    END IF;

    -- Coalesce non-overridden mid-turn checkpoints ONLY when checkpoints exist for this turn
    IF p_checkpoint_seq = 0 AND EXISTS (
      SELECT 1 FROM fs_commits
      WHERE workspace_id = p_workspace_id
        AND session_id = p_session_id
        AND turn_id = p_turn_id
        AND checkpoint_seq >= 1
        AND superseded_by IS NULL
    ) THEN
      FOR v_cp_change IN
        SELECT cc.*
        FROM fs_commit_changes cc
        JOIN fs_commits c ON c.commit_id = cc.commit_id
        WHERE c.workspace_id = p_workspace_id
          AND c.session_id = p_session_id
          AND c.turn_id = p_turn_id
          AND c.checkpoint_seq >= 1
          AND c.superseded_by IS NULL
          AND NOT EXISTS (
            SELECT 1
            FROM fs_commit_changes ext_cc
            JOIN fs_commits ext_c ON ext_c.workspace_id = ext_cc.workspace_id AND ext_c.commit_id = ext_cc.commit_id
            WHERE ext_cc.workspace_id = p_workspace_id
              AND (ext_cc.path = cc.path OR ext_cc.previous_path = cc.path)
              AND ext_cc.commit_id > cc.commit_id
              AND NOT (ext_c.session_id = p_session_id AND ext_c.turn_id = p_turn_id)
          )
          AND NOT EXISTS (
            SELECT 1
            FROM fs_commit_changes self_cc
            JOIN fs_commits self_c ON self_c.workspace_id = self_cc.workspace_id AND self_c.commit_id = self_cc.commit_id
            WHERE self_cc.workspace_id = p_workspace_id
              AND self_c.session_id = p_session_id
              AND self_c.turn_id = p_turn_id
              AND self_cc.commit_id > cc.commit_id
              AND (
                self_cc.previous_path = cc.path
                OR (self_cc.path = cc.path AND self_cc.op = 'delete')
              )
          )
        ORDER BY c.checkpoint_seq DESC, cc.path ASC
      LOOP
        IF EXISTS (
          SELECT 1 FROM fs_commit_changes cur
          WHERE cur.commit_id = v_commit_id AND cur.path = v_cp_change.path
        ) THEN
          IF v_cp_change.previous_path IS NOT NULL THEN
            UPDATE fs_commit_changes cur
            SET previous_path = COALESCE(cur.previous_path, v_cp_change.previous_path),
                physical_op = CASE WHEN cur.is_coalesced THEN cur.physical_op ELSE COALESCE(cur.physical_op, cur.op) END,
                op = CASE
                  WHEN v_cp_change.op = 'rename' AND cur.op = 'write' THEN 'rename'
                  ELSE cur.op
                END
            WHERE cur.commit_id = v_commit_id
              AND cur.path = v_cp_change.path
              AND cur.op <> 'delete';
          END IF;
        ELSE
          INSERT INTO fs_commit_changes (
            commit_id, workspace_id, path, previous_path, op, sha256, previous_sha256,
            mode, symlink_target, byte_size, is_coalesced, physical_op
          ) VALUES (
            v_commit_id, p_workspace_id, v_cp_change.path, v_cp_change.previous_path,
            v_cp_change.op, v_cp_change.sha256, v_cp_change.previous_sha256,
            v_cp_change.mode, v_cp_change.symlink_target, v_cp_change.byte_size,
            true, NULL
          );
        END IF;
      END LOOP;

      UPDATE fs_commits
      SET superseded_by = v_commit_id
      WHERE workspace_id = p_workspace_id
        AND session_id = p_session_id
        AND turn_id = p_turn_id
        AND checkpoint_seq >= 1
        AND superseded_by IS NULL;
    END IF;

    UPDATE fs_workspaces
    SET used_bytes = v_new_used_bytes,
        head_commit_id = v_commit_id,
        updated_at = now()
    WHERE workspace_id = p_workspace_id;

    -- Invalidate stale hybrid search chunks via PK prefix (workspace_id, path)
    IF to_regclass('fs_chunks') IS NOT NULL THEN
      DELETE FROM fs_chunks ch
      WHERE ch.workspace_id = p_workspace_id
        AND ch.path = ANY(
          ARRAY(
            SELECT cc.path FROM fs_commit_changes cc WHERE cc.commit_id = v_commit_id
            UNION
            SELECT cc.previous_path FROM fs_commit_changes cc WHERE cc.commit_id = v_commit_id AND cc.previous_path IS NOT NULL
          )
        );
    END IF;

    -- Synchronize fs_blobs.ref_count for touched digests via partial-index UNION scans
    SELECT ARRAY(
      SELECT DISTINCT x.sha
      FROM (
        SELECT cc.sha256 AS sha FROM fs_commit_changes cc WHERE cc.commit_id = v_commit_id AND cc.sha256 IS NOT NULL
        UNION ALL
        SELECT cc.previous_sha256 AS sha FROM fs_commit_changes cc WHERE cc.commit_id = v_commit_id AND cc.previous_sha256 IS NOT NULL
        UNION ALL
        SELECT kv.value->>'sha256' AS sha FROM jsonb_each(v_pre_files) kv WHERE (kv.value->>'sha256') IS NOT NULL
      ) x
      WHERE x.sha IS NOT NULL
      ORDER BY x.sha
    ) INTO v_ref_shas;

    IF v_rls THEN
      PERFORM _brainfs_definer_recompute_blob_ref_counts(v_ref_shas, v_written_shas);
    ELSIF array_length(v_ref_shas, 1) IS NOT NULL THEN
      -- RLS off: the helper's recount, inline. v_ref_shas is distinct and sorted.
      PERFORM 1
      FROM fs_blobs
      WHERE sha256 = ANY(v_ref_shas)
      ORDER BY sha256
      FOR NO KEY UPDATE;

      -- MATERIALIZED: each count runs once per digest, not once in the filter and again in SET.
      WITH computed AS MATERIALIZED (
        SELECT
          s AS sha256,
          (
            (SELECT count(*) FROM fs_files f WHERE f.sha256 = s)
            -- Each change row counts once: (commit_id, path) is the primary key, so one scan
            -- with OR (a BitmapOr of the two partial indexes) equals the UNION of both sides.
            + (
              SELECT count(*) FROM fs_commit_changes cc
              WHERE cc.sha256 = s OR cc.previous_sha256 = s
            )
            + (SELECT count(*) FROM fs_blob_pins p WHERE p.sha256 = s)
          ) AS new_refs,
          -- Only a digest this workspace staged, authorized or references loses its staging
          -- lease: another workspace's in-flight blob keeps it against GC.
          (
            s = ANY(v_written_shas)
            AND (
              s = ANY(v_staged_shas)
              OR EXISTS (
                SELECT 1 FROM fs_workspace_blobs wb
                WHERE wb.workspace_id = p_workspace_id AND wb.sha256 = s
                UNION ALL
                SELECT 1 FROM fs_files f
                WHERE f.workspace_id = p_workspace_id AND f.sha256 = s
              )
            )
          ) AS clear_pending
        FROM unnest(v_ref_shas) AS s
      )
      UPDATE fs_blobs b
      SET ref_count = c.new_refs,
          pending_until = CASE WHEN c.clear_pending THEN NULL ELSE b.pending_until END
      FROM computed c
      WHERE b.sha256 = ANY(v_ref_shas)
        AND b.sha256 = c.sha256
        AND (
          b.ref_count <> c.new_refs
          OR (c.clear_pending AND b.pending_until IS NOT NULL)
        );
    END IF;

    PERFORM pg_notify(
      'brainfs_commits',
      json_build_object(
        'workspaceId', p_workspace_id,
        'commitId', v_commit_id
      )::text
    );

    RETURN jsonb_build_object(
      'ok', true,
      'idempotent', false,
      'commitId', v_commit_id,
      'parentCommitId', v_ws.head_commit_id,
      'headCommitId', v_commit_id,
      'usedBytes', v_new_used_bytes
    );
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLERRM = 'BRAINFS_EARLY_RETURN' THEN
        RETURN v_early_err;
      ELSIF SQLERRM LIKE 'BRAINFS_QUOTA_EXCEEDED:%' THEN
        RETURN jsonb_build_object(
          'ok', false,
          'code', 'quota_exceeded',
          'maxBytes', v_ws.max_bytes,
          'usedBytes', v_ws.used_bytes
        );
      ELSIF SQLERRM LIKE 'BRAINFS_NOT_FOUND:%' THEN
        RETURN jsonb_build_object(
          'ok', false,
          'code', 'not_found',
          'path', substring(SQLERRM FROM length('BRAINFS_NOT_FOUND:') + 1)
        );
      ELSIF SQLERRM LIKE 'BRAINFS_INVALID_ARGUMENT:%' THEN
        RETURN jsonb_build_object(
          'ok', false,
          'code', 'invalid_argument',
          'path', '',
          'message', substring(SQLERRM FROM length('BRAINFS_INVALID_ARGUMENT:') + 1)
        );
      ELSE
        RAISE;
      END IF;
  END;
END;
$$;

-- p_preauthorized_shas is kept for signature compatibility and ignored: inline staging
-- verifies each digest and authorizes it for the workspace itself.

CREATE OR REPLACE FUNCTION app_commit_fs_turn(
  p_workspace_id text,
  p_session_id text,
  p_turn_id text,
  p_checkpoint_seq integer,
  p_is_checkpoint boolean,
  p_message text,
  p_default_max_bytes bigint,
  p_mutations jsonb,
  p_base_commit_id bigint DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  v_out jsonb;
BEGIN
  -- RLS off: no workspace context to enter (the commit scopes every statement by
  -- p_workspace_id); the impl checks that the workspace id is not blank.
  IF NOT _brainfs_rls_on() THEN
    RETURN app_commit_fs_turn_impl(
      p_workspace_id, p_session_id, p_turn_id, p_checkpoint_seq, p_is_checkpoint,
      p_message, p_default_max_bytes, p_mutations, NULL, NULL, NULL, p_base_commit_id
    );
  END IF;
  PERFORM app_enter_workspace(p_workspace_id);
  v_out := app_commit_fs_turn_impl(
    p_workspace_id, p_session_id, p_turn_id, p_checkpoint_seq, p_is_checkpoint,
    p_message, p_default_max_bytes, p_mutations, NULL, NULL, NULL, p_base_commit_id
  );
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
  RETURN v_out;
END;
$$;

-- Single-RPC inline blob staging + atomic CAS commit (1 network round trip per turn).
CREATE OR REPLACE FUNCTION app_stage_and_commit_fs_turn(
  p_workspace_id text,
  p_session_id text,
  p_turn_id text,
  p_checkpoint_seq integer,
  p_is_checkpoint boolean,
  p_message text,
  p_default_max_bytes bigint,
  p_mutations jsonb,
  p_blob_shas text[],
  p_blob_contents bytea[],
  p_base_commit_id bigint DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  v_out jsonb;
BEGIN
  IF p_blob_shas IS NOT NULL OR p_blob_contents IS NOT NULL THEN
    IF COALESCE(array_length(p_blob_shas, 1), 0) <> COALESCE(array_length(p_blob_contents, 1), 0) THEN
      RETURN jsonb_build_object(
        'ok', false,
        'code', 'invalid_argument',
        'path', '',
        'message', 'p_blob_shas and p_blob_contents must have equal length'
      );
    END IF;

    IF COALESCE(array_length(p_blob_shas, 1), 0) > 0 AND EXISTS (
      SELECT 1
      FROM unnest(p_blob_shas, p_blob_contents) AS t(sha, c)
      WHERE t.sha IS NULL
         OR t.c IS NULL
         OR octet_length(t.c) > 262144
         OR t.sha <> encode(sha256(t.c), 'hex')
    ) THEN
      RETURN jsonb_build_object(
        'ok', false,
        'code', 'invalid_argument',
        'path', '',
        'message', 'inline blob digest mismatch or exceeds 256 KiB inline tier'
      );
    END IF;
  END IF;

  -- RLS off: no workspace context to enter; the digests were verified above.
  IF NOT _brainfs_rls_on() THEN
    RETURN app_commit_fs_turn_impl(
      p_workspace_id, p_session_id, p_turn_id, p_checkpoint_seq, p_is_checkpoint,
      p_message, p_default_max_bytes, p_mutations, NULL, p_blob_shas, p_blob_contents, p_base_commit_id
    );
  END IF;
  PERFORM app_enter_workspace(p_workspace_id);
  v_out := app_commit_fs_turn_impl(
    p_workspace_id, p_session_id, p_turn_id, p_checkpoint_seq, p_is_checkpoint,
    p_message, p_default_max_bytes, p_mutations, NULL, p_blob_shas, p_blob_contents, p_base_commit_id
  );
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
  RETURN v_out;
END;
$$;

-- ---------------------------------------------------------------------------
-- Blob pins (BFS-15) under the workspace RPC model. fs_blob_pins is host-wide like
-- fs_blobs: with RLS on, only brainfs_admin keeps privileges on it, and only the
-- _brainfs_definer_* pin helpers below read or write it.
--   - app_pin_blobs and app_stage_pinned_blobs bind a workspace: they enter it and the
--     helper checks that the workspace argument is the active workspace context.
--   - The scope-only calls (unpin, unpin scope, list, read) run as brainfs_app when RLS
--     is on, so only a login that may assume brainfs_app can call them.
-- The bodies are the BFS-15 functions of 20261207101551_blob_pins, unchanged.
-- ---------------------------------------------------------------------------

-- Runs a scope-only pin call as brainfs_app when RLS is enabled.
CREATE OR REPLACE FUNCTION _brainfs_enter_pin_scope()
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF _brainfs_assert_rls_consistent() THEN
    IF NOT pg_catalog.pg_has_role(session_user, 'brainfs_app', 'SET') THEN
      RAISE EXCEPTION 'brainfs: role % cannot assume brainfs_app; run: GRANT brainfs_app TO % WITH INHERIT FALSE, SET TRUE;',
        session_user, quote_ident(session_user)
        USING ERRCODE = '42501';
    END IF;
    PERFORM pg_catalog.set_config('role', 'brainfs_app', true);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION _brainfs_definer_pin_blobs(p_workspace_id text, p_scope_id text, p_shas text[])
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
  v_shas text[] := COALESCE(p_shas, ARRAY[]::text[]);
  v_err jsonb;
  v_sorted text[];
  v_missing text[];
  v_pinned bigint;
BEGIN
  PERFORM _brainfs_require_workspace(p_workspace_id);
  v_err := COALESCE(app_pin_scope_error(p_scope_id), app_pin_batch_error(v_shas));
  IF v_err IS NOT NULL THEN
    RETURN v_err;
  END IF;
  SELECT COALESCE(array_agg(DISTINCT s ORDER BY s), ARRAY[]::text[]) INTO v_sorted
  FROM unnest(v_shas) AS s;
  IF cardinality(v_sorted) = 0 THEN
    RETURN jsonb_build_object('ok', true, 'pinned', 0, 'alreadyPinned', 0);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('brainfs_pin_scope:' || p_scope_id, 0));
  PERFORM 1 FROM fs_blobs WHERE sha256 = ANY(v_sorted) ORDER BY sha256 FOR NO KEY UPDATE;

  SELECT COALESCE(array_agg(s ORDER BY s), ARRAY[]::text[]) INTO v_missing
  FROM unnest(v_sorted) AS s
  WHERE NOT EXISTS (
      SELECT 1 FROM fs_blobs b WHERE b.sha256 = s AND b.gc_locked_until IS NULL
    )
    OR NOT EXISTS (
      SELECT 1 FROM fs_blob_pins p WHERE p.scope_id = p_scope_id AND p.sha256 = s
      UNION ALL
      SELECT 1 FROM fs_files f WHERE f.workspace_id = p_workspace_id AND f.sha256 = s
      UNION ALL
      SELECT 1 FROM fs_commit_changes cc
      WHERE cc.workspace_id = p_workspace_id AND cc.sha256 IS NOT NULL AND cc.sha256 = s
      UNION ALL
      SELECT 1 FROM fs_commit_changes cc
      WHERE cc.workspace_id = p_workspace_id
        AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = s
      UNION ALL
      SELECT 1 FROM fs_workspace_blobs wb
      WHERE wb.workspace_id = p_workspace_id AND wb.sha256 = s
        AND wb.pending_until > now()
    );
  IF cardinality(v_missing) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'blob_not_found',
      'message', format('%s digest(s) not found', cardinality(v_missing)),
      'sha256s', to_jsonb(v_missing));
  END IF;

  WITH ins AS (
    INSERT INTO fs_blob_pins (scope_id, sha256, created_at)
    SELECT p_scope_id, s, clock_timestamp() FROM unnest(v_sorted) AS s ORDER BY s
    ON CONFLICT (scope_id, sha256) DO NOTHING
    RETURNING 1
  )
  SELECT count(*) INTO v_pinned FROM ins;

  PERFORM app_reconcile_blob_refs(v_sorted);
  RETURN jsonb_build_object('ok', true, 'pinned', v_pinned,
    'alreadyPinned', cardinality(v_sorted) - v_pinned);
END;
$$;

CREATE OR REPLACE FUNCTION _brainfs_definer_stage_pinned_blobs(p_workspace_id text, p_scope_id text, p_shas text[])
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
  v_shas text[] := COALESCE(p_shas, ARRAY[]::text[]);
  v_err jsonb;
  v_sorted text[];
  v_missing text[];
BEGIN
  PERFORM _brainfs_require_workspace(p_workspace_id);
  v_err := COALESCE(app_pin_scope_error(p_scope_id), app_pin_batch_error(v_shas));
  IF v_err IS NOT NULL THEN
    RETURN v_err;
  END IF;
  SELECT COALESCE(array_agg(DISTINCT s ORDER BY s), ARRAY[]::text[]) INTO v_sorted
  FROM unnest(v_shas) AS s;
  IF cardinality(v_sorted) = 0 THEN
    RETURN jsonb_build_object('ok', true, 'staged', 0);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_workspace_id, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('brainfs_pin_scope:' || p_scope_id, 0));
  PERFORM 1 FROM fs_blobs WHERE sha256 = ANY(v_sorted) ORDER BY sha256 FOR NO KEY UPDATE;

  SELECT COALESCE(array_agg(s ORDER BY s), ARRAY[]::text[]) INTO v_missing
  FROM unnest(v_sorted) AS s
  WHERE NOT EXISTS (
    SELECT 1
    FROM fs_blob_pins p
    JOIN fs_blobs b ON b.sha256 = p.sha256
    WHERE p.scope_id = p_scope_id AND p.sha256 = s AND b.gc_locked_until IS NULL
  );
  IF cardinality(v_missing) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'blob_not_found',
      'message', format('%s digest(s) not found', cardinality(v_missing)),
      'sha256s', to_jsonb(v_missing));
  END IF;

  INSERT INTO fs_workspaces (workspace_id)
  VALUES (p_workspace_id)
  ON CONFLICT (workspace_id) DO NOTHING;

  INSERT INTO fs_workspace_blobs (workspace_id, sha256, staged_at, pending_until)
  SELECT p_workspace_id, s, now(), now() + interval '15 minutes'
  FROM unnest(v_sorted) AS s
  ORDER BY s
  ON CONFLICT (workspace_id, sha256) DO UPDATE
  SET staged_at = now(),
      pending_until = now() + interval '15 minutes';

  UPDATE fs_blobs
  SET pending_until = GREATEST(
    COALESCE(pending_until, '-infinity'::timestamptz),
    now() + interval '15 minutes'
  )
  WHERE sha256 = ANY(v_sorted);

  RETURN jsonb_build_object('ok', true, 'staged', cardinality(v_sorted));
END;
$$;

CREATE OR REPLACE FUNCTION _brainfs_definer_unpin_blobs(p_scope_id text, p_shas text[])
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
  v_shas text[] := COALESCE(p_shas, ARRAY[]::text[]);
  v_err jsonb;
  v_sorted text[];
  v_removed text[];
BEGIN
  v_err := COALESCE(app_pin_scope_error(p_scope_id), app_pin_batch_error(v_shas));
  IF v_err IS NOT NULL THEN
    RETURN v_err;
  END IF;
  SELECT COALESCE(array_agg(DISTINCT s ORDER BY s), ARRAY[]::text[]) INTO v_sorted
  FROM unnest(v_shas) AS s;
  IF cardinality(v_sorted) = 0 THEN
    RETURN jsonb_build_object('ok', true, 'unpinned', 0);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('brainfs_pin_scope:' || p_scope_id, 0));
  PERFORM 1 FROM fs_blobs WHERE sha256 = ANY(v_sorted) ORDER BY sha256 FOR NO KEY UPDATE;

  WITH del AS (
    DELETE FROM fs_blob_pins
    WHERE scope_id = p_scope_id AND sha256 = ANY(v_sorted)
    RETURNING sha256
  )
  SELECT COALESCE(array_agg(sha256 ORDER BY sha256), ARRAY[]::text[]) INTO v_removed FROM del;

  PERFORM app_reconcile_blob_refs(v_removed);
  RETURN jsonb_build_object('ok', true, 'unpinned', cardinality(v_removed));
END;
$$;

CREATE OR REPLACE FUNCTION _brainfs_definer_unpin_scope(p_scope_id text, p_batch integer, p_before text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
  v_sorted text[];
  v_removed text[];
  v_before timestamptz;
BEGIN
  IF app_pin_scope_error(p_scope_id) IS NOT NULL THEN
    RETURN app_pin_scope_error(p_scope_id);
  END IF;
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 10000 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_argument',
      'message', 'p_batch must be from 1 to 10000');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('brainfs_pin_scope:' || p_scope_id, 0));
  v_before := COALESCE(p_before::timestamptz, clock_timestamp());

  SELECT COALESCE(array_agg(sha256 ORDER BY sha256), ARRAY[]::text[]) INTO v_sorted
  FROM (
    SELECT p.sha256 FROM fs_blob_pins p
    WHERE p.scope_id = p_scope_id AND p.created_at <= v_before
    ORDER BY p.sha256
    LIMIT p_batch
  ) AS page;
  IF cardinality(v_sorted) = 0 THEN
    RETURN jsonb_build_object('ok', true, 'unpinned', 0,
      'before', to_char(v_before AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
  END IF;

  PERFORM 1 FROM fs_blobs WHERE sha256 = ANY(v_sorted) ORDER BY sha256 FOR NO KEY UPDATE;

  WITH del AS (
    DELETE FROM fs_blob_pins
    WHERE scope_id = p_scope_id AND sha256 = ANY(v_sorted) AND created_at <= v_before
    RETURNING sha256
  )
  SELECT COALESCE(array_agg(sha256 ORDER BY sha256), ARRAY[]::text[]) INTO v_removed FROM del;

  PERFORM app_reconcile_blob_refs(v_removed);
  RETURN jsonb_build_object('ok', true, 'unpinned', cardinality(v_removed),
    'before', to_char(v_before AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
END;
$$;

CREATE OR REPLACE FUNCTION _brainfs_definer_list_pinned_blobs(p_scope_id text, p_after text, p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
AS $$
BEGIN
  IF app_pin_scope_error(p_scope_id) IS NOT NULL THEN
    RETURN app_pin_scope_error(p_scope_id);
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_argument',
      'message', 'limit must be an integer from 1 to 10000');
  END IF;
  IF p_after IS NOT NULL AND p_after !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_argument',
      'message', 'after must be 64 lowercase hexadecimal characters');
  END IF;

  RETURN jsonb_build_object('ok', true, 'pins', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'sha256', page.sha256,
      'byteSize', page.byte_size,
      'createdAt', to_char(page.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    ) ORDER BY page.sha256)
    FROM (
      SELECT p.sha256, b.byte_size, p.created_at
      FROM fs_blob_pins p
      JOIN fs_blobs b ON b.sha256 = p.sha256
      WHERE p.scope_id = p_scope_id
        AND (p_after IS NULL OR p.sha256 > p_after)
      ORDER BY p.sha256
      LIMIT p_limit
    ) AS page
  ), '[]'::jsonb));
END;
$$;

-- The size and payload of a blob that p_scope_id pins and no GC run has claimed.
CREATE OR REPLACE FUNCTION _brainfs_definer_read_pinned_blob(p_scope_id text, p_sha256 text)
RETURNS TABLE (byte_size bigint, content bytea, storage_key text)
LANGUAGE sql
STABLE
AS $$
  SELECT b.byte_size, b.content, b.storage_key
  FROM fs_blobs b
  JOIN fs_blob_pins p ON p.sha256 = b.sha256
  WHERE p.scope_id = p_scope_id AND b.sha256 = p_sha256 AND b.gc_locked_until IS NULL;
$$;

CREATE OR REPLACE FUNCTION app_pin_blobs(p_workspace_id text, p_scope_id text, p_shas text[])
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  v_out jsonb;
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  v_out := _brainfs_definer_pin_blobs(p_workspace_id, p_scope_id, p_shas);
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
  RETURN v_out;
END;
$$;

CREATE OR REPLACE FUNCTION app_stage_pinned_blobs(p_workspace_id text, p_scope_id text, p_shas text[])
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_prev_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  v_out jsonb;
BEGIN
  PERFORM app_enter_workspace(p_workspace_id);
  v_out := _brainfs_definer_stage_pinned_blobs(p_workspace_id, p_scope_id, p_shas);
  PERFORM _brainfs_leave_workspace(v_prev_role, v_prev_ws);
  RETURN v_out;
END;
$$;

CREATE OR REPLACE FUNCTION app_unpin_blobs(p_scope_id text, p_shas text[])
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_out jsonb;
BEGIN
  PERFORM _brainfs_enter_pin_scope();
  v_out := _brainfs_definer_unpin_blobs(p_scope_id, p_shas);
  PERFORM pg_catalog.set_config('role', v_prev_role, true);
  RETURN v_out;
END;
$$;

CREATE OR REPLACE FUNCTION app_unpin_scope(p_scope_id text, p_batch integer, p_before text)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_out jsonb;
BEGIN
  PERFORM _brainfs_enter_pin_scope();
  v_out := _brainfs_definer_unpin_scope(p_scope_id, p_batch, p_before);
  PERFORM pg_catalog.set_config('role', v_prev_role, true);
  RETURN v_out;
END;
$$;

CREATE OR REPLACE FUNCTION app_list_pinned_blobs(p_scope_id text, p_after text, p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
  v_out jsonb;
BEGIN
  PERFORM _brainfs_enter_pin_scope();
  v_out := _brainfs_definer_list_pinned_blobs(p_scope_id, p_after, p_limit);
  PERFORM pg_catalog.set_config('role', v_prev_role, true);
  RETURN v_out;
END;
$$;

CREATE OR REPLACE FUNCTION app_read_pinned_blob(p_scope_id text, p_sha256 text)
RETURNS TABLE (byte_size bigint, content bytea, storage_key text)
LANGUAGE plpgsql
AS $$
DECLARE
  v_prev_role text := pg_catalog.current_setting('role');
BEGIN
  PERFORM _brainfs_enter_pin_scope();
  RETURN QUERY
  SELECT r.byte_size, r.content, r.storage_key
  FROM _brainfs_definer_read_pinned_blob(p_scope_id, p_sha256) AS r;
  PERFORM pg_catalog.set_config('role', v_prev_role, true);
END;
$$;

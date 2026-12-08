-- Blob pins: host-wide references that keep a blob through garbage collection (BFS-15).
--
-- A pin is a (scope_id, sha256) row. Every ref_count recompute counts pins, and the GC claim
-- and delete skip a pinned blob. Lock order everywhere: workspace advisory lock (only where a
-- function writes a workspace's rows), then the scope advisory lock, then fs_blobs rows in
-- ascending sha256 order (FOR NO KEY UPDATE), then fs_workspace_blobs rows in ascending order.
-- Each write function returns {"ok": true, ...} or {"ok": false, "code", "message", "sha256s"}.

-- A scope is blank when every character is Unicode White_Space, the set Rust's str::trim
-- removes (pins.rs validate_scope). The class names those 25 code points, so the rule does not
-- depend on the database locale.
CREATE TABLE IF NOT EXISTS fs_blob_pins (
  scope_id text NOT NULL CHECK (scope_id !~ E'^[\\u0009-\\u000d\\u0020\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]*$' AND char_length(scope_id) <= 512),
  sha256 text NOT NULL REFERENCES fs_blobs(sha256),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope_id, sha256)
);

CREATE INDEX IF NOT EXISTS idx_fs_blob_pins_sha256 ON fs_blob_pins (sha256);

-- A pin authorizes each digest with EXISTS probes on (sha256, workspace_id), and holds blob row
-- locks while it does. The sha256-only indexes make a probe read every row of every workspace
-- that names a shared digest; these composites seek one workspace's rows. sha256 stays the
-- leading column, so every sha256-only lookup (ref_count recompute, GC claim) still uses them.
CREATE INDEX IF NOT EXISTS idx_fs_files_sha256_ws ON fs_files (sha256, workspace_id);
DROP INDEX IF EXISTS idx_fs_files_sha256;
CREATE INDEX IF NOT EXISTS idx_fs_commit_changes_sha256_ws
  ON fs_commit_changes (sha256, workspace_id) WHERE sha256 IS NOT NULL;
DROP INDEX IF EXISTS idx_fs_commit_changes_sha256;
CREATE INDEX IF NOT EXISTS idx_fs_commit_changes_prev_sha256_ws
  ON fs_commit_changes (previous_sha256, workspace_id) WHERE previous_sha256 IS NOT NULL;
DROP INDEX IF EXISTS idx_fs_commit_changes_prev_sha256;

-- Lock the rows of p_shas in ascending sha256 order, then set ref_count from a snapshot taken
-- after the locks are held: files + distinct (commit_id, path) changes + pins.
CREATE OR REPLACE FUNCTION app_reconcile_blob_refs(p_shas text[])
RETURNS void
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
  v_sorted text[];
BEGIN
  SELECT COALESCE(array_agg(DISTINCT s ORDER BY s), ARRAY[]::text[]) INTO v_sorted
  FROM unnest(COALESCE(p_shas, ARRAY[]::text[])) AS s
  WHERE s IS NOT NULL;
  IF cardinality(v_sorted) = 0 THEN
    RETURN;
  END IF;

  PERFORM 1 FROM fs_blobs WHERE sha256 = ANY(v_sorted) ORDER BY sha256 FOR NO KEY UPDATE;

  WITH computed AS (
    SELECT s AS sha256, (
      (SELECT count(*) FROM fs_files f WHERE f.sha256 = s)
      + (
        SELECT count(*) FROM (
          SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.sha256 IS NOT NULL AND cc.sha256 = s
          UNION
          SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = s
        ) u
      )
      + (SELECT count(*) FROM fs_blob_pins p WHERE p.sha256 = s)
    ) AS new_refs
    FROM unnest(v_sorted) AS s
  )
  UPDATE fs_blobs b
  SET ref_count = c.new_refs
  FROM computed c
  WHERE b.sha256 = c.sha256
    AND b.ref_count <> c.new_refs;
END;
$$;

-- The one SQL statement of K5 (scope id) and of the batch rules (K2 digests, at most 10000
-- digests counted before duplicates are removed). Each returns NULL when the input is valid,
-- else the invalid_argument envelope. crates/brainfs-core/src/pins.rs holds the same limits;
-- tests/unit/blob-pins-migration.test.ts checks that the two agree.
CREATE OR REPLACE FUNCTION app_pin_scope_error(p_scope_id text)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT CASE
    WHEN p_scope_id IS NULL OR p_scope_id ~ E'^[\\u0009-\\u000d\\u0020\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]*$' OR char_length(p_scope_id) > 512
    THEN jsonb_build_object('ok', false, 'code', 'invalid_argument',
      'message', 'scope_id must hold 1 to 512 characters and at least one that is not white space')
  END;
$$;

CREATE OR REPLACE FUNCTION app_pin_batch_error(p_shas text[])
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT CASE
    WHEN cardinality(p_shas) > 10000
    THEN jsonb_build_object('ok', false, 'code', 'invalid_argument',
      'message', format('a batch holds at most 10000 digests, got %s', cardinality(p_shas)))
    WHEN EXISTS (SELECT 1 FROM unnest(p_shas) AS s WHERE s IS NULL OR s !~ '^[0-9a-f]{64}$')
    THEN jsonb_build_object('ok', false, 'code', 'invalid_argument',
      'message', 'every sha256 must be 64 lowercase hexadecimal characters')
  END;
$$;

-- Pin p_shas under p_scope_id for the workspace p_workspace_id. All or nothing: every digest
-- must name a blob with no GC claim that the workspace may read (a file, a change or an
-- unexpired staging authorization of the workspace) or that the scope already pins.
CREATE OR REPLACE FUNCTION app_pin_blobs(p_workspace_id text, p_scope_id text, p_shas text[])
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
    OR NOT (
      EXISTS (SELECT 1 FROM fs_blob_pins p WHERE p.scope_id = p_scope_id AND p.sha256 = s)
      OR EXISTS (SELECT 1 FROM fs_files f WHERE f.workspace_id = p_workspace_id AND f.sha256 = s)
      OR EXISTS (
        SELECT 1 FROM fs_commit_changes cc
        WHERE cc.workspace_id = p_workspace_id AND cc.sha256 IS NOT NULL AND cc.sha256 = s
      )
      OR EXISTS (
        SELECT 1 FROM fs_commit_changes cc
        WHERE cc.workspace_id = p_workspace_id
          AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = s
      )
      OR EXISTS (
        SELECT 1 FROM fs_workspace_blobs wb
        WHERE wb.workspace_id = p_workspace_id AND wb.sha256 = s
          AND wb.pending_until > now()
      )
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

-- Remove the pins of p_scope_id on p_shas and recompute ref_count of each released digest.
CREATE OR REPLACE FUNCTION app_unpin_blobs(p_scope_id text, p_shas text[])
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

-- Remove up to p_batch pins of p_scope_id (the lowest digests) created at or before p_before.
-- The first call passes NULL and gets back `before`: the clock time once it holds the scope
-- lock. The store passes that value on every later call, one transaction per batch, and stops
-- after a call that removes fewer than p_batch pins. app_pin_blobs sets created_at from the clock under the same lock, so
-- a pin at or before the cutoff committed before the first call took the lock, and a pin added
-- during the loop is after it, stays, and cannot keep the loop running (R5).
DROP FUNCTION IF EXISTS app_unpin_scope(text, integer);
CREATE OR REPLACE FUNCTION app_unpin_scope(p_scope_id text, p_batch integer, p_before text)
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

-- One page of a scope's pins, sorted by sha256, after p_after (exclusive).
CREATE OR REPLACE FUNCTION app_list_pinned_blobs(p_scope_id text, p_after text, p_limit integer)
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

-- Give p_workspace_id a staging authorization for each digest that p_scope_id pins and no GC
-- run has claimed, and extend each blob's pending_until to the end of the staging window.
CREATE OR REPLACE FUNCTION app_stage_pinned_blobs(p_workspace_id text, p_scope_id text, p_shas text[])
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

-- The 0.1.0 commit function with one pin term at each ref_count recompute site.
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
  v_preauth text[] := COALESCE(p_preauthorized_shas, ARRAY[]::text[]);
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
  v_written_shas text[];
  v_ref_shas text[];
  v_cp_shas text[];
BEGIN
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
            JOIN fs_commits ext_c ON ext_c.commit_id = ext_cc.commit_id
            WHERE ext_cc.workspace_id = p_workspace_id
              AND (ext_cc.path = cc.path OR ext_cc.previous_path = cc.path)
              AND ext_cc.commit_id > cc.commit_id
              AND NOT (ext_c.session_id = p_session_id AND ext_c.turn_id = p_turn_id)
          )
          AND NOT EXISTS (
            SELECT 1
            FROM fs_commit_changes self_cc
            JOIN fs_commits self_c ON self_c.commit_id = self_cc.commit_id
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

      IF array_length(v_cp_shas, 1) IS NOT NULL THEN
        PERFORM 1
        FROM fs_blobs
        WHERE sha256 = ANY(v_cp_shas)
        ORDER BY sha256
        FOR NO KEY UPDATE;

        UPDATE fs_blobs b
        SET ref_count = (
          (SELECT count(*) FROM fs_files f WHERE f.sha256 = b.sha256)
          + (
            SELECT count(*) FROM (
              SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.sha256 IS NOT NULL AND cc.sha256 = b.sha256
              UNION
              SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = b.sha256
            ) u
          )
          + (SELECT count(*) FROM fs_blob_pins p WHERE p.sha256 = b.sha256)
        )
        WHERE b.sha256 = ANY(v_cp_shas);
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
      INSERT INTO fs_blobs (
        sha256, byte_size, content, storage_key, ref_count, pending_until, gc_locked_until
      )
      SELECT
        u.sha,
        octet_length(u.content)::bigint,
        u.content,
        NULL,
        0,
        now() + interval '15 minutes',
        NULL
      FROM (
        SELECT DISTINCT ON (t.sha) t.sha, t.content
        FROM unnest(p_blob_shas, p_blob_contents) AS t(sha, content)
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

    -- Single ordered FOR NO KEY UPDATE lock across ALL blobs touched by Pass 1 or Pass 2
    -- (written digests, pre-existing digests on touched paths, and superseded checkpoint digests)
    -- so multi-workspace commits sharing digests never upgrade FOR SHARE -> FOR NO KEY UPDATE.
    WITH all_touched_shas AS (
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
        JOIN fs_commits c ON c.commit_id = cc.commit_id
        WHERE p_checkpoint_seq = 0
          AND c.workspace_id = p_workspace_id
          AND c.session_id = p_session_id
          AND c.turn_id = p_turn_id
          AND c.checkpoint_seq >= 1
          AND c.superseded_by IS NULL
          AND cc.sha256 IS NOT NULL
        UNION ALL
        SELECT cc.previous_sha256 AS s
        FROM fs_commit_changes cc
        JOIN fs_commits c ON c.commit_id = cc.commit_id
        WHERE p_checkpoint_seq = 0
          AND c.workspace_id = p_workspace_id
          AND c.session_id = p_session_id
          AND c.turn_id = p_turn_id
          AND c.checkpoint_seq >= 1
          AND c.superseded_by IS NULL
          AND cc.previous_sha256 IS NOT NULL
      ) raw_s
      WHERE s IS NOT NULL
    ),
    locked_blobs AS (
      SELECT
        b.sha256,
        b.byte_size,
        (
          b.sha256 = ANY(v_preauth)
          OR EXISTS (
            SELECT 1 FROM fs_workspace_blobs wb
            WHERE wb.workspace_id = p_workspace_id AND wb.sha256 = b.sha256
          )
          OR EXISTS (
            SELECT 1 FROM fs_files f
            WHERE f.workspace_id = p_workspace_id AND f.sha256 = b.sha256
          )
          OR EXISTS (
            SELECT 1 FROM fs_commit_changes cc
            WHERE cc.workspace_id = p_workspace_id AND cc.sha256 IS NOT NULL AND cc.sha256 = b.sha256
          )
          OR EXISTS (
            SELECT 1 FROM fs_commit_changes cc
            WHERE cc.workspace_id = p_workspace_id AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = b.sha256
          )
        ) AS is_auth
      FROM fs_blobs b
      WHERE b.sha256 = ANY(ARRAY(SELECT s FROM all_touched_shas))
        AND b.gc_locked_until IS NULL
      ORDER BY b.sha256
      FOR NO KEY UPDATE OF b
    )
    SELECT COALESCE(
      jsonb_object_agg(
        lb.sha256,
        jsonb_build_object('byte_size', lb.byte_size, 'auth', lb.is_auth)
      ),
      '{}'::jsonb
    )
    INTO v_blobs
    FROM locked_blobs lb;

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
        SELECT 1
        FROM unnest(v_upsert_paths) AS p
        WHERE EXISTS (
          SELECT 1
          FROM fs_files other
          WHERE other.workspace_id = p_workspace_id
            AND other.path ~>=~ (p || '/')
            AND other.path ~<~ (p || '0')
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
            JOIN fs_commits ext_c ON ext_c.commit_id = ext_cc.commit_id
            WHERE ext_cc.workspace_id = p_workspace_id
              AND (ext_cc.path = cc.path OR ext_cc.previous_path = cc.path)
              AND ext_cc.commit_id > cc.commit_id
              AND NOT (ext_c.session_id = p_session_id AND ext_c.turn_id = p_turn_id)
          )
          AND NOT EXISTS (
            SELECT 1
            FROM fs_commit_changes self_cc
            JOIN fs_commits self_c ON self_c.commit_id = self_cc.commit_id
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

    IF array_length(v_ref_shas, 1) IS NOT NULL THEN
      -- Lock candidate blob rows in strict lexicographical sha256 order so multi-tenant
      -- commits touching overlapping digests can never invert row lock acquisition order.
      PERFORM 1
      FROM fs_blobs
      WHERE sha256 = ANY(v_ref_shas)
      ORDER BY sha256
      FOR NO KEY UPDATE;

      WITH computed AS (
        SELECT
          s AS sha256,
          (
            (SELECT count(*) FROM fs_files f WHERE f.sha256 = s)
            + (
              SELECT count(*) FROM (
                SELECT cc.commit_id, cc.path
                FROM fs_commit_changes cc
                WHERE cc.sha256 IS NOT NULL AND cc.sha256 = s
                UNION
                SELECT cc.commit_id, cc.path
                FROM fs_commit_changes cc
                WHERE cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = s
              ) u
            )
            + (SELECT count(*) FROM fs_blob_pins p WHERE p.sha256 = s)
          ) AS new_refs,
          (s = ANY(v_written_shas)) AS clear_pending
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

-- BrainFS core schema: content-addressed blobs, tenant workspaces, atomic CAS commits,
-- rename-aware change history, TTL path claims, and rolling gateway sessions.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS fs_blobs (
  sha256 text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  byte_size bigint NOT NULL CHECK (byte_size >= 0),
  content bytea NULL,
  storage_key text NULL,
  ref_count bigint NOT NULL DEFAULT 0 CHECK (ref_count >= 0),
  pending_until timestamptz NULL,
  gc_locked_until timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fs_blobs_tier_check CHECK (
    (byte_size <= 262144 AND content IS NOT NULL AND storage_key IS NULL)
    OR (byte_size > 262144 AND content IS NULL AND storage_key IS NOT NULL)
  )
);

ALTER TABLE fs_blobs
  ADD COLUMN IF NOT EXISTS gc_locked_until timestamptz NULL;

CREATE TABLE IF NOT EXISTS fs_workspaces (
  workspace_id text PRIMARY KEY CHECK (btrim(workspace_id) <> ''),
  max_bytes bigint NOT NULL DEFAULT 1073741824 CHECK (max_bytes >= 0),
  used_bytes bigint NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  head_commit_id bigint NOT NULL DEFAULT 0 CHECK (head_commit_id >= 0),
  pruned_through_commit_id bigint NOT NULL DEFAULT 0 CHECK (pruned_through_commit_id >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE fs_workspaces
  ADD COLUMN IF NOT EXISTS pruned_through_commit_id bigint NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS fs_workspace_blobs (
  workspace_id text NOT NULL REFERENCES fs_workspaces(workspace_id) ON DELETE CASCADE,
  sha256 text NOT NULL REFERENCES fs_blobs(sha256) ON DELETE CASCADE,
  staged_at timestamptz NOT NULL DEFAULT now(),
  pending_until timestamptz NULL,
  PRIMARY KEY (workspace_id, sha256)
);

ALTER TABLE fs_workspace_blobs
  ADD COLUMN IF NOT EXISTS pending_until timestamptz NULL;

CREATE INDEX IF NOT EXISTS idx_fs_workspace_blobs_sha256
  ON fs_workspace_blobs (sha256);

CREATE TABLE IF NOT EXISTS fs_commits (
  commit_id bigserial PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES fs_workspaces(workspace_id) ON DELETE CASCADE,
  parent_commit_id bigint NOT NULL DEFAULT 0,
  session_id text NOT NULL,
  turn_id text NOT NULL,
  checkpoint_seq integer NOT NULL DEFAULT 0 CHECK (checkpoint_seq >= 0),
  is_checkpoint boolean NOT NULL DEFAULT false,
  superseded_by bigint NULL,
  message text NOT NULL DEFAULT '',
  request_sha256 text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, session_id, turn_id, checkpoint_seq)
);

ALTER TABLE fs_commits
  ADD COLUMN IF NOT EXISTS request_sha256 text NULL;

CREATE INDEX IF NOT EXISTS idx_fs_commits_workspace_commit
  ON fs_commits (workspace_id, commit_id);

CREATE TABLE IF NOT EXISTS fs_files (
  workspace_id text NOT NULL REFERENCES fs_workspaces(workspace_id) ON DELETE CASCADE,
  path text NOT NULL CHECK (btrim(path) <> '' AND left(path, 1) <> '/'),
  sha256 text NOT NULL REFERENCES fs_blobs(sha256),
  byte_size bigint NOT NULL CHECK (byte_size >= 0),
  mode integer NOT NULL DEFAULT 420,
  symlink_target text NULL,
  commit_id bigint NOT NULL REFERENCES fs_commits(commit_id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, path)
);

CREATE INDEX IF NOT EXISTS idx_fs_files_sha256
  ON fs_files (sha256);

CREATE TABLE IF NOT EXISTS fs_commit_changes (
  commit_id bigint NOT NULL REFERENCES fs_commits(commit_id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES fs_workspaces(workspace_id) ON DELETE CASCADE,
  path text NOT NULL,
  previous_path text NULL,
  op text NOT NULL CHECK (op IN ('write', 'delete', 'rename')),
  sha256 text NULL REFERENCES fs_blobs(sha256),
  previous_sha256 text NULL REFERENCES fs_blobs(sha256),
  mode integer NOT NULL DEFAULT 420,
  symlink_target text NULL,
  byte_size bigint NOT NULL DEFAULT 0 CHECK (byte_size >= 0),
  is_coalesced boolean NOT NULL DEFAULT false,
  physical_op text NULL CHECK (physical_op IS NULL OR physical_op IN ('write', 'delete', 'rename')),
  PRIMARY KEY (commit_id, path)
);

CREATE INDEX IF NOT EXISTS idx_fs_commit_changes_ws_path
  ON fs_commit_changes (workspace_id, path, commit_id DESC);

CREATE INDEX IF NOT EXISTS idx_fs_commit_changes_ws_prev_path
  ON fs_commit_changes (workspace_id, previous_path, commit_id DESC)
  WHERE previous_path IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fs_commit_changes_sha256
  ON fs_commit_changes (sha256)
  WHERE sha256 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fs_commit_changes_prev_sha256
  ON fs_commit_changes (previous_sha256)
  WHERE previous_sha256 IS NOT NULL;

CREATE TABLE IF NOT EXISTS fs_path_claims (
  claim_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id text NOT NULL REFERENCES fs_workspaces(workspace_id) ON DELETE CASCADE,
  session_id text NOT NULL,
  pattern text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_fs_path_claims_ws_expires
  ON fs_path_claims (workspace_id, expires_at);

CREATE TABLE IF NOT EXISTS fs_gateway_sessions (
  session_id text NOT NULL,
  workspace_id text NOT NULL REFERENCES fs_workspaces(workspace_id) ON DELETE CASCADE,
  max_expires_at timestamptz NOT NULL,
  revoked_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, session_id)
);

-- Glob matcher helper used inside app_commit_fs_turn under the workspace advisory lock
-- so concurrent sessions cannot bypass active path claims via TOCTOU races.
-- Matches globset literal_separator(true): `*` does not cross `/`, `**` crosses `/`,
-- `?` matches one non-`/` char, `{a,b}` alternates, and `[abc]` / `[!abc]` matches classes.
CREATE OR REPLACE FUNCTION app_glob_matches(
  p_pattern text,
  p_abs_path text
) RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_norm_pat text;
  v_norm_path text;
  v_rx text := '^';
  v_i integer := 1;
  v_len integer;
  v_ch text;
  v_next text;
  v_brace_depth integer := 0;
  v_in_class boolean := false;
BEGIN
  v_norm_pat := CASE WHEN left(p_pattern, 1) = '/' THEN p_pattern ELSE '/' || p_pattern END;
  v_norm_path := CASE WHEN left(p_abs_path, 1) = '/' THEN p_abs_path ELSE '/' || p_abs_path END;

  IF right(v_norm_pat, 3) = '/**'
     AND position('{' IN left(v_norm_pat, length(v_norm_pat) - 3)) = 0
     AND position('*' IN left(v_norm_pat, length(v_norm_pat) - 3)) = 0
     AND position('?' IN left(v_norm_pat, length(v_norm_pat) - 3)) = 0
     AND position('[' IN left(v_norm_pat, length(v_norm_pat) - 3)) = 0 THEN
    IF v_norm_path = left(v_norm_pat, length(v_norm_pat) - 3)
       OR left(v_norm_path, length(v_norm_pat) - 2) = left(v_norm_pat, length(v_norm_pat) - 2) THEN
      RETURN true;
    END IF;
  END IF;

  v_len := length(v_norm_pat);
  WHILE v_i <= v_len LOOP
    v_ch := substr(v_norm_pat, v_i, 1);
    v_next := CASE WHEN v_i < v_len THEN substr(v_norm_pat, v_i + 1, 1) ELSE '' END;

    IF v_in_class THEN
      IF v_ch = ']' THEN
        v_in_class := false;
        v_rx := v_rx || ']';
      ELSIF v_ch = '\' AND v_i < v_len THEN
        v_rx := v_rx || '\' || v_next;
        v_i := v_i + 1;
      ELSE
        v_rx := v_rx || v_ch;
      END IF;
      v_i := v_i + 1;
    ELSIF v_ch = '\' AND v_i < v_len THEN
      v_rx := v_rx || '\' || v_next;
      v_i := v_i + 2;
    ELSIF v_ch = '[' THEN
      v_in_class := true;
      IF v_next = '!' OR v_next = '^' THEN
        v_rx := v_rx || '[^/';
        v_i := v_i + 2;
      ELSE
        v_rx := v_rx || '[';
        v_i := v_i + 1;
      END IF;
    ELSIF v_ch = '{' THEN
      v_brace_depth := v_brace_depth + 1;
      v_rx := v_rx || '(';
      v_i := v_i + 1;
    ELSIF v_ch = '}' AND v_brace_depth > 0 THEN
      v_brace_depth := v_brace_depth - 1;
      v_rx := v_rx || ')';
      v_i := v_i + 1;
    ELSIF v_ch = ',' AND v_brace_depth > 0 THEN
      v_rx := v_rx || '|';
      v_i := v_i + 1;
    ELSIF v_ch = '*' AND v_next = '*' THEN
      IF v_i + 2 <= v_len AND substr(v_norm_pat, v_i + 2, 1) = '/' THEN
        v_rx := v_rx || '(?:.*/)?';
        v_i := v_i + 3;
      ELSE
        v_rx := v_rx || '.*';
        v_i := v_i + 2;
      END IF;
    ELSIF v_ch = '*' THEN
      v_rx := v_rx || '[^/]*';
      v_i := v_i + 1;
    ELSIF v_ch = '?' THEN
      v_rx := v_rx || '[^/]';
      v_i := v_i + 1;
    ELSIF v_ch IN ('.', '+', '(', ')', '{', '}', '^', '$', '|', '\') THEN
      v_rx := v_rx || '\' || v_ch;
      v_i := v_i + 1;
    ELSE
      v_rx := v_rx || v_ch;
      v_i := v_i + 1;
    END IF;
  END LOOP;
  v_rx := v_rx || '$';
  RETURN v_norm_path ~ v_rx;
END;
$$;

-- Validates that a relative symlink target resolved against `p_link_rel_path`'s parent directory
-- is in canonical relative form (`(../)*normal(/normal)*`), never uses an absolute path, NUL byte,
-- `.` segment, empty `//` segment, or `..` after a normal segment (preventing chained-symlink host escapes).
CREATE OR REPLACE FUNCTION app_is_valid_rel_symlink(
  p_link_rel_path text,
  p_target text
) RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_depth integer := 0;
  v_seg text;
  v_parent text;
  v_clean_target text;
  v_seen_normal boolean := false;
  v_seg_count integer := 0;
BEGIN
  IF p_target IS NULL OR p_target = '' OR left(p_target, 1) = '/' THEN
    RETURN false;
  END IF;

  v_clean_target := regexp_replace(p_target, '/+$', '');
  IF v_clean_target = '' THEN
    RETURN false;
  END IF;

  IF position('/' IN p_link_rel_path) > 0 THEN
    v_parent := regexp_replace(p_link_rel_path, '/[^/]+$', '');
    FOREACH v_seg IN ARRAY string_to_array(v_parent, '/')
    LOOP
      IF v_seg <> '' AND v_seg <> '.' THEN
        v_depth := v_depth + 1;
      END IF;
    END LOOP;
  END IF;

  FOREACH v_seg IN ARRAY string_to_array(v_clean_target, '/')
  LOOP
    IF v_seg = '' OR v_seg = '.' THEN
      RETURN false;
    ELSIF v_seg = '..' THEN
      IF v_seen_normal OR v_depth <= 0 THEN
        RETURN false;
      END IF;
      v_depth := v_depth - 1;
    ELSE
      v_seen_normal := true;
      v_depth := v_depth + 1;
    END IF;
    v_seg_count := v_seg_count + 1;
  END LOOP;

  RETURN v_seg_count > 0;
END;
$$;

-- Atomic per-workspace turn / checkpoint commit RPC.
-- Serializes writers per workspace via pg_advisory_xact_lock, enforces idempotency on
-- (workspace_id, session_id, turn_id, checkpoint_seq), checks expected_hash CAS across
-- every mutated path (and rename source), verifies workspace blob authorization and exact
-- server-side byte_size, enforces max_bytes quota across writes and renames, coalesces
-- superseded checkpoints on final commit, invalidates stale search chunks, and emits NOTIFY.
CREATE OR REPLACE FUNCTION app_commit_fs_turn(
  p_workspace_id text,
  p_session_id text,
  p_turn_id text,
  p_checkpoint_seq integer,
  p_is_checkpoint boolean,
  p_message text,
  p_default_max_bytes bigint,
  p_mutations jsonb
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_ws fs_workspaces%ROWTYPE;
  v_existing_commit fs_commits%ROWTYPE;
  v_mut jsonb;
  v_op text;
  v_path text;
  v_from_path text;
  v_copy_source boolean;
  v_expected_present boolean;
  v_expected_hash text;
  v_src_expected_present boolean;
  v_src_expected_hash text;
  v_current fs_files%ROWTYPE;
  v_source fs_files%ROWTYPE;
  v_blob fs_blobs%ROWTYPE;
  v_sha256 text;
  v_client_byte_size bigint;
  v_byte_size bigint;
  v_mode integer;
  v_symlink_target text;
  v_commit_id bigint;
  v_new_used_bytes bigint;
  v_dest_exists boolean;
  v_blob_authorized boolean;
  v_pre_files jsonb;
  v_src_json jsonb;
  v_pre_dest_json jsonb;
  v_vacated_bytes bigint;
  v_req_sha text;
  v_claim record;
  v_cp_change record;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_workspace_id, 0));

  v_req_sha := encode(
    sha256(
      convert_to(
        COALESCE(p_message, '') || E'\n' || COALESCE(p_mutations, '[]'::jsonb)::text,
        'UTF8'
      )
    ),
    'hex'
  );

  INSERT INTO fs_workspaces (workspace_id, max_bytes)
  VALUES (p_workspace_id, COALESCE(p_default_max_bytes, 1073741824))
  ON CONFLICT (workspace_id) DO NOTHING;

  SELECT * INTO v_ws
  FROM fs_workspaces
  WHERE workspace_id = p_workspace_id
  FOR UPDATE;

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

  -- Reject duplicate target paths in a single commit batch
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(COALESCE(p_mutations, '[]'::jsonb)) m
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

  -- Pass 1: validate active path claims, CAS hashes, and workspace blob authorization
  FOR v_mut IN SELECT value FROM jsonb_array_elements(COALESCE(p_mutations, '[]'::jsonb))
  LOOP
    v_op := v_mut->>'op';
    v_path := v_mut->>'path';
    v_expected_present := COALESCE((v_mut->>'checkExpected')::boolean, false);
    v_expected_hash := v_mut->>'expectedSha256';

    FOR v_claim IN
      SELECT claim_id, session_id, pattern
      FROM fs_path_claims
      WHERE workspace_id = p_workspace_id
        AND session_id <> p_session_id
        AND expires_at > now()
    LOOP
      IF app_glob_matches(v_claim.pattern, '/' || v_path) THEN
        RETURN jsonb_build_object(
          'ok', false,
          'code', 'path_claimed',
          'path', v_path,
          'claimedBySession', v_claim.session_id,
          'pattern', v_claim.pattern
        );
      END IF;
      IF v_op = 'rename' AND NOT COALESCE((v_mut->>'copySource')::boolean, false) THEN
        v_from_path := v_mut->>'fromPath';
        IF v_from_path IS NOT NULL AND app_glob_matches(v_claim.pattern, '/' || v_from_path) THEN
          RETURN jsonb_build_object(
            'ok', false,
            'code', 'path_claimed',
            'path', v_from_path,
            'claimedBySession', v_claim.session_id,
            'pattern', v_claim.pattern
          );
        END IF;
      END IF;
    END LOOP;

    IF v_expected_present THEN
      SELECT * INTO v_current
      FROM fs_files
      WHERE workspace_id = p_workspace_id AND path = v_path;

      IF NOT FOUND THEN
        IF v_expected_hash IS NOT NULL THEN
          RETURN jsonb_build_object(
            'ok', false,
            'code', 'cas_conflict',
            'path', v_path,
            'expectedSha256', v_expected_hash,
            'actualSha256', NULL
          );
        END IF;
      ELSE
        IF v_expected_hash IS DISTINCT FROM v_current.sha256 THEN
          RETURN jsonb_build_object(
            'ok', false,
            'code', 'cas_conflict',
            'path', v_path,
            'expectedSha256', v_expected_hash,
            'actualSha256', v_current.sha256
          );
        END IF;
      END IF;
    END IF;

    IF v_op = 'rename' THEN
      v_from_path := v_mut->>'fromPath';
      SELECT * INTO v_source
      FROM fs_files
      WHERE workspace_id = p_workspace_id AND path = v_from_path;
      IF NOT FOUND THEN
        RETURN jsonb_build_object(
          'ok', false,
          'code', 'not_found',
          'path', v_from_path
        );
      END IF;

      v_src_expected_present := COALESCE((v_mut->>'checkSourceExpected')::boolean, false);
      v_src_expected_hash := v_mut->>'sourceExpectedSha256';
      IF v_src_expected_present AND v_src_expected_hash IS DISTINCT FROM v_source.sha256 THEN
        RETURN jsonb_build_object(
          'ok', false,
          'code', 'cas_conflict',
          'path', v_from_path,
          'expectedSha256', v_src_expected_hash,
          'actualSha256', v_source.sha256
        );
      END IF;

      -- Re-validate relative symlink target against destination path depth (prevents `ln -s ../x a/l; mv a/l l`)
      v_symlink_target := COALESCE(v_mut->>'symlinkTarget', v_source.symlink_target);
      IF v_symlink_target IS NOT NULL AND NOT app_is_valid_rel_symlink(v_path, v_symlink_target) THEN
        RETURN jsonb_build_object(
          'ok', false,
          'code', 'invalid_argument',
          'path', v_path,
          'message', format('symlink target %L escapes workspace root at destination %L', v_symlink_target, v_path)
        );
      END IF;

      -- Share-lock source blob row across transaction so two-phase GC cannot claim it mid-commit
      IF (v_mut->>'sha256') IS NULL THEN
        SELECT * INTO v_blob
        FROM fs_blobs
        WHERE sha256 = v_source.sha256
          AND gc_locked_until IS NULL
        FOR SHARE;

        IF NOT FOUND THEN
          RETURN jsonb_build_object(
            'ok', false,
            'code', 'not_found',
            'path', v_from_path
          );
        END IF;
      END IF;
    END IF;

    -- Validate server-side blob existence, workspace authorization, and authoritative byte_size
    IF v_op = 'write' OR (v_op = 'rename' AND (v_mut->>'sha256') IS NOT NULL) THEN
      v_symlink_target := v_mut->>'symlinkTarget';
      IF v_symlink_target IS NOT NULL AND NOT app_is_valid_rel_symlink(v_path, v_symlink_target) THEN
        RETURN jsonb_build_object(
          'ok', false,
          'code', 'invalid_argument',
          'path', v_path,
          'message', format('symlink target %L escapes workspace root at %L', v_symlink_target, v_path)
        );
      END IF;

      v_sha256 := v_mut->>'sha256';
      IF v_sha256 IS NULL THEN
        RETURN jsonb_build_object(
          'ok', false,
          'code', 'invalid_argument',
          'path', v_path,
          'message', 'write mutation requires sha256'
        );
      END IF;

      SELECT * INTO v_blob
      FROM fs_blobs
      WHERE sha256 = v_sha256
        AND gc_locked_until IS NULL
      FOR SHARE;

      IF NOT FOUND THEN
        RETURN jsonb_build_object(
          'ok', false,
          'code', 'not_found',
          'path', v_path
        );
      END IF;

      v_blob_authorized := EXISTS (
        SELECT 1 FROM fs_workspace_blobs wb
        WHERE wb.workspace_id = p_workspace_id AND wb.sha256 = v_sha256
      ) OR EXISTS (
        SELECT 1 FROM fs_files f
        WHERE f.workspace_id = p_workspace_id AND f.sha256 = v_sha256
      ) OR EXISTS (
        SELECT 1 FROM fs_commit_changes cc
        WHERE cc.workspace_id = p_workspace_id
          AND (cc.sha256 = v_sha256 OR cc.previous_sha256 = v_sha256)
      );

      IF NOT v_blob_authorized THEN
        RETURN jsonb_build_object(
          'ok', false,
          'code', 'not_found',
          'path', v_path
        );
      END IF;

      IF (v_mut->>'byteSize') IS NOT NULL THEN
        v_client_byte_size := (v_mut->>'byteSize')::bigint;
        IF v_client_byte_size <> v_blob.byte_size THEN
          RETURN jsonb_build_object(
            'ok', false,
            'code', 'invalid_argument',
            'path', v_path,
            'message', format('byteSize mismatch for %s: got %s, actual %s', v_sha256, v_client_byte_size, v_blob.byte_size)
          );
        END IF;
      END IF;
    END IF;
  END LOOP;

  -- Pass 2: apply inside a subtransaction so quota overflow rolls back cleanly
  BEGIN
    v_new_used_bytes := v_ws.used_bytes;

    INSERT INTO fs_commits (
      workspace_id,
      parent_commit_id,
      session_id,
      turn_id,
      checkpoint_seq,
      is_checkpoint,
      message,
      request_sha256
    ) VALUES (
      p_workspace_id,
      v_ws.head_commit_id,
      p_session_id,
      p_turn_id,
      p_checkpoint_seq,
      p_is_checkpoint,
      COALESCE(p_message, ''),
      v_req_sha
    )
    RETURNING commit_id INTO v_commit_id;

    -- Snapshot pre-batch fs_files state for all paths touched by p_mutations so chained
    -- renames (`mv f f.bak; mv f.new f`) and swaps (`a <-> b`) read intact pre-batch sources.
    SELECT COALESCE(jsonb_object_agg(f.path, to_jsonb(f)), '{}'::jsonb)
    INTO v_pre_files
    FROM fs_files f
    WHERE f.workspace_id = p_workspace_id
      AND f.path IN (
        SELECT m.value->>'path'
        FROM jsonb_array_elements(COALESCE(p_mutations, '[]'::jsonb)) m
        WHERE (m.value->>'path') IS NOT NULL
        UNION
        SELECT m.value->>'fromPath'
        FROM jsonb_array_elements(COALESCE(p_mutations, '[]'::jsonb)) m
        WHERE (m.value->>'fromPath') IS NOT NULL
      );

    -- Vacate all non-copy rename source paths before applying writes/renames into targets
    WITH vacated AS (
      DELETE FROM fs_files f
      WHERE f.workspace_id = p_workspace_id
        AND f.path IN (
          SELECT DISTINCT m.value->>'fromPath'
          FROM jsonb_array_elements(COALESCE(p_mutations, '[]'::jsonb)) m
          WHERE (m.value->>'op') = 'rename'
            AND NOT COALESCE((m.value->>'copySource')::boolean, false)
            AND (m.value->>'fromPath') IS NOT NULL
            AND (m.value->>'fromPath') <> (m.value->>'path')
        )
      RETURNING f.byte_size
    )
    SELECT COALESCE(SUM(byte_size), 0)::bigint INTO v_vacated_bytes FROM vacated;
    v_new_used_bytes := v_new_used_bytes - v_vacated_bytes;

    FOR v_mut IN SELECT value FROM jsonb_array_elements(COALESCE(p_mutations, '[]'::jsonb))
    LOOP
      v_op := v_mut->>'op';
      v_path := v_mut->>'path';
      v_pre_dest_json := v_pre_files->v_path;

      IF v_op = 'write' THEN
        v_sha256 := v_mut->>'sha256';
        SELECT * INTO v_blob FROM fs_blobs WHERE sha256 = v_sha256;
        v_byte_size := v_blob.byte_size;
        v_symlink_target := v_mut->>'symlinkTarget';
        v_mode := COALESCE(
          (v_mut->>'mode')::integer,
          CASE WHEN v_symlink_target IS NOT NULL THEN 41471 ELSE 420 END
        );

        SELECT * INTO v_current
        FROM fs_files
        WHERE workspace_id = p_workspace_id AND path = v_path;
        v_dest_exists := FOUND;

        IF v_dest_exists THEN
          v_new_used_bytes := v_new_used_bytes - v_current.byte_size + v_byte_size;
        ELSE
          v_new_used_bytes := v_new_used_bytes + v_byte_size;
        END IF;

        INSERT INTO fs_files (
          workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
        ) VALUES (
          p_workspace_id, v_path, v_sha256, v_byte_size, v_mode, v_symlink_target, v_commit_id, now()
        )
        ON CONFLICT (workspace_id, path) DO UPDATE SET
          sha256 = EXCLUDED.sha256,
          byte_size = EXCLUDED.byte_size,
          mode = EXCLUDED.mode,
          symlink_target = EXCLUDED.symlink_target,
          commit_id = EXCLUDED.commit_id,
          updated_at = now();

        INSERT INTO fs_workspace_blobs (workspace_id, sha256, pending_until)
        VALUES (p_workspace_id, v_sha256, NULL)
        ON CONFLICT (workspace_id, sha256) DO UPDATE SET pending_until = NULL;

        UPDATE fs_blobs
        SET pending_until = NULL
        WHERE sha256 = v_sha256;

        INSERT INTO fs_commit_changes (
          commit_id, workspace_id, path, previous_path, op, sha256, previous_sha256, mode, symlink_target, byte_size, is_coalesced, physical_op
        ) VALUES (
          v_commit_id,
          p_workspace_id,
          v_path,
          NULL,
          'write',
          v_sha256,
          v_pre_dest_json->>'sha256',
          v_mode,
          v_symlink_target,
          v_byte_size,
          false,
          NULL
        )
        ON CONFLICT (commit_id, path) DO UPDATE SET
          op = 'write',
          sha256 = EXCLUDED.sha256,
          mode = EXCLUDED.mode,
          symlink_target = EXCLUDED.symlink_target,
          byte_size = EXCLUDED.byte_size,
          is_coalesced = false,
          physical_op = NULL;

      ELSIF v_op = 'delete' THEN
        SELECT * INTO v_current
        FROM fs_files
        WHERE workspace_id = p_workspace_id AND path = v_path;

        IF FOUND THEN
          v_new_used_bytes := v_new_used_bytes - v_current.byte_size;

          DELETE FROM fs_files
          WHERE workspace_id = p_workspace_id AND path = v_path;
        END IF;

        IF v_pre_dest_json IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM fs_commit_changes cc
          WHERE cc.commit_id = v_commit_id AND cc.path = v_path AND cc.op <> 'delete'
        ) THEN
          INSERT INTO fs_commit_changes (
            commit_id, workspace_id, path, previous_path, op, sha256, previous_sha256, mode, symlink_target, byte_size, is_coalesced, physical_op
          ) VALUES (
            v_commit_id,
            p_workspace_id,
            v_path,
            NULL,
            'delete',
            NULL,
            v_pre_dest_json->>'sha256',
            COALESCE((v_pre_dest_json->>'mode')::integer, 420),
            v_pre_dest_json->>'symlink_target',
            0,
            false,
            NULL
          )
          ON CONFLICT (commit_id, path) DO UPDATE SET
            op = 'delete',
            sha256 = NULL,
            previous_sha256 = COALESCE(fs_commit_changes.previous_sha256, EXCLUDED.previous_sha256),
            byte_size = 0,
            is_coalesced = false,
            physical_op = NULL;
        END IF;

      ELSIF v_op = 'rename' THEN
        v_from_path := v_mut->>'fromPath';
        v_copy_source := COALESCE((v_mut->>'copySource')::boolean, false);
        v_src_json := v_pre_files->v_from_path;

        IF v_src_json IS NULL THEN
          RAISE EXCEPTION 'BRAINFS_NOT_FOUND:%', v_from_path;
        END IF;

        SELECT * INTO v_current
        FROM fs_files
        WHERE workspace_id = p_workspace_id AND path = v_path;
        v_dest_exists := FOUND;

        IF (v_mut->>'sha256') IS NOT NULL THEN
          v_sha256 := v_mut->>'sha256';
          SELECT * INTO v_blob FROM fs_blobs WHERE sha256 = v_sha256;
          v_byte_size := v_blob.byte_size;
        ELSE
          v_sha256 := v_src_json->>'sha256';
          v_byte_size := (v_src_json->>'byte_size')::bigint;
        END IF;

        IF v_dest_exists THEN
          v_new_used_bytes := v_new_used_bytes - v_current.byte_size + v_byte_size;
        ELSE
          v_new_used_bytes := v_new_used_bytes + v_byte_size;
        END IF;

        INSERT INTO fs_files (
          workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
        ) VALUES (
          p_workspace_id,
          v_path,
          v_sha256,
          v_byte_size,
          COALESCE((v_mut->>'mode')::integer, (v_src_json->>'mode')::integer),
          COALESCE(v_mut->>'symlinkTarget', v_src_json->>'symlink_target'),
          v_commit_id,
          now()
        )
        ON CONFLICT (workspace_id, path) DO UPDATE SET
          sha256 = EXCLUDED.sha256,
          byte_size = EXCLUDED.byte_size,
          mode = EXCLUDED.mode,
          symlink_target = EXCLUDED.symlink_target,
          commit_id = EXCLUDED.commit_id,
          updated_at = now();

        INSERT INTO fs_workspace_blobs (workspace_id, sha256, pending_until)
        VALUES (p_workspace_id, v_sha256, NULL)
        ON CONFLICT (workspace_id, sha256) DO UPDATE SET pending_until = NULL;

        UPDATE fs_blobs
        SET pending_until = NULL
        WHERE sha256 = v_sha256;

        INSERT INTO fs_commit_changes (
          commit_id, workspace_id, path, previous_path, op, sha256, previous_sha256, mode, symlink_target, byte_size, is_coalesced, physical_op
        ) VALUES (
          v_commit_id,
          p_workspace_id,
          v_path,
          v_from_path,
          'rename',
          v_sha256,
          COALESCE(v_pre_dest_json->>'sha256', v_src_json->>'sha256'),
          COALESCE((v_mut->>'mode')::integer, (v_src_json->>'mode')::integer),
          COALESCE(v_mut->>'symlinkTarget', v_src_json->>'symlink_target'),
          v_byte_size,
          false,
          NULL
        )
        ON CONFLICT (commit_id, path) DO UPDATE SET
          previous_path = COALESCE(fs_commit_changes.previous_path, EXCLUDED.previous_path),
          op = 'rename',
          sha256 = EXCLUDED.sha256,
          mode = EXCLUDED.mode,
          symlink_target = EXCLUDED.symlink_target,
          byte_size = EXCLUDED.byte_size,
          is_coalesced = false,
          physical_op = NULL;
      END IF;
    END LOOP;

    -- Enforce POSIX file/directory prefix exclusivity: no file or symlink may coexist with
    -- an ancestor file/symlink or descendant file/symlink in fs_files (prevents symlink-directory
    -- traversal chains when materializing onto host filesystems).
    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements(COALESCE(p_mutations, '[]'::jsonb)) m
      JOIN fs_files other
        ON other.workspace_id = p_workspace_id
       AND (m.value->>'op') <> 'delete'
       AND other.path <> (m.value->>'path')
       AND (
         ((m.value->>'path') LIKE replace(replace(replace(other.path, '\', '\\'), '%', '\%'), '_', '\_') || '/%' ESCAPE '\')
         OR
         (other.path LIKE replace(replace(replace(m.value->>'path', '\', '\\'), '%', '\%'), '_', '\_') || '/%' ESCAPE '\')
       )
    ) THEN
      RAISE EXCEPTION 'BRAINFS_INVALID_ARGUMENT:%', 'path conflicts with an existing file or symlink prefix in workspace';
    END IF;

    -- When finishing a turn (checkpoint_seq = 0), coalesce non-overridden checkpoint changes
    -- for turn-level file_history (marked is_coalesced = true or physical_op preserved so
    -- physical SSE/mount replication replays each checkpoint at its true causal commit_id).
    IF p_checkpoint_seq = 0 THEN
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
            commit_id, workspace_id, path, previous_path, op, sha256, previous_sha256, mode, symlink_target, byte_size, is_coalesced, physical_op
          ) VALUES (
            v_commit_id,
            p_workspace_id,
            v_cp_change.path,
            v_cp_change.previous_path,
            v_cp_change.op,
            v_cp_change.sha256,
            v_cp_change.previous_sha256,
            v_cp_change.mode,
            v_cp_change.symlink_target,
            v_cp_change.byte_size,
            true,
            NULL
          );
        END IF;
      END LOOP;
    END IF;

    IF v_new_used_bytes > v_ws.max_bytes THEN
      RAISE EXCEPTION 'BRAINFS_QUOTA_EXCEEDED:%:%', v_new_used_bytes, v_ws.max_bytes;
    END IF;

    IF p_checkpoint_seq = 0 THEN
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

    -- Invalidate stale hybrid search chunks when mutated or renamed paths change
    IF to_regclass('public.fs_chunks') IS NOT NULL THEN
      DELETE FROM fs_chunks ch
      WHERE ch.workspace_id = p_workspace_id
        AND ch.path IN (
          SELECT cc.path FROM fs_commit_changes cc WHERE cc.commit_id = v_commit_id
          UNION
          SELECT cc.previous_path FROM fs_commit_changes cc WHERE cc.commit_id = v_commit_id AND cc.previous_path IS NOT NULL
        );
    END IF;

    -- Keep fs_blobs.ref_count synchronized for touched digests
    UPDATE fs_blobs b
    SET ref_count = (
      (SELECT count(*) FROM fs_files f WHERE f.sha256 = b.sha256)
      + (SELECT count(*) FROM fs_commit_changes cc WHERE cc.sha256 = b.sha256 OR cc.previous_sha256 = b.sha256)
    )
    WHERE b.sha256 IN (
      SELECT DISTINCT x.sha FROM (
        SELECT cc.sha256 AS sha FROM fs_commit_changes cc WHERE cc.commit_id = v_commit_id AND cc.sha256 IS NOT NULL
        UNION ALL
        SELECT cc.previous_sha256 AS sha FROM fs_commit_changes cc WHERE cc.commit_id = v_commit_id AND cc.previous_sha256 IS NOT NULL
        UNION ALL
        SELECT kv.value->>'sha256' AS sha FROM jsonb_each(v_pre_files) kv WHERE (kv.value->>'sha256') IS NOT NULL
      ) x
    );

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
      IF SQLERRM LIKE 'BRAINFS_QUOTA_EXCEEDED:%' THEN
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
          'path', split_part(SQLERRM, ':', 2)
        );
      ELSIF SQLERRM LIKE 'BRAINFS_INVALID_ARGUMENT:%' THEN
        RETURN jsonb_build_object(
          'ok', false,
          'code', 'invalid_argument',
          'path', '',
          'message', substring(SQLERRM from length('BRAINFS_INVALID_ARGUMENT:') + 1)
        );
      ELSE
        RAISE;
      END IF;
  END;
END;
$$;

CREATE OR REPLACE FUNCTION app_static_glob_prefix(p_pat text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_parts text[];
  v_acc text[] := ARRAY[]::text[];
  v_seg text;
BEGIN
  v_parts := string_to_array(trim(leading '/' from p_pat), '/');
  IF v_parts IS NULL THEN
    RETURN '/';
  END IF;
  FOREACH v_seg IN ARRAY v_parts LOOP
    IF v_seg = '' THEN
      CONTINUE;
    END IF;
    IF v_seg ~ '[\*\?\[\{]' THEN
      EXIT;
    END IF;
    v_acc := array_append(v_acc, v_seg);
  END LOOP;
  IF array_length(v_acc, 1) IS NULL THEN
    RETURN '/';
  END IF;
  RETURN '/' || array_to_string(v_acc, '/');
END;
$$;

CREATE OR REPLACE FUNCTION app_patterns_overlap(p_a text, p_b text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_a_wild boolean;
  v_b_wild boolean;
  v_pref_a text;
  v_pref_b text;
BEGIN
  IF p_a = p_b THEN
    RETURN true;
  END IF;
  v_a_wild := p_a ~ '[\*\?\[\{]';
  v_b_wild := p_b ~ '[\*\?\[\{]';
  IF NOT v_b_wild AND app_glob_matches(p_a, p_b) THEN
    RETURN true;
  END IF;
  IF NOT v_a_wild AND app_glob_matches(p_b, p_a) THEN
    RETURN true;
  END IF;
  IF v_a_wild AND v_b_wild THEN
    v_pref_a := app_static_glob_prefix(p_a);
    v_pref_b := app_static_glob_prefix(p_b);
    IF v_pref_a = '/' OR v_pref_b = '/' OR v_pref_a = v_pref_b THEN
      RETURN true;
    END IF;
    IF left(v_pref_a, length(v_pref_b) + 1) = v_pref_b || '/'
       OR left(v_pref_b, length(v_pref_a) + 1) = v_pref_a || '/' THEN
      RETURN true;
    END IF;
  END IF;
  RETURN false;
END;
$$;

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
  v_req_pat text;
  v_held record;
  v_expires_at timestamptz;
  v_created jsonb := '[]'::jsonb;
  v_row fs_path_claims%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_workspace_id, 0));

  INSERT INTO fs_workspaces (workspace_id)
  VALUES (p_workspace_id)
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

  RETURN jsonb_build_object('ok', true, 'claims', v_created);
END;
$$;

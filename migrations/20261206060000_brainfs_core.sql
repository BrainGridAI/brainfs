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
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fs_blobs_tier_check CHECK (
    (byte_size <= 262144 AND content IS NOT NULL AND storage_key IS NULL)
    OR (byte_size > 262144 AND content IS NULL AND storage_key IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS fs_workspaces (
  workspace_id text PRIMARY KEY CHECK (btrim(workspace_id) <> ''),
  max_bytes bigint NOT NULL DEFAULT 1073741824 CHECK (max_bytes >= 0),
  used_bytes bigint NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  head_commit_id bigint NOT NULL DEFAULT 0 CHECK (head_commit_id >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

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
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, session_id, turn_id, checkpoint_seq)
);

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
BEGIN
  v_norm_pat := CASE WHEN left(p_pattern, 1) = '/' THEN p_pattern ELSE '/' || p_pattern END;
  v_norm_path := CASE WHEN left(p_abs_path, 1) = '/' THEN p_abs_path ELSE '/' || p_abs_path END;

  IF right(v_norm_pat, 3) = '/**' THEN
    IF v_norm_path = left(v_norm_pat, length(v_norm_pat) - 3)
       OR left(v_norm_path, length(v_norm_pat) - 2) = left(v_norm_pat, length(v_norm_pat) - 2) THEN
      RETURN true;
    END IF;
  END IF;

  v_len := length(v_norm_pat);
  WHILE v_i <= v_len LOOP
    v_ch := substr(v_norm_pat, v_i, 1);
    v_next := CASE WHEN v_i < v_len THEN substr(v_norm_pat, v_i + 1, 1) ELSE '' END;
    IF v_ch = '*' AND v_next = '*' THEN
      v_rx := v_rx || '.*';
      v_i := v_i + 2;
    ELSIF v_ch = '*' THEN
      v_rx := v_rx || '[^/]*';
      v_i := v_i + 1;
    ELSIF v_ch = '?' THEN
      v_rx := v_rx || '[^/]';
      v_i := v_i + 1;
    ELSIF v_ch IN ('.', '+', '(', ')', '[', ']', '{', '}', '^', '$', '|', '\') THEN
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

-- Atomic per-workspace turn / checkpoint commit RPC.
-- Serializes writers per workspace via pg_advisory_xact_lock, enforces idempotency on
-- (workspace_id, session_id, turn_id, checkpoint_seq), checks expected_hash CAS across
-- every mutated path, enforces max_bytes quota across writes and renames, and emits a
-- Postgres NOTIFY payload for live Mount Gateway SSE fan-out.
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
  v_current fs_files%ROWTYPE;
  v_source fs_files%ROWTYPE;
  v_sha256 text;
  v_byte_size bigint;
  v_mode integer;
  v_symlink_target text;
  v_commit_id bigint;
  v_new_used_bytes bigint;
  v_dest_exists boolean;
  v_claim record;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_workspace_id, 0));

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
    RETURN jsonb_build_object(
      'ok', true,
      'idempotent', true,
      'commitId', v_existing_commit.commit_id,
      'parentCommitId', v_existing_commit.parent_commit_id,
      'headCommitId', v_ws.head_commit_id,
      'usedBytes', v_ws.used_bytes
    );
  END IF;

  -- Pass 1: validate active path claims and Compare-And-Set expected_hash on every mutation before writing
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
      message
    ) VALUES (
      p_workspace_id,
      v_ws.head_commit_id,
      p_session_id,
      p_turn_id,
      p_checkpoint_seq,
      p_is_checkpoint,
      COALESCE(p_message, '')
    )
    RETURNING commit_id INTO v_commit_id;

    FOR v_mut IN SELECT value FROM jsonb_array_elements(COALESCE(p_mutations, '[]'::jsonb))
    LOOP
      v_op := v_mut->>'op';
      v_path := v_mut->>'path';

      IF v_op = 'write' THEN
        v_sha256 := v_mut->>'sha256';
        v_byte_size := (v_mut->>'byteSize')::bigint;
        v_mode := COALESCE((v_mut->>'mode')::integer, 420);
        v_symlink_target := v_mut->>'symlinkTarget';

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

        UPDATE fs_blobs
        SET ref_count = ref_count + 2,
            pending_until = NULL
        WHERE sha256 = v_sha256;

        INSERT INTO fs_commit_changes (
          commit_id, workspace_id, path, previous_path, op, sha256, previous_sha256, mode, symlink_target, byte_size
        ) VALUES (
          v_commit_id,
          p_workspace_id,
          v_path,
          NULL,
          'write',
          v_sha256,
          CASE WHEN v_dest_exists THEN v_current.sha256 ELSE NULL END,
          v_mode,
          v_symlink_target,
          v_byte_size
        )
        ON CONFLICT (commit_id, path) DO UPDATE SET
          op = 'write',
          sha256 = EXCLUDED.sha256,
          mode = EXCLUDED.mode,
          symlink_target = EXCLUDED.symlink_target,
          byte_size = EXCLUDED.byte_size;

      ELSIF v_op = 'delete' THEN
        SELECT * INTO v_current
        FROM fs_files
        WHERE workspace_id = p_workspace_id AND path = v_path;

        IF FOUND THEN
          v_new_used_bytes := v_new_used_bytes - v_current.byte_size;

          DELETE FROM fs_files
          WHERE workspace_id = p_workspace_id AND path = v_path;

          INSERT INTO fs_commit_changes (
            commit_id, workspace_id, path, previous_path, op, sha256, previous_sha256, mode, symlink_target, byte_size
          ) VALUES (
            v_commit_id, p_workspace_id, v_path, NULL, 'delete', NULL, v_current.sha256, v_current.mode, v_current.symlink_target, 0
          )
          ON CONFLICT (commit_id, path) DO UPDATE SET
            op = 'delete',
            sha256 = NULL,
            previous_sha256 = COALESCE(fs_commit_changes.previous_sha256, EXCLUDED.previous_sha256),
            byte_size = 0;
        END IF;

      ELSIF v_op = 'rename' THEN
        v_from_path := v_mut->>'fromPath';
        v_copy_source := COALESCE((v_mut->>'copySource')::boolean, false);

        SELECT * INTO v_source
        FROM fs_files
        WHERE workspace_id = p_workspace_id AND path = v_from_path;

        IF NOT FOUND THEN
          RAISE EXCEPTION 'BRAINFS_NOT_FOUND:%', v_from_path;
        END IF;

        SELECT * INTO v_current
        FROM fs_files
        WHERE workspace_id = p_workspace_id AND path = v_path;
        v_dest_exists := FOUND;

        v_byte_size := COALESCE((v_mut->>'byteSize')::bigint, v_source.byte_size);
        IF v_from_path = v_path THEN
          v_new_used_bytes := v_new_used_bytes - v_source.byte_size + v_byte_size;
        ELSIF v_copy_source THEN
          v_new_used_bytes := v_new_used_bytes
            - (CASE WHEN v_dest_exists THEN v_current.byte_size ELSE 0 END)
            + v_byte_size;
        ELSE
          v_new_used_bytes := v_new_used_bytes
            - v_source.byte_size
            - (CASE WHEN v_dest_exists THEN v_current.byte_size ELSE 0 END)
            + v_byte_size;
        END IF;

        IF NOT v_copy_source AND v_from_path <> v_path THEN
          DELETE FROM fs_files
          WHERE workspace_id = p_workspace_id AND path = v_from_path;
        END IF;

        INSERT INTO fs_files (
          workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
        ) VALUES (
          p_workspace_id,
          v_path,
          COALESCE(v_mut->>'sha256', v_source.sha256),
          v_byte_size,
          COALESCE((v_mut->>'mode')::integer, v_source.mode),
          COALESCE(v_mut->>'symlinkTarget', v_source.symlink_target),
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

        INSERT INTO fs_commit_changes (
          commit_id, workspace_id, path, previous_path, op, sha256, previous_sha256, mode, symlink_target, byte_size
        ) VALUES (
          v_commit_id,
          p_workspace_id,
          v_path,
          v_from_path,
          'rename',
          COALESCE(v_mut->>'sha256', v_source.sha256),
          COALESCE(CASE WHEN v_dest_exists THEN v_current.sha256 ELSE NULL END, v_source.sha256),
          COALESCE((v_mut->>'mode')::integer, v_source.mode),
          COALESCE(v_mut->>'symlinkTarget', v_source.symlink_target),
          v_byte_size
        )
        ON CONFLICT (commit_id, path) DO UPDATE SET
          previous_path = EXCLUDED.previous_path,
          op = 'rename',
          sha256 = EXCLUDED.sha256,
          mode = EXCLUDED.mode,
          symlink_target = EXCLUDED.symlink_target,
          byte_size = EXCLUDED.byte_size;
      END IF;
    END LOOP;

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
      ELSE
        RAISE;
      END IF;
  END;
END;
$$;

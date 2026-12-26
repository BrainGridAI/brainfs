use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use chrono::{DateTime, Duration, Utc};
use deadpool_postgres::{Config as PoolConfig, ManagerConfig, Pool, RecyclingMethod, Runtime};
use rustls::ClientConfig;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Mutex as AsyncMutex;
use tokio_postgres::NoTls;
use tokio_postgres_rustls::MakeRustlsConnect;
use uuid::Uuid;

use crate::claims::{
    PathClaim, normalize_claim_pattern, pattern_matches_abs_path, patterns_overlap,
};
use crate::history::{CommitChange, CommitEvent, CommitSummary, FileRevision};
use crate::pins::{
    PinResult, PinnedBlob, UNPIN_SCOPE_BATCH, blob_not_found, envelope_before, envelope_count,
    parse_pin_result, parse_pinned_list, validate_batch, validate_digest, validate_list_args,
    validate_scope, verify_pinned_bytes,
};
use crate::search::{
    ChunkInput, SearchHit, SearchScope, cosine_similarity, format_pgvector_literal,
    normalize_embedding_1536, rrf_fuse,
};
use crate::vfs::{MODE_FILE_DEFAULT, sha256_hex};
use crate::{BrainFsError, K1_INLINE_BLOB_THRESHOLD};

/// One schema migration of `migrations/`, in apply order.
#[derive(Debug, Clone, Copy)]
pub struct Migration {
    /// The file name without `.sql`, recorded in `fs_schema_migrations`.
    pub version: &'static str,
    pub sql: &'static str,
    /// Applied only when the host asks for search (`withSearch`).
    pub search_only: bool,
    /// A SQL expression that is true when a database migrated before `fs_schema_migrations`
    /// existed already holds this migration's objects.
    pub present_probe: &'static str,
}

/// Names a migration once: the version is the file name, so the two cannot disagree.
macro_rules! migration {
    ($version:literal, search_only: $search:expr, present_probe: $probe:literal) => {
        Migration {
            version: $version,
            sql: include_str!(concat!("../../../migrations/", $version, ".sql")),
            search_only: $search,
            present_probe: $probe,
        }
    };
}

/// Every migration in apply order: the one list both migrate paths read.
pub const MIGRATIONS: &[Migration] = &[
    migration!("20261206060000_brainfs_core", search_only: false,
        present_probe: "to_regclass('fs_blobs') IS NOT NULL"),
    migration!("20261206060001_brainfs_search", search_only: true,
        present_probe: "to_regclass('fs_chunks') IS NOT NULL"),
    migration!("20261206221023_perf_bulk_ops", search_only: false,
        present_probe: "to_regprocedure('app_ancestor_prefixes(text[])') IS NOT NULL"),
    migration!("20261207101551_blob_pins", search_only: false,
        present_probe: "to_regclass('fs_blob_pins') IS NOT NULL"),
    migration!("20261207145518_workspace_rpcs", search_only: false,
        present_probe: "to_regprocedure('app_enter_workspace(text)') IS NOT NULL"),
    migration!("20261224160822_path_tombstones", search_only: false,
        present_probe: "to_regclass('fs_path_tombstones') IS NOT NULL"),
    // CREATE OR REPLACE of one function: applying it again is safe, so no probe marks it present.
    migration!("20261224165141_twin_glob_and_symlink", search_only: false,
        present_probe: "false"),
];

/// The migrations a host applies, in order.
pub fn migration_steps(with_search: bool) -> impl Iterator<Item = &'static Migration> {
    MIGRATIONS
        .iter()
        .filter(move |m| with_search || !m.search_only)
}

pub const CORE_MIGRATION_SQL: &str = MIGRATIONS[0].sql;
pub const SEARCH_MIGRATION_SQL: &str = MIGRATIONS[1].sql;
pub const PERF_MIGRATION_SQL: &str = MIGRATIONS[2].sql;
pub const PINS_MIGRATION_SQL: &str = MIGRATIONS[3].sql;
pub const PINS_MIGRATION_VERSION: &str = MIGRATIONS[3].version;
pub const WORKSPACE_RPCS_MIGRATION_SQL: &str = MIGRATIONS[4].sql;
/// The opt-in row-level security migration. It is not in `MIGRATIONS`: it runs only with
/// `withRls`, or again once its ledger row exists.
pub const WORKSPACE_RLS_MIGRATION_SQL: &str =
    include_str!("../../../migrations/20261207145519_workspace_rls.sql");

/// Ledger version of the opt-in row-level security migration.
pub const RLS_MIGRATION_VERSION: &str = "20261207145519_workspace_rls";

/// Options for [`BrainFsStore::migrate_with_options`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MigrateOptions {
    /// Also install the pgvector + tsvector hybrid search table (`fs_chunks`).
    pub with_search: bool,
    /// Enable Postgres 16+ workspace row-level security. Once enabled on a database it
    /// stays enabled: later migrations re-apply it even when this is `false`.
    pub with_rls: bool,
}

/// Builds the single-statement migration script that both `PostgresStore` and the
/// `dbAdapter` store run. One `DO` block keeps the whole migration on one connection and
/// in one transaction, even through a pooled `dbAdapter.query`.
pub fn build_migration_script(opts: MigrateOptions) -> String {
    let steps: Vec<(&str, &str)> = migration_steps(opts.with_search)
        .map(|m| (m.version, m.sql))
        .collect();
    // A database migrated by 0.1.0 through dbAdapter has no ledger rows: record the
    // migrations whose objects exist, so their SQL is not sent again. The versions and probes
    // are compile-time constants of MIGRATIONS, never input.
    let present = MIGRATIONS
        .iter()
        .map(|m| format!("('{}', {})", m.version, m.present_probe))
        .collect::<Vec<_>>()
        .join(", ");

    let mut out = String::with_capacity(
        steps.iter().map(|(_, sql)| sql.len()).sum::<usize>()
            + WORKSPACE_RLS_MIGRATION_SQL.len()
            + 4096,
    );
    out.push_str(
        "DO $bfs_migrate$
DECLARE
  v_caller text := current_user;
  v_prev_role text := pg_catalog.current_setting('role');
  v_admin_owned boolean := false;
  v_rls boolean := false;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('brainfs_schema_migrate', 0));
  IF to_regclass('fs_schema_migrations') IS NULL THEN
    CREATE TABLE fs_schema_migrations (
      version text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  END IF;
",
    );
    out.push_str(&format!(
        "  IF NOT EXISTS (SELECT 1 FROM fs_schema_migrations) THEN
    INSERT INTO fs_schema_migrations (version)
    SELECT v FROM (VALUES {present}) AS present(v, ok) WHERE ok
    ON CONFLICT (version) DO NOTHING;
  END IF;
"
    ));
    if opts.with_search {
        out.push_str(
            "  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'vector') THEN
    CREATE EXTENSION IF NOT EXISTS vector;
  END IF;
",
        );
    }
    out.push_str(
        "  SELECT pg_catalog.pg_get_userbyid(c.relowner) = 'brainfs_admin' INTO v_admin_owned
  FROM pg_catalog.pg_class c WHERE c.oid = to_regclass('fs_schema_migrations');
  IF COALESCE(v_admin_owned, false) THEN
    IF NOT pg_catalog.pg_has_role(v_caller, 'brainfs_admin', 'SET') THEN
      RAISE EXCEPTION USING
        ERRCODE = '42501',
        MESSAGE = pg_catalog.format('brainfs: row-level security is on, so migrate runs as brainfs_admin, and role %s cannot assume it. ', v_caller)
          || pg_catalog.format('Ask a database administrator to run: GRANT brainfs_admin TO %I WITH INHERIT FALSE, SET TRUE;', v_caller);
    END IF;
    PERFORM pg_catalog.set_config('role', 'brainfs_admin', true);
  END IF;
",
    );
    for (idx, (version, sql)) in steps.iter().enumerate() {
        let tag = format!("$bfs_step_{idx}$");
        // Checked in release builds too: a migration that held its own quote tag would end
        // the dollar quote early and run the rest of its text as top-level SQL.
        assert!(
            !sql.contains(&tag) && !sql.contains("$bfs_migrate$"),
            "migration {version} contains a quote tag of the migration script"
        );
        out.push_str(&format!(
            "  IF NOT EXISTS (SELECT 1 FROM fs_schema_migrations WHERE version = '{version}') THEN
    EXECUTE {tag}{sql}{tag};
    INSERT INTO fs_schema_migrations (version) VALUES ('{version}') ON CONFLICT DO NOTHING;
  END IF;
"
        ));
    }
    let rls_tag = "$bfs_step_rls$";
    assert!(
        !WORKSPACE_RLS_MIGRATION_SQL.contains(rls_tag)
            && !WORKSPACE_RLS_MIGRATION_SQL.contains("$bfs_migrate$"),
        "the RLS migration contains a quote tag of the migration script"
    );
    out.push_str(&format!(
        "  v_rls := EXISTS (SELECT 1 FROM fs_schema_migrations WHERE version = '{RLS_MIGRATION_VERSION}');
  IF {with_rls} OR v_rls THEN
    EXECUTE {rls_tag}{rls_sql}{rls_tag};
    PERFORM pg_catalog.set_config('role', v_prev_role, true);
    PERFORM app_ensure_brainfs_rls(v_caller);
    INSERT INTO fs_schema_migrations (version) VALUES ('{RLS_MIGRATION_VERSION}') ON CONFLICT DO NOTHING;
  END IF;
  PERFORM pg_catalog.set_config('role', v_prev_role, true);
END
$bfs_migrate$",
        with_rls = if opts.with_rls { "true" } else { "false" },
        rls_sql = WORKSPACE_RLS_MIGRATION_SQL,
    ));
    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStat {
    pub workspace_id: String,
    pub max_bytes: u64,
    pub used_bytes: u64,
    pub head_commit_id: i64,
    #[serde(default)]
    pub pruned_through_commit_id: i64,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub workspace_id: String,
    pub path: String,
    pub sha256: String,
    pub byte_size: u64,
    pub mode: i32,
    pub symlink_target: Option<String>,
    pub commit_id: i64,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobInfo {
    pub sha256: String,
    pub byte_size: u64,
    pub inline_bytes: usize,
    pub storage_key: Option<String>,
    pub ref_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawMutation {
    pub op: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_path: Option<String>,
    #[serde(default)]
    pub copy_source: bool,
    #[serde(default)]
    pub check_expected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub check_source_expected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_expected_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub byte_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symlink_target: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitTurnInput {
    pub workspace_id: String,
    pub session_id: String,
    pub turn_id: String,
    pub checkpoint_seq: i32,
    pub is_checkpoint: bool,
    pub message: String,
    pub default_max_bytes: u64,
    pub mutations: Vec<RawMutation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_commit_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitTurnOutcome {
    pub commit_id: i64,
    pub parent_commit_id: i64,
    pub head_commit_id: i64,
    pub used_bytes: u64,
    pub idempotent: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewaySessionRecord {
    pub workspace_id: String,
    pub session_id: String,
    pub max_expires_at: DateTime<Utc>,
    pub revoked_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GcResult {
    pub deleted_blobs: Vec<String>,
}

#[async_trait]
pub trait ObjectStoreBackend: Send + Sync {
    async fn put(&self, key: &str, bytes: &[u8]) -> Result<(), BrainFsError>;
    async fn get(
        &self,
        key: &str,
        range: Option<(u64, u64)>,
    ) -> Result<Option<Vec<u8>>, BrainFsError>;
    async fn delete(&self, key: &str) -> Result<(), BrainFsError>;
}

#[derive(Default)]
pub struct MemoryObjectStore {
    objects: RwLock<BTreeMap<String, Vec<u8>>>,
}

impl MemoryObjectStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn keys(&self) -> Vec<String> {
        self.objects
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .cloned()
            .collect()
    }
}

#[async_trait]
impl ObjectStoreBackend for MemoryObjectStore {
    async fn put(&self, key: &str, bytes: &[u8]) -> Result<(), BrainFsError> {
        let mut guard = self.objects.write().unwrap_or_else(|e| e.into_inner());
        guard.insert(key.to_string(), bytes.to_vec());
        Ok(())
    }

    async fn get(
        &self,
        key: &str,
        range: Option<(u64, u64)>,
    ) -> Result<Option<Vec<u8>>, BrainFsError> {
        let guard = self.objects.read().unwrap_or_else(|e| e.into_inner());
        let Some(full) = guard.get(key) else {
            return Ok(None);
        };
        Ok(Some(slice_range(full, range)))
    }

    async fn delete(&self, key: &str) -> Result<(), BrainFsError> {
        let mut guard = self.objects.write().unwrap_or_else(|e| e.into_inner());
        guard.remove(key);
        Ok(())
    }
}

pub struct LocalDirObjectStore {
    root: PathBuf,
}

impl LocalDirObjectStore {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    fn key_path(&self, key: &str) -> Result<PathBuf, BrainFsError> {
        if key.is_empty() || key.contains('/') || key.contains('\\') || key.contains("..") {
            return Err(BrainFsError::InvalidArgument(format!(
                "invalid object storage key '{key}'"
            )));
        }
        Ok(self.root.join(key))
    }
}

#[async_trait]
impl ObjectStoreBackend for LocalDirObjectStore {
    async fn put(&self, key: &str, bytes: &[u8]) -> Result<(), BrainFsError> {
        tokio::fs::create_dir_all(&self.root)
            .await
            .map_err(|e| BrainFsError::Storage(format!("create object dir failed: {e}")))?;
        let dest = self.key_path(key)?;
        let tmp = self.root.join(format!(".tmp-{key}-{}", Uuid::new_v4()));
        tokio::fs::write(&tmp, bytes)
            .await
            .map_err(|e| BrainFsError::Storage(format!("write object temp failed: {e}")))?;
        tokio::fs::rename(&tmp, &dest)
            .await
            .map_err(|e| BrainFsError::Storage(format!("rename object temp failed: {e}")))?;
        Ok(())
    }

    async fn get(
        &self,
        key: &str,
        range: Option<(u64, u64)>,
    ) -> Result<Option<Vec<u8>>, BrainFsError> {
        let path = self.key_path(key)?;
        match tokio::fs::read(&path).await {
            Ok(bytes) => Ok(Some(slice_range(&bytes, range))),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(BrainFsError::Storage(format!(
                "read object '{key}' failed: {err}"
            ))),
        }
    }

    async fn delete(&self, key: &str) -> Result<(), BrainFsError> {
        let path = self.key_path(key)?;
        match tokio::fs::remove_file(&path).await {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(BrainFsError::Storage(format!(
                "delete object '{key}' failed: {err}"
            ))),
        }
    }
}

fn slice_range(bytes: &[u8], range: Option<(u64, u64)>) -> Vec<u8> {
    let Some((start, end_inclusive)) = range else {
        return bytes.to_vec();
    };
    if bytes.is_empty() || start as usize >= bytes.len() {
        return Vec::new();
    }
    let s = start as usize;
    let e = (end_inclusive as usize).min(bytes.len() - 1);
    if e < s {
        return Vec::new();
    }
    bytes[s..=e].to_vec()
}

#[async_trait]
pub trait BrainFsStore: Send + Sync {
    async fn migrate(&self, with_search: bool) -> Result<(), BrainFsError>;

    /// Applies migrations with explicit options. Stores without row-level security
    /// support reject `with_rls: true`.
    async fn migrate_with_options(&self, opts: MigrateOptions) -> Result<(), BrainFsError> {
        if opts.with_rls {
            return Err(BrainFsError::InvalidArgument(
                "withRls is not supported by this BrainFsStore implementation".into(),
            ));
        }
        self.migrate(opts.with_search).await
    }

    async fn ensure_workspace(
        &self,
        workspace_id: &str,
        max_bytes: u64,
    ) -> Result<WorkspaceStat, BrainFsError>;

    async fn get_workspace(
        &self,
        workspace_id: &str,
    ) -> Result<Option<WorkspaceStat>, BrainFsError>;

    async fn stage_blob(
        &self,
        workspace_id: &str,
        bytes: &[u8],
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<BlobInfo, BrainFsError>;

    async fn inspect_blob(
        &self,
        workspace_id: &str,
        sha256: &str,
    ) -> Result<Option<BlobInfo>, BrainFsError>;

    async fn max_checkpoint_seq(
        &self,
        workspace_id: &str,
        session_id: &str,
        turn_id: &str,
    ) -> Result<i32, BrainFsError>;

    async fn read_blob_authorized(
        &self,
        workspace_id: &str,
        sha256: &str,
        range: Option<(u64, u64)>,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<Vec<u8>, BrainFsError>;

    async fn get_file(
        &self,
        workspace_id: &str,
        rel_path: &str,
    ) -> Result<Option<FileEntry>, BrainFsError>;

    async fn list_files(
        &self,
        workspace_id: &str,
        rel_prefix: Option<&str>,
    ) -> Result<Vec<FileEntry>, BrainFsError>;

    async fn commit_turn(&self, input: CommitTurnInput) -> Result<CommitTurnOutcome, BrainFsError>;

    /// Pins `sha256s` under `scope_id`, all or nothing. Each digest must name a blob with no GC
    /// claim that `workspace_id` may read, or that the scope already pins.
    async fn pin_blobs(
        &self,
        workspace_id: &str,
        scope_id: &str,
        sha256s: &[String],
    ) -> Result<PinResult, BrainFsError>;

    /// Removes the pins of `scope_id` on `sha256s` and returns how many it removed.
    async fn unpin_blobs(&self, scope_id: &str, sha256s: &[String]) -> Result<u64, BrainFsError>;

    /// Removes every pin of `scope_id` and returns how many it removed.
    async fn unpin_scope(&self, scope_id: &str) -> Result<u64, BrainFsError>;

    /// One page of the pins of `scope_id`, sorted by `sha256`, after `after`.
    async fn list_pinned_blobs(
        &self,
        scope_id: &str,
        after: Option<&str>,
        limit: Option<u32>,
    ) -> Result<Vec<PinnedBlob>, BrainFsError>;

    /// Gives `workspace_id` a staging authorization for each digest `scope_id` pins.
    async fn stage_pinned_blobs(
        &self,
        workspace_id: &str,
        scope_id: &str,
        sha256s: &[String],
    ) -> Result<u64, BrainFsError>;

    /// Returns the whole blob `sha256` when `scope_id` pins it and no GC run has claimed it.
    async fn read_pinned_blob(
        &self,
        scope_id: &str,
        sha256: &str,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<Vec<u8>, BrainFsError>;

    async fn gc_blobs(
        &self,
        workspace_id: &str,
        retain_commits: usize,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<GcResult, BrainFsError>;

    async fn acquire_claims(
        &self,
        workspace_id: &str,
        session_id: &str,
        patterns: &[String],
        ttl_secs: u64,
    ) -> Result<Vec<PathClaim>, BrainFsError>;

    async fn release_claim(
        &self,
        workspace_id: &str,
        claim_id: Uuid,
        session_id: Option<&str>,
    ) -> Result<bool, BrainFsError>;

    async fn list_active_claims(&self, workspace_id: &str) -> Result<Vec<PathClaim>, BrainFsError>;

    async fn list_commits(
        &self,
        workspace_id: &str,
        limit: usize,
    ) -> Result<Vec<CommitSummary>, BrainFsError>;

    async fn file_history(
        &self,
        workspace_id: &str,
        rel_path: &str,
        limit: usize,
    ) -> Result<Vec<FileRevision>, BrainFsError>;

    async fn commit_changes(
        &self,
        workspace_id: &str,
        commit_id: i64,
    ) -> Result<Vec<CommitChange>, BrainFsError>;

    async fn commits_since(
        &self,
        workspace_id: &str,
        since_commit_id: i64,
        limit: usize,
    ) -> Result<Vec<CommitEvent>, BrainFsError>;

    async fn upsert_gateway_session(
        &self,
        workspace_id: &str,
        session_id: &str,
        max_expires_at: DateTime<Utc>,
    ) -> Result<GatewaySessionRecord, BrainFsError>;

    async fn get_gateway_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<Option<GatewaySessionRecord>, BrainFsError>;

    async fn revoke_gateway_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<bool, BrainFsError>;

    async fn index_file_chunks(
        &self,
        workspace_id: &str,
        rel_path: &str,
        sha256: &str,
        chunks: &[ChunkInput],
    ) -> Result<(), BrainFsError>;

    async fn search_hybrid(
        &self,
        workspace_id: &str,
        query: &str,
        embedding: Option<&[f32]>,
        limit: usize,
        scope: &SearchScope,
    ) -> Result<Vec<SearchHit>, BrainFsError>;

    async fn stage_blobs_batch(
        &self,
        workspace_id: &str,
        blobs: &[(String, Vec<u8>)],
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<(), BrainFsError> {
        for (_expected_sha, bytes) in blobs {
            let _ = self.stage_blob(workspace_id, bytes, object_store).await?;
        }
        Ok(())
    }

    async fn stage_and_commit_turn(
        &self,
        input: CommitTurnInput,
        inline_blobs: Vec<(String, Vec<u8>)>,
    ) -> Result<CommitTurnOutcome, BrainFsError> {
        if !inline_blobs.is_empty() {
            self.stage_blobs_batch(&input.workspace_id, &inline_blobs, None)
                .await?;
        }
        self.commit_turn(input).await
    }

    async fn read_file_fast(
        &self,
        workspace_id: &str,
        rel_path: &str,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<Option<(FileEntry, Option<Vec<u8>>)>, BrainFsError> {
        let Some(entry) = self.get_file(workspace_id, rel_path).await? else {
            return Ok(None);
        };
        if entry.symlink_target.is_some() {
            return Ok(Some((entry, None)));
        }
        let bytes = self
            .read_blob_authorized(workspace_id, &entry.sha256, None, object_store)
            .await?;
        Ok(Some((entry, Some(bytes))))
    }

    async fn read_blob_with_size(
        &self,
        workspace_id: &str,
        sha256: &str,
        range: Option<(u64, u64)>,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<(u64, Vec<u8>), BrainFsError> {
        let Some(info) = self.inspect_blob(workspace_id, sha256).await? else {
            return Err(BrainFsError::NotFound {
                path: format!("blob:{sha256}"),
            });
        };
        if let Some((start, _)) = range
            && (info.byte_size == 0 || start >= info.byte_size)
        {
            return Ok((info.byte_size, Vec::new()));
        }
        let bytes = self
            .read_blob_authorized(workspace_id, sha256, range, object_store)
            .await?;
        Ok((info.byte_size, bytes))
    }

    async fn list_paths_for_blob(
        &self,
        workspace_id: &str,
        sha256: &str,
    ) -> Result<Vec<String>, BrainFsError> {
        let files = self.list_files(workspace_id, None).await?;
        Ok(files
            .into_iter()
            .filter(|f| f.sha256 == sha256)
            .map(|f| f.path)
            .collect())
    }

    async fn read_gateway_blob(
        &self,
        workspace_id: &str,
        session_id: &str,
        now_epoch_secs: i64,
        sha256: &str,
        range: Option<(u64, u64)>,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<GatewayBlobLookup, BrainFsError> {
        let Some(record) = self.get_gateway_session(workspace_id, session_id).await? else {
            return Ok(GatewayBlobLookup::SessionMissing);
        };
        if record.revoked_at.is_some() {
            return Ok(GatewayBlobLookup::SessionRevoked);
        }
        if now_epoch_secs > record.max_expires_at.timestamp() {
            return Ok(GatewayBlobLookup::SessionExpired);
        }
        match self
            .read_blob_with_size(workspace_id, sha256, range, object_store)
            .await
        {
            Ok((total_size, bytes)) => Ok(GatewayBlobLookup::Found { total_size, bytes }),
            Err(BrainFsError::NotFound { .. }) => Ok(GatewayBlobLookup::BlobNotFound),
            Err(err) => Err(err),
        }
    }

    async fn get_file_hashes_batch(
        &self,
        workspace_id: &str,
        rel_paths: &[String],
    ) -> Result<BTreeMap<String, String>, BrainFsError> {
        let mut out = BTreeMap::new();
        for p in rel_paths {
            if let Some(entry) = self.get_file(workspace_id, p).await? {
                out.insert(p.clone(), entry.sha256);
            }
        }
        Ok(out)
    }

    async fn get_files_batch(
        &self,
        workspace_id: &str,
        rel_paths: &[String],
    ) -> Result<BTreeMap<String, FileEntry>, BrainFsError> {
        let mut out = BTreeMap::new();
        for p in rel_paths {
            if let Some(entry) = self.get_file(workspace_id, p).await? {
                out.insert(p.clone(), entry);
            }
        }
        Ok(out)
    }

    async fn read_files_batch(
        &self,
        workspace_id: &str,
        rel_paths: &[String],
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<BTreeMap<String, (FileEntry, Option<Vec<u8>>)>, BrainFsError> {
        let mut out = BTreeMap::new();
        for p in rel_paths {
            if let Some(res) = self.read_file_fast(workspace_id, p, object_store).await? {
                out.insert(p.clone(), res);
            }
        }
        Ok(out)
    }

    async fn stat_path_or_dir(
        &self,
        workspace_id: &str,
        rel_path: &str,
    ) -> Result<PathOrDirStat, BrainFsError> {
        let exact = rel_path.trim_matches('/');
        if exact.is_empty() {
            return Ok(PathOrDirStat::Directory);
        }
        let files = self.list_files(workspace_id, Some(exact)).await?;
        if let Some(f) = files.iter().find(|f| f.path == exact) {
            return Ok(PathOrDirStat::File(f.clone()));
        }
        if !files.is_empty() {
            return Ok(PathOrDirStat::Directory);
        }
        Ok(PathOrDirStat::Missing)
    }

    async fn list_dir_entries(
        &self,
        workspace_id: &str,
        dir_rel: &str,
    ) -> Result<Vec<DirectChildEntry>, BrainFsError> {
        let clean = dir_rel.trim_matches('/');
        let files = self
            .list_files(
                workspace_id,
                if clean.is_empty() { None } else { Some(clean) },
            )
            .await?;
        let prefix = if clean.is_empty() {
            String::new()
        } else {
            format!("{clean}/")
        };
        let mut by_name: BTreeMap<String, DirectChildEntry> = BTreeMap::new();
        for f in files {
            let rest = if prefix.is_empty() {
                f.path.as_str()
            } else if let Some(r) = f.path.strip_prefix(&prefix) {
                r
            } else {
                continue;
            };
            if rest.is_empty() {
                continue;
            }
            if let Some((dir_name, _)) = rest.split_once('/') {
                by_name.entry(dir_name.to_string()).or_insert_with(|| {
                    DirectChildEntry::Directory {
                        name: dir_name.to_string(),
                    }
                });
            } else {
                by_name.insert(rest.to_string(), DirectChildEntry::File(f));
            }
        }
        Ok(by_name.into_values().collect())
    }
}

#[derive(Debug, Clone)]
pub enum PathOrDirStat {
    Missing,
    File(FileEntry),
    Directory,
}

#[derive(Debug, Clone)]
pub enum DirectChildEntry {
    File(FileEntry),
    Directory { name: String },
}

#[derive(Debug, Clone)]
pub enum GatewayBlobLookup {
    SessionMissing,
    SessionRevoked,
    SessionExpired,
    BlobNotFound,
    Found { total_size: u64, bytes: Vec<u8> },
}

/// Cached row-level security mode of a store: not read yet, off, or on.
const RLS_UNKNOWN: u8 = 0;
const RLS_OFF: u8 = 1;
const RLS_ON: u8 = 2;

/// The message prefix that `_brainfs_inline_mode()` raises (SQLSTATE 55000) once row-level
/// security is on. Every inline statement of the RLS-off path carries that predicate: with RLS
/// off the planner inlines it to `true` (no call, no cost); the RLS migration replaces it, which
/// invalidates every cached plan, so a store that cached RLS off fails closed on its next
/// inline statement instead of reading or writing past RLS, a superuser login included.
pub const INLINE_SQL_OFF_MARKER: &str = "brainfs_inline_sql_off:";

/// Whether `err` is the error of a stale inline statement that met row-level security.
pub fn is_inline_sql_off(err: &BrainFsError) -> bool {
    matches!(err, BrainFsError::Storage(m) if m.contains(INLINE_SQL_OFF_MARKER))
}

/// Runs `$call`; when a stale inline statement met row-level security, reads the mode again
/// with `$refresh` (which caches it) and, if RLS is on, runs `$call` once more on the RPC path.
#[macro_export]
macro_rules! retry_on_rls_switch {
    ($call:expr, $refresh:expr) => {{
        match $call.await {
            Err(e) if $crate::store::is_inline_sql_off(&e) => {
                if $refresh.await? {
                    $call.await
                } else {
                    Err(e)
                }
            }
            other => other,
        }
    }};
}

/// Reads the row-level security mode of the database behind `client`. Fails closed
/// (SQLSTATE 42501) when the migration ledger and the tenant tables disagree. A database
/// that never ran this release's migrations has no guard function and no RLS: `false`.
async fn read_rls_state(client: &tokio_postgres::Client) -> Result<bool, BrainFsError> {
    let guard = client
        .query_one(
            "SELECT to_regprocedure('_brainfs_assert_rls_consistent()') IS NOT NULL",
            &[],
        )
        .await
        .map_err(|e| pg_err("read row-level security state failed", e))?;
    if !guard.get::<_, bool>(0) {
        return Ok(false);
    }
    let row = client
        .query_one("SELECT _brainfs_assert_rls_consistent()", &[])
        .await
        .map_err(|e| pg_err("read row-level security state failed", e))?;
    Ok(row.get(0))
}

pub struct PostgresStore {
    pool: Pool,
    /// The row-level security mode, read once (on first use or by `migrate`) and cached.
    /// RLS off runs inline workspace-scoped SQL; RLS on runs the `app_*` RPCs.
    rls_mode: std::sync::atomic::AtomicU8,
}

impl PostgresStore {
    pub fn connect(database_url: &str) -> Result<Self, BrainFsError> {
        let mut cfg = PoolConfig::new();
        cfg.url = Some(database_url.to_string());
        let mut pool_cfg = deadpool_postgres::PoolConfig::new(32);
        pool_cfg.queue_mode = deadpool_postgres::QueueMode::Lifo;
        cfg.pool = Some(pool_cfg);
        cfg.manager = Some(ManagerConfig {
            recycling_method: RecyclingMethod::Fast,
        });

        let needs_tls = database_url.contains("sslmode=require")
            || database_url.contains("sslmode=verify-full")
            || database_url.contains("sslmode=verify-ca");

        let pool = if needs_tls {
            let mut root_store = rustls::RootCertStore::empty();
            let cert_result = rustls_native_certs::load_native_certs();
            for cert in cert_result.certs {
                let _ = root_store.add(cert);
            }
            #[allow(deprecated)]
            let crypto_provider = rustls::crypto::ring::default_provider();
            let tls_cfg = ClientConfig::builder_with_provider(Arc::new(crypto_provider))
                .with_safe_default_protocol_versions()
                .map_err(|e| BrainFsError::Storage(format!("rustls protocol config failed: {e}")))?
                .with_root_certificates(root_store)
                .with_no_client_auth();
            let tls = MakeRustlsConnect::new(tls_cfg);
            cfg.create_pool(Some(Runtime::Tokio1), tls).map_err(|e| {
                BrainFsError::Storage(format!("create TLS postgres pool failed: {e}"))
            })?
        } else {
            cfg.create_pool(Some(Runtime::Tokio1), NoTls)
                .map_err(|e| BrainFsError::Storage(format!("create postgres pool failed: {e}")))?
        };

        Ok(Self {
            pool,
            rls_mode: std::sync::atomic::AtomicU8::new(RLS_UNKNOWN),
        })
    }

    pub fn pool(&self) -> &Pool {
        &self.pool
    }

    /// Whether this store runs the `app_*` RPCs (RLS on) or inline SQL (RLS off). The mode is
    /// read from the database once and cached; `migrate` and `is_rls_enabled` refresh it. A
    /// read that fails (for example an inconsistent RLS state) is not cached.
    async fn rls(&self, client: &tokio_postgres::Client) -> Result<bool, BrainFsError> {
        use std::sync::atomic::Ordering;
        match self.rls_mode.load(Ordering::Acquire) {
            RLS_ON => Ok(true),
            RLS_OFF => Ok(false),
            _ => {
                let on = read_rls_state(client).await?;
                self.set_rls_mode(on);
                Ok(on)
            }
        }
    }

    fn set_rls_mode(&self, on: bool) {
        self.rls_mode.store(
            if on { RLS_ON } else { RLS_OFF },
            std::sync::atomic::Ordering::Release,
        );
    }

    /// Whether workspace row-level security is enabled on this database. Fails closed
    /// (SQLSTATE 42501) when the migration ledger and the tenant tables disagree. A database
    /// that never ran this release's migrations has no guard function and no RLS: `false`.
    pub async fn is_rls_enabled(&self) -> Result<bool, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let on = read_rls_state(&client).await?;
        self.set_rls_mode(on);
        Ok(on)
    }

    /// Runs one pin SQL function, which returns its `{"ok": ...}` envelope.
    async fn pin_rpc(
        &self,
        sql: &str,
        params: &[&(dyn tokio_postgres::types::ToSql + Sync)],
    ) -> Result<Value, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let stmt = client
            .prepare_cached(sql)
            .await
            .map_err(|e| pg_err("prepare pin call failed", e))?;
        let row = client
            .query_one(&stmt, params)
            .await
            .map_err(|e| pg_err("pin call failed", e))?;
        Ok(row.get(0))
    }
}

/// Checks that each inline blob's digest is the SHA-256 of its bytes, as
/// `app_stage_inline_blobs_batch` does in SQL. A mismatch is `invalid_argument`.
fn verify_inline_blob_digests(blobs: &BTreeMap<&str, &[u8]>) -> Result<(), BrainFsError> {
    for (sha, bytes) in blobs {
        if sha256_hex(bytes) != *sha {
            return Err(BrainFsError::InvalidArgument(format!(
                "inline blob content does not match its sha256 digest '{sha}'"
            )));
        }
    }
    Ok(())
}

/// Returns the bytes of a pinned blob row: its inline content, or its object fetched outside
/// any transaction. A missing object is `blob_not_found`; a wrong size or digest is a
/// `storage_error`.
pub async fn read_pinned_bytes(
    sha256: &str,
    byte_size: u64,
    content: Option<Vec<u8>>,
    storage_key: Option<String>,
    object_store: Option<&dyn ObjectStoreBackend>,
) -> Result<Vec<u8>, BrainFsError> {
    let bytes = if let Some(inline) = content {
        inline
    } else {
        let Some(key) = storage_key else {
            return Err(blob_not_found(vec![sha256.to_string()]));
        };
        let Some(store) = object_store else {
            return Err(BrainFsError::Storage(
                "objectStore required for external blob".to_string(),
            ));
        };
        match store.get(&key, None).await? {
            Some(bytes) => bytes,
            None => return Err(blob_not_found(vec![sha256.to_string()])),
        }
    };
    // Hashing up to 50 MiB takes 100 ms or more: under a Tokio runtime, an object-store blob is
    // hashed on the blocking pool, not on an async worker thread that other calls share. An
    // inline blob (at most 256 KiB) and a host with no Tokio runtime hash in place.
    match tokio::runtime::Handle::try_current() {
        Ok(runtime) if bytes.len() > crate::K1_INLINE_BLOB_THRESHOLD => {
            let digest = sha256.to_string();
            runtime
                .spawn_blocking(move || {
                    verify_pinned_bytes(&digest, byte_size, &bytes)?;
                    Ok(bytes)
                })
                .await
                .map_err(|e| BrainFsError::Storage(format!("pinned blob check failed: {e}")))?
        }
        _ => {
            verify_pinned_bytes(sha256, byte_size, &bytes)?;
            Ok(bytes)
        }
    }
}

fn pg_err(context: &str, err: tokio_postgres::Error) -> BrainFsError {
    if let Some(db) = err.as_db_error() {
        let detail = db.detail().unwrap_or("");
        let where_ = db.where_().unwrap_or("");
        BrainFsError::Storage(format!(
            "{context}: [{}] {} {detail} {where_}",
            db.code().code(),
            db.message()
        ))
    } else {
        BrainFsError::Storage(format!("{context}: {err}"))
    }
}

#[async_trait]
impl BrainFsStore for PostgresStore {
    async fn migrate(&self, with_search: bool) -> Result<(), BrainFsError> {
        self.migrate_with_options(MigrateOptions {
            with_search,
            with_rls: false,
        })
        .await
    }

    async fn migrate_with_options(&self, opts: MigrateOptions) -> Result<(), BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        client
            .batch_execute(&build_migration_script(opts))
            .await
            .map_err(|e| pg_err("brainfs migration failed", e))?;
        // A migrate can turn RLS on: refresh the cached mode so this store switches to the
        // RPC path at once.
        let on = read_rls_state(&client).await?;
        self.set_rls_mode(on);
        Ok(())
    }

    async fn ensure_workspace(
        &self,
        workspace_id: &str,
        max_bytes: u64,
    ) -> Result<WorkspaceStat, BrainFsError> {
        retry_on_rls_switch!(
            self.ensure_workspace_once(workspace_id, max_bytes),
            self.is_rls_enabled()
        )
    }

    async fn get_workspace(
        &self,
        workspace_id: &str,
    ) -> Result<Option<WorkspaceStat>, BrainFsError> {
        retry_on_rls_switch!(self.get_workspace_once(workspace_id), self.is_rls_enabled())
    }

    async fn stage_blob(
        &self,
        workspace_id: &str,
        bytes: &[u8],
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<BlobInfo, BrainFsError> {
        retry_on_rls_switch!(
            self.stage_blob_once(workspace_id, bytes, object_store),
            self.is_rls_enabled()
        )
    }

    async fn stage_blobs_batch(
        &self,
        workspace_id: &str,
        blobs: &[(String, Vec<u8>)],
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<(), BrainFsError> {
        retry_on_rls_switch!(
            self.stage_blobs_batch_once(workspace_id, blobs, object_store),
            self.is_rls_enabled()
        )
    }

    async fn stage_and_commit_turn(
        &self,
        input: CommitTurnInput,
        inline_blobs: Vec<(String, Vec<u8>)>,
    ) -> Result<CommitTurnOutcome, BrainFsError> {
        if inline_blobs.is_empty() {
            return self.commit_turn(input).await;
        }
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let mutations_json = serde_json::to_value(&input.mutations)
            .map_err(|e| BrainFsError::Storage(format!("serialize mutations failed: {e}")))?;
        let max_bytes_i64 = i64::try_from(input.default_max_bytes).unwrap_or(i64::MAX);

        let mut dedup: BTreeMap<&str, &[u8]> = BTreeMap::new();
        for (sha, bytes) in &inline_blobs {
            if bytes.len() > K1_INLINE_BLOB_THRESHOLD {
                return Err(BrainFsError::InvalidArgument(format!(
                    "inline blob '{sha}' ({} bytes) exceeds inline threshold {}",
                    bytes.len(),
                    K1_INLINE_BLOB_THRESHOLD
                )));
            }
            let actual = sha256_hex(bytes);
            if actual != *sha {
                return Err(BrainFsError::InvalidArgument(format!(
                    "inline blob sha256 mismatch: expected '{sha}', computed '{actual}'"
                )));
            }
            dedup.insert(sha.as_str(), bytes.as_slice());
        }
        let shas: Vec<&str> = dedup.keys().copied().collect();
        let contents: Vec<&[u8]> = dedup.values().copied().collect();

        let stmt = client
            .prepare_cached(
                "SELECT app_stage_and_commit_fs_turn($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
            )
            .await
            .map_err(|e| pg_err("prepare app_stage_and_commit_fs_turn failed", e))?;
        let row = client
            .query_one(
                &stmt,
                &[
                    &input.workspace_id,
                    &input.session_id,
                    &input.turn_id,
                    &input.checkpoint_seq,
                    &input.is_checkpoint,
                    &input.message,
                    &max_bytes_i64,
                    &mutations_json,
                    &shas,
                    &contents,
                    &input.base_commit_id,
                ],
            )
            .await
            .map_err(|e| pg_err("app_stage_and_commit_fs_turn failed", e))?;
        let res: Value = row.get(0);
        parse_commit_rpc_result(res)
    }

    async fn inspect_blob(
        &self,
        workspace_id: &str,
        sha256: &str,
    ) -> Result<Option<BlobInfo>, BrainFsError> {
        retry_on_rls_switch!(
            self.inspect_blob_once(workspace_id, sha256),
            self.is_rls_enabled()
        )
    }

    async fn max_checkpoint_seq(
        &self,
        workspace_id: &str,
        session_id: &str,
        turn_id: &str,
    ) -> Result<i32, BrainFsError> {
        retry_on_rls_switch!(
            self.max_checkpoint_seq_once(workspace_id, session_id, turn_id),
            self.is_rls_enabled()
        )
    }

    async fn read_blob_authorized(
        &self,
        workspace_id: &str,
        sha256: &str,
        range: Option<(u64, u64)>,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<Vec<u8>, BrainFsError> {
        let (_, bytes) = self
            .read_blob_with_size(workspace_id, sha256, range, object_store)
            .await?;
        Ok(bytes)
    }

    async fn read_blob_with_size(
        &self,
        workspace_id: &str,
        sha256: &str,
        range: Option<(u64, u64)>,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<(u64, Vec<u8>), BrainFsError> {
        retry_on_rls_switch!(
            self.read_blob_with_size_once(workspace_id, sha256, range, object_store),
            self.is_rls_enabled()
        )
    }

    async fn list_paths_for_blob(
        &self,
        workspace_id: &str,
        sha256: &str,
    ) -> Result<Vec<String>, BrainFsError> {
        retry_on_rls_switch!(
            self.list_paths_for_blob_once(workspace_id, sha256),
            self.is_rls_enabled()
        )
    }

    async fn read_gateway_blob(
        &self,
        workspace_id: &str,
        session_id: &str,
        now_epoch_secs: i64,
        sha256: &str,
        range: Option<(u64, u64)>,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<GatewayBlobLookup, BrainFsError> {
        retry_on_rls_switch!(
            self.read_gateway_blob_once(
                workspace_id,
                session_id,
                now_epoch_secs,
                sha256,
                range,
                object_store
            ),
            self.is_rls_enabled()
        )
    }

    async fn read_file_fast(
        &self,
        workspace_id: &str,
        rel_path: &str,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<Option<(FileEntry, Option<Vec<u8>>)>, BrainFsError> {
        retry_on_rls_switch!(
            self.read_file_fast_once(workspace_id, rel_path, object_store),
            self.is_rls_enabled()
        )
    }

    async fn get_file(
        &self,
        workspace_id: &str,
        rel_path: &str,
    ) -> Result<Option<FileEntry>, BrainFsError> {
        retry_on_rls_switch!(
            self.get_file_once(workspace_id, rel_path),
            self.is_rls_enabled()
        )
    }

    async fn get_file_hashes_batch(
        &self,
        workspace_id: &str,
        rel_paths: &[String],
    ) -> Result<BTreeMap<String, String>, BrainFsError> {
        retry_on_rls_switch!(
            self.get_file_hashes_batch_once(workspace_id, rel_paths),
            self.is_rls_enabled()
        )
    }

    async fn get_files_batch(
        &self,
        workspace_id: &str,
        rel_paths: &[String],
    ) -> Result<BTreeMap<String, FileEntry>, BrainFsError> {
        retry_on_rls_switch!(
            self.get_files_batch_once(workspace_id, rel_paths),
            self.is_rls_enabled()
        )
    }

    async fn read_files_batch(
        &self,
        workspace_id: &str,
        rel_paths: &[String],
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<BTreeMap<String, (FileEntry, Option<Vec<u8>>)>, BrainFsError> {
        retry_on_rls_switch!(
            self.read_files_batch_once(workspace_id, rel_paths, object_store),
            self.is_rls_enabled()
        )
    }

    async fn stat_path_or_dir(
        &self,
        workspace_id: &str,
        rel_path: &str,
    ) -> Result<PathOrDirStat, BrainFsError> {
        retry_on_rls_switch!(
            self.stat_path_or_dir_once(workspace_id, rel_path),
            self.is_rls_enabled()
        )
    }

    async fn list_dir_entries(
        &self,
        workspace_id: &str,
        dir_rel: &str,
    ) -> Result<Vec<DirectChildEntry>, BrainFsError> {
        retry_on_rls_switch!(
            self.list_dir_entries_once(workspace_id, dir_rel),
            self.is_rls_enabled()
        )
    }

    async fn list_files(
        &self,
        workspace_id: &str,
        rel_prefix: Option<&str>,
    ) -> Result<Vec<FileEntry>, BrainFsError> {
        retry_on_rls_switch!(
            self.list_files_once(workspace_id, rel_prefix),
            self.is_rls_enabled()
        )
    }

    async fn commit_turn(&self, input: CommitTurnInput) -> Result<CommitTurnOutcome, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let mutations_json = serde_json::to_value(&input.mutations)
            .map_err(|e| BrainFsError::Storage(format!("serialize mutations failed: {e}")))?;
        let max_bytes_i64 = i64::try_from(input.default_max_bytes).unwrap_or(i64::MAX);

        let stmt = client
            .prepare_cached("SELECT app_commit_fs_turn($1, $2, $3, $4, $5, $6, $7, $8, $9)")
            .await
            .map_err(|e| {
                BrainFsError::Storage(format!("prepare app_commit_fs_turn failed: {e}"))
            })?;
        let row = client
            .query_one(
                &stmt,
                &[
                    &input.workspace_id,
                    &input.session_id,
                    &input.turn_id,
                    &input.checkpoint_seq,
                    &input.is_checkpoint,
                    &input.message,
                    &max_bytes_i64,
                    &mutations_json,
                    &input.base_commit_id,
                ],
            )
            .await
            .map_err(|e| BrainFsError::Storage(format!("app_commit_fs_turn failed: {e}")))?;

        let res: Value = row.get(0);
        parse_commit_rpc_result(res)
    }

    async fn pin_blobs(
        &self,
        workspace_id: &str,
        scope_id: &str,
        sha256s: &[String],
    ) -> Result<PinResult, BrainFsError> {
        validate_scope(scope_id)?;
        let sorted = validate_batch(sha256s)?;
        if sorted.is_empty() {
            return Ok(PinResult::default());
        }
        let res = self
            .pin_rpc(
                "SELECT app_pin_blobs($1, $2, $3)",
                &[&workspace_id, &scope_id, &sorted],
            )
            .await?;
        parse_pin_result(&res)
    }

    async fn unpin_blobs(&self, scope_id: &str, sha256s: &[String]) -> Result<u64, BrainFsError> {
        validate_scope(scope_id)?;
        let sorted = validate_batch(sha256s)?;
        if sorted.is_empty() {
            return Ok(0);
        }
        let res = self
            .pin_rpc("SELECT app_unpin_blobs($1, $2)", &[&scope_id, &sorted])
            .await?;
        envelope_count(&res, "unpinned")
    }

    async fn unpin_scope(&self, scope_id: &str) -> Result<u64, BrainFsError> {
        validate_scope(scope_id)?;
        // The first call fixes the cutoff; later calls pass it back, so the loop removes only
        // the pins the scope held when it started and ends (R5).
        let mut total = 0u64;
        let mut before: Option<String> = None;
        loop {
            let res = self
                .pin_rpc(
                    "SELECT app_unpin_scope($1, $2, $3)",
                    &[&scope_id, &UNPIN_SCOPE_BATCH, &before],
                )
                .await?;
            let removed = envelope_count(&res, "unpinned")?;
            total += removed;
            // A call removes every pin of its page under the scope lock, so a short page means
            // no pin at or before the cutoff is left.
            if removed < UNPIN_SCOPE_BATCH as u64 {
                return Ok(total);
            }
            before = Some(envelope_before(&res)?);
        }
    }

    async fn list_pinned_blobs(
        &self,
        scope_id: &str,
        after: Option<&str>,
        limit: Option<u32>,
    ) -> Result<Vec<PinnedBlob>, BrainFsError> {
        validate_scope(scope_id)?;
        let limit = i32::try_from(validate_list_args(after, limit)?)
            .map_err(|_| BrainFsError::InvalidArgument("limit is out of range".to_string()))?;
        let res = self
            .pin_rpc(
                "SELECT app_list_pinned_blobs($1, $2, $3)",
                &[&scope_id, &after, &limit],
            )
            .await?;
        parse_pinned_list(&res)
    }

    async fn stage_pinned_blobs(
        &self,
        workspace_id: &str,
        scope_id: &str,
        sha256s: &[String],
    ) -> Result<u64, BrainFsError> {
        validate_scope(scope_id)?;
        let sorted = validate_batch(sha256s)?;
        if sorted.is_empty() {
            return Ok(0);
        }
        let res = self
            .pin_rpc(
                "SELECT app_stage_pinned_blobs($1, $2, $3)",
                &[&workspace_id, &scope_id, &sorted],
            )
            .await?;
        envelope_count(&res, "staged")
    }

    async fn read_pinned_blob(
        &self,
        scope_id: &str,
        sha256: &str,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<Vec<u8>, BrainFsError> {
        retry_on_rls_switch!(
            self.read_pinned_blob_once(scope_id, sha256, object_store),
            self.is_rls_enabled()
        )
    }

    async fn gc_blobs(
        &self,
        workspace_id: &str,
        retain_commits: usize,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<GcResult, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let retain_i64 = i64::try_from(retain_commits).unwrap_or(i64::MAX);
        // One autocommit RPC prunes history and staging rows, reconciles reference counts,
        // and returns the candidates. External `object_store.delete` calls then run outside
        // any open SQL transaction, each right after its own 60 s lease.
        let row = client
            .query_one(
                "SELECT app_gc_prune_and_collect($1, $2)",
                &[&workspace_id, &retain_i64],
            )
            .await
            .map_err(|e| pg_err("gc prune and collect failed", e))?;
        let candidate_vec: Vec<String> = row.get(0);
        let allow_external = object_store.is_some();

        let mut deleted_blobs = Vec::new();
        for sha in candidate_vec {
            let claim_stmt = client
                .prepare_cached("SELECT storage_key FROM app_gc_claim_blob($1, $2, $3)")
                .await
                .map_err(|e| pg_err("prepare gc claim failed", e))?;
            let claimed = client
                .query_opt(&claim_stmt, &[&workspace_id, &sha, &allow_external])
                .await
                .map_err(|e| pg_err("gc claim candidate failed", e))?;
            let Some(row) = claimed else {
                continue;
            };
            let storage_key: Option<String> = row.get(0);
            let finish_stmt = client
                .prepare_cached("SELECT app_gc_finish_blob($1, $2, $3, $4)")
                .await
                .map_err(|e| pg_err("prepare gc finish failed", e))?;
            if let Some(ref key) = storage_key
                && let Some(store) = object_store
                && let Err(err) = store.delete(key).await
            {
                let _ = client
                    .query_one(&finish_stmt, &[&workspace_id, &sha, &storage_key, &false])
                    .await;
                return Err(err);
            }
            let done = client
                .query_one(&finish_stmt, &[&workspace_id, &sha, &storage_key, &true])
                .await
                .map_err(|e| pg_err("gc delete blob row failed", e))?;
            if done.get::<_, bool>(0) {
                deleted_blobs.push(sha);
            }
        }

        Ok(GcResult { deleted_blobs })
    }

    async fn acquire_claims(
        &self,
        workspace_id: &str,
        session_id: &str,
        patterns: &[String],
        ttl_secs: u64,
    ) -> Result<Vec<PathClaim>, BrainFsError> {
        let norm_patterns: Vec<String> = patterns
            .iter()
            .map(|p| normalize_claim_pattern(p))
            .collect::<Result<_, _>>()?;
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let patterns_json = serde_json::to_value(&norm_patterns)
            .map_err(|e| BrainFsError::Storage(format!("serialize claim patterns failed: {e}")))?;
        let ttl_i64 = i64::try_from(ttl_secs.max(1)).unwrap_or(i64::MAX);
        let stmt = client
            .prepare_cached("SELECT app_acquire_fs_claims($1, $2, $3, $4)")
            .await
            .map_err(|e| pg_err("prepare acquire_claims failed", e))?;
        let row = client
            .query_one(
                &stmt,
                &[&workspace_id, &session_id, &patterns_json, &ttl_i64],
            )
            .await
            .map_err(|e| pg_err("acquire_claims failed", e))?;
        let res: serde_json::Value = row.get(0);
        parse_claims_rpc_result(&res)
    }

    async fn release_claim(
        &self,
        workspace_id: &str,
        claim_id: Uuid,
        session_id: Option<&str>,
    ) -> Result<bool, BrainFsError> {
        retry_on_rls_switch!(
            self.release_claim_once(workspace_id, claim_id, session_id),
            self.is_rls_enabled()
        )
    }

    async fn list_active_claims(&self, workspace_id: &str) -> Result<Vec<PathClaim>, BrainFsError> {
        retry_on_rls_switch!(
            self.list_active_claims_once(workspace_id),
            self.is_rls_enabled()
        )
    }

    async fn list_commits(
        &self,
        workspace_id: &str,
        limit: usize,
    ) -> Result<Vec<CommitSummary>, BrainFsError> {
        retry_on_rls_switch!(
            self.list_commits_once(workspace_id, limit),
            self.is_rls_enabled()
        )
    }

    async fn file_history(
        &self,
        workspace_id: &str,
        rel_path: &str,
        limit: usize,
    ) -> Result<Vec<FileRevision>, BrainFsError> {
        retry_on_rls_switch!(
            self.file_history_once(workspace_id, rel_path, limit),
            self.is_rls_enabled()
        )
    }

    async fn commit_changes(
        &self,
        workspace_id: &str,
        commit_id: i64,
    ) -> Result<Vec<CommitChange>, BrainFsError> {
        retry_on_rls_switch!(
            self.commit_changes_once(workspace_id, commit_id),
            self.is_rls_enabled()
        )
    }

    async fn commits_since(
        &self,
        workspace_id: &str,
        since_commit_id: i64,
        limit: usize,
    ) -> Result<Vec<CommitEvent>, BrainFsError> {
        retry_on_rls_switch!(
            self.commits_since_once(workspace_id, since_commit_id, limit),
            self.is_rls_enabled()
        )
    }

    async fn upsert_gateway_session(
        &self,
        workspace_id: &str,
        session_id: &str,
        max_expires_at: DateTime<Utc>,
    ) -> Result<GatewaySessionRecord, BrainFsError> {
        retry_on_rls_switch!(
            self.upsert_gateway_session_once(workspace_id, session_id, max_expires_at),
            self.is_rls_enabled()
        )
    }

    async fn get_gateway_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<Option<GatewaySessionRecord>, BrainFsError> {
        retry_on_rls_switch!(
            self.get_gateway_session_once(workspace_id, session_id),
            self.is_rls_enabled()
        )
    }

    async fn revoke_gateway_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<bool, BrainFsError> {
        retry_on_rls_switch!(
            self.revoke_gateway_session_once(workspace_id, session_id),
            self.is_rls_enabled()
        )
    }

    async fn index_file_chunks(
        &self,
        workspace_id: &str,
        rel_path: &str,
        sha256: &str,
        chunks: &[ChunkInput],
    ) -> Result<(), BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;

        let mut indices: Vec<i32> = Vec::with_capacity(chunks.len());
        let mut contents: Vec<&str> = Vec::with_capacity(chunks.len());
        let mut embeddings: Vec<Option<String>> = Vec::with_capacity(chunks.len());
        for ch in chunks {
            indices.push(ch.chunk_index);
            contents.push(ch.content.as_str());
            if let Some(raw_emb) = &ch.embedding {
                let norm = normalize_embedding_1536(raw_emb)?;
                embeddings.push(Some(format_pgvector_literal(&norm)));
            } else {
                embeddings.push(None);
            }
        }

        let stmt = client
            .prepare_cached("SELECT app_index_file_chunks($1, $2, $3, $4, $5, $6)")
            .await
            .map_err(|e| {
                BrainFsError::Storage(format!("prepare app_index_file_chunks failed: {e}"))
            })?;
        client
            .execute(
                &stmt,
                &[
                    &workspace_id,
                    &rel_path,
                    &sha256,
                    &indices,
                    &contents,
                    &embeddings,
                ],
            )
            .await
            .map_err(|e| BrainFsError::Storage(format!("index_file_chunks failed: {e}")))?;
        Ok(())
    }

    async fn search_hybrid(
        &self,
        workspace_id: &str,
        query: &str,
        embedding: Option<&[f32]>,
        limit: usize,
        scope: &SearchScope,
    ) -> Result<Vec<SearchHit>, BrainFsError> {
        retry_on_rls_switch!(
            self.search_hybrid_once(workspace_id, query, embedding, limit, scope),
            self.is_rls_enabled()
        )
    }
}

/// The RLS-off/RLS-on bodies of the store methods; each trait method retries once on the
/// RPC path when a stale inline statement meets row-level security.
impl PostgresStore {
    async fn ensure_workspace_once(
        &self,
        workspace_id: &str,
        max_bytes: u64,
    ) -> Result<WorkspaceStat, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let max_i64 = i64::try_from(max_bytes).unwrap_or(i64::MAX);
        let sql = if self.rls(&client).await? {
            "SELECT workspace_id, max_bytes, used_bytes, head_commit_id, pruned_through_commit_id, updated_at
             FROM app_ensure_workspace($1, $2)"
        } else {
            "INSERT INTO fs_workspaces (workspace_id, max_bytes)
             SELECT $1::text, $2::bigint WHERE _brainfs_inline_mode()
             ON CONFLICT (workspace_id) DO UPDATE SET max_bytes = fs_workspaces.max_bytes
             RETURNING workspace_id, max_bytes, used_bytes, head_commit_id, pruned_through_commit_id, updated_at"
        };
        let stmt = client
            .prepare_cached(sql)
            .await
            .map_err(|e| pg_err("prepare ensure_workspace failed", e))?;
        let row = client
            .query_one(&stmt, &[&workspace_id, &max_i64])
            .await
            .map_err(|e| pg_err("ensure_workspace failed", e))?;
        Ok(WorkspaceStat {
            workspace_id: row.get(0),
            max_bytes: row.get::<_, i64>(1) as u64,
            used_bytes: row.get::<_, i64>(2) as u64,
            head_commit_id: row.get(3),
            pruned_through_commit_id: row.get(4),
            updated_at: row.get(5),
        })
    }

    async fn get_workspace_once(
        &self,
        workspace_id: &str,
    ) -> Result<Option<WorkspaceStat>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let sql = if self.rls(&client).await? {
            "SELECT workspace_id, max_bytes, used_bytes, head_commit_id, pruned_through_commit_id, updated_at
             FROM app_get_workspace($1)"
        } else {
            "SELECT workspace_id, max_bytes, used_bytes, head_commit_id, pruned_through_commit_id, updated_at
             FROM fs_workspaces
             WHERE _brainfs_inline_mode() AND workspace_id = $1"
        };
        let stmt = client
            .prepare_cached(sql)
            .await
            .map_err(|e| pg_err("prepare get_workspace failed", e))?;
        let row = client
            .query_opt(&stmt, &[&workspace_id])
            .await
            .map_err(|e| pg_err("get_workspace failed", e))?;
        Ok(row.map(|r| WorkspaceStat {
            workspace_id: r.get(0),
            max_bytes: r.get::<_, i64>(1) as u64,
            used_bytes: r.get::<_, i64>(2) as u64,
            head_commit_id: r.get(3),
            pruned_through_commit_id: r.get(4),
            updated_at: r.get(5),
        }))
    }

    async fn stage_blob_once(
        &self,
        workspace_id: &str,
        bytes: &[u8],
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<BlobInfo, BrainFsError> {
        let digest = sha256_hex(bytes);
        let byte_size = bytes.len() as u64;
        let size_i64 = bytes.len() as i64;
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;

        let rls = self.rls(&client).await?;

        if bytes.len() <= K1_INLINE_BLOB_THRESHOLD {
            let row = if rls {
                let stmt = client
                    .prepare_cached("SELECT app_stage_inline_blob($1, $2, $3) AS ws_refs")
                    .await
                    .map_err(|e| pg_err("prepare stage_blob failed", e))?;
                client
                    .query_one(&stmt, &[&workspace_id, &digest, &bytes])
                    .await
                    .map_err(|e| pg_err("stage inline blob failed", e))?
            } else {
                // The digest is computed above from these bytes, so the content matches it.
                // ins_wb reads its row from ins_b, so the statement locks the fs_blobs row
                // before the fs_workspace_blobs row, in the order the commit and pin RPCs use.
                // (Unreferenced data-modifying CTEs run in reverse order: that would invert it
                // and deadlock against them.)
                let stmt = client
                    .prepare_cached(
                        "WITH ws AS (
                           INSERT INTO fs_workspaces (workspace_id)
                           SELECT $1
                           WHERE NOT EXISTS (SELECT 1 FROM fs_workspaces WHERE workspace_id = $1)
                           ON CONFLICT (workspace_id) DO NOTHING
                         ),
                         ins_b AS (
                           INSERT INTO fs_blobs (sha256, byte_size, content, storage_key, ref_count, pending_until, gc_locked_until)
                           VALUES ($2, $3, $4, NULL, 0, now() + interval '15 minutes', NULL)
                           ON CONFLICT (sha256) DO UPDATE
                           SET content = EXCLUDED.content,
                               gc_locked_until = NULL,
                               pending_until = GREATEST(
                                 COALESCE(fs_blobs.pending_until, '-infinity'::timestamptz),
                                 now() + interval '15 minutes'
                               )
                           RETURNING sha256
                         ),
                         ins_wb AS (
                           INSERT INTO fs_workspace_blobs (workspace_id, sha256, staged_at, pending_until)
                           SELECT $1, b.sha256, now(), now() + interval '15 minutes' FROM ins_b b
                           ON CONFLICT (workspace_id, sha256) DO UPDATE
                           SET staged_at = now(),
                               pending_until = now() + interval '15 minutes'
                         )
                         SELECT (
                           (SELECT count(*) FROM fs_files f WHERE f.workspace_id = $1 AND f.sha256 = $2)
                           + (
                             SELECT count(*) FROM (
                               SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.sha256 IS NOT NULL AND cc.sha256 = $2
                               UNION
                               SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = $2
                             ) u
                           )
                         ) AS ws_refs
                         WHERE _brainfs_inline_mode()",
                    )
                    .await
                    .map_err(|e| pg_err("prepare stage_blob failed", e))?;
                client
                    .query_one(&stmt, &[&workspace_id, &digest, &size_i64, &bytes])
                    .await
                    .map_err(|e| pg_err("stage inline blob failed", e))?
            };
            let ws_refs: i64 = row.get(0);
            return Ok(BlobInfo {
                sha256: digest,
                byte_size,
                inline_bytes: bytes.len(),
                storage_key: None,
                ref_count: ws_refs,
            });
        }

        let Some(store) = object_store else {
            return Err(BrainFsError::Storage(format!(
                "blob '{digest}' ({byte_size} bytes) exceeds inline threshold {} and no objectStore is configured",
                K1_INLINE_BLOB_THRESHOLD
            )));
        };

        let reserve_sql = if rls {
            "SELECT target_storage_key, is_gc_locked, ws_refs
             FROM app_stage_object_blob_prep($1, $2, $3, $4)"
        } else {
            "WITH ins_b AS (
               INSERT INTO fs_blobs (sha256, byte_size, content, storage_key, ref_count, pending_until, gc_locked_until)
               VALUES ($2, $3, NULL, $4, 0, now() + interval '15 minutes', NULL)
               ON CONFLICT (sha256) DO UPDATE
               SET pending_until = GREATEST(
                     COALESCE(fs_blobs.pending_until, '-infinity'::timestamptz),
                     now() + interval '15 minutes'
                   )
               RETURNING storage_key, (gc_locked_until IS NOT NULL) AS is_gc_locked
             )
             SELECT b.storage_key,
                    b.is_gc_locked,
                    (
                      (SELECT count(*) FROM fs_files f WHERE f.workspace_id = $1 AND f.sha256 = $2)
                      + (
                        SELECT count(*) FROM (
                          SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.sha256 IS NOT NULL AND cc.sha256 = $2
                          UNION
                          SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = $2
                        ) u
                      )
                    ) AS ws_refs
             FROM ins_b b
             WHERE _brainfs_inline_mode()"
        };
        let reserve_stmt = client
            .prepare_cached(reserve_sql)
            .await
            .map_err(|e| pg_err("prepare reserve blob failed", e))?;

        let row = client
            .query_one(&reserve_stmt, &[&workspace_id, &digest, &size_i64, &digest])
            .await
            .map_err(|e| pg_err("reserve storage blob failed", e))?;
        let existing_key: Option<String> = row.get(0);
        let is_gc_locked: bool = row.get(1);
        let ws_refs: i64 = row.get(2);

        let final_key = if is_gc_locked {
            let fresh_key = format!("{digest}-{}", uuid::Uuid::new_v4().simple());
            store.put(&fresh_key, bytes).await?;
            if rls {
                let rot_stmt = client
                    .prepare_cached("SELECT app_rotate_gc_locked_blob($1, $2, $3, $4)")
                    .await
                    .map_err(|e| pg_err("prepare rotate blob failed", e))?;
                client
                    .execute(&rot_stmt, &[&workspace_id, &digest, &size_i64, &fresh_key])
                    .await
                    .map_err(|e| pg_err("rotate gc-locked storage_key failed", e))?;
            } else {
                let rot_stmt = client
                    .prepare_cached(
                        "INSERT INTO fs_blobs (sha256, byte_size, content, storage_key, ref_count, pending_until, gc_locked_until)
                         SELECT $1::text, $2::bigint, NULL::bytea, $3::text, 0, now() + interval '15 minutes', NULL::timestamptz
                         WHERE _brainfs_inline_mode()
                         ON CONFLICT (sha256) DO UPDATE
                         SET storage_key = $3,
                             gc_locked_until = NULL,
                             pending_until = now() + interval '15 minutes'
                         WHERE fs_blobs.gc_locked_until IS NOT NULL",
                    )
                    .await
                    .map_err(|e| pg_err("prepare rotate blob failed", e))?;
                client
                    .execute(&rot_stmt, &[&digest, &size_i64, &fresh_key])
                    .await
                    .map_err(|e| pg_err("rotate gc-locked storage_key failed", e))?;
            }
            fresh_key
        } else {
            let key = existing_key.unwrap_or_else(|| digest.clone());
            store.put(&key, bytes).await?;
            key
        };

        let wb_sql = if rls {
            "SELECT app_authorize_workspace_blob($1, $2)"
        } else {
            "WITH ws AS (
               INSERT INTO fs_workspaces (workspace_id)
               SELECT $1
               WHERE NOT EXISTS (SELECT 1 FROM fs_workspaces WHERE workspace_id = $1)
               ON CONFLICT (workspace_id) DO NOTHING
             )
             INSERT INTO fs_workspace_blobs (workspace_id, sha256, staged_at, pending_until)
             SELECT $1::text, $2::text, now(), now() + interval '15 minutes'
             WHERE _brainfs_inline_mode()
             ON CONFLICT (workspace_id, sha256) DO UPDATE
             SET staged_at = now(),
                 pending_until = now() + interval '15 minutes'"
        };
        let wb_stmt = client
            .prepare_cached(wb_sql)
            .await
            .map_err(|e| pg_err("prepare authorize blob failed", e))?;
        client
            .execute(&wb_stmt, &[&workspace_id, &digest])
            .await
            .map_err(|e| pg_err("authorize workspace blob failed", e))?;

        Ok(BlobInfo {
            sha256: digest,
            byte_size,
            inline_bytes: 0,
            storage_key: Some(final_key),
            ref_count: ws_refs,
        })
    }

    async fn stage_blobs_batch_once(
        &self,
        workspace_id: &str,
        blobs: &[(String, Vec<u8>)],
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<(), BrainFsError> {
        if blobs.is_empty() {
            return Ok(());
        }
        let mut inline_map: BTreeMap<&str, &[u8]> = BTreeMap::new();
        for (sha, bytes) in blobs {
            if bytes.len() <= K1_INLINE_BLOB_THRESHOLD {
                inline_map.insert(sha.as_str(), bytes.as_slice());
            } else {
                let _ = self.stage_blob(workspace_id, bytes, object_store).await?;
            }
        }
        if inline_map.is_empty() {
            return Ok(());
        }
        let shas: Vec<&str> = inline_map.keys().copied().collect();
        let contents: Vec<&[u8]> = inline_map.values().copied().collect();

        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let sql = if self.rls(&client).await? {
            "SELECT app_stage_inline_blobs_batch($1, $2::text[], $3::bytea[])"
        } else {
            // fs_blobs is shared by every workspace: a digest that does not match its bytes
            // would overwrite the content another workspace reads. The RPC checks this in SQL;
            // the inline path checks it here, before any write.
            verify_inline_blob_digests(&inline_map)?;
            "WITH ws AS (
               INSERT INTO fs_workspaces (workspace_id)
               SELECT $1
               WHERE NOT EXISTS (SELECT 1 FROM fs_workspaces WHERE workspace_id = $1)
               ON CONFLICT (workspace_id) DO NOTHING
             ),
             ins_b AS (
               INSERT INTO fs_blobs (sha256, byte_size, content, storage_key, ref_count, pending_until, gc_locked_until)
               SELECT t.sha, octet_length(t.content)::bigint, t.content, NULL, 0, now() + interval '15 minutes', NULL
               FROM unnest($2::text[], $3::bytea[]) AS t(sha, content)
               ORDER BY t.sha
               ON CONFLICT (sha256) DO UPDATE
               SET content = EXCLUDED.content,
                   gc_locked_until = NULL,
                   pending_until = GREATEST(
                     COALESCE(fs_blobs.pending_until, '-infinity'::timestamptz),
                     now() + interval '15 minutes'
                   )
               RETURNING sha256
             )
             INSERT INTO fs_workspace_blobs (workspace_id, sha256, staged_at, pending_until)
             SELECT $1, b.sha256, now(), now() + interval '15 minutes'
             FROM ins_b b
             WHERE _brainfs_inline_mode()
             ORDER BY b.sha256
             ON CONFLICT (workspace_id, sha256) DO UPDATE
             SET staged_at = now(),
                 pending_until = now() + interval '15 minutes'"
        };
        let stmt = client
            .prepare_cached(sql)
            .await
            .map_err(|e| pg_err("prepare stage_blobs_batch failed", e))?;
        client
            .execute(&stmt, &[&workspace_id, &shas, &contents])
            .await
            .map_err(|e| pg_err("stage_blobs_batch failed", e))?;
        Ok(())
    }

    async fn inspect_blob_once(
        &self,
        workspace_id: &str,
        sha256: &str,
    ) -> Result<Option<BlobInfo>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let sql = if self.rls(&client).await? {
            "SELECT sha256, byte_size, inline_bytes, storage_key, ws_refs FROM app_inspect_blob($1, $2)"
        } else {
            "SELECT b.sha256,
                    b.byte_size,
                    COALESCE(octet_length(b.content), 0),
                    b.storage_key,
                    (
                      (SELECT count(*) FROM fs_files f WHERE f.workspace_id = $1 AND f.sha256 = $2)
                      + (
                        SELECT count(*) FROM (
                          SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.sha256 IS NOT NULL AND cc.sha256 = $2
                          UNION
                          SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = $2
                        ) u
                      )
                    ) AS ws_refs
             FROM fs_blobs b
             WHERE _brainfs_inline_mode()
               AND b.sha256 = $2
               AND b.gc_locked_until IS NULL
               AND (
                 EXISTS (SELECT 1 FROM fs_workspace_blobs wb WHERE wb.workspace_id = $1 AND wb.sha256 = $2)
                 OR EXISTS (SELECT 1 FROM fs_files f WHERE f.workspace_id = $1 AND f.sha256 = $2)
                 OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.sha256 IS NOT NULL AND cc.sha256 = $2)
                 OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = $2)
               )"
        };
        let stmt = client
            .prepare_cached(sql)
            .await
            .map_err(|e| BrainFsError::Storage(format!("prepare inspect_blob failed: {e}")))?;
        let row = client
            .query_opt(&stmt, &[&workspace_id, &sha256])
            .await
            .map_err(|e| BrainFsError::Storage(format!("inspect_blob failed: {e}")))?;
        Ok(row.map(|r| BlobInfo {
            sha256: r.get(0),
            byte_size: r.get::<_, i64>(1) as u64,
            inline_bytes: r.get::<_, i32>(2) as usize,
            storage_key: r.get(3),
            ref_count: r.get(4),
        }))
    }

    async fn max_checkpoint_seq_once(
        &self,
        workspace_id: &str,
        session_id: &str,
        turn_id: &str,
    ) -> Result<i32, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let sql = if self.rls(&client).await? {
            "SELECT app_max_checkpoint_seq($1, $2, $3)"
        } else {
            "SELECT COALESCE(MAX(checkpoint_seq), 0)
             FROM fs_commits
             WHERE _brainfs_inline_mode() AND workspace_id = $1 AND session_id = $2 AND turn_id = $3"
        };
        let stmt = client.prepare_cached(sql).await.map_err(|e| {
            BrainFsError::Storage(format!("prepare max_checkpoint_seq failed: {e}"))
        })?;
        let row = client
            .query_one(&stmt, &[&workspace_id, &session_id, &turn_id])
            .await
            .map_err(|e| BrainFsError::Storage(format!("max_checkpoint_seq failed: {e}")))?;
        Ok(row.get(0))
    }

    async fn read_blob_with_size_once(
        &self,
        workspace_id: &str,
        sha256: &str,
        range: Option<(u64, u64)>,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<(u64, Vec<u8>), BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let rls = self.rls(&client).await?;

        let (byte_size, inline, storage_key) = if let Some((start, end_inc)) = range {
            let pg_start = i32::try_from(start.saturating_add(1)).unwrap_or(i32::MAX);
            let req_len = if end_inc >= start {
                end_inc.saturating_sub(start).saturating_add(1)
            } else {
                0
            };
            let pg_len = i32::try_from(req_len.min((K1_INLINE_BLOB_THRESHOLD as u64) + 1))
                .unwrap_or(i32::MAX);
            let sql = if rls {
                "SELECT byte_size, content, storage_key FROM app_read_blob_slice($1, $2, $3::int4, $4::int4)"
            } else {
                "SELECT b.byte_size,
                        CASE WHEN b.content IS NOT NULL THEN substring(b.content FROM $3::int4 FOR $4::int4) ELSE NULL END,
                        b.storage_key
                 FROM fs_blobs b
                 WHERE _brainfs_inline_mode()
                   AND b.sha256 = $2
                   AND b.gc_locked_until IS NULL
                   AND (
                     EXISTS (SELECT 1 FROM fs_files f WHERE f.workspace_id = $1 AND f.sha256 = $2)
                     OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.sha256 IS NOT NULL AND cc.sha256 = $2)
                     OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = $2)
                   )"
            };
            let stmt = client.prepare_cached(sql).await.map_err(|e| {
                BrainFsError::Storage(format!("prepare ranged blob read failed: {e}"))
            })?;
            let Some(row) = client
                .query_opt(&stmt, &[&workspace_id, &sha256, &pg_start, &pg_len])
                .await
                .map_err(|e| BrainFsError::Storage(format!("ranged blob read failed: {e}")))?
            else {
                return Err(BrainFsError::NotFound {
                    path: format!("blob:{sha256}"),
                });
            };
            (
                row.get::<_, i64>(0) as u64,
                row.get::<_, Option<Vec<u8>>>(1),
                row.get::<_, Option<String>>(2),
            )
        } else {
            let sql = if rls {
                "SELECT byte_size, content, storage_key FROM app_read_blob_slice($1, $2, NULL::int4, NULL::int4)"
            } else {
                "SELECT b.byte_size, b.content, b.storage_key
                 FROM fs_blobs b
                 WHERE _brainfs_inline_mode()
                   AND b.sha256 = $2
                   AND b.gc_locked_until IS NULL
                   AND (
                     EXISTS (SELECT 1 FROM fs_files f WHERE f.workspace_id = $1 AND f.sha256 = $2)
                     OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.sha256 IS NOT NULL AND cc.sha256 = $2)
                     OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = $2)
                   )"
            };
            let stmt = client.prepare_cached(sql).await.map_err(|e| {
                BrainFsError::Storage(format!("prepare read_blob_with_size failed: {e}"))
            })?;
            let Some(row) = client
                .query_opt(&stmt, &[&workspace_id, &sha256])
                .await
                .map_err(|e| BrainFsError::Storage(format!("read_blob_with_size failed: {e}")))?
            else {
                return Err(BrainFsError::NotFound {
                    path: format!("blob:{sha256}"),
                });
            };
            (
                row.get::<_, i64>(0) as u64,
                row.get::<_, Option<Vec<u8>>>(1),
                row.get::<_, Option<String>>(2),
            )
        };

        if let Some(bytes) = inline {
            if range.is_none() && sha256_hex(&bytes) != sha256 {
                return Err(BrainFsError::Storage(format!(
                    "integrity mismatch reading inline blob '{sha256}'"
                )));
            }
            return Ok((byte_size, bytes));
        }

        if let Some((start, _)) = range
            && (byte_size == 0 || start >= byte_size)
        {
            return Ok((byte_size, Vec::new()));
        }

        let Some(key) = storage_key else {
            return Err(BrainFsError::Storage(format!(
                "blob '{sha256}' has neither inline content nor storage_key"
            )));
        };
        let Some(store) = object_store else {
            return Err(BrainFsError::Storage(format!(
                "blob '{sha256}' requires objectStore to hydrate key '{key}'"
            )));
        };

        let Some(data) = store.get(&key, range).await? else {
            return Err(BrainFsError::NotFound {
                path: format!("blob:{sha256}"),
            });
        };
        if range.is_none() && sha256_hex(&data) != sha256 {
            return Err(BrainFsError::Storage(format!(
                "integrity mismatch reading object-store blob '{sha256}'"
            )));
        }
        Ok((byte_size, data))
    }

    async fn list_paths_for_blob_once(
        &self,
        workspace_id: &str,
        sha256: &str,
    ) -> Result<Vec<String>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let sql = if self.rls(&client).await? {
            "SELECT path FROM app_list_paths_for_blob($1, $2)"
        } else {
            "SELECT path
             FROM fs_files
             WHERE _brainfs_inline_mode() AND workspace_id = $1 AND sha256 = $2"
        };
        let stmt = client.prepare_cached(sql).await.map_err(|e| {
            BrainFsError::Storage(format!("prepare list_paths_for_blob failed: {e}"))
        })?;
        let rows = client
            .query(&stmt, &[&workspace_id, &sha256])
            .await
            .map_err(|e| BrainFsError::Storage(format!("list_paths_for_blob failed: {e}")))?;
        Ok(rows.into_iter().map(|r| r.get(0)).collect())
    }

    async fn read_gateway_blob_once(
        &self,
        workspace_id: &str,
        session_id: &str,
        now_epoch_secs: i64,
        sha256: &str,
        range: Option<(u64, u64)>,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<GatewayBlobLookup, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let rls = self.rls(&client).await?;

        let row_opt = if let Some((start, end_inc)) = range {
            let pg_start = i32::try_from(start.saturating_add(1)).unwrap_or(i32::MAX);
            let req_len = if end_inc >= start {
                end_inc.saturating_sub(start).saturating_add(1)
            } else {
                0
            };
            let pg_len = i32::try_from(req_len.min((K1_INLINE_BLOB_THRESHOLD as u64) + 1))
                .unwrap_or(i32::MAX);
            let sql = if rls {
                "SELECT revoked_at, max_expires_at, byte_size, content, storage_key
                 FROM app_read_gateway_blob_slice($1, $2, $3, $4::int4, $5::int4)"
            } else {
                "SELECT s.revoked_at,
                        s.max_expires_at,
                        b.byte_size,
                        CASE WHEN b.content IS NOT NULL THEN substring(b.content FROM $4::int4 FOR $5::int4) ELSE NULL END,
                        b.storage_key
                 FROM fs_gateway_sessions s
                 LEFT JOIN fs_blobs b
                   ON b.sha256 = $3
                  AND b.gc_locked_until IS NULL
                  AND (
                    EXISTS (SELECT 1 FROM fs_files f WHERE f.workspace_id = $1 AND f.sha256 = $3)
                    OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.sha256 IS NOT NULL AND cc.sha256 = $3)
                    OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = $3)
                  )
                 WHERE _brainfs_inline_mode()
                   AND s.workspace_id = $1
                   AND s.session_id = $2"
            };
            let stmt = client.prepare_cached(sql).await.map_err(|e| {
                BrainFsError::Storage(format!("prepare ranged read_gateway_blob failed: {e}"))
            })?;
            client
                .query_opt(
                    &stmt,
                    &[&workspace_id, &session_id, &sha256, &pg_start, &pg_len],
                )
                .await
                .map_err(|e| {
                    BrainFsError::Storage(format!("ranged read_gateway_blob failed: {e}"))
                })?
        } else {
            let sql = if rls {
                "SELECT revoked_at, max_expires_at, byte_size, content, storage_key
                 FROM app_read_gateway_blob_slice($1, $2, $3, NULL::int4, NULL::int4)"
            } else {
                "SELECT s.revoked_at,
                        s.max_expires_at,
                        b.byte_size,
                        b.content,
                        b.storage_key
                 FROM fs_gateway_sessions s
                 LEFT JOIN fs_blobs b
                   ON b.sha256 = $3
                  AND b.gc_locked_until IS NULL
                  AND (
                    EXISTS (SELECT 1 FROM fs_files f WHERE f.workspace_id = $1 AND f.sha256 = $3)
                    OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.sha256 IS NOT NULL AND cc.sha256 = $3)
                    OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = $3)
                  )
                 WHERE _brainfs_inline_mode()
                   AND s.workspace_id = $1
                   AND s.session_id = $2"
            };
            let stmt = client.prepare_cached(sql).await.map_err(|e| {
                BrainFsError::Storage(format!("prepare read_gateway_blob failed: {e}"))
            })?;
            client
                .query_opt(&stmt, &[&workspace_id, &session_id, &sha256])
                .await
                .map_err(|e| BrainFsError::Storage(format!("read_gateway_blob failed: {e}")))?
        };

        let Some(row) = row_opt else {
            return Ok(GatewayBlobLookup::SessionMissing);
        };
        let revoked_at: Option<DateTime<Utc>> = row.get(0);
        if revoked_at.is_some() {
            return Ok(GatewayBlobLookup::SessionRevoked);
        }
        let max_expires_at: DateTime<Utc> = row.get(1);
        if now_epoch_secs > max_expires_at.timestamp() {
            return Ok(GatewayBlobLookup::SessionExpired);
        }
        let Some(raw_size) = row.get::<_, Option<i64>>(2) else {
            return Ok(GatewayBlobLookup::BlobNotFound);
        };
        let total_size = raw_size as u64;
        if let Some(bytes) = row.get::<_, Option<Vec<u8>>>(3) {
            if range.is_none() && sha256_hex(&bytes) != sha256 {
                return Err(BrainFsError::Storage(format!(
                    "integrity mismatch reading inline blob '{sha256}'"
                )));
            }
            return Ok(GatewayBlobLookup::Found { total_size, bytes });
        }
        if let Some((start, _)) = range
            && (total_size == 0 || start >= total_size)
        {
            return Ok(GatewayBlobLookup::Found {
                total_size,
                bytes: Vec::new(),
            });
        }
        let Some(key) = row.get::<_, Option<String>>(4) else {
            return Err(BrainFsError::Storage(format!(
                "blob '{sha256}' has neither inline content nor storage_key"
            )));
        };
        let Some(store) = object_store else {
            return Err(BrainFsError::Storage(format!(
                "blob '{sha256}' requires objectStore to hydrate key '{key}'"
            )));
        };
        let Some(data) = store.get(&key, range).await? else {
            return Ok(GatewayBlobLookup::BlobNotFound);
        };
        if range.is_none() && sha256_hex(&data) != sha256 {
            return Err(BrainFsError::Storage(format!(
                "integrity mismatch reading object-store blob '{sha256}'"
            )));
        }
        Ok(GatewayBlobLookup::Found {
            total_size,
            bytes: data,
        })
    }

    async fn read_file_fast_once(
        &self,
        workspace_id: &str,
        rel_path: &str,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<Option<(FileEntry, Option<Vec<u8>>)>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let sql = if self.rls(&client).await? {
            "SELECT workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at,
                    content, storage_key, has_blob
             FROM app_read_files_batch($1, ARRAY[$2::text])"
        } else {
            "SELECT f.workspace_id, f.path, f.sha256, f.byte_size, f.mode,
                    f.symlink_target, f.commit_id, f.updated_at,
                    b.content, b.storage_key, (b.sha256 IS NOT NULL) AS has_blob
             FROM fs_files f
             LEFT JOIN fs_blobs b
               ON b.sha256 = f.sha256
              AND b.gc_locked_until IS NULL
             WHERE _brainfs_inline_mode()
               AND f.workspace_id = $1
               AND f.path = $2"
        };
        let stmt = client
            .prepare_cached(sql)
            .await
            .map_err(|e| pg_err("prepare read_file_fast failed", e))?;
        let Some(row) = client
            .query_opt(&stmt, &[&workspace_id, &rel_path])
            .await
            .map_err(|e| pg_err("read_file_fast failed", e))?
        else {
            return Ok(None);
        };

        let entry = FileEntry {
            workspace_id: row.get(0),
            path: row.get(1),
            sha256: row.get(2),
            byte_size: row.get::<_, i64>(3) as u64,
            mode: row.get(4),
            symlink_target: row.get(5),
            commit_id: row.get(6),
            updated_at: row.get(7),
        };
        let has_blob: bool = row.get(10);
        if entry.symlink_target.is_some() {
            return Ok(Some((entry, None)));
        }
        if !has_blob {
            return Err(BrainFsError::Storage(format!(
                "blob '{}' missing or GC-locked for live path '{}'",
                entry.sha256, entry.path
            )));
        }
        if let Some(inline) = row.get::<_, Option<Vec<u8>>>(8) {
            if sha256_hex(&inline) != entry.sha256 {
                return Err(BrainFsError::Storage(format!(
                    "integrity mismatch reading inline blob '{}'",
                    entry.sha256
                )));
            }
            return Ok(Some((entry, Some(inline))));
        }
        let Some(key) = row.get::<_, Option<String>>(9) else {
            return Err(BrainFsError::Storage(format!(
                "blob '{}' has neither inline content nor storage_key",
                entry.sha256
            )));
        };
        let Some(store) = object_store else {
            return Err(BrainFsError::Storage(format!(
                "blob '{}' requires objectStore to hydrate key '{key}'",
                entry.sha256
            )));
        };
        let Some(data) = store.get(&key, None).await? else {
            return Err(BrainFsError::NotFound {
                path: format!("blob:{}", entry.sha256),
            });
        };
        if sha256_hex(&data) != entry.sha256 {
            return Err(BrainFsError::Storage(format!(
                "integrity mismatch reading object-store blob '{}'",
                entry.sha256
            )));
        }
        Ok(Some((entry, Some(data))))
    }

    async fn get_file_once(
        &self,
        workspace_id: &str,
        rel_path: &str,
    ) -> Result<Option<FileEntry>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let sql = if self.rls(&client).await? {
            "SELECT workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
             FROM app_get_files_batch($1, ARRAY[$2::text])"
        } else {
            "SELECT workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
             FROM fs_files
             WHERE _brainfs_inline_mode() AND workspace_id = $1 AND path = $2"
        };
        let stmt = client
            .prepare_cached(sql)
            .await
            .map_err(|e| BrainFsError::Storage(format!("prepare get_file failed: {e}")))?;
        let row = client
            .query_opt(&stmt, &[&workspace_id, &rel_path])
            .await
            .map_err(|e| BrainFsError::Storage(format!("get_file failed: {e}")))?;
        Ok(row.map(|r| FileEntry {
            workspace_id: r.get(0),
            path: r.get(1),
            sha256: r.get(2),
            byte_size: r.get::<_, i64>(3) as u64,
            mode: r.get(4),
            symlink_target: r.get(5),
            commit_id: r.get(6),
            updated_at: r.get(7),
        }))
    }

    async fn get_file_hashes_batch_once(
        &self,
        workspace_id: &str,
        rel_paths: &[String],
    ) -> Result<BTreeMap<String, String>, BrainFsError> {
        if rel_paths.is_empty() {
            return Ok(BTreeMap::new());
        }
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let sql = if self.rls(&client).await? {
            "SELECT path, sha256 FROM app_get_file_hashes_batch($1, $2::text[])"
        } else {
            "SELECT path, sha256
             FROM fs_files
             WHERE _brainfs_inline_mode() AND workspace_id = $1 AND path = ANY($2)"
        };
        let stmt = client.prepare_cached(sql).await.map_err(|e| {
            BrainFsError::Storage(format!("prepare get_file_hashes_batch failed: {e}"))
        })?;
        let rows = client
            .query(&stmt, &[&workspace_id, &rel_paths])
            .await
            .map_err(|e| BrainFsError::Storage(format!("get_file_hashes_batch failed: {e}")))?;
        let mut out = BTreeMap::new();
        for r in rows {
            out.insert(r.get(0), r.get(1));
        }
        Ok(out)
    }

    async fn get_files_batch_once(
        &self,
        workspace_id: &str,
        rel_paths: &[String],
    ) -> Result<BTreeMap<String, FileEntry>, BrainFsError> {
        if rel_paths.is_empty() {
            return Ok(BTreeMap::new());
        }
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let sql = if self.rls(&client).await? {
            "SELECT workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
             FROM app_get_files_batch($1, $2::text[])"
        } else {
            "SELECT workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
             FROM fs_files
             WHERE _brainfs_inline_mode() AND workspace_id = $1 AND path = ANY($2)"
        };
        let stmt = client
            .prepare_cached(sql)
            .await
            .map_err(|e| BrainFsError::Storage(format!("prepare get_files_batch failed: {e}")))?;
        let rows = client
            .query(&stmt, &[&workspace_id, &rel_paths])
            .await
            .map_err(|e| BrainFsError::Storage(format!("get_files_batch failed: {e}")))?;
        let mut out = BTreeMap::new();
        for r in rows {
            let entry = FileEntry {
                workspace_id: r.get(0),
                path: r.get(1),
                sha256: r.get(2),
                byte_size: r.get::<_, i64>(3) as u64,
                mode: r.get(4),
                symlink_target: r.get(5),
                commit_id: r.get(6),
                updated_at: r.get(7),
            };
            out.insert(entry.path.clone(), entry);
        }
        Ok(out)
    }

    async fn read_files_batch_once(
        &self,
        workspace_id: &str,
        rel_paths: &[String],
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<BTreeMap<String, (FileEntry, Option<Vec<u8>>)>, BrainFsError> {
        if rel_paths.is_empty() {
            return Ok(BTreeMap::new());
        }
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let sql = if self.rls(&client).await? {
            "SELECT workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at,
                    content, storage_key, has_blob
             FROM app_read_files_batch($1, $2::text[])"
        } else {
            "SELECT f.workspace_id, f.path, f.sha256, f.byte_size, f.mode,
                    f.symlink_target, f.commit_id, f.updated_at,
                    b.content, b.storage_key, (b.sha256 IS NOT NULL) AS has_blob
             FROM fs_files f
             LEFT JOIN fs_blobs b
               ON b.sha256 = f.sha256
              AND b.gc_locked_until IS NULL
             WHERE _brainfs_inline_mode()
               AND f.workspace_id = $1
               AND f.path = ANY($2)"
        };
        let stmt = client
            .prepare_cached(sql)
            .await
            .map_err(|e| pg_err("prepare read_files_batch failed", e))?;
        let rows = client
            .query(&stmt, &[&workspace_id, &rel_paths])
            .await
            .map_err(|e| pg_err("read_files_batch failed", e))?;

        let mut out = BTreeMap::new();
        for row in rows {
            let entry = FileEntry {
                workspace_id: row.get(0),
                path: row.get(1),
                sha256: row.get(2),
                byte_size: row.get::<_, i64>(3) as u64,
                mode: row.get(4),
                symlink_target: row.get(5),
                commit_id: row.get(6),
                updated_at: row.get(7),
            };
            let has_blob: bool = row.get(10);
            let rel_key = entry.path.clone();
            if entry.symlink_target.is_some() {
                out.insert(rel_key, (entry, None));
                continue;
            }
            if !has_blob {
                return Err(BrainFsError::Storage(format!(
                    "blob '{}' missing or GC-locked for live path '{}'",
                    entry.sha256, entry.path
                )));
            }
            if let Some(inline) = row.get::<_, Option<Vec<u8>>>(8) {
                if sha256_hex(&inline) != entry.sha256 {
                    return Err(BrainFsError::Storage(format!(
                        "integrity mismatch reading inline blob '{}'",
                        entry.sha256
                    )));
                }
                out.insert(rel_key, (entry, Some(inline)));
                continue;
            }
            let Some(key) = row.get::<_, Option<String>>(9) else {
                return Err(BrainFsError::Storage(format!(
                    "blob '{}' has neither inline content nor storage_key",
                    entry.sha256
                )));
            };
            let Some(store) = object_store else {
                return Err(BrainFsError::Storage(format!(
                    "blob '{}' requires objectStore to hydrate key '{key}'",
                    entry.sha256
                )));
            };
            let Some(data) = store.get(&key, None).await? else {
                return Err(BrainFsError::NotFound {
                    path: format!("blob:{}", entry.sha256),
                });
            };
            if sha256_hex(&data) != entry.sha256 {
                return Err(BrainFsError::Storage(format!(
                    "integrity mismatch reading object-store blob '{}'",
                    entry.sha256
                )));
            }
            out.insert(rel_key, (entry, Some(data)));
        }
        Ok(out)
    }

    async fn stat_path_or_dir_once(
        &self,
        workspace_id: &str,
        rel_path: &str,
    ) -> Result<PathOrDirStat, BrainFsError> {
        let exact = rel_path.trim_matches('/').to_string();
        if exact.is_empty() {
            return Ok(PathOrDirStat::Directory);
        }
        let lower = format!("{exact}/");
        let upper = format!("{exact}0");
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let sql = if self.rls(&client).await? {
            "SELECT kind, workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
             FROM app_stat_path_or_dir($1, $2, $3, $4)"
        } else {
            "(
               SELECT 1::int4 AS kind, workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
               FROM fs_files
               WHERE _brainfs_inline_mode() AND workspace_id = $1 AND path = $2
               LIMIT 1
             )
             UNION ALL
             (
               SELECT 2::int4 AS kind, workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
               FROM fs_files
               WHERE _brainfs_inline_mode() AND workspace_id = $1 AND path ~>=~ $3 AND path ~<~ $4
               ORDER BY path USING ~<~
               LIMIT 1
             )"
        };
        let stmt = client
            .prepare_cached(sql)
            .await
            .map_err(|e| BrainFsError::Storage(format!("prepare stat_path_or_dir failed: {e}")))?;
        let rows = client
            .query(&stmt, &[&workspace_id, &exact, &lower, &upper])
            .await
            .map_err(|e| BrainFsError::Storage(format!("stat_path_or_dir failed: {e}")))?;

        let mut saw_dir = false;
        for r in rows {
            let kind: i32 = r.get(0);
            if kind == 1 {
                return Ok(PathOrDirStat::File(FileEntry {
                    workspace_id: r.get(1),
                    path: r.get(2),
                    sha256: r.get(3),
                    byte_size: r.get::<_, i64>(4) as u64,
                    mode: r.get(5),
                    symlink_target: r.get(6),
                    commit_id: r.get(7),
                    updated_at: r.get(8),
                }));
            }
            saw_dir = true;
        }
        if saw_dir {
            Ok(PathOrDirStat::Directory)
        } else {
            Ok(PathOrDirStat::Missing)
        }
    }

    async fn list_dir_entries_once(
        &self,
        workspace_id: &str,
        dir_rel: &str,
    ) -> Result<Vec<DirectChildEntry>, BrainFsError> {
        let clean = dir_rel.trim_matches('/');
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let rls = self.rls(&client).await?;

        let rows = if clean.is_empty() {
            let sql = if rls {
                "SELECT workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at, child_name, is_dir
                 FROM app_list_dir_entries($1, '', NULL)"
            } else {
                "WITH RECURSIVE skip_scan AS (
                   (
                     SELECT
                       f.workspace_id, f.path, f.sha256, f.byte_size, f.mode, f.symlink_target, f.commit_id, f.updated_at,
                       f.path AS rest,
                       CASE
                         WHEN strpos(f.path, '/') > 0
                           THEN split_part(f.path, '/', 1) || '0'
                         ELSE f.path || chr(1)
                       END AS next_lower
                     FROM fs_files f
                     WHERE f.workspace_id = $1
                     ORDER BY f.path USING ~<~
                     LIMIT 1
                   )
                   UNION ALL
                   SELECT
                     nxt.workspace_id, nxt.path, nxt.sha256, nxt.byte_size, nxt.mode, nxt.symlink_target, nxt.commit_id, nxt.updated_at,
                     nxt.path AS rest,
                     CASE
                       WHEN strpos(nxt.path, '/') > 0
                         THEN split_part(nxt.path, '/', 1) || '0'
                       ELSE nxt.path || chr(1)
                     END AS next_lower
                   FROM skip_scan cur
                   CROSS JOIN LATERAL (
                     SELECT f.workspace_id, f.path, f.sha256, f.byte_size, f.mode, f.symlink_target, f.commit_id, f.updated_at
                     FROM fs_files f
                     WHERE f.workspace_id = cur.workspace_id
                       AND f.path ~>=~ cur.next_lower
                     ORDER BY f.path USING ~<~
                     LIMIT 1
                   ) nxt
                 )
                 SELECT
                   workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at,
                   CASE WHEN strpos(rest, '/') > 0 THEN split_part(rest, '/', 1) ELSE rest END AS child_name,
                   (strpos(rest, '/') > 0) AS is_dir
                 FROM skip_scan
                 WHERE _brainfs_inline_mode()"
            };
            let stmt = client
                .prepare_cached(sql)
                .await
                .map_err(|e| BrainFsError::Storage(format!("prepare list_dir_entries root failed: {e}")))?;
            client.query(&stmt, &[&workspace_id]).await
        } else {
            let prefix = format!("{clean}/");
            let upper = format!("{clean}0");
            let sql = if rls {
                "SELECT workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at, child_name, is_dir
                 FROM app_list_dir_entries($1, $2, $3)"
            } else {
                "WITH RECURSIVE skip_scan AS (
                   (
                     SELECT
                       f.workspace_id, f.path, f.sha256, f.byte_size, f.mode, f.symlink_target, f.commit_id, f.updated_at,
                       substring(f.path FROM char_length($2) + 1) AS rest,
                       CASE
                         WHEN strpos(substring(f.path FROM char_length($2) + 1), '/') > 0
                           THEN $2 || split_part(substring(f.path FROM char_length($2) + 1), '/', 1) || '0'
                         ELSE f.path || chr(1)
                       END AS next_lower
                     FROM fs_files f
                     WHERE f.workspace_id = $1
                       AND f.path ~>=~ $2
                       AND f.path ~<~ $3
                     ORDER BY f.path USING ~<~
                     LIMIT 1
                   )
                   UNION ALL
                   SELECT
                     nxt.workspace_id, nxt.path, nxt.sha256, nxt.byte_size, nxt.mode, nxt.symlink_target, nxt.commit_id, nxt.updated_at,
                     substring(nxt.path FROM char_length($2) + 1) AS rest,
                     CASE
                       WHEN strpos(substring(nxt.path FROM char_length($2) + 1), '/') > 0
                         THEN $2 || split_part(substring(nxt.path FROM char_length($2) + 1), '/', 1) || '0'
                       ELSE nxt.path || chr(1)
                     END AS next_lower
                   FROM skip_scan cur
                   CROSS JOIN LATERAL (
                     SELECT f.workspace_id, f.path, f.sha256, f.byte_size, f.mode, f.symlink_target, f.commit_id, f.updated_at
                     FROM fs_files f
                     WHERE f.workspace_id = cur.workspace_id
                       AND f.path ~>=~ cur.next_lower
                       AND f.path ~<~ $3
                     ORDER BY f.path USING ~<~
                     LIMIT 1
                   ) nxt
                 )
                 SELECT
                   workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at,
                   CASE WHEN strpos(rest, '/') > 0 THEN split_part(rest, '/', 1) ELSE rest END AS child_name,
                   (strpos(rest, '/') > 0) AS is_dir
                 FROM skip_scan
                 WHERE _brainfs_inline_mode()"
            };
            let stmt = client
                .prepare_cached(sql)
                .await
                .map_err(|e| BrainFsError::Storage(format!("prepare list_dir_entries prefix failed: {e}")))?;
            client
                .query(&stmt, &[&workspace_id, &prefix, &upper])
                .await
        }
        .map_err(|e| BrainFsError::Storage(format!("list_dir_entries failed: {e}")))?;

        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            let is_dir: bool = r.get(9);
            if is_dir {
                out.push(DirectChildEntry::Directory { name: r.get(8) });
            } else {
                out.push(DirectChildEntry::File(FileEntry {
                    workspace_id: r.get(0),
                    path: r.get(1),
                    sha256: r.get(2),
                    byte_size: r.get::<_, i64>(3) as u64,
                    mode: r.get(4),
                    symlink_target: r.get(5),
                    commit_id: r.get(6),
                    updated_at: r.get(7),
                }));
            }
        }
        Ok(out)
    }

    async fn list_files_once(
        &self,
        workspace_id: &str,
        rel_prefix: Option<&str>,
    ) -> Result<Vec<FileEntry>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let rls = self.rls(&client).await?;
        let rows = match rel_prefix {
            Some(prefix) if !prefix.is_empty() => {
                let exact = prefix.trim_end_matches('/').to_string();
                let lower = format!("{exact}/");
                let upper = format!("{exact}0");
                let sql = if rls {
                    "SELECT path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
                     FROM app_list_files($1, $2, $3, $4)"
                } else {
                    "(SELECT path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
                      FROM fs_files
                      WHERE _brainfs_inline_mode() AND workspace_id = $1 AND path = $2)
                     UNION ALL
                     (SELECT path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
                      FROM fs_files
                      WHERE _brainfs_inline_mode() AND workspace_id = $1 AND path ~>=~ $3 AND path ~<~ $4
                      ORDER BY path USING ~<~)"
                };
                let stmt = client.prepare_cached(sql).await.map_err(|e| {
                    BrainFsError::Storage(format!("prepare list_files prefix failed: {e}"))
                })?;
                client
                    .query(&stmt, &[&workspace_id, &exact, &lower, &upper])
                    .await
            }
            _ => {
                let sql = if rls {
                    "SELECT path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
                     FROM app_list_files($1, NULL, NULL, NULL)"
                } else {
                    "SELECT path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
                     FROM fs_files
                     WHERE _brainfs_inline_mode() AND workspace_id = $1
                     ORDER BY path USING ~<~"
                };
                let stmt = client.prepare_cached(sql).await.map_err(|e| {
                    BrainFsError::Storage(format!("prepare list_files failed: {e}"))
                })?;
                client.query(&stmt, &[&workspace_id]).await
            }
        }
        .map_err(|e| BrainFsError::Storage(format!("list_files failed: {e}")))?;

        let ws_owned = workspace_id.to_string();
        Ok(rows
            .into_iter()
            .map(|r| FileEntry {
                workspace_id: ws_owned.clone(),
                path: r.get(0),
                sha256: r.get(1),
                byte_size: r.get::<_, i64>(2) as u64,
                mode: r.get(3),
                symlink_target: r.get(4),
                commit_id: r.get(5),
                updated_at: r.get(6),
            })
            .collect())
    }

    async fn read_pinned_blob_once(
        &self,
        scope_id: &str,
        sha256: &str,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<Vec<u8>, BrainFsError> {
        validate_scope(scope_id)?;
        validate_digest(sha256)?;
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let sql = if self.rls(&client).await? {
            "SELECT byte_size, content, storage_key FROM app_read_pinned_blob($1, $2)"
        } else {
            "SELECT b.byte_size, b.content, b.storage_key
             FROM fs_blobs b
             JOIN fs_blob_pins p ON p.sha256 = b.sha256
             WHERE _brainfs_inline_mode() AND p.scope_id = $1 AND b.sha256 = $2 AND b.gc_locked_until IS NULL"
        };
        let row = client
            .query_opt(sql, &[&scope_id, &sha256])
            .await
            .map_err(|e| pg_err("read pinned blob failed", e))?;
        drop(client);
        let Some(row) = row else {
            return Err(blob_not_found(vec![sha256.to_string()]));
        };
        let byte_size: i64 = row.get(0);
        let content: Option<Vec<u8>> = row.get(1);
        let storage_key: Option<String> = row.get(2);
        read_pinned_bytes(
            sha256,
            u64::try_from(byte_size).map_err(|_| {
                BrainFsError::Storage(format!("blob '{sha256}' has a negative byte_size"))
            })?,
            content,
            storage_key,
            object_store,
        )
        .await
    }

    async fn release_claim_once(
        &self,
        workspace_id: &str,
        claim_id: Uuid,
        session_id: Option<&str>,
    ) -> Result<bool, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        if self.rls(&client).await? {
            let row = client
                .query_one(
                    "SELECT app_release_claim($1, $2, $3)",
                    &[&workspace_id, &claim_id, &session_id],
                )
                .await
                .map_err(|e| pg_err("release_claim failed", e))?;
            return Ok(row.get::<_, i64>(0) > 0);
        }
        let count = match session_id {
            Some(sid) => client
                .execute(
                    "DELETE FROM fs_path_claims WHERE _brainfs_inline_mode() AND workspace_id = $1 AND claim_id = $2 AND session_id = $3",
                    &[&workspace_id, &claim_id, &sid],
                )
                .await,
            None => client
                .execute(
                    "DELETE FROM fs_path_claims WHERE _brainfs_inline_mode() AND workspace_id = $1 AND claim_id = $2",
                    &[&workspace_id, &claim_id],
                )
                .await,
        }
        .map_err(|e| pg_err("release_claim failed", e))?;
        Ok(count > 0)
    }

    async fn list_active_claims_once(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<PathClaim>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let sql = if self.rls(&client).await? {
            "SELECT claim_id, workspace_id, session_id, pattern, expires_at, created_at
             FROM app_list_active_claims($1)"
        } else {
            "SELECT claim_id, workspace_id, session_id, pattern, expires_at, created_at
             FROM fs_path_claims
             WHERE _brainfs_inline_mode() AND workspace_id = $1 AND expires_at > now()
             ORDER BY created_at ASC"
        };
        let rows = client
            .query(sql, &[&workspace_id])
            .await
            .map_err(|e| pg_err("list_active_claims failed", e))?;
        Ok(rows
            .into_iter()
            .map(|r| PathClaim {
                claim_id: r.get(0),
                workspace_id: r.get(1),
                session_id: r.get(2),
                pattern: r.get(3),
                expires_at: r.get(4),
                created_at: r.get(5),
            })
            .collect())
    }

    async fn list_commits_once(
        &self,
        workspace_id: &str,
        limit: usize,
    ) -> Result<Vec<CommitSummary>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let lim = limit.max(1) as i64;
        let sql = if self.rls(&client).await? {
            "SELECT commit_id, workspace_id, parent_commit_id, session_id, turn_id,
                    checkpoint_seq, is_checkpoint, superseded_by, message, created_at
             FROM app_list_commits($1, $2)"
        } else {
            "SELECT commit_id, workspace_id, parent_commit_id, session_id, turn_id,
                    checkpoint_seq, is_checkpoint, superseded_by, message, created_at
             FROM fs_commits
             WHERE _brainfs_inline_mode() AND workspace_id = $1 AND superseded_by IS NULL
             ORDER BY commit_id DESC
             LIMIT $2"
        };
        let stmt = client
            .prepare_cached(sql)
            .await
            .map_err(|e| BrainFsError::Storage(format!("prepare list_commits failed: {e}")))?;
        let rows = client
            .query(&stmt, &[&workspace_id, &lim])
            .await
            .map_err(|e| BrainFsError::Storage(format!("list_commits failed: {e}")))?;
        Ok(rows
            .into_iter()
            .map(|r| CommitSummary {
                commit_id: r.get(0),
                workspace_id: r.get(1),
                parent_commit_id: r.get(2),
                session_id: r.get(3),
                turn_id: r.get(4),
                checkpoint_seq: r.get(5),
                is_checkpoint: r.get(6),
                superseded_by: r.get(7),
                message: r.get(8),
                created_at: r.get(9),
            })
            .collect())
    }

    async fn file_history_once(
        &self,
        workspace_id: &str,
        rel_path: &str,
        limit: usize,
    ) -> Result<Vec<FileRevision>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        // The inline join matches on (workspace_id, commit_id), as the RPC does.
        let sql = if self.rls(&client).await? {
            "SELECT commit_id, path, previous_path, op, sha256, byte_size, mode, message, created_at
             FROM app_file_history_page($1, $2, $3, NULL::bigint)"
        } else {
            "SELECT cc.commit_id, cc.path, cc.previous_path, cc.op, cc.sha256,
                    cc.byte_size, cc.mode, c.message, c.created_at
             FROM fs_commit_changes cc
             JOIN fs_commits c ON c.workspace_id = cc.workspace_id AND c.commit_id = cc.commit_id
             WHERE _brainfs_inline_mode()
               AND cc.workspace_id = $1
               AND cc.path = $2
               AND cc.commit_id < $3
               AND (
                 c.superseded_by IS NULL
                 OR NOT EXISTS (
                   SELECT 1 FROM fs_commit_changes cc2
                   WHERE cc2.workspace_id = cc.workspace_id
                     AND cc2.commit_id = c.superseded_by
                     AND cc2.path = cc.path
                 )
               )
             ORDER BY cc.commit_id DESC"
        };
        let stmt = client
            .prepare_cached(sql)
            .await
            .map_err(|e| BrainFsError::Storage(format!("prepare file_history failed: {e}")))?;

        let mut current_path = rel_path.to_string();
        let mut before_commit = i64::MAX;
        let mut out = Vec::new();

        while out.len() < limit.max(1) {
            let rows = client
                .query(&stmt, &[&workspace_id, &current_path, &before_commit])
                .await
                .map_err(|e| BrainFsError::Storage(format!("file_history query failed: {e}")))?;

            if rows.is_empty() {
                break;
            }

            let mut renamed_from: Option<(String, i64)> = None;
            for r in rows {
                let commit_id: i64 = r.get(0);
                let prev_path: Option<String> = r.get(2);
                out.push(FileRevision {
                    commit_id,
                    path: r.get(1),
                    previous_path: prev_path.clone(),
                    op: r.get(3),
                    sha256: r.get(4),
                    byte_size: r.get::<_, i64>(5) as u64,
                    mode: r.get(6),
                    message: r.get(7),
                    created_at: r.get(8),
                });
                if out.len() >= limit.max(1) {
                    break;
                }
                if let Some(prev) = prev_path
                    && prev != current_path
                {
                    renamed_from = Some((prev, commit_id));
                    break;
                }
            }

            if let Some((prev, cid)) = renamed_from {
                current_path = prev;
                before_commit = cid;
            } else {
                break;
            }
        }

        Ok(out)
    }

    async fn commit_changes_once(
        &self,
        workspace_id: &str,
        commit_id: i64,
    ) -> Result<Vec<CommitChange>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let sql = if self.rls(&client).await? {
            "SELECT commit_id, workspace_id, path, previous_path, op, sha256,
                    previous_sha256, mode, symlink_target, byte_size
             FROM app_commit_changes($1, $2)"
        } else {
            "SELECT commit_id, workspace_id, path, previous_path, op, sha256,
                    previous_sha256, mode, symlink_target, byte_size
             FROM fs_commit_changes
             WHERE _brainfs_inline_mode() AND workspace_id = $1 AND commit_id = $2
             ORDER BY path ASC"
        };
        let stmt = client
            .prepare_cached(sql)
            .await
            .map_err(|e| BrainFsError::Storage(format!("prepare commit_changes failed: {e}")))?;
        let rows = client
            .query(&stmt, &[&workspace_id, &commit_id])
            .await
            .map_err(|e| BrainFsError::Storage(format!("commit_changes failed: {e}")))?;
        Ok(rows
            .into_iter()
            .map(|r| CommitChange {
                commit_id: r.get(0),
                workspace_id: r.get(1),
                path: r.get(2),
                previous_path: r.get(3),
                op: r.get(4),
                sha256: r.get(5),
                previous_sha256: r.get(6),
                mode: r.get(7),
                symlink_target: r.get(8),
                byte_size: r.get::<_, i64>(9) as u64,
            })
            .collect())
    }

    async fn commits_since_once(
        &self,
        workspace_id: &str,
        since_commit_id: i64,
        limit: usize,
    ) -> Result<Vec<CommitEvent>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let lim = limit.max(1) as i64;
        let sql = if self.rls(&client).await? {
            "SELECT commit_id, workspace_id, session_id, turn_id, message, created_at,
                    path, previous_path, op, sha256, previous_sha256, mode, symlink_target, byte_size
             FROM app_commits_since($1, $2, $3)"
        } else {
            "WITH target_commits AS (
               SELECT c.commit_id, c.workspace_id, c.session_id, c.turn_id, c.message, c.created_at
               FROM fs_commits c
               WHERE c.workspace_id = $1
                 AND c.commit_id > $2
                 AND EXISTS (
                   SELECT 1 FROM fs_commit_changes ch
                   WHERE ch.workspace_id = c.workspace_id
                     AND ch.commit_id = c.commit_id
                     AND NOT ch.is_coalesced
                 )
               ORDER BY c.commit_id ASC
               LIMIT $3
             )
             SELECT tc.commit_id, tc.workspace_id, tc.session_id, tc.turn_id, tc.message, tc.created_at,
                    ch.path,
                    CASE WHEN ch.physical_op IS NOT NULL THEN NULL ELSE ch.previous_path END AS previous_path,
                    COALESCE(ch.physical_op, ch.op) AS op,
                    ch.sha256, ch.previous_sha256, ch.mode, ch.symlink_target, ch.byte_size
             FROM target_commits tc
             JOIN fs_commit_changes ch
               ON ch.workspace_id = tc.workspace_id
              AND ch.commit_id = tc.commit_id
              AND NOT ch.is_coalesced
             WHERE _brainfs_inline_mode()
             ORDER BY tc.commit_id ASC, ch.path ASC"
        };
        let stmt = client
            .prepare_cached(sql)
            .await
            .map_err(|e| BrainFsError::Storage(format!("prepare commits_since failed: {e}")))?;

        let rows = client
            .query(&stmt, &[&workspace_id, &since_commit_id, &lim])
            .await
            .map_err(|e| BrainFsError::Storage(format!("commits_since failed: {e}")))?;

        let mut events: Vec<CommitEvent> = Vec::new();
        for r in rows {
            let cid: i64 = r.get(0);
            let change = CommitChange {
                commit_id: cid,
                workspace_id: r.get(1),
                path: r.get(6),
                previous_path: r.get(7),
                op: r.get(8),
                sha256: r.get(9),
                previous_sha256: r.get(10),
                mode: r.get(11),
                symlink_target: r.get(12),
                byte_size: r.get::<_, i64>(13) as u64,
            };
            if let Some(last) = events.last_mut()
                && last.commit_id == cid
            {
                last.changes.push(change);
            } else {
                events.push(CommitEvent {
                    commit_id: cid,
                    workspace_id: r.get(1),
                    session_id: r.get(2),
                    turn_id: r.get(3),
                    message: r.get(4),
                    created_at: r.get(5),
                    changes: vec![change],
                });
            }
        }
        Ok(events)
    }

    async fn upsert_gateway_session_once(
        &self,
        workspace_id: &str,
        session_id: &str,
        max_expires_at: DateTime<Utc>,
    ) -> Result<GatewaySessionRecord, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let sql = if self.rls(&client).await? {
            "SELECT workspace_id, session_id, max_expires_at, revoked_at, created_at
             FROM app_upsert_gateway_session($1, $2, $3)"
        } else {
            "WITH ws AS (
               INSERT INTO fs_workspaces (workspace_id)
               SELECT $1
               WHERE NOT EXISTS (SELECT 1 FROM fs_workspaces WHERE workspace_id = $1)
               ON CONFLICT (workspace_id) DO NOTHING
             )
             INSERT INTO fs_gateway_sessions (workspace_id, session_id, max_expires_at)
             SELECT $1::text, $2::text, $3::timestamptz
             WHERE _brainfs_inline_mode()
             ON CONFLICT (workspace_id, session_id) DO UPDATE
             SET max_expires_at = CASE
                   WHEN fs_gateway_sessions.revoked_at IS NULL THEN EXCLUDED.max_expires_at
                   ELSE fs_gateway_sessions.max_expires_at
                 END,
                 revoked_at = fs_gateway_sessions.revoked_at
             RETURNING workspace_id, session_id, max_expires_at, revoked_at, created_at"
        };
        let stmt = client.prepare_cached(sql).await.map_err(|e| {
            BrainFsError::Storage(format!("prepare upsert_gateway_session failed: {e}"))
        })?;
        let row = client
            .query_one(&stmt, &[&workspace_id, &session_id, &max_expires_at])
            .await
            .map_err(|e| BrainFsError::Storage(format!("upsert_gateway_session failed: {e}")))?;
        let revoked_at: Option<DateTime<Utc>> = row.get(3);
        if revoked_at.is_some() {
            return Err(BrainFsError::InvalidArgument(format!(
                "gateway session '{session_id}' has been revoked and cannot be re-minted"
            )));
        }
        Ok(GatewaySessionRecord {
            workspace_id: row.get(0),
            session_id: row.get(1),
            max_expires_at: row.get(2),
            revoked_at,
            created_at: row.get(4),
        })
    }

    async fn get_gateway_session_once(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<Option<GatewaySessionRecord>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let sql = if self.rls(&client).await? {
            "SELECT workspace_id, session_id, max_expires_at, revoked_at, created_at
             FROM app_get_gateway_session($1, $2)"
        } else {
            "SELECT workspace_id, session_id, max_expires_at, revoked_at, created_at
             FROM fs_gateway_sessions
             WHERE _brainfs_inline_mode() AND workspace_id = $1 AND session_id = $2"
        };
        let stmt = client.prepare_cached(sql).await.map_err(|e| {
            BrainFsError::Storage(format!("prepare get_gateway_session failed: {e}"))
        })?;
        let row = client
            .query_opt(&stmt, &[&workspace_id, &session_id])
            .await
            .map_err(|e| BrainFsError::Storage(format!("get_gateway_session failed: {e}")))?;
        Ok(row.map(|r| GatewaySessionRecord {
            workspace_id: r.get(0),
            session_id: r.get(1),
            max_expires_at: r.get(2),
            revoked_at: r.get(3),
            created_at: r.get(4),
        }))
    }

    async fn revoke_gateway_session_once(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<bool, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        if self.rls(&client).await? {
            let stmt = client
                .prepare_cached("SELECT app_revoke_gateway_session($1, $2)")
                .await
                .map_err(|e| {
                    BrainFsError::Storage(format!("prepare revoke_gateway_session failed: {e}"))
                })?;
            let row = client
                .query_one(&stmt, &[&workspace_id, &session_id])
                .await
                .map_err(|e| {
                    BrainFsError::Storage(format!("revoke_gateway_session failed: {e}"))
                })?;
            return Ok(row.get::<_, i64>(0) > 0);
        }
        let stmt = client
            .prepare_cached(
                "UPDATE fs_gateway_sessions
                 SET revoked_at = COALESCE(revoked_at, now())
                 WHERE _brainfs_inline_mode() AND workspace_id = $1 AND session_id = $2",
            )
            .await
            .map_err(|e| {
                BrainFsError::Storage(format!("prepare revoke_gateway_session failed: {e}"))
            })?;
        let updated = client
            .execute(&stmt, &[&workspace_id, &session_id])
            .await
            .map_err(|e| BrainFsError::Storage(format!("revoke_gateway_session failed: {e}")))?;
        Ok(updated > 0)
    }

    async fn search_hybrid_once(
        &self,
        workspace_id: &str,
        query: &str,
        embedding: Option<&[f32]>,
        limit: usize,
        scope: &SearchScope,
    ) -> Result<Vec<SearchHit>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let candidate_cap = (limit.max(1) * 4).max(20) as i64;
        let has_query = !query.trim().is_empty();
        let rls = self.rls(&client).await?;
        let canonical_roots = scope.canonical_prefixes();

        match (has_query, embedding) {
            (false, None) => Ok(Vec::new()),
            (true, Some(raw_emb)) => {
                let norm = normalize_embedding_1536(raw_emb)?;
                let lit = format_pgvector_literal(&norm);
                let rows = match canonical_roots.as_deref() {
                    None => {
                        let sql = if rls {
                            "SELECT src, path, chunk_index, sha256, content
                                 FROM app_search_hybrid($1, $2, $3, $4, NULL::text[])"
                        } else {
                            "SELECT src, path, chunk_index, sha256, content FROM (
                                   (
                                     SELECT 1::int4 AS src,
                                            row_number() OVER (ORDER BY ts_rank_cd(c.tsv, websearch_to_tsquery('english', $2)) DESC, c.path ASC, c.chunk_index ASC) AS ord,
                                            c.path, c.chunk_index, c.sha256, c.content
                                     FROM fs_chunks c
                                     INNER JOIN fs_files f
                                       ON f.workspace_id = c.workspace_id
                                      AND f.path = c.path
                                      AND f.sha256 = c.sha256
                                      AND f.symlink_target IS NULL
                                     WHERE c.workspace_id = $1
                                       AND c.tsv @@ websearch_to_tsquery('english', $2)
                                     ORDER BY ts_rank_cd(c.tsv, websearch_to_tsquery('english', $2)) DESC, c.path ASC, c.chunk_index ASC
                                     LIMIT $4
                                   )
                                   UNION ALL
                                   (
                                     SELECT 2::int4 AS src,
                                            row_number() OVER (ORDER BY c.embedding <=> $3::text::vector ASC, c.path ASC, c.chunk_index ASC) AS ord,
                                            c.path, c.chunk_index, c.sha256, c.content
                                     FROM fs_chunks c
                                     INNER JOIN fs_files f
                                       ON f.workspace_id = c.workspace_id
                                      AND f.path = c.path
                                      AND f.sha256 = c.sha256
                                      AND f.symlink_target IS NULL
                                     WHERE c.workspace_id = $1
                                       AND c.embedding IS NOT NULL
                                     ORDER BY c.embedding <=> $3::text::vector ASC, c.path ASC, c.chunk_index ASC
                                     LIMIT $4
                                   )
                                 ) combined
                                 WHERE _brainfs_inline_mode()
                                 ORDER BY src ASC, ord ASC"
                        };
                        let stmt = client.prepare_cached(sql).await.map_err(|e| {
                            BrainFsError::Storage(format!("prepare hybrid search failed: {e}"))
                        })?;
                        client
                            .query(&stmt, &[&workspace_id, &query, &lit, &candidate_cap])
                            .await
                            .map_err(|e| {
                                BrainFsError::Storage(format!("hybrid search failed: {e}"))
                            })?
                    }
                    Some(roots) => {
                        let sql = if rls {
                            "SELECT src, path, chunk_index, sha256, content
                                 FROM app_search_hybrid($1, $2, $3, $4, $5::text[])"
                        } else {
                            "WITH scoped_files AS (
                                   SELECT f.path, f.sha256
                                   FROM unnest($5::text[]) AS r(root)
                                   INNER JOIN fs_files f
                                     ON f.workspace_id = $1
                                    AND f.symlink_target IS NULL
                                    AND (
                                      f.path = r.root
                                      OR (f.path ~>=~ (r.root || '/') AND f.path ~<~ (r.root || '0'))
                                    )
                                 )
                                 SELECT src, path, chunk_index, sha256, content FROM (
                                   (
                                     SELECT 1::int4 AS src,
                                            row_number() OVER (ORDER BY ts_rank_cd(c.tsv, websearch_to_tsquery('english', $2)) DESC, c.path ASC, c.chunk_index ASC) AS ord,
                                            c.path, c.chunk_index, c.sha256, c.content
                                     FROM scoped_files sf
                                     INNER JOIN fs_chunks c
                                       ON c.workspace_id = $1
                                      AND c.path = sf.path
                                      AND c.sha256 = sf.sha256
                                     WHERE c.tsv @@ websearch_to_tsquery('english', $2)
                                     ORDER BY ts_rank_cd(c.tsv, websearch_to_tsquery('english', $2)) DESC, c.path ASC, c.chunk_index ASC
                                     LIMIT $4
                                   )
                                   UNION ALL
                                   (
                                     SELECT 2::int4 AS src,
                                            row_number() OVER (ORDER BY (c.embedding <=> $3::text::vector) + 0 ASC, c.path ASC, c.chunk_index ASC) AS ord,
                                            c.path, c.chunk_index, c.sha256, c.content
                                     FROM scoped_files sf
                                     INNER JOIN fs_chunks c
                                       ON c.workspace_id = $1
                                      AND c.path = sf.path
                                      AND c.sha256 = sf.sha256
                                     WHERE c.embedding IS NOT NULL
                                     ORDER BY (c.embedding <=> $3::text::vector) + 0 ASC, c.path ASC, c.chunk_index ASC
                                     LIMIT $4
                                   )
                                 ) combined
                                 WHERE _brainfs_inline_mode()
                                 ORDER BY src ASC, ord ASC"
                        };
                        let stmt = client.prepare_cached(sql).await.map_err(|e| {
                            BrainFsError::Storage(format!(
                                "prepare scoped hybrid search failed: {e}"
                            ))
                        })?;
                        client
                            .query(
                                &stmt,
                                &[&workspace_id, &query, &lit, &candidate_cap, &roots],
                            )
                            .await
                            .map_err(|e| {
                                BrainFsError::Storage(format!("scoped hybrid search failed: {e}"))
                            })?
                    }
                };

                let mut fts_candidates = Vec::new();
                let mut vec_candidates = Vec::new();
                for r in rows {
                    let src: i32 = r.get(0);
                    let item = (r.get(1), r.get(2), r.get(3), r.get(4));
                    if src == 1 {
                        fts_candidates.push(item);
                    } else {
                        vec_candidates.push(item);
                    }
                }
                Ok(rrf_fuse(fts_candidates, vec_candidates, limit))
            }
            (true, None) => {
                let rows = match canonical_roots.as_deref() {
                    None => {
                        let sql = if rls {
                            "SELECT path, chunk_index, sha256, content
                                 FROM app_search_fts($1, $2, $3, NULL::text[])"
                        } else {
                            "SELECT c.path, c.chunk_index, c.sha256, c.content
                                 FROM fs_chunks c
                                 INNER JOIN fs_files f
                                   ON f.workspace_id = c.workspace_id
                                  AND f.path = c.path
                                  AND f.sha256 = c.sha256
                                  AND f.symlink_target IS NULL
                                 WHERE _brainfs_inline_mode()
                                   AND c.workspace_id = $1
                                   AND c.tsv @@ websearch_to_tsquery('english', $2)
                                 ORDER BY ts_rank_cd(c.tsv, websearch_to_tsquery('english', $2)) DESC, c.path ASC, c.chunk_index ASC
                                 LIMIT $3"
                        };
                        let stmt = client.prepare_cached(sql).await.map_err(|e| {
                            BrainFsError::Storage(format!("prepare fts search failed: {e}"))
                        })?;
                        client
                            .query(&stmt, &[&workspace_id, &query, &candidate_cap])
                            .await
                            .map_err(|e| BrainFsError::Storage(format!("fts search failed: {e}")))?
                    }
                    Some(roots) => {
                        let sql = if rls {
                            "SELECT path, chunk_index, sha256, content
                                 FROM app_search_fts($1, $2, $3, $4::text[])"
                        } else {
                            "SELECT c.path, c.chunk_index, c.sha256, c.content
                                 FROM unnest($4::text[]) AS r(root)
                                 INNER JOIN fs_files f
                                   ON f.workspace_id = $1
                                  AND f.symlink_target IS NULL
                                  AND (
                                    f.path = r.root
                                    OR (f.path ~>=~ (r.root || '/') AND f.path ~<~ (r.root || '0'))
                                  )
                                 INNER JOIN fs_chunks c
                                   ON c.workspace_id = f.workspace_id
                                  AND c.path = f.path
                                  AND c.sha256 = f.sha256
                                 WHERE _brainfs_inline_mode()
                                   AND c.tsv @@ websearch_to_tsquery('english', $2)
                                 ORDER BY ts_rank_cd(c.tsv, websearch_to_tsquery('english', $2)) DESC, c.path ASC, c.chunk_index ASC
                                 LIMIT $3"
                        };
                        let stmt = client.prepare_cached(sql).await.map_err(|e| {
                            BrainFsError::Storage(format!("prepare scoped fts search failed: {e}"))
                        })?;
                        client
                            .query(&stmt, &[&workspace_id, &query, &candidate_cap, &roots])
                            .await
                            .map_err(|e| {
                                BrainFsError::Storage(format!("scoped fts search failed: {e}"))
                            })?
                    }
                };
                let fts_candidates = rows
                    .into_iter()
                    .map(|r| (r.get(0), r.get(1), r.get(2), r.get(3)))
                    .collect();
                Ok(rrf_fuse(fts_candidates, Vec::new(), limit))
            }
            (false, Some(raw_emb)) => {
                let norm = normalize_embedding_1536(raw_emb)?;
                let lit = format_pgvector_literal(&norm);
                let rows = match canonical_roots.as_deref() {
                    None => {
                        let sql = if rls {
                            "SELECT path, chunk_index, sha256, content
                                 FROM app_search_vec($1, $2, $3, NULL::text[])"
                        } else {
                            "SELECT c.path, c.chunk_index, c.sha256, c.content
                                 FROM fs_chunks c
                                 INNER JOIN fs_files f
                                   ON f.workspace_id = c.workspace_id
                                  AND f.path = c.path
                                  AND f.sha256 = c.sha256
                                  AND f.symlink_target IS NULL
                                 WHERE _brainfs_inline_mode()
                                   AND c.workspace_id = $1
                                   AND c.embedding IS NOT NULL
                                 ORDER BY c.embedding <=> $2::text::vector ASC, c.path ASC, c.chunk_index ASC
                                 LIMIT $3"
                        };
                        let stmt = client.prepare_cached(sql).await.map_err(|e| {
                            BrainFsError::Storage(format!("prepare vector search failed: {e}"))
                        })?;
                        client
                            .query(&stmt, &[&workspace_id, &lit, &candidate_cap])
                            .await
                            .map_err(|e| {
                                BrainFsError::Storage(format!("vector search failed: {e}"))
                            })?
                    }
                    Some(roots) => {
                        let sql = if rls {
                            "SELECT path, chunk_index, sha256, content
                                 FROM app_search_vec($1, $2, $3, $4::text[])"
                        } else {
                            "SELECT c.path, c.chunk_index, c.sha256, c.content
                                 FROM unnest($4::text[]) AS r(root)
                                 INNER JOIN fs_files f
                                   ON f.workspace_id = $1
                                  AND f.symlink_target IS NULL
                                  AND (
                                    f.path = r.root
                                    OR (f.path ~>=~ (r.root || '/') AND f.path ~<~ (r.root || '0'))
                                  )
                                 INNER JOIN fs_chunks c
                                   ON c.workspace_id = f.workspace_id
                                  AND c.path = f.path
                                  AND c.sha256 = f.sha256
                                 WHERE _brainfs_inline_mode()
                                   AND c.embedding IS NOT NULL
                                 ORDER BY (c.embedding <=> $2::text::vector) + 0 ASC, c.path ASC, c.chunk_index ASC
                                 LIMIT $3"
                        };
                        let stmt = client.prepare_cached(sql).await.map_err(|e| {
                            BrainFsError::Storage(format!(
                                "prepare scoped vector search failed: {e}"
                            ))
                        })?;
                        client
                            .query(&stmt, &[&workspace_id, &lit, &candidate_cap, &roots])
                            .await
                            .map_err(|e| {
                                BrainFsError::Storage(format!("scoped vector search failed: {e}"))
                            })?
                    }
                };
                let vec_candidates = rows
                    .into_iter()
                    .map(|r| (r.get(0), r.get(1), r.get(2), r.get(3)))
                    .collect();
                Ok(rrf_fuse(Vec::new(), vec_candidates, limit))
            }
        }
    }
}

/// Parses the jsonb result of `app_acquire_fs_claims`.
pub fn parse_claims_rpc_result(res: &serde_json::Value) -> Result<Vec<PathClaim>, BrainFsError> {
    let text = |v: &serde_json::Value, k: &str| -> String {
        v.get(k)
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    if !res
        .get("ok")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
    {
        return Err(BrainFsError::PathClaimed {
            path: text(res, "path"),
            session_id: text(res, "sessionId"),
            pattern: text(res, "pattern"),
        });
    }
    let parse_ts = |raw: String| -> Result<DateTime<Utc>, BrainFsError> {
        DateTime::parse_from_rfc3339(&raw)
            .map(|d| d.with_timezone(&Utc))
            .map_err(|e| {
                BrainFsError::Storage(format!("parse claim timestamp '{raw}' failed: {e}"))
            })
    };
    let mut out = Vec::new();
    for item in res
        .get("claims")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default()
    {
        let claim_id = Uuid::parse_str(&text(&item, "claimId"))
            .map_err(|e| BrainFsError::Storage(format!("parse claim id failed: {e}")))?;
        out.push(PathClaim {
            claim_id,
            workspace_id: text(&item, "workspaceId"),
            session_id: text(&item, "sessionId"),
            pattern: text(&item, "pattern"),
            expires_at: parse_ts(text(&item, "expiresAt"))?,
            created_at: parse_ts(text(&item, "createdAt"))?,
        });
    }
    Ok(out)
}

pub fn parse_commit_rpc_result(res: Value) -> Result<CommitTurnOutcome, BrainFsError> {
    let ok = res.get("ok").and_then(Value::as_bool).unwrap_or(false);
    if ok {
        return Ok(CommitTurnOutcome {
            commit_id: res.get("commitId").and_then(Value::as_i64).unwrap_or(0),
            parent_commit_id: res
                .get("parentCommitId")
                .and_then(Value::as_i64)
                .unwrap_or(0),
            head_commit_id: res.get("headCommitId").and_then(Value::as_i64).unwrap_or(0),
            used_bytes: res.get("usedBytes").and_then(Value::as_u64).unwrap_or(0),
            idempotent: res
                .get("idempotent")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        });
    }

    let code = res
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or("storage_error");
    match code {
        "cas_conflict" => Err(BrainFsError::CasConflict {
            path: res
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            expected: res
                .get("expectedSha256")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            actual: res
                .get("actualSha256")
                .and_then(Value::as_str)
                .map(ToString::to_string),
        }),
        "quota_exceeded" => Err(BrainFsError::QuotaExceeded {
            max_bytes: res.get("maxBytes").and_then(Value::as_u64).unwrap_or(0),
        }),
        "path_claimed" => Err(BrainFsError::PathClaimed {
            path: res
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            session_id: res
                .get("claimedBySession")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            pattern: res
                .get("pattern")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        }),
        "not_found" => Err(BrainFsError::NotFound {
            path: res
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        }),
        "invalid_argument" => Err(BrainFsError::InvalidArgument(
            res.get("message")
                .and_then(Value::as_str)
                .unwrap_or("invalid commit mutation")
                .to_string(),
        )),
        other => Err(BrainFsError::Storage(format!(
            "commit turn returned error '{other}': {res}"
        ))),
    }
}

// ============================================================================
// In-memory store for fast unit tests and standalone virtual shell sessions
// ============================================================================

#[derive(Default)]
struct MemoryState {
    next_commit_id: i64,
    blobs: BTreeMap<String, MemoryBlob>,
    workspace_blobs: BTreeSet<(String, String)>,
    workspace_blob_pending: BTreeMap<(String, String), DateTime<Utc>>,
    workspaces: BTreeMap<String, WorkspaceStat>,
    files: BTreeMap<(String, String), FileEntry>,
    commits: Vec<CommitSummary>,
    commit_req_sha: BTreeMap<i64, String>,
    changes: Vec<CommitChange>,
    coalesced_keys: BTreeSet<(i64, String)>,
    physical_ops: BTreeMap<(i64, String), String>,
    claims: Vec<PathClaim>,
    sessions: BTreeMap<(String, String), GatewaySessionRecord>,
    chunks: BTreeMap<(String, String, i32), MemoryChunk>,
    /// `(scope_id, sha256)` -> `created_at`.
    pins: BTreeMap<(String, String), DateTime<Utc>>,
    /// BFS-53: `(workspace_id, path, session_id, turn_id)` -> the newest pruned change of the
    /// path by that turn, as `fs_path_tombstones` holds it.
    tombstones: BTreeMap<TombstoneKey, i64>,
}

/// `(workspace_id, path, session_id, turn_id)` of a tombstone.
type TombstoneKey = (String, String, String, String);

impl MemoryState {
    /// The stale-base check of a path that a turn writes with no expectation: the path changed
    /// after the turn's base `base_cid` by another turn, in its live row, in a kept change or in
    /// a tombstone of a pruned change. `app_commit_fs_turn_impl` makes the same check.
    fn changed_after_base(
        &self,
        workspace_id: &str,
        path: &str,
        base_cid: i64,
        session: &str,
        turn: &str,
    ) -> bool {
        let other = |commit_id: i64| {
            self.commits
                .iter()
                .find(|c| c.commit_id == commit_id)
                .is_none_or(|c| !(c.session_id == session && c.turn_id == turn))
        };
        let live = self
            .files
            .get(&(workspace_id.to_string(), path.to_string()))
            .is_some_and(|f| f.commit_id > base_cid && other(f.commit_id));
        live || self.changes.iter().any(|ch| {
            ch.workspace_id == workspace_id
                && ch.commit_id > base_cid
                && (ch.path == path || ch.previous_path.as_deref() == Some(path))
                && other(ch.commit_id)
        }) || self.tombstone_after(workspace_id, path, base_cid, session, turn)
    }

    /// BFS-53: a change of `path` after `after` by a turn other than `(session, turn)` that
    /// history pruning removed, as the tombstones record it.
    fn tombstone_after(
        &self,
        workspace_id: &str,
        path: &str,
        after: i64,
        session: &str,
        turn: &str,
    ) -> bool {
        self.tombstones.iter().any(|((w, p, s, t), cid)| {
            w == workspace_id && p == path && *cid > after && !(s == session && t == turn)
        })
    }

    /// BFS-53: records each change that history pruning removes, then keeps the newest touch
    /// of the two newest turns per path, as `app_gc_prune_and_collect` does.
    fn record_tombstones(&mut self, workspace_id: &str, pruned: &[CommitChange]) {
        for cc in pruned {
            let Some(owner) = self.commits.iter().find(|c| c.commit_id == cc.commit_id) else {
                continue;
            };
            let (session, turn) = (owner.session_id.clone(), owner.turn_id.clone());
            for path in std::iter::once(&cc.path).chain(cc.previous_path.iter()) {
                let key = (
                    workspace_id.to_string(),
                    path.clone(),
                    session.clone(),
                    turn.clone(),
                );
                let cid = self.tombstones.entry(key).or_insert(cc.commit_id);
                *cid = (*cid).max(cc.commit_id);
            }
        }
        let mut by_path: BTreeMap<String, Vec<(i64, TombstoneKey)>> = BTreeMap::new();
        for (key, cid) in &self.tombstones {
            if key.0 == workspace_id {
                by_path
                    .entry(key.1.clone())
                    .or_default()
                    .push((*cid, key.clone()));
            }
        }
        for (_, mut touches) in by_path {
            touches.sort_by_key(|t| std::cmp::Reverse(t.0));
            for (_, key) in touches.into_iter().skip(2) {
                self.tombstones.remove(&key);
            }
        }
    }

    /// The workspace may read `sha256`: a file, a change, or a live staging authorization of
    /// the workspace names it. A commit clears the window, so a cleared row authorizes nothing
    /// (R9), as GC treats it.
    fn workspace_may_read(&self, workspace_id: &str, sha256: &str, now: DateTime<Utc>) -> bool {
        let key = (workspace_id.to_string(), sha256.to_string());
        let staged = self.workspace_blobs.contains(&key)
            && self
                .workspace_blob_pending
                .get(&key)
                .is_some_and(|exp| *exp > now);
        staged
            || self
                .files
                .values()
                .any(|f| f.workspace_id == workspace_id && f.sha256 == sha256)
            || self.changes.iter().any(|c| {
                c.workspace_id == workspace_id
                    && (c.sha256.as_deref() == Some(sha256)
                        || c.previous_sha256.as_deref() == Some(sha256))
            })
    }

    fn is_pinned(&self, sha256: &str) -> bool {
        self.pins.keys().any(|(_, s)| s == sha256)
    }
}

#[derive(Clone)]
struct MemoryBlob {
    byte_size: u64,
    inline: Option<Vec<u8>>,
    storage_key: Option<String>,
    pending_until: Option<DateTime<Utc>>,
    gc_locked_until: Option<DateTime<Utc>>,
}

#[derive(Clone)]
struct MemoryChunk {
    sha256: String,
    content: String,
    embedding: Option<Vec<f32>>,
}

#[derive(Default)]
pub struct MemoryStore {
    state: AsyncMutex<MemoryState>,
}

impl MemoryStore {
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl BrainFsStore for MemoryStore {
    async fn migrate(&self, _with_search: bool) -> Result<(), BrainFsError> {
        Ok(())
    }

    async fn ensure_workspace(
        &self,
        workspace_id: &str,
        max_bytes: u64,
    ) -> Result<WorkspaceStat, BrainFsError> {
        let mut st = self.state.lock().await;
        let entry = st
            .workspaces
            .entry(workspace_id.to_string())
            .or_insert_with(|| WorkspaceStat {
                workspace_id: workspace_id.to_string(),
                max_bytes,
                used_bytes: 0,
                head_commit_id: 0,
                pruned_through_commit_id: 0,
                updated_at: Utc::now(),
            });
        Ok(entry.clone())
    }

    async fn get_workspace(
        &self,
        workspace_id: &str,
    ) -> Result<Option<WorkspaceStat>, BrainFsError> {
        let st = self.state.lock().await;
        Ok(st.workspaces.get(workspace_id).cloned())
    }

    async fn stage_blob(
        &self,
        workspace_id: &str,
        bytes: &[u8],
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<BlobInfo, BrainFsError> {
        let digest = sha256_hex(bytes);
        let byte_size = bytes.len() as u64;
        if bytes.len() <= K1_INLINE_BLOB_THRESHOLD {
            let mut st = self.state.lock().await;
            let ws_refs = st
                .files
                .values()
                .filter(|f| f.workspace_id == workspace_id && f.sha256 == digest)
                .count()
                + st.changes
                    .iter()
                    .filter(|c| {
                        c.workspace_id == workspace_id
                            && (c.sha256.as_deref() == Some(digest.as_str())
                                || c.previous_sha256.as_deref() == Some(digest.as_str()))
                    })
                    .count();
            st.blobs.insert(
                digest.clone(),
                MemoryBlob {
                    byte_size,
                    inline: Some(bytes.to_vec()),
                    storage_key: None,
                    pending_until: Some(Utc::now() + Duration::minutes(15)),
                    gc_locked_until: None,
                },
            );
            st.workspace_blobs
                .insert((workspace_id.to_string(), digest.clone()));
            st.workspace_blob_pending.insert(
                (workspace_id.to_string(), digest.clone()),
                Utc::now() + Duration::minutes(15),
            );
            Ok(BlobInfo {
                sha256: digest,
                byte_size,
                inline_bytes: bytes.len(),
                storage_key: None,
                ref_count: ws_refs as i64,
            })
        } else {
            let Some(store) = object_store else {
                return Err(BrainFsError::Storage(format!(
                    "blob '{digest}' exceeds inline threshold and no objectStore configured"
                )));
            };
            let (target_key, was_gc_locked, ws_refs) = {
                let mut st = self.state.lock().await;
                let ws_refs = st
                    .files
                    .values()
                    .filter(|f| f.workspace_id == workspace_id && f.sha256 == digest)
                    .count()
                    + st.changes
                        .iter()
                        .filter(|c| {
                            c.workspace_id == workspace_id
                                && (c.sha256.as_deref() == Some(digest.as_str())
                                    || c.previous_sha256.as_deref() == Some(digest.as_str()))
                        })
                        .count();
                if let Some(existing) = st.blobs.get_mut(&digest) {
                    if existing.gc_locked_until.is_some() {
                        (
                            format!("{digest}-{}", uuid::Uuid::new_v4().simple()),
                            true,
                            ws_refs,
                        )
                    } else {
                        existing.pending_until = Some(Utc::now() + Duration::minutes(15));
                        let key = existing
                            .storage_key
                            .clone()
                            .unwrap_or_else(|| digest.clone());
                        (key, false, ws_refs)
                    }
                } else {
                    st.blobs.insert(
                        digest.clone(),
                        MemoryBlob {
                            byte_size,
                            inline: None,
                            storage_key: Some(digest.clone()),
                            pending_until: Some(Utc::now() + Duration::minutes(15)),
                            gc_locked_until: None,
                        },
                    );
                    (digest.clone(), false, ws_refs)
                }
            };
            store.put(&target_key, bytes).await?;
            {
                let mut st = self.state.lock().await;
                if was_gc_locked || !st.blobs.contains_key(&digest) {
                    st.blobs.insert(
                        digest.clone(),
                        MemoryBlob {
                            byte_size,
                            inline: None,
                            storage_key: Some(target_key.clone()),
                            pending_until: Some(Utc::now() + Duration::minutes(15)),
                            gc_locked_until: None,
                        },
                    );
                }
                st.workspace_blobs
                    .insert((workspace_id.to_string(), digest.clone()));
                st.workspace_blob_pending.insert(
                    (workspace_id.to_string(), digest.clone()),
                    Utc::now() + Duration::minutes(15),
                );
            }
            Ok(BlobInfo {
                sha256: digest,
                byte_size,
                inline_bytes: 0,
                storage_key: Some(target_key),
                ref_count: ws_refs as i64,
            })
        }
    }

    async fn inspect_blob(
        &self,
        workspace_id: &str,
        sha256: &str,
    ) -> Result<Option<BlobInfo>, BrainFsError> {
        let st = self.state.lock().await;
        let authorized = st
            .workspace_blobs
            .contains(&(workspace_id.to_string(), sha256.to_string()))
            || st
                .files
                .values()
                .any(|f| f.workspace_id == workspace_id && f.sha256 == sha256)
            || st.changes.iter().any(|c| {
                c.workspace_id == workspace_id
                    && (c.sha256.as_deref() == Some(sha256)
                        || c.previous_sha256.as_deref() == Some(sha256))
            });
        if !authorized {
            return Ok(None);
        }
        let Some(b) = st.blobs.get(sha256) else {
            return Ok(None);
        };
        if b.gc_locked_until.is_some() {
            return Ok(None);
        }
        let refs = st
            .files
            .values()
            .filter(|f| f.workspace_id == workspace_id && f.sha256 == sha256)
            .count()
            + st.changes
                .iter()
                .filter(|c| {
                    c.workspace_id == workspace_id
                        && (c.sha256.as_deref() == Some(sha256)
                            || c.previous_sha256.as_deref() == Some(sha256))
                })
                .count();
        Ok(Some(BlobInfo {
            sha256: sha256.to_string(),
            byte_size: b.byte_size,
            inline_bytes: b.inline.as_ref().map_or(0, Vec::len),
            storage_key: b.storage_key.clone(),
            ref_count: refs as i64,
        }))
    }

    async fn max_checkpoint_seq(
        &self,
        workspace_id: &str,
        session_id: &str,
        turn_id: &str,
    ) -> Result<i32, BrainFsError> {
        let st = self.state.lock().await;
        Ok(st
            .commits
            .iter()
            .filter(|c| {
                c.workspace_id == workspace_id && c.session_id == session_id && c.turn_id == turn_id
            })
            .map(|c| c.checkpoint_seq)
            .max()
            .unwrap_or(0))
    }

    async fn read_blob_authorized(
        &self,
        workspace_id: &str,
        sha256: &str,
        range: Option<(u64, u64)>,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<Vec<u8>, BrainFsError> {
        let blob = {
            let st = self.state.lock().await;
            let authorized = st
                .files
                .values()
                .any(|f| f.workspace_id == workspace_id && f.sha256 == sha256)
                || st.changes.iter().any(|c| {
                    c.workspace_id == workspace_id
                        && (c.sha256.as_deref() == Some(sha256)
                            || c.previous_sha256.as_deref() == Some(sha256))
                });
            if !authorized {
                return Err(BrainFsError::NotFound {
                    path: format!("blob:{sha256}"),
                });
            }
            st.blobs.get(sha256).cloned()
        };

        let Some(blob) = blob else {
            return Err(BrainFsError::NotFound {
                path: format!("blob:{sha256}"),
            });
        };
        if let Some(inline) = blob.inline {
            return Ok(slice_range(&inline, range));
        }
        let Some(key) = blob.storage_key else {
            return Err(BrainFsError::NotFound {
                path: format!("blob:{sha256}"),
            });
        };
        let Some(store) = object_store else {
            return Err(BrainFsError::Storage(
                "objectStore required for external blob".to_string(),
            ));
        };
        store
            .get(&key, range)
            .await?
            .ok_or_else(|| BrainFsError::NotFound {
                path: format!("blob:{sha256}"),
            })
    }

    async fn get_file(
        &self,
        workspace_id: &str,
        rel_path: &str,
    ) -> Result<Option<FileEntry>, BrainFsError> {
        let st = self.state.lock().await;
        Ok(st
            .files
            .get(&(workspace_id.to_string(), rel_path.to_string()))
            .cloned())
    }

    async fn list_files(
        &self,
        workspace_id: &str,
        rel_prefix: Option<&str>,
    ) -> Result<Vec<FileEntry>, BrainFsError> {
        let st = self.state.lock().await;
        let prefix = rel_prefix.unwrap_or("").trim_end_matches('/');
        Ok(st
            .files
            .values()
            .filter(|f| {
                f.workspace_id == workspace_id
                    && (prefix.is_empty()
                        || f.path == prefix
                        || f.path
                            .strip_prefix(prefix)
                            .is_some_and(|rest| rest.starts_with('/')))
            })
            .cloned()
            .collect())
    }

    async fn commit_turn(&self, input: CommitTurnInput) -> Result<CommitTurnOutcome, BrainFsError> {
        let mut st = self.state.lock().await;
        let now = Utc::now();
        let ws = st
            .workspaces
            .entry(input.workspace_id.clone())
            .or_insert_with(|| WorkspaceStat {
                workspace_id: input.workspace_id.clone(),
                max_bytes: input.default_max_bytes,
                used_bytes: 0,
                head_commit_id: 0,
                pruned_through_commit_id: 0,
                updated_at: now,
            })
            .clone();

        let req_sha = sha256_hex(
            format!(
                "{}\n{}",
                input.message,
                serde_json::to_string(&input.mutations).unwrap_or_default()
            )
            .as_bytes(),
        );

        if let Some(existing) = st.commits.iter().find(|c| {
            c.workspace_id == input.workspace_id
                && c.session_id == input.session_id
                && c.turn_id == input.turn_id
                && c.checkpoint_seq == input.checkpoint_seq
        }) {
            if st
                .commit_req_sha
                .get(&existing.commit_id)
                .is_some_and(|prev| prev != &req_sha)
            {
                return Err(BrainFsError::InvalidArgument(format!(
                    "turn '{}' for session '{}' was already committed with different mutations; use a distinct turnId",
                    input.turn_id, input.session_id
                )));
            }
            return Ok(CommitTurnOutcome {
                commit_id: existing.commit_id,
                parent_commit_id: existing.parent_commit_id,
                head_commit_id: ws.head_commit_id,
                used_bytes: ws.used_bytes,
                idempotent: true,
            });
        }

        let mut seen_mut_paths = BTreeSet::new();
        for m in &input.mutations {
            if !seen_mut_paths.insert(m.path.clone()) {
                return Err(BrainFsError::InvalidArgument(format!(
                    "duplicate target path '{}' in commit mutations",
                    m.path
                )));
            }
        }
        st.claims.retain(|c| c.expires_at > now);
        // The claims of every mutation come before any hash check, as app_commit_fs_turn_impl
        // does, so a commit that breaks both rules gets path_claimed from every store.
        for m in &input.mutations {
            let abs = format!("/{}", m.path);
            for claim in &st.claims {
                if claim.workspace_id == input.workspace_id && claim.session_id != input.session_id
                {
                    if pattern_matches_abs_path(&claim.pattern, &abs)? {
                        return Err(BrainFsError::PathClaimed {
                            path: m.path.clone(),
                            session_id: claim.session_id.clone(),
                            pattern: claim.pattern.clone(),
                        });
                    }
                    if m.op == "rename"
                        && !m.copy_source
                        && let Some(from_p) = &m.from_path
                        && pattern_matches_abs_path(&claim.pattern, &format!("/{from_p}"))?
                    {
                        return Err(BrainFsError::PathClaimed {
                            path: from_p.clone(),
                            session_id: claim.session_id.clone(),
                            pattern: claim.pattern.clone(),
                        });
                    }
                }
            }
        }
        for m in &input.mutations {
            if m.check_expected {
                let actual = st
                    .files
                    .get(&(input.workspace_id.clone(), m.path.clone()))
                    .map(|f| f.sha256.clone());
                if actual != m.expected_sha256 {
                    return Err(BrainFsError::CasConflict {
                        path: m.path.clone(),
                        expected: m.expected_sha256.clone(),
                        actual,
                    });
                }
            } else if let Some(base_cid) = input.base_commit_id
                && ws.head_commit_id > base_cid
            {
                let cur_file = st.files.get(&(input.workspace_id.clone(), m.path.clone()));
                let touched_externally = st.changed_after_base(
                    &input.workspace_id,
                    &m.path,
                    base_cid,
                    &input.session_id,
                    &input.turn_id,
                );
                if touched_externally {
                    let actual = cur_file.map(|f| f.sha256.clone());
                    return Err(BrainFsError::CasConflict {
                        path: m.path.clone(),
                        expected: None,
                        actual,
                    });
                }
            }
            if m.op == "rename" {
                let from_path = m.from_path.clone().unwrap_or_default();
                let Some(src) = st
                    .files
                    .get(&(input.workspace_id.clone(), from_path.clone()))
                else {
                    return Err(BrainFsError::NotFound { path: from_path });
                };
                if m.check_source_expected
                    && m.source_expected_sha256.as_deref() != Some(src.sha256.as_str())
                {
                    return Err(BrainFsError::CasConflict {
                        path: from_path,
                        expected: m.source_expected_sha256.clone(),
                        actual: Some(src.sha256.clone()),
                    });
                }
                // BFS-51 FND12: a rename that carries the turn's own bytes and removes its source
                // replaces the source as a blind write does, so the source takes the stale-base
                // check too. Without it, a commit of the source by another turn after the base
                // disappears with the rename.
                if !m.check_source_expected
                    && !m.copy_source
                    && m.sha256.is_some()
                    && let Some(base_cid) = input.base_commit_id
                    && ws.head_commit_id > base_cid
                    && st.changed_after_base(
                        &input.workspace_id,
                        &from_path,
                        base_cid,
                        &input.session_id,
                        &input.turn_id,
                    )
                {
                    return Err(BrainFsError::CasConflict {
                        path: from_path,
                        expected: None,
                        actual: Some(src.sha256.clone()),
                    });
                }
                if let Some(ref sym_t) = m
                    .symlink_target
                    .clone()
                    .or_else(|| src.symlink_target.clone())
                {
                    crate::vfs::resolve_symlink_rel(
                        &m.path,
                        sym_t,
                        crate::PathViolationContext::Write,
                    )?;
                }
                if m.sha256.is_none()
                    && st
                        .blobs
                        .get(&src.sha256)
                        .is_none_or(|b| b.gc_locked_until.is_some())
                {
                    return Err(BrainFsError::NotFound { path: from_path });
                }
            }
            if m.op == "write" || (m.op == "rename" && m.sha256.is_some()) {
                if let Some(ref sym_t) = m.symlink_target {
                    crate::vfs::resolve_symlink_rel(
                        &m.path,
                        sym_t,
                        crate::PathViolationContext::Write,
                    )?;
                }
                let Some(sha) = &m.sha256 else {
                    return Err(BrainFsError::InvalidArgument(
                        "write mutation requires sha256".to_string(),
                    ));
                };
                let Some(blob) = st.blobs.get(sha) else {
                    return Err(BrainFsError::NotFound {
                        path: m.path.clone(),
                    });
                };
                if blob.gc_locked_until.is_some() {
                    return Err(BrainFsError::NotFound {
                        path: m.path.clone(),
                    });
                }
                let authorized = st
                    .workspace_blobs
                    .contains(&(input.workspace_id.clone(), sha.clone()))
                    || st
                        .files
                        .values()
                        .any(|f| f.workspace_id == input.workspace_id && &f.sha256 == sha)
                    || st.changes.iter().any(|c| {
                        c.workspace_id == input.workspace_id
                            && (c.sha256.as_ref() == Some(sha)
                                || c.previous_sha256.as_ref() == Some(sha))
                    });
                if !authorized {
                    return Err(BrainFsError::NotFound {
                        path: m.path.clone(),
                    });
                }
                if let Some(client_sz) = m.byte_size
                    && client_sz != blob.byte_size
                {
                    return Err(BrainFsError::InvalidArgument(format!(
                        "byteSize mismatch for {sha}: got {client_sz}, actual {}",
                        blob.byte_size
                    )));
                }
            }
        }

        let pre_files = st.files.clone();
        let mut next_files = st.files.clone();
        let commit_id = st.next_commit_id + 1;
        let mut staged_by_path: BTreeMap<String, CommitChange> = BTreeMap::new();
        let mut new_coalesced_keys: BTreeSet<(i64, String)> = BTreeSet::new();
        let mut new_physical_ops: BTreeMap<(i64, String), String> = BTreeMap::new();

        // Vacate non-copy rename sources before applying writes/renames into targets
        for m in &input.mutations {
            if m.op == "rename"
                && !m.copy_source
                && let Some(from_p) = &m.from_path
                && from_p != &m.path
            {
                next_files.remove(&(input.workspace_id.clone(), from_p.clone()));
            }
        }

        for m in &input.mutations {
            match m.op.as_str() {
                "write" => {
                    let sha = m.sha256.clone().unwrap_or_default();
                    let sz = st.blobs.get(&sha).map_or(0, |b| b.byte_size);
                    let default_mode = if m.symlink_target.is_some() {
                        crate::vfs::MODE_SYMLINK
                    } else {
                        MODE_FILE_DEFAULT
                    };
                    let mode = m.mode.unwrap_or(default_mode);
                    let prev = pre_files
                        .get(&(input.workspace_id.clone(), m.path.clone()))
                        .map(|f| f.sha256.clone());
                    next_files.insert(
                        (input.workspace_id.clone(), m.path.clone()),
                        FileEntry {
                            workspace_id: input.workspace_id.clone(),
                            path: m.path.clone(),
                            sha256: sha.clone(),
                            byte_size: sz,
                            mode,
                            symlink_target: m.symlink_target.clone(),
                            commit_id,
                            updated_at: now,
                        },
                    );
                    st.workspace_blobs
                        .insert((input.workspace_id.clone(), sha.clone()));
                    staged_by_path.insert(
                        m.path.clone(),
                        CommitChange {
                            commit_id,
                            workspace_id: input.workspace_id.clone(),
                            path: m.path.clone(),
                            previous_path: None,
                            op: "write".to_string(),
                            sha256: Some(sha),
                            previous_sha256: prev,
                            mode,
                            symlink_target: m.symlink_target.clone(),
                            byte_size: sz,
                        },
                    );
                }
                "delete" => {
                    let _ = next_files.remove(&(input.workspace_id.clone(), m.path.clone()));
                    if let Some(removed) =
                        pre_files.get(&(input.workspace_id.clone(), m.path.clone()))
                        && !staged_by_path
                            .get(&m.path)
                            .is_some_and(|ch| ch.op != "delete")
                    {
                        staged_by_path.insert(
                            m.path.clone(),
                            CommitChange {
                                commit_id,
                                workspace_id: input.workspace_id.clone(),
                                path: m.path.clone(),
                                previous_path: None,
                                op: "delete".to_string(),
                                sha256: None,
                                previous_sha256: Some(removed.sha256.clone()),
                                mode: removed.mode,
                                symlink_target: removed.symlink_target.clone(),
                                byte_size: 0,
                            },
                        );
                    }
                }
                "rename" => {
                    let from_path = m.from_path.clone().unwrap_or_default();
                    let Some(src) = pre_files
                        .get(&(input.workspace_id.clone(), from_path.clone()))
                        .cloned()
                    else {
                        return Err(BrainFsError::NotFound { path: from_path });
                    };
                    let (sha, sz) = match &m.sha256 {
                        Some(s) => {
                            let bsz = st.blobs.get(s).map_or(src.byte_size, |b| b.byte_size);
                            (s.clone(), bsz)
                        }
                        None => (src.sha256.clone(), src.byte_size),
                    };
                    let mode = m.mode.unwrap_or(src.mode);
                    let prev_target = pre_files
                        .get(&(input.workspace_id.clone(), m.path.clone()))
                        .map(|f| f.sha256.clone())
                        .or(Some(src.sha256));
                    next_files.insert(
                        (input.workspace_id.clone(), m.path.clone()),
                        FileEntry {
                            workspace_id: input.workspace_id.clone(),
                            path: m.path.clone(),
                            sha256: sha.clone(),
                            byte_size: sz,
                            mode,
                            symlink_target: m.symlink_target.clone().or(src.symlink_target.clone()),
                            commit_id,
                            updated_at: now,
                        },
                    );
                    st.workspace_blobs
                        .insert((input.workspace_id.clone(), sha.clone()));
                    staged_by_path.insert(
                        m.path.clone(),
                        CommitChange {
                            commit_id,
                            workspace_id: input.workspace_id.clone(),
                            path: m.path.clone(),
                            previous_path: Some(from_path),
                            op: "rename".to_string(),
                            sha256: Some(sha),
                            previous_sha256: prev_target,
                            mode,
                            symlink_target: m.symlink_target.clone().or(src.symlink_target),
                            byte_size: sz,
                        },
                    );
                }
                _ => {}
            }
        }

        if input.checkpoint_seq == 0 {
            let mut cp_commits: Vec<(i32, i64)> = st
                .commits
                .iter()
                .filter(|c| {
                    c.workspace_id == input.workspace_id
                        && c.session_id == input.session_id
                        && c.turn_id == input.turn_id
                        && c.checkpoint_seq >= 1
                        && c.superseded_by.is_none()
                })
                .map(|c| (c.checkpoint_seq, c.commit_id))
                .collect();
            cp_commits.sort_by_key(|a| std::cmp::Reverse(a.0));

            for (_, cp_cid) in cp_commits {
                let cp_changes: Vec<CommitChange> = st
                    .changes
                    .iter()
                    .filter(|cc| cc.workspace_id == input.workspace_id && cc.commit_id == cp_cid)
                    .cloned()
                    .collect();
                for ch in cp_changes {
                    let overridden_externally = st.changes.iter().any(|ext_cc| {
                        ext_cc.workspace_id == input.workspace_id
                            && (ext_cc.path == ch.path
                                || ext_cc.previous_path.as_deref() == Some(ch.path.as_str()))
                            && ext_cc.commit_id > cp_cid
                            && st
                                .commits
                                .iter()
                                .find(|c| c.commit_id == ext_cc.commit_id)
                                .is_some_and(|c| {
                                    !(c.session_id == input.session_id
                                        && c.turn_id == input.turn_id)
                                })
                    });
                    let overridden_externally = overridden_externally
                        || st.tombstone_after(
                            &input.workspace_id,
                            &ch.path,
                            cp_cid,
                            &input.session_id,
                            &input.turn_id,
                        );
                    let vacated_later_in_turn = st.changes.iter().any(|self_cc| {
                        self_cc.workspace_id == input.workspace_id
                            && self_cc.commit_id > cp_cid
                            && (self_cc.previous_path.as_deref() == Some(ch.path.as_str())
                                || (self_cc.path == ch.path && self_cc.op == "delete"))
                            && st
                                .commits
                                .iter()
                                .find(|c| c.commit_id == self_cc.commit_id)
                                .is_some_and(|c| {
                                    c.session_id == input.session_id && c.turn_id == input.turn_id
                                })
                    }) || staged_by_path.values().any(|cur| {
                        cur.previous_path.as_deref() == Some(ch.path.as_str())
                            || (cur.path == ch.path && cur.op == "delete")
                    });
                    if overridden_externally || vacated_later_in_turn {
                        continue;
                    }
                    if let Some(cur) = staged_by_path.get_mut(&ch.path) {
                        if cur.op != "delete" && ch.previous_path.is_some() {
                            let key = (commit_id, ch.path.clone());
                            if !new_coalesced_keys.contains(&key) {
                                new_physical_ops
                                    .entry(key)
                                    .or_insert_with(|| cur.op.clone());
                            }
                            if cur.previous_path.is_none() {
                                cur.previous_path = ch.previous_path;
                            }
                            if ch.op == "rename" && cur.op == "write" {
                                cur.op = "rename".to_string();
                            }
                        }
                    } else {
                        new_coalesced_keys.insert((commit_id, ch.path.clone()));
                        staged_by_path.insert(ch.path.clone(), CommitChange { commit_id, ..ch });
                    }
                }
            }
        }
        let staged_changes: Vec<CommitChange> = staged_by_path.into_values().collect();

        let new_used: u64 = next_files
            .values()
            .filter(|f| f.workspace_id == input.workspace_id)
            .map(|f| f.byte_size)
            .sum();
        if new_used > ws.max_bytes {
            return Err(BrainFsError::QuotaExceeded {
                max_bytes: ws.max_bytes,
            });
        }

        // Enforce POSIX file/directory prefix exclusivity across next_files. This runs after
        // the quota check, as app_commit_fs_turn_impl does, so a commit that breaks both
        // rules gets quota_exceeded from every store.
        for m in &input.mutations {
            if m.op == "delete" {
                continue;
            }
            let p = &m.path;
            let p_slash = format!("{p}/");
            for (ws_k, other_p) in next_files.keys() {
                if ws_k != &input.workspace_id || other_p == p {
                    continue;
                }
                let other_slash = format!("{other_p}/");
                if p.starts_with(&other_slash) || other_p.starts_with(&p_slash) {
                    return Err(BrainFsError::InvalidArgument(format!(
                        "path '{p}' conflicts with existing file or symlink prefix '{other_p}'"
                    )));
                }
            }
        }

        st.next_commit_id = commit_id;
        st.files = next_files;
        if input.checkpoint_seq == 0 {
            for c in &mut st.commits {
                if c.workspace_id == input.workspace_id
                    && c.session_id == input.session_id
                    && c.turn_id == input.turn_id
                    && c.checkpoint_seq >= 1
                    && c.superseded_by.is_none()
                {
                    c.superseded_by = Some(commit_id);
                }
            }
        }
        for ch in &staged_changes {
            if let Some(sha) = &ch.sha256 {
                if let Some(b) = st.blobs.get_mut(sha) {
                    b.pending_until = None;
                }
                st.workspace_blob_pending
                    .remove(&(input.workspace_id.clone(), sha.clone()));
            }
        }
        st.commit_req_sha.insert(commit_id, req_sha);
        let invalidated_paths: BTreeSet<String> = staged_changes
            .iter()
            .flat_map(|ch| std::iter::once(ch.path.clone()).chain(ch.previous_path.iter().cloned()))
            .collect();
        if !invalidated_paths.is_empty() {
            let ws_id = input.workspace_id.clone();
            st.chunks
                .retain(|(ws, p, _), _| !(ws == &ws_id && invalidated_paths.contains(p)));
        }
        st.commits.push(CommitSummary {
            commit_id,
            workspace_id: input.workspace_id.clone(),
            parent_commit_id: ws.head_commit_id,
            session_id: input.session_id,
            turn_id: input.turn_id,
            checkpoint_seq: input.checkpoint_seq,
            is_checkpoint: input.is_checkpoint,
            superseded_by: None,
            message: input.message,
            created_at: now,
        });
        st.coalesced_keys.extend(new_coalesced_keys);
        st.physical_ops.extend(new_physical_ops);
        st.changes.extend(staged_changes);
        if let Some(ws_mut) = st.workspaces.get_mut(&input.workspace_id) {
            ws_mut.used_bytes = new_used;
            ws_mut.head_commit_id = commit_id;
            ws_mut.updated_at = now;
        }

        Ok(CommitTurnOutcome {
            commit_id,
            parent_commit_id: ws.head_commit_id,
            head_commit_id: commit_id,
            used_bytes: new_used,
            idempotent: false,
        })
    }

    async fn pin_blobs(
        &self,
        workspace_id: &str,
        scope_id: &str,
        sha256s: &[String],
    ) -> Result<PinResult, BrainFsError> {
        validate_scope(scope_id)?;
        let sorted = validate_batch(sha256s)?;
        if sorted.is_empty() {
            return Ok(PinResult::default());
        }
        let mut st = self.state.lock().await;
        let now = Utc::now();
        let missing: Vec<String> = sorted
            .iter()
            .filter(|sha| {
                let claimable = st
                    .blobs
                    .get(sha.as_str())
                    .is_some_and(|b| b.gc_locked_until.is_none());
                let may_pin = st
                    .pins
                    .contains_key(&(scope_id.to_string(), (*sha).clone()))
                    || st.workspace_may_read(workspace_id, sha, now);
                !(claimable && may_pin)
            })
            .cloned()
            .collect();
        if !missing.is_empty() {
            return Err(blob_not_found(missing));
        }
        let mut result = PinResult::default();
        for sha in sorted {
            let key = (scope_id.to_string(), sha);
            if let std::collections::btree_map::Entry::Vacant(e) = st.pins.entry(key) {
                e.insert(now);
                result.pinned += 1;
            } else {
                result.already_pinned += 1;
            }
        }
        Ok(result)
    }

    async fn unpin_blobs(&self, scope_id: &str, sha256s: &[String]) -> Result<u64, BrainFsError> {
        validate_scope(scope_id)?;
        let sorted = validate_batch(sha256s)?;
        let mut st = self.state.lock().await;
        let mut removed = 0u64;
        for sha in sorted {
            if st.pins.remove(&(scope_id.to_string(), sha)).is_some() {
                removed += 1;
            }
        }
        Ok(removed)
    }

    async fn unpin_scope(&self, scope_id: &str) -> Result<u64, BrainFsError> {
        validate_scope(scope_id)?;
        let mut st = self.state.lock().await;
        let before = st.pins.len();
        st.pins.retain(|(scope, _), _| scope != scope_id);
        Ok((before - st.pins.len()) as u64)
    }

    async fn list_pinned_blobs(
        &self,
        scope_id: &str,
        after: Option<&str>,
        limit: Option<u32>,
    ) -> Result<Vec<PinnedBlob>, BrainFsError> {
        validate_scope(scope_id)?;
        let limit = validate_list_args(after, limit)? as usize;
        let st = self.state.lock().await;
        st.pins
            .iter()
            .filter(|((scope, sha), _)| scope == scope_id && after.is_none_or(|a| sha.as_str() > a))
            .take(limit)
            .map(|((_, sha), created_at)| {
                // A pin always names a stored blob; a missing one is a broken store.
                let blob = st.blobs.get(sha).ok_or_else(|| {
                    BrainFsError::Storage(format!("pin of '{sha}' names no stored blob"))
                })?;
                Ok(PinnedBlob {
                    sha256: sha.clone(),
                    byte_size: blob.byte_size,
                    created_at: *created_at,
                })
            })
            .collect()
    }

    async fn stage_pinned_blobs(
        &self,
        workspace_id: &str,
        scope_id: &str,
        sha256s: &[String],
    ) -> Result<u64, BrainFsError> {
        validate_scope(scope_id)?;
        let sorted = validate_batch(sha256s)?;
        if sorted.is_empty() {
            return Ok(0);
        }
        let mut st = self.state.lock().await;
        let missing: Vec<String> = sorted
            .iter()
            .filter(|sha| {
                !(st.pins
                    .contains_key(&(scope_id.to_string(), (*sha).clone()))
                    && st
                        .blobs
                        .get(sha.as_str())
                        .is_some_and(|b| b.gc_locked_until.is_none()))
            })
            .cloned()
            .collect();
        if !missing.is_empty() {
            return Err(blob_not_found(missing));
        }
        let now = Utc::now();
        let window_end = now + Duration::minutes(15);
        st.workspaces
            .entry(workspace_id.to_string())
            .or_insert_with(|| WorkspaceStat {
                workspace_id: workspace_id.to_string(),
                max_bytes: crate::DEFAULT_WORKSPACE_MAX_BYTES,
                used_bytes: 0,
                head_commit_id: 0,
                pruned_through_commit_id: 0,
                updated_at: now,
            });
        for sha in &sorted {
            st.workspace_blobs
                .insert((workspace_id.to_string(), sha.clone()));
            st.workspace_blob_pending
                .insert((workspace_id.to_string(), sha.clone()), window_end);
            if let Some(b) = st.blobs.get_mut(sha) {
                b.pending_until = Some(b.pending_until.map_or(window_end, |p| p.max(window_end)));
            }
        }
        Ok(sorted.len() as u64)
    }

    async fn read_pinned_blob(
        &self,
        scope_id: &str,
        sha256: &str,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<Vec<u8>, BrainFsError> {
        validate_scope(scope_id)?;
        validate_digest(sha256)?;
        let blob = {
            let st = self.state.lock().await;
            if !st
                .pins
                .contains_key(&(scope_id.to_string(), sha256.to_string()))
            {
                return Err(blob_not_found(vec![sha256.to_string()]));
            }
            match st.blobs.get(sha256) {
                Some(b) if b.gc_locked_until.is_none() => b.clone(),
                _ => return Err(blob_not_found(vec![sha256.to_string()])),
            }
        };
        read_pinned_bytes(
            sha256,
            blob.byte_size,
            blob.inline,
            blob.storage_key,
            object_store,
        )
        .await
    }

    async fn gc_blobs(
        &self,
        workspace_id: &str,
        retain_commits: usize,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<GcResult, BrainFsError> {
        let to_delete: Vec<String> = {
            let mut st = self.state.lock().await;
            let ws_non_superseded: Vec<i64> = st
                .commits
                .iter()
                .rev()
                .filter(|c| c.workspace_id == workspace_id && c.superseded_by.is_none())
                .map(|c| c.commit_id)
                .collect();
            let cutoff_opt = ws_non_superseded.get(retain_commits).copied();
            if let Some(cutoff) = cutoff_opt
                && let Some(ws_mut) = st.workspaces.get_mut(workspace_id)
                && cutoff > ws_mut.pruned_through_commit_id
            {
                ws_mut.pruned_through_commit_id = cutoff;
            }
            let live_pairs: BTreeSet<(String, String, String)> = st
                .files
                .values()
                .map(|f| (f.workspace_id.clone(), f.path.clone(), f.sha256.clone()))
                .collect();
            let keep = |cc: &CommitChange| {
                if cc.workspace_id != workspace_id {
                    return true;
                }
                let prune_cutoff = cutoff_opt.is_some_and(|cutoff| cc.commit_id <= cutoff);
                if !prune_cutoff {
                    return true;
                }
                cc.sha256.as_ref().is_some_and(|sha| {
                    live_pairs.contains(&(cc.workspace_id.clone(), cc.path.clone(), sha.clone()))
                })
            };
            let pruned: Vec<CommitChange> =
                st.changes.iter().filter(|cc| !keep(cc)).cloned().collect();
            st.record_tombstones(workspace_id, &pruned);
            st.changes.retain(keep);

            let now = Utc::now();
            let referenced: BTreeSet<String> = st
                .files
                .values()
                .map(|f| f.sha256.clone())
                .chain(
                    st.changes
                        .iter()
                        .flat_map(|c| c.sha256.iter().chain(c.previous_sha256.iter()).cloned()),
                )
                .chain(st.pins.keys().map(|(_, sha)| sha.clone()))
                .collect();

            let ws_pending_shas: BTreeSet<String> = st
                .workspace_blob_pending
                .iter()
                .filter(|(_, exp)| **exp > now)
                .map(|((_, s), _)| s.clone())
                .collect();

            let mut candidates = Vec::new();
            for (sha, b) in &st.blobs {
                let pending = b.pending_until.is_some_and(|p| p > now)
                    || b.gc_locked_until.is_some_and(|l| l > now)
                    || ws_pending_shas.contains(sha);
                if !pending && !referenced.contains(sha) {
                    candidates.push(sha.clone());
                }
            }
            candidates
        };

        let mut deleted_blobs = Vec::with_capacity(to_delete.len());
        for sha in to_delete {
            let claimed_key = {
                let mut st = self.state.lock().await;
                let now = Utc::now();
                let still_ref = st.files.values().any(|f| f.sha256 == sha)
                    || st.changes.iter().any(|c| {
                        c.sha256.as_ref() == Some(&sha) || c.previous_sha256.as_ref() == Some(&sha)
                    })
                    || st
                        .workspace_blob_pending
                        .iter()
                        .any(|((_, s), exp)| s == &sha && *exp > now)
                    || st.is_pinned(&sha);
                if still_ref {
                    continue;
                }
                let Some(b) = st.blobs.get_mut(&sha) else {
                    continue;
                };
                if b.pending_until.is_some_and(|p| p > now)
                    || b.gc_locked_until.is_some_and(|l| l > now)
                {
                    continue;
                }
                if b.storage_key.is_none() {
                    st.blobs.remove(&sha);
                    deleted_blobs.push(sha);
                    continue;
                }
                b.gc_locked_until = Some(now + Duration::seconds(60));
                b.storage_key.clone()
            };
            if let Some(key) = claimed_key {
                if let Some(store) = object_store
                    && let Err(err) = store.delete(&key).await
                {
                    let mut st = self.state.lock().await;
                    if let Some(b) = st.blobs.get_mut(&sha)
                        && b.storage_key.as_deref() == Some(key.as_str())
                    {
                        b.gc_locked_until = None;
                    }
                    return Err(err);
                }
                let mut st = self.state.lock().await;
                let still_ref = st.files.values().any(|f| f.sha256 == sha)
                    || st.changes.iter().any(|c| {
                        c.sha256.as_ref() == Some(&sha) || c.previous_sha256.as_ref() == Some(&sha)
                    })
                    || st.is_pinned(&sha);
                if !still_ref
                    && st.blobs.get(&sha).is_some_and(|b| {
                        b.gc_locked_until.is_some()
                            && b.storage_key.as_deref() == Some(key.as_str())
                    })
                {
                    st.blobs.remove(&sha);
                    deleted_blobs.push(sha);
                }
            }
        }
        Ok(GcResult { deleted_blobs })
    }

    async fn acquire_claims(
        &self,
        workspace_id: &str,
        session_id: &str,
        patterns: &[String],
        ttl_secs: u64,
    ) -> Result<Vec<PathClaim>, BrainFsError> {
        let norm_patterns: Vec<String> = patterns
            .iter()
            .map(|p| normalize_claim_pattern(p))
            .collect::<Result<_, _>>()?;
        let mut st = self.state.lock().await;
        let now = Utc::now();
        st.claims.retain(|c| c.expires_at > now);

        for req_pat in &norm_patterns {
            for held in &st.claims {
                if held.workspace_id == workspace_id
                    && held.session_id != session_id
                    && patterns_overlap(req_pat, &held.pattern)?
                {
                    return Err(BrainFsError::PathClaimed {
                        path: req_pat.clone(),
                        session_id: held.session_id.clone(),
                        pattern: held.pattern.clone(),
                    });
                }
            }
        }

        let expires_at = now + Duration::seconds(ttl_secs.max(1) as i64);
        let mut out = Vec::with_capacity(norm_patterns.len());
        for req_pat in norm_patterns {
            let claim = PathClaim {
                claim_id: Uuid::new_v4(),
                workspace_id: workspace_id.to_string(),
                session_id: session_id.to_string(),
                pattern: req_pat,
                expires_at,
                created_at: now,
            };
            st.claims.push(claim.clone());
            out.push(claim);
        }
        Ok(out)
    }

    async fn release_claim(
        &self,
        workspace_id: &str,
        claim_id: Uuid,
        session_id: Option<&str>,
    ) -> Result<bool, BrainFsError> {
        let mut st = self.state.lock().await;
        let before = st.claims.len();
        st.claims.retain(|c| {
            !(c.workspace_id == workspace_id
                && c.claim_id == claim_id
                && session_id.is_none_or(|sid| c.session_id == sid))
        });
        Ok(st.claims.len() < before)
    }

    async fn list_active_claims(&self, workspace_id: &str) -> Result<Vec<PathClaim>, BrainFsError> {
        let st = self.state.lock().await;
        let now = Utc::now();
        Ok(st
            .claims
            .iter()
            .filter(|c| c.workspace_id == workspace_id && c.expires_at > now)
            .cloned()
            .collect())
    }

    async fn list_commits(
        &self,
        workspace_id: &str,
        limit: usize,
    ) -> Result<Vec<CommitSummary>, BrainFsError> {
        let st = self.state.lock().await;
        Ok(st
            .commits
            .iter()
            .rev()
            .filter(|c| c.workspace_id == workspace_id && c.superseded_by.is_none())
            .take(limit.max(1))
            .cloned()
            .collect())
    }

    async fn file_history(
        &self,
        workspace_id: &str,
        rel_path: &str,
        limit: usize,
    ) -> Result<Vec<FileRevision>, BrainFsError> {
        let st = self.state.lock().await;
        let superseded_map: BTreeMap<i64, i64> = st
            .commits
            .iter()
            .filter_map(|c| c.superseded_by.map(|sup| (c.commit_id, sup)))
            .collect();

        let mut current = rel_path.to_string();
        let mut before_commit = i64::MAX;
        let mut out = Vec::new();

        while out.len() < limit.max(1) {
            let matching: Vec<&CommitChange> = st
                .changes
                .iter()
                .rev()
                .filter(|cc| {
                    cc.workspace_id == workspace_id
                        && cc.path == current
                        && cc.commit_id < before_commit
                        && superseded_map.get(&cc.commit_id).is_none_or(|sup_cid| {
                            !st.changes.iter().any(|cc2| {
                                cc2.workspace_id == workspace_id
                                    && cc2.commit_id == *sup_cid
                                    && cc2.path == cc.path
                            })
                        })
                })
                .collect();
            if matching.is_empty() {
                break;
            }
            let mut next_hop = None;
            for cc in matching {
                let commit = st.commits.iter().find(|c| c.commit_id == cc.commit_id);
                out.push(FileRevision {
                    commit_id: cc.commit_id,
                    path: cc.path.clone(),
                    previous_path: cc.previous_path.clone(),
                    op: cc.op.clone(),
                    sha256: cc.sha256.clone(),
                    byte_size: cc.byte_size,
                    mode: cc.mode,
                    message: commit.map_or_else(String::new, |c| c.message.clone()),
                    created_at: commit.map_or_else(Utc::now, |c| c.created_at),
                });
                if out.len() >= limit.max(1) {
                    break;
                }
                if let Some(prev) = &cc.previous_path
                    && prev != &current
                {
                    next_hop = Some((prev.clone(), cc.commit_id));
                    break;
                }
            }
            if let Some((prev, cid)) = next_hop {
                current = prev;
                before_commit = cid;
            } else {
                break;
            }
        }
        Ok(out)
    }

    async fn commit_changes(
        &self,
        workspace_id: &str,
        commit_id: i64,
    ) -> Result<Vec<CommitChange>, BrainFsError> {
        let st = self.state.lock().await;
        Ok(st
            .changes
            .iter()
            .filter(|c| c.workspace_id == workspace_id && c.commit_id == commit_id)
            .cloned()
            .collect())
    }

    async fn commits_since(
        &self,
        workspace_id: &str,
        since_commit_id: i64,
        limit: usize,
    ) -> Result<Vec<CommitEvent>, BrainFsError> {
        let st = self.state.lock().await;
        Ok(st
            .commits
            .iter()
            .filter(|c| c.workspace_id == workspace_id && c.commit_id > since_commit_id)
            .filter_map(|c| {
                let changes: Vec<CommitChange> = st
                    .changes
                    .iter()
                    .filter(|ch| {
                        ch.workspace_id == workspace_id
                            && ch.commit_id == c.commit_id
                            && !st.coalesced_keys.contains(&(ch.commit_id, ch.path.clone()))
                    })
                    .map(|ch| {
                        let mut mapped = ch.clone();
                        if let Some(phys) = st.physical_ops.get(&(ch.commit_id, ch.path.clone())) {
                            mapped.op = phys.clone();
                            mapped.previous_path = None;
                        }
                        mapped
                    })
                    .collect();
                if changes.is_empty() {
                    return None;
                }
                Some(CommitEvent {
                    commit_id: c.commit_id,
                    workspace_id: c.workspace_id.clone(),
                    session_id: c.session_id.clone(),
                    turn_id: c.turn_id.clone(),
                    message: c.message.clone(),
                    created_at: c.created_at,
                    changes,
                })
            })
            .take(limit.max(1))
            .collect())
    }

    async fn upsert_gateway_session(
        &self,
        workspace_id: &str,
        session_id: &str,
        max_expires_at: DateTime<Utc>,
    ) -> Result<GatewaySessionRecord, BrainFsError> {
        let mut st = self.state.lock().await;
        let key = (workspace_id.to_string(), session_id.to_string());
        if let Some(existing) = st.sessions.get(&key)
            && existing.revoked_at.is_some()
        {
            return Err(BrainFsError::InvalidArgument(format!(
                "gateway session '{session_id}' has been revoked and cannot be re-minted"
            )));
        }
        let created_at = st
            .sessions
            .get(&key)
            .map_or_else(Utc::now, |ex| ex.created_at);
        let rec = GatewaySessionRecord {
            workspace_id: workspace_id.to_string(),
            session_id: session_id.to_string(),
            max_expires_at,
            revoked_at: None,
            created_at,
        };
        st.sessions.insert(key, rec.clone());
        Ok(rec)
    }

    async fn get_gateway_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<Option<GatewaySessionRecord>, BrainFsError> {
        let st = self.state.lock().await;
        Ok(st
            .sessions
            .get(&(workspace_id.to_string(), session_id.to_string()))
            .cloned())
    }

    async fn revoke_gateway_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<bool, BrainFsError> {
        let mut st = self.state.lock().await;
        if let Some(rec) = st
            .sessions
            .get_mut(&(workspace_id.to_string(), session_id.to_string()))
        {
            rec.revoked_at = Some(Utc::now());
            return Ok(true);
        }
        Ok(false)
    }

    async fn index_file_chunks(
        &self,
        workspace_id: &str,
        rel_path: &str,
        sha256: &str,
        chunks: &[ChunkInput],
    ) -> Result<(), BrainFsError> {
        let mut st = self.state.lock().await;
        st.chunks
            .retain(|(ws, p, _), _| !(ws == workspace_id && p == rel_path));
        for ch in chunks {
            let emb = match &ch.embedding {
                Some(raw) => Some(normalize_embedding_1536(raw)?),
                None => None,
            };
            st.chunks.insert(
                (
                    workspace_id.to_string(),
                    rel_path.to_string(),
                    ch.chunk_index,
                ),
                MemoryChunk {
                    sha256: sha256.to_string(),
                    content: ch.content.clone(),
                    embedding: emb,
                },
            );
        }
        Ok(())
    }

    async fn search_hybrid(
        &self,
        workspace_id: &str,
        query: &str,
        embedding: Option<&[f32]>,
        limit: usize,
        scope: &SearchScope,
    ) -> Result<Vec<SearchHit>, BrainFsError> {
        let st = self.state.lock().await;
        let terms: Vec<String> = query
            .split_whitespace()
            .map(|t| t.to_ascii_lowercase())
            .filter(|t| !t.is_empty())
            .collect();

        let canonical_roots = scope.canonical_prefixes();
        let live_file_shas: BTreeMap<&str, &str> = st
            .files
            .range((workspace_id.to_string(), String::new())..)
            .take_while(|((ws, _), _)| ws == workspace_id)
            .filter(|(_, f)| f.symlink_target.is_none())
            .map(|((_, p), f)| (p.as_str(), f.sha256.as_str()))
            .collect();

        let mut fts_scored: Vec<(usize, String, i32, String, String)> = Vec::new();
        for ((ws, path, idx), ch) in &st.chunks {
            if ws != workspace_id
                || live_file_shas.get(path.as_str()) != Some(&ch.sha256.as_str())
                || !SearchScope::matches_canonical_prefixes(canonical_roots.as_deref(), path)
            {
                continue;
            }
            let lower = ch.content.to_ascii_lowercase();
            let hits = terms.iter().filter(|t| lower.contains(t.as_str())).count();
            if hits > 0 {
                fts_scored.push((
                    hits,
                    path.clone(),
                    *idx,
                    ch.sha256.clone(),
                    ch.content.clone(),
                ));
            }
        }
        fts_scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        let fts_candidates = fts_scored
            .into_iter()
            .map(|(_, p, idx, sha, content)| (p, idx, sha, content))
            .collect();

        let vec_candidates = if let Some(raw) = embedding {
            let qvec = normalize_embedding_1536(raw)?;
            let mut vec_scored: Vec<(f64, String, i32, String, String)> = Vec::new();
            for ((ws, path, idx), ch) in &st.chunks {
                if ws != workspace_id
                    || live_file_shas.get(path.as_str()) != Some(&ch.sha256.as_str())
                    || !SearchScope::matches_canonical_prefixes(canonical_roots.as_deref(), path)
                {
                    continue;
                }
                if let Some(emb) = &ch.embedding {
                    let sim = cosine_similarity(&qvec, emb);
                    vec_scored.push((
                        sim,
                        path.clone(),
                        *idx,
                        ch.sha256.clone(),
                        ch.content.clone(),
                    ));
                }
            }
            vec_scored.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
            vec_scored
                .into_iter()
                .map(|(_, p, idx, sha, content)| (p, idx, sha, content))
                .collect()
        } else {
            Vec::new()
        };

        Ok(rrf_fuse(fts_candidates, vec_candidates, limit))
    }
}

#[cfg(test)]
mod pin_tests {
    //! MemoryStore pin scenarios of BFS-15 (the Postgres stores are proven in
    //! `tests/integration/blob-pins.test.ts`).
    use super::*;
    use crate::BrainFsHandle;
    use crate::turn::WriteFileOptions;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Notify;

    const INLINE: usize = 1024;
    const OBJECT: usize = 300_000;

    fn bytes_of(size: usize, seed: u8) -> Vec<u8> {
        (0..size)
            .map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed))
            .collect()
    }

    fn scopes_pins(st: &MemoryState, scope: &str) -> Vec<String> {
        st.pins
            .keys()
            .filter(|(s, _)| s == scope)
            .map(|(_, sha)| sha.clone())
            .collect()
    }

    struct Fixture {
        store: Arc<MemoryStore>,
        objects: Arc<MemoryObjectStore>,
    }

    static TURN: AtomicUsize = AtomicUsize::new(0);

    impl Fixture {
        fn new() -> Self {
            Self {
                store: Arc::new(MemoryStore::new()),
                objects: Arc::new(MemoryObjectStore::new()),
            }
        }

        async fn handle(&self, ws: &str) -> BrainFsHandle {
            BrainFsHandle::builder(ws)
                .store(self.store.clone())
                .object_store(self.objects.clone())
                .build()
                .await
                .expect("build handle")
        }

        async fn commit_file(&self, ws: &str, path: &str, bytes: Vec<u8>) -> String {
            let sha = sha256_hex(&bytes);
            let h = self.handle(ws).await;
            let n = TURN.fetch_add(1, Ordering::SeqCst);
            let turn = h.begin_turn("s1", format!("t{n}"));
            turn.write_file(path, bytes, WriteFileOptions::default())
                .await
                .expect("write");
            turn.commit("write").await.expect("commit");
            sha
        }

        async fn delete_file(&self, ws: &str, path: &str) {
            let h = self.handle(ws).await;
            let n = TURN.fetch_add(1, Ordering::SeqCst);
            let turn = h.begin_turn("s1", format!("t{n}"));
            turn.delete_file(path, None).await.expect("delete");
            turn.commit("delete").await.expect("commit delete");
        }

        /// Stages `bytes` in `ws` and returns the digest.
        async fn stage(&self, ws: &str, bytes: &[u8]) -> String {
            self.store
                .stage_blob(ws, bytes, Some(self.objects.as_ref()))
                .await
                .expect("stage")
                .sha256
        }

        /// Test helper: removes a workspace with every row that names it, as
        /// `DELETE FROM fs_workspaces` cascades in Postgres.
        async fn remove_workspace(&self, ws: &str) {
            let mut st = self.store.state.lock().await;
            st.workspaces.remove(ws);
            st.files.retain(|(w, _), _| w != ws);
            st.commits.retain(|c| c.workspace_id != ws);
            st.changes.retain(|c| c.workspace_id != ws);
            st.tombstones.retain(|(w, _, _, _), _| w != ws);
            st.workspace_blobs.retain(|(w, _)| w != ws);
            st.workspace_blob_pending.retain(|(w, _), _| w != ws);
            st.claims.retain(|c| c.workspace_id != ws);
        }

        /// Moves every staging window 16 minutes into the past.
        async fn past_staging_window(&self) {
            let mut st = self.store.state.lock().await;
            let past = Utc::now() - Duration::minutes(16);
            for b in st.blobs.values_mut() {
                if b.pending_until.is_some() {
                    b.pending_until = Some(past);
                }
            }
            for exp in st.workspace_blob_pending.values_mut() {
                *exp = past;
            }
        }

        async fn raw_blob(&self, sha: &str) -> Option<MemoryBlob> {
            self.store.state.lock().await.blobs.get(sha).cloned()
        }

        async fn gc(&self, ws: &str) -> Vec<String> {
            self.store
                .gc_blobs(ws, 0, Some(self.objects.as_ref()))
                .await
                .expect("gc")
                .deleted_blobs
        }
    }

    fn not_found_shas(err: BrainFsError) -> Vec<String> {
        match err {
            BrainFsError::BlobNotFound { sha256s } => sha256s,
            other => panic!("expected blob_not_found, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn bfs15_ac1_1_inline_blob_survives_a_commit_delete() {
        ac1_case(INLINE, false).await;
    }

    #[tokio::test]
    async fn bfs15_ac1_2_object_blob_survives_a_commit_delete() {
        ac1_case(OBJECT, false).await;
    }

    #[tokio::test]
    async fn bfs15_ac1_3_inline_blob_survives_workspace_removal() {
        ac1_case(INLINE, true).await;
    }

    #[tokio::test]
    async fn bfs15_ac1_4_object_blob_survives_workspace_removal() {
        ac1_case(OBJECT, true).await;
    }

    async fn ac1_case(size: usize, remove_workspace: bool) {
        let fx = Fixture::new();
        let bytes = bytes_of(size, 7);
        let x = fx.commit_file("kernos", "src/a.bin", bytes.clone()).await;
        let kernos = fx.handle("kernos").await;
        let res = kernos
            .pin_blobs("braingit:kernos-repo", std::slice::from_ref(&x))
            .await
            .expect("pin");
        assert_eq!(res.pinned, 1);
        if remove_workspace {
            fx.remove_workspace("kernos").await;
        } else {
            fx.delete_file("kernos", "src/a.bin").await;
        }
        let deleted = fx.gc("kernos").await;
        assert!(
            !deleted.contains(&x),
            "size {size}: gc deleted a pinned blob"
        );
        let blob = fx.raw_blob(&x).await.expect("blob row kept");
        match blob.inline {
            Some(inline) => assert_eq!(inline, bytes),
            None => {
                let key = blob.storage_key.expect("storage key");
                let got = fx
                    .objects
                    .get(&key, None)
                    .await
                    .unwrap()
                    .expect("object kept");
                assert_eq!(got, bytes);
            }
        }
        let read = fx
            .store
            .read_blob_authorized("kernos", &x, None, Some(fx.objects.as_ref()))
            .await
            .unwrap_err();
        assert!(matches!(read, BrainFsError::NotFound { .. }), "{read:?}");
    }

    #[tokio::test]
    async fn bfs15_ac8_1_unpin_releases_the_only_pin() {
        let fx = Fixture::new();
        let x = fx.stage("kernos", &bytes_of(INLINE, 1)).await;
        fx.store
            .pin_blobs("kernos", "braingit:a", std::slice::from_ref(&x))
            .await
            .unwrap();
        fx.past_staging_window().await;
        assert_eq!(
            fx.store
                .unpin_blobs("braingit:a", std::slice::from_ref(&x))
                .await
                .unwrap(),
            1
        );
        assert!(fx.gc("kernos").await.contains(&x));
    }

    #[tokio::test]
    async fn bfs15_ac8_2_another_scope_keeps_the_blob() {
        let fx = Fixture::new();
        let x = fx.stage("kernos", &bytes_of(INLINE, 2)).await;
        fx.store
            .pin_blobs("kernos", "braingit:a", std::slice::from_ref(&x))
            .await
            .unwrap();
        fx.store
            .pin_blobs("kernos", "braingit:b", std::slice::from_ref(&x))
            .await
            .unwrap();
        fx.past_staging_window().await;
        assert_eq!(
            fx.store
                .unpin_blobs("braingit:a", std::slice::from_ref(&x))
                .await
                .unwrap(),
            1
        );
        assert!(!fx.gc("kernos").await.contains(&x));
        assert!(fx.raw_blob(&x).await.is_some());
    }

    #[tokio::test]
    async fn bfs15_ac8_3_unpin_scope_releases_every_pin() {
        let fx = Fixture::new();
        let x = fx.stage("kernos", &bytes_of(INLINE, 3)).await;
        let y = fx.stage("kernos", &bytes_of(INLINE, 4)).await;
        fx.store
            .pin_blobs("kernos", "braingit:a", &[x.clone(), y.clone()])
            .await
            .unwrap();
        fx.past_staging_window().await;
        assert_eq!(fx.store.unpin_scope("braingit:a").await.unwrap(), 2);
        let deleted = fx.gc("kernos").await;
        assert!(deleted.contains(&x) && deleted.contains(&y), "{deleted:?}");
    }

    /// An object store whose `delete` waits on a latch.
    struct LatchStore {
        inner: MemoryObjectStore,
        entered: Notify,
        latch: Notify,
    }

    #[async_trait]
    impl ObjectStoreBackend for LatchStore {
        async fn put(&self, key: &str, bytes: &[u8]) -> Result<(), BrainFsError> {
            self.inner.put(key, bytes).await
        }
        async fn get(
            &self,
            key: &str,
            range: Option<(u64, u64)>,
        ) -> Result<Option<Vec<u8>>, BrainFsError> {
            self.inner.get(key, range).await
        }
        async fn delete(&self, key: &str) -> Result<(), BrainFsError> {
            self.entered.notify_one();
            self.latch.notified().await;
            self.inner.delete(key).await
        }
    }

    #[tokio::test]
    async fn bfs15_ac22_pin_refused_while_gc_deletes_the_object() {
        let store = Arc::new(MemoryStore::new());
        let objects = Arc::new(LatchStore {
            inner: MemoryObjectStore::new(),
            entered: Notify::new(),
            latch: Notify::new(),
        });
        let bytes = bytes_of(OBJECT, 9);
        let x = store
            .stage_blob("kernos", &bytes, Some(objects.as_ref()))
            .await
            .unwrap()
            .sha256;
        {
            // "Nothing names X": no file, change, pin or live staging window. The staging row
            // stays with its window cleared, which authorizes nothing (R9), while the GC claim
            // holds X. The pin is refused and GC deletes X.
            let mut st = store.state.lock().await;
            st.workspace_blob_pending.clear();
            st.blobs.get_mut(&x).unwrap().pending_until = Some(Utc::now() - Duration::minutes(16));
        }
        let gc_store = store.clone();
        let gc_objects = objects.clone();
        let gc = tokio::spawn(async move {
            gc_store
                .gc_blobs(
                    "kernos",
                    0,
                    Some(gc_objects.as_ref() as &dyn ObjectStoreBackend),
                )
                .await
        });
        objects.entered.notified().await;
        let err = store
            .pin_blobs("kernos", "braingit:a", std::slice::from_ref(&x))
            .await
            .unwrap_err();
        assert_eq!(not_found_shas(err), vec![x.clone()]);
        objects.latch.notify_one();
        let result = gc.await.unwrap().unwrap();
        assert!(result.deleted_blobs.contains(&x));
        assert!(!store.state.lock().await.is_pinned(&x));
    }

    /// Polls a future to completion on this thread, with no async runtime.
    fn block_on_without_runtime<F: std::future::Future>(fut: F) -> F::Output {
        let mut fut = std::pin::pin!(fut);
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        loop {
            if let std::task::Poll::Ready(v) = fut.as_mut().poll(&mut cx) {
                return v;
            }
            std::thread::yield_now();
        }
    }

    #[test]
    fn bfs15_read_pinned_blob_needs_no_tokio_runtime() {
        // A host may drive the store from any executor. Reading a pinned blob must not need a
        // Tokio runtime, for an inline blob and for an object-store blob.
        block_on_without_runtime(async {
            let store = MemoryStore::new();
            let objects = MemoryObjectStore::new();
            for (size, seed) in [(64, 31), (OBJECT, 32)] {
                let bytes = bytes_of(size, seed);
                let x = store
                    .stage_blob("kernos", &bytes, Some(&objects))
                    .await
                    .expect("stage")
                    .sha256;
                store
                    .pin_blobs("kernos", "braingit:no-runtime", std::slice::from_ref(&x))
                    .await
                    .expect("pin");
                let read = store
                    .read_pinned_blob("braingit:no-runtime", &x, Some(&objects))
                    .await
                    .expect("read");
                assert_eq!(read, bytes);
            }
        });
    }

    #[tokio::test]
    async fn bfs15_r9_a_cleared_staging_row_does_not_authorize_a_pin() {
        // The workspace staged X, committed it (the commit clears the staging window), pinned
        // it, then lost the file and its history. Only the cleared staging row still names X.
        let f = Fixture::new();
        let bytes = bytes_of(OBJECT, 21);
        let x = f.stage("kernos", &bytes).await;
        f.commit_file("kernos", "/src/secret.bin", bytes).await;
        f.store
            .pin_blobs("kernos", "braingit:archive", std::slice::from_ref(&x))
            .await
            .expect("pin while the file exists");
        f.delete_file("kernos", "/src/secret.bin").await;
        f.gc("kernos").await;
        {
            let st = f.store.state.lock().await;
            let key = ("kernos".to_string(), x.clone());
            assert!(st.workspace_blobs.contains(&key));
            assert!(!st.workspace_blob_pending.contains_key(&key));
        }
        let err = f
            .store
            .pin_blobs("kernos", "braingit:exfil", std::slice::from_ref(&x))
            .await
            .unwrap_err();
        assert_eq!(not_found_shas(err), vec![x]);
    }

    #[tokio::test]
    async fn bfs15_ac23_1_a_valid_batch_pins() {
        let fx = Fixture::new();
        let p1 = fx.stage("kernos", &bytes_of(INLINE, 11)).await;
        let res = fx
            .store
            .pin_blobs("kernos", "braingit:a", std::slice::from_ref(&p1))
            .await
            .unwrap();
        assert_eq!(
            res,
            PinResult {
                pinned: 1,
                already_pinned: 0
            }
        );
        assert_eq!(
            scopes_pins(&*fx.store.state.lock().await, "braingit:a"),
            vec![p1.clone()]
        );
    }

    #[tokio::test]
    async fn bfs15_ac23_2_an_absent_digest_refuses_the_batch() {
        let z1 = "1".repeat(64);
        let fx = Fixture::new();
        let p1 = fx.stage("kernos", &bytes_of(INLINE, 11)).await;
        let err = fx
            .store
            .pin_blobs("kernos", "braingit:a", &[p1.clone(), z1.clone()])
            .await
            .unwrap_err();
        assert_eq!(not_found_shas(err), vec![z1.clone()]);
        assert!(scopes_pins(&*fx.store.state.lock().await, "braingit:a").is_empty());
    }

    #[tokio::test]
    async fn bfs15_ac23_3_a_gc_claimed_digest_refuses_the_batch() {
        let fx = Fixture::new();
        let p1 = fx.stage("kernos", &bytes_of(INLINE, 11)).await;
        let g = fx.stage("kernos", &bytes_of(INLINE, 12)).await;
        fx.store
            .state
            .lock()
            .await
            .blobs
            .get_mut(&g)
            .unwrap()
            .gc_locked_until = Some(Utc::now() + Duration::seconds(60));
        let err = fx
            .store
            .pin_blobs("kernos", "braingit:a", &[p1.clone(), g.clone()])
            .await
            .unwrap_err();
        assert_eq!(not_found_shas(err), vec![g]);
        assert!(scopes_pins(&*fx.store.state.lock().await, "braingit:a").is_empty());
    }

    #[tokio::test]
    async fn bfs15_ac23_4_a_whitespace_scope_is_invalid() {
        let fx = Fixture::new();
        let p1 = fx.stage("kernos", &bytes_of(INLINE, 11)).await;
        assert!(matches!(
            fx.store
                .pin_blobs("kernos", "\t", std::slice::from_ref(&p1))
                .await,
            Err(BrainFsError::InvalidArgument(_))
        ));
        assert!(scopes_pins(&*fx.store.state.lock().await, "braingit:a").is_empty());
    }

    #[tokio::test]
    async fn bfs15_ac23_5_ten_thousand_and_one_copies_are_invalid() {
        let fx = Fixture::new();
        let p1 = fx.stage("kernos", &bytes_of(INLINE, 11)).await;
        assert!(matches!(
            fx.store
                .pin_blobs("kernos", "braingit:a", &vec![p1.clone(); 10_001])
                .await,
            Err(BrainFsError::InvalidArgument(_))
        ));
        assert!(scopes_pins(&*fx.store.state.lock().await, "braingit:a").is_empty());
    }

    #[tokio::test]
    async fn bfs15_ac24_1_repeated_pins_are_no_ops() {
        ac24_case(false).await;
    }

    #[tokio::test]
    async fn bfs15_ac24_2_an_empty_batch_is_a_no_op() {
        ac24_case(true).await;
    }

    async fn ac24_case(empty: bool) {
        let fx = Fixture::new();
        let p1 = fx.stage("kernos", &bytes_of(INLINE, 21)).await;
        let p2 = fx.stage("kernos", &bytes_of(INLINE, 22)).await;
        fx.store
            .pin_blobs("kernos", "braingit:a", std::slice::from_ref(&p1))
            .await
            .unwrap();
        let t = fx
            .store
            .list_pinned_blobs("braingit:a", None, None)
            .await
            .unwrap()[0]
            .created_at;

        if empty {
            let res = fx
                .store
                .pin_blobs("kernos", "braingit:a", &[])
                .await
                .unwrap();
            assert_eq!(
                res,
                PinResult {
                    pinned: 0,
                    already_pinned: 0
                }
            );
        } else {
            let res = fx
                .store
                .pin_blobs(
                    "kernos",
                    "braingit:a",
                    &[p1.clone(), p1.clone(), p2.clone()],
                )
                .await
                .unwrap();
            assert_eq!(
                res,
                PinResult {
                    pinned: 1,
                    already_pinned: 1
                }
            );
        }
        let pins = fx
            .store
            .list_pinned_blobs("braingit:a", None, None)
            .await
            .unwrap();
        let p1_pin = pins.iter().find(|p| p.sha256 == p1).unwrap();
        assert_eq!(p1_pin.created_at, t);
    }

    #[tokio::test]
    async fn bfs15_ac25_lists_a_page_after_a_digest() {
        let fx = Fixture::new();
        let mut d: Vec<String> = Vec::new();
        for seed in 31..35 {
            d.push(fx.stage("kernos", &bytes_of(INLINE, seed)).await);
        }
        let d4 = d.pop().unwrap();
        d.sort();
        fx.store
            .pin_blobs("kernos", "braingit:a", &d)
            .await
            .unwrap();
        fx.store
            .pin_blobs("kernos", "braingit:b", &[d4])
            .await
            .unwrap();
        let page = fx
            .store
            .list_pinned_blobs("braingit:a", Some(&d[0]), Some(1))
            .await
            .unwrap();
        assert_eq!(page.len(), 1);
        assert_eq!(page[0].sha256, d[1]);
        assert_eq!(page[0].byte_size, INLINE as u64);
    }

    #[tokio::test]
    async fn bfs15_ac30_1_stages_a_pinned_blob_and_commits_it() {
        ac30_case(false).await;
    }

    #[tokio::test]
    async fn bfs15_ac30_2_a_digest_of_another_scope_refuses_the_batch() {
        ac30_case(true).await;
    }

    async fn ac30_case(mixed: bool) {
        let fx = Fixture::new();
        let a_bytes = bytes_of(INLINE, 41);
        let a = fx.commit_file("ws_1", "src/a.txt", a_bytes).await;
        let c = fx
            .commit_file("ws_3", "src/c.txt", bytes_of(INLINE, 42))
            .await;
        fx.store
            .pin_blobs("ws_1", "braingit:a", std::slice::from_ref(&a))
            .await
            .unwrap();
        fx.store
            .pin_blobs("ws_3", "braingit:b", std::slice::from_ref(&c))
            .await
            .unwrap();
        fx.remove_workspace("ws_1").await;

        if mixed {
            let err = fx
                .store
                .stage_pinned_blobs("ws_2", "braingit:a", &[a.clone(), c.clone()])
                .await
                .unwrap_err();
            assert_eq!(not_found_shas(err), vec![c.clone()]);
            let st = fx.store.state.lock().await;
            assert!(!st.workspace_blobs.iter().any(|(w, _)| w == "ws_2"));
            return;
        }

        let staged = fx
            .store
            .stage_pinned_blobs("ws_2", "braingit:a", std::slice::from_ref(&a))
            .await
            .unwrap();
        assert_eq!(staged, 1);
        let outcome = fx
            .store
            .commit_turn(CommitTurnInput {
                workspace_id: "ws_2".to_string(),
                session_id: "s2".to_string(),
                turn_id: "restore".to_string(),
                checkpoint_seq: 0,
                is_checkpoint: false,
                message: "restore".to_string(),
                default_max_bytes: crate::DEFAULT_WORKSPACE_MAX_BYTES,
                mutations: vec![RawMutation {
                    op: "write".to_string(),
                    path: "src/a.txt".to_string(),
                    from_path: None,
                    copy_source: false,
                    check_expected: false,
                    expected_sha256: None,
                    check_source_expected: false,
                    source_expected_sha256: None,
                    sha256: Some(a.clone()),
                    byte_size: Some(INLINE as u64),
                    mode: None,
                    symlink_target: None,
                }],
                base_commit_id: None,
            })
            .await
            .expect("ws_2 commit naming A by digest");
        assert!(outcome.commit_id > 0);
    }

    #[tokio::test]
    async fn bfs15_ac33_1_reads_an_inline_pinned_blob() {
        ac33_case(INLINE, "braingit:a", true).await;
    }

    #[tokio::test]
    async fn bfs15_ac33_2_reads_an_object_store_pinned_blob() {
        ac33_case(OBJECT, "braingit:a", true).await;
    }

    #[tokio::test]
    async fn bfs15_ac33_3_another_scope_cannot_read_it() {
        ac33_case(INLINE, "braingit:b", false).await;
    }

    async fn ac33_case(size: usize, scope: &str, ok: bool) {
        let fx = Fixture::new();
        let bytes = bytes_of(size, 51);
        let x = fx.commit_file("ws_1", "src/x.bin", bytes.clone()).await;
        fx.store
            .pin_blobs("ws_1", "braingit:a", std::slice::from_ref(&x))
            .await
            .unwrap();
        fx.remove_workspace("ws_1").await;
        let res = fx
            .store
            .read_pinned_blob(scope, &x, Some(fx.objects.as_ref()))
            .await;
        if ok {
            assert_eq!(res.unwrap(), bytes, "size {size}");
        } else {
            assert_eq!(not_found_shas(res.unwrap_err()), vec![x]);
        }
    }

    #[tokio::test]
    async fn bfs15_restricted_handle_refuses_every_pin_call() {
        let fx = Fixture::new();
        let x = fx
            .commit_file("kernos", "src/a.bin", bytes_of(INLINE, 61))
            .await;
        let restricted = fx
            .handle("kernos")
            .await
            .scoped_clone(Some(vec!["/src".to_string()]), None)
            .unwrap();
        let deny = fx
            .handle("kernos")
            .await
            .scoped_clone(
                None,
                Some(crate::vfs::WriteRules {
                    allow: Vec::new(),
                    deny: vec!["/secret/**".to_string()],
                }),
            )
            .unwrap();
        let open_root = fx
            .handle("kernos")
            .await
            .scoped_clone(
                Some(vec!["/".to_string()]),
                Some(crate::vfs::WriteRules {
                    allow: vec!["/**".to_string()],
                    deny: Vec::new(),
                }),
            )
            .unwrap();
        let shas = std::slice::from_ref(&x);
        for h in [&restricted, &deny] {
            assert!(matches!(
                h.pin_blobs("s", shas).await,
                Err(BrainFsError::InvalidArgument(_))
            ));
            assert!(matches!(
                h.unpin_blobs("s", shas).await,
                Err(BrainFsError::InvalidArgument(_))
            ));
            assert!(matches!(
                h.unpin_scope("s").await,
                Err(BrainFsError::InvalidArgument(_))
            ));
            assert!(matches!(
                h.list_pinned_blobs("s", None, None).await,
                Err(BrainFsError::InvalidArgument(_))
            ));
            assert!(matches!(
                h.stage_pinned_blobs("s", shas).await,
                Err(BrainFsError::InvalidArgument(_))
            ));
            assert!(matches!(
                h.read_pinned_blob("s", &x).await,
                Err(BrainFsError::InvalidArgument(_))
            ));
        }
        assert_eq!(open_root.pin_blobs("s", shas).await.unwrap().pinned, 1);
    }
}

#[cfg(test)]
mod migration_list_tests {
    use super::{MIGRATIONS, RLS_MIGRATION_VERSION, WORKSPACE_RLS_MIGRATION_SQL};

    /// MIGRATIONS names every file of `migrations/` except the opt-in RLS migration, once, in
    /// file-name order, and each SQL is that file's text.
    #[test]
    fn migrations_list_matches_the_migrations_directory() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let mut files: Vec<String> = std::fs::read_dir(&dir)
            .expect("read migrations/")
            .filter_map(|e| e.ok()?.file_name().into_string().ok())
            .filter(|n| n.ends_with(".sql"))
            .map(|n| n.trim_end_matches(".sql").to_string())
            .collect();
        files.sort();
        // The RLS migration runs only with `withRls` (or once its ledger row exists).
        assert!(files.iter().any(|f| f == RLS_MIGRATION_VERSION));
        files.retain(|f| f != RLS_MIGRATION_VERSION);
        let rls_text =
            std::fs::read_to_string(dir.join(format!("{RLS_MIGRATION_VERSION}.sql"))).unwrap();
        assert_eq!(WORKSPACE_RLS_MIGRATION_SQL, rls_text);
        let listed: Vec<String> = MIGRATIONS.iter().map(|m| m.version.to_string()).collect();
        assert_eq!(listed, files);
        for m in MIGRATIONS {
            let text = std::fs::read_to_string(dir.join(format!("{}.sql", m.version))).unwrap();
            assert_eq!(m.sql, text, "{}", m.version);
        }
    }
}

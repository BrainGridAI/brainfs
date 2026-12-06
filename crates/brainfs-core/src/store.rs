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
use crate::search::{
    ChunkInput, SearchHit, cosine_similarity, format_pgvector_literal, normalize_embedding_1536,
    rrf_fuse,
};
use crate::vfs::{MODE_FILE_DEFAULT, sha256_hex};
use crate::{BrainFsError, K1_INLINE_BLOB_THRESHOLD};

pub const CORE_MIGRATION_SQL: &str =
    include_str!("../../../migrations/20261206060000_brainfs_core.sql");
pub const SEARCH_MIGRATION_SQL: &str =
    include_str!("../../../migrations/20261206060001_brainfs_search.sql");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStat {
    pub workspace_id: String,
    pub max_bytes: u64,
    pub used_bytes: u64,
    pub head_commit_id: i64,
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
        bytes: &[u8],
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<BlobInfo, BrainFsError>;

    async fn inspect_blob(&self, sha256: &str) -> Result<Option<BlobInfo>, BrainFsError>;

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

    async fn release_claim(&self, workspace_id: &str, claim_id: Uuid)
    -> Result<bool, BrainFsError>;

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
    ) -> Result<Vec<SearchHit>, BrainFsError>;
}

pub struct PostgresStore {
    pool: Pool,
}

impl PostgresStore {
    pub fn connect(database_url: &str) -> Result<Self, BrainFsError> {
        let mut cfg = PoolConfig::new();
        cfg.url = Some(database_url.to_string());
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

        Ok(Self { pool })
    }

    pub fn pool(&self) -> &Pool {
        &self.pool
    }
}

#[async_trait]
impl BrainFsStore for PostgresStore {
    async fn migrate(&self, with_search: bool) -> Result<(), BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        client
            .batch_execute(CORE_MIGRATION_SQL)
            .await
            .map_err(|e| BrainFsError::Storage(format!("core migration failed: {e}")))?;
        if with_search {
            client
                .batch_execute(SEARCH_MIGRATION_SQL)
                .await
                .map_err(|e| BrainFsError::Storage(format!("search migration failed: {e}")))?;
        }
        Ok(())
    }

    async fn ensure_workspace(
        &self,
        workspace_id: &str,
        max_bytes: u64,
    ) -> Result<WorkspaceStat, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let max_i64 = i64::try_from(max_bytes).unwrap_or(i64::MAX);
        let row = client
            .query_one(
                "INSERT INTO fs_workspaces (workspace_id, max_bytes)
                 VALUES ($1, $2)
                 ON CONFLICT (workspace_id) DO UPDATE SET max_bytes = fs_workspaces.max_bytes
                 RETURNING workspace_id, max_bytes, used_bytes, head_commit_id, updated_at",
                &[&workspace_id, &max_i64],
            )
            .await
            .map_err(|e| BrainFsError::Storage(format!("ensure_workspace failed: {e}")))?;
        Ok(WorkspaceStat {
            workspace_id: row.get(0),
            max_bytes: row.get::<_, i64>(1) as u64,
            used_bytes: row.get::<_, i64>(2) as u64,
            head_commit_id: row.get(3),
            updated_at: row.get(4),
        })
    }

    async fn get_workspace(
        &self,
        workspace_id: &str,
    ) -> Result<Option<WorkspaceStat>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let row = client
            .query_opt(
                "SELECT workspace_id, max_bytes, used_bytes, head_commit_id, updated_at
                 FROM fs_workspaces
                 WHERE workspace_id = $1",
                &[&workspace_id],
            )
            .await
            .map_err(|e| BrainFsError::Storage(format!("get_workspace failed: {e}")))?;
        Ok(row.map(|r| WorkspaceStat {
            workspace_id: r.get(0),
            max_bytes: r.get::<_, i64>(1) as u64,
            used_bytes: r.get::<_, i64>(2) as u64,
            head_commit_id: r.get(3),
            updated_at: r.get(4),
        }))
    }

    async fn stage_blob(
        &self,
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

        if bytes.len() <= K1_INLINE_BLOB_THRESHOLD {
            let row = client
                .query_one(
                    "INSERT INTO fs_blobs (sha256, byte_size, content, storage_key, ref_count, pending_until)
                     VALUES ($1, $2, $3, NULL, 0, now() + interval '15 minutes')
                     ON CONFLICT (sha256) DO UPDATE
                     SET pending_until = CASE
                       WHEN fs_blobs.ref_count = 0 THEN now() + interval '15 minutes'
                       ELSE fs_blobs.pending_until
                     END
                     RETURNING ref_count",
                    &[&digest, &size_i64, &bytes],
                )
                .await
                .map_err(|e| BrainFsError::Storage(format!("stage inline blob failed: {e}")))?;
            Ok(BlobInfo {
                sha256: digest,
                byte_size,
                inline_bytes: bytes.len(),
                storage_key: None,
                ref_count: row.get(0),
            })
        } else {
            let Some(store) = object_store else {
                return Err(BrainFsError::Storage(format!(
                    "blob '{digest}' ({byte_size} bytes) exceeds inline threshold {} and no objectStore is configured",
                    K1_INLINE_BLOB_THRESHOLD
                )));
            };
            let storage_key = digest.clone();
            let row = client
                .query_one(
                    "INSERT INTO fs_blobs (sha256, byte_size, content, storage_key, ref_count, pending_until)
                     VALUES ($1, $2, NULL, $3, 0, now() + interval '15 minutes')
                     ON CONFLICT (sha256) DO UPDATE
                     SET pending_until = CASE
                       WHEN fs_blobs.ref_count = 0 THEN now() + interval '15 minutes'
                       ELSE fs_blobs.pending_until
                     END
                     RETURNING ref_count",
                    &[&digest, &size_i64, &storage_key],
                )
                .await
                .map_err(|e| BrainFsError::Storage(format!("reserve storage blob failed: {e}")))?;
            store.put(&storage_key, bytes).await?;
            Ok(BlobInfo {
                sha256: digest,
                byte_size,
                inline_bytes: 0,
                storage_key: Some(storage_key),
                ref_count: row.get(0),
            })
        }
    }

    async fn inspect_blob(&self, sha256: &str) -> Result<Option<BlobInfo>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let row = client
            .query_opt(
                "SELECT sha256, byte_size, COALESCE(octet_length(content), 0), storage_key, ref_count
                 FROM fs_blobs
                 WHERE sha256 = $1",
                &[&sha256],
            )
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

    async fn read_blob_authorized(
        &self,
        workspace_id: &str,
        sha256: &str,
        range: Option<(u64, u64)>,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<Vec<u8>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let row = client
            .query_opt(
                "SELECT b.byte_size, b.content, b.storage_key
                 FROM fs_blobs b
                 WHERE b.sha256 = $2
                   AND (
                     EXISTS (
                       SELECT 1 FROM fs_files f
                       WHERE f.workspace_id = $1 AND f.sha256 = $2
                     )
                     OR EXISTS (
                       SELECT 1 FROM fs_commit_changes cc
                       WHERE cc.workspace_id = $1 AND (cc.sha256 = $2 OR cc.previous_sha256 = $2)
                     )
                   )",
                &[&workspace_id, &sha256],
            )
            .await
            .map_err(|e| BrainFsError::Storage(format!("read_blob_authorized failed: {e}")))?;

        let Some(row) = row else {
            return Err(BrainFsError::NotFound {
                path: format!("blob:{sha256}"),
            });
        };

        let inline: Option<Vec<u8>> = row.get(1);
        let storage_key: Option<String> = row.get(2);

        if let Some(bytes) = inline {
            if range.is_none() && sha256_hex(&bytes) != sha256 {
                return Err(BrainFsError::Storage(format!(
                    "integrity mismatch reading inline blob '{sha256}'"
                )));
            }
            return Ok(slice_range(&bytes, range));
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
        Ok(data)
    }

    async fn get_file(
        &self,
        workspace_id: &str,
        rel_path: &str,
    ) -> Result<Option<FileEntry>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let row = client
            .query_opt(
                "SELECT workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
                 FROM fs_files
                 WHERE workspace_id = $1 AND path = $2",
                &[&workspace_id, &rel_path],
            )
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

    async fn list_files(
        &self,
        workspace_id: &str,
        rel_prefix: Option<&str>,
    ) -> Result<Vec<FileEntry>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let rows = match rel_prefix {
            Some(prefix) if !prefix.is_empty() => {
                let exact = prefix.trim_end_matches('/').to_string();
                let escaped = exact
                    .replace('\\', "\\\\")
                    .replace('%', "\\%")
                    .replace('_', "\\_");
                let sub_like = format!("{escaped}/%");
                client
                    .query(
                        "SELECT workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
                         FROM fs_files
                         WHERE workspace_id = $1 AND (path = $2 OR path LIKE $3 ESCAPE '\\')
                         ORDER BY path ASC",
                        &[&workspace_id, &exact, &sub_like],
                    )
                    .await
            }
            _ => {
                client
                    .query(
                        "SELECT workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, updated_at
                         FROM fs_files
                         WHERE workspace_id = $1
                         ORDER BY path ASC",
                        &[&workspace_id],
                    )
                    .await
            }
        }
        .map_err(|e| BrainFsError::Storage(format!("list_files failed: {e}")))?;

        Ok(rows
            .into_iter()
            .map(|r| FileEntry {
                workspace_id: r.get(0),
                path: r.get(1),
                sha256: r.get(2),
                byte_size: r.get::<_, i64>(3) as u64,
                mode: r.get(4),
                symlink_target: r.get(5),
                commit_id: r.get(6),
                updated_at: r.get(7),
            })
            .collect())
    }

    async fn commit_turn(&self, input: CommitTurnInput) -> Result<CommitTurnOutcome, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let mutations_json = serde_json::to_value(&input.mutations)
            .map_err(|e| BrainFsError::Storage(format!("serialize mutations failed: {e}")))?;
        let max_bytes_i64 = i64::try_from(input.default_max_bytes).unwrap_or(i64::MAX);

        let row = client
            .query_one(
                "SELECT app_commit_fs_turn($1, $2, $3, $4, $5, $6, $7, $8)",
                &[
                    &input.workspace_id,
                    &input.session_id,
                    &input.turn_id,
                    &input.checkpoint_seq,
                    &input.is_checkpoint,
                    &input.message,
                    &max_bytes_i64,
                    &mutations_json,
                ],
            )
            .await
            .map_err(|e| BrainFsError::Storage(format!("app_commit_fs_turn failed: {e}")))?;

        let res: Value = row.get(0);
        parse_commit_rpc_result(res)
    }

    async fn gc_blobs(
        &self,
        workspace_id: &str,
        retain_commits: usize,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<GcResult, BrainFsError> {
        let mut client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let tx = client
            .transaction()
            .await
            .map_err(|e| BrainFsError::Storage(format!("start gc transaction failed: {e}")))?;

        tx.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
            &[&workspace_id],
        )
        .await
        .map_err(|e| BrainFsError::Storage(format!("gc advisory lock failed: {e}")))?;

        let head_opt = tx
            .query_opt(
                "SELECT head_commit_id FROM fs_workspaces WHERE workspace_id = $1",
                &[&workspace_id],
            )
            .await
            .map_err(|e| BrainFsError::Storage(format!("gc read head failed: {e}")))?;

        if let Some(head_row) = head_opt {
            let head: i64 = head_row.get(0);
            let cutoff = head.saturating_sub(retain_commits as i64);
            // Prune historical change rows at or before cutoff that are no longer live in fs_files
            tx.execute(
                "DELETE FROM fs_commit_changes cc
                 WHERE cc.workspace_id = $1
                   AND cc.commit_id <= $2
                   AND NOT EXISTS (
                     SELECT 1 FROM fs_files f
                     WHERE f.workspace_id = cc.workspace_id
                       AND f.path = cc.path
                       AND f.sha256 = cc.sha256
                   )",
                &[&workspace_id, &cutoff],
            )
            .await
            .map_err(|e| BrainFsError::Storage(format!("gc prune history failed: {e}")))?;
        }

        // Reconcile ref_count across unreferenced blobs
        let rows = tx
            .query(
                "SELECT b.sha256, b.storage_key
                 FROM fs_blobs b
                 WHERE (b.pending_until IS NULL OR b.pending_until < now())
                   AND NOT EXISTS (SELECT 1 FROM fs_files f WHERE f.sha256 = b.sha256)
                   AND NOT EXISTS (
                     SELECT 1 FROM fs_commit_changes cc
                     WHERE cc.sha256 = b.sha256 OR cc.previous_sha256 = b.sha256
                   )
                 FOR UPDATE OF b SKIP LOCKED",
                &[],
            )
            .await
            .map_err(|e| BrainFsError::Storage(format!("gc select candidates failed: {e}")))?;

        let mut deleted_blobs = Vec::new();
        for row in rows {
            let sha: String = row.get(0);
            let storage_key: Option<String> = row.get(1);
            if let Some(key) = storage_key
                && let Some(store) = object_store
            {
                store.delete(&key).await?;
            }
            tx.execute("DELETE FROM fs_blobs WHERE sha256 = $1", &[&sha])
                .await
                .map_err(|e| BrainFsError::Storage(format!("gc delete blob row failed: {e}")))?;
            deleted_blobs.push(sha);
        }

        tx.commit()
            .await
            .map_err(|e| BrainFsError::Storage(format!("gc commit failed: {e}")))?;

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

        let mut client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let tx = client
            .transaction()
            .await
            .map_err(|e| BrainFsError::Storage(format!("claim transaction failed: {e}")))?;

        tx.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
            &[&workspace_id],
        )
        .await
        .map_err(|e| BrainFsError::Storage(format!("claim lock failed: {e}")))?;

        tx.execute(
            "INSERT INTO fs_workspaces (workspace_id) VALUES ($1) ON CONFLICT (workspace_id) DO NOTHING",
            &[&workspace_id],
        )
        .await
        .map_err(|e| BrainFsError::Storage(format!("ensure workspace for claim failed: {e}")))?;

        tx.execute(
            "DELETE FROM fs_path_claims WHERE workspace_id = $1 AND expires_at <= now()",
            &[&workspace_id],
        )
        .await
        .map_err(|e| BrainFsError::Storage(format!("purge expired claims failed: {e}")))?;

        let existing = tx
            .query(
                "SELECT claim_id, session_id, pattern, expires_at, created_at
                 FROM fs_path_claims
                 WHERE workspace_id = $1 AND expires_at > now()",
                &[&workspace_id],
            )
            .await
            .map_err(|e| BrainFsError::Storage(format!("query active claims failed: {e}")))?;

        for req_pat in &norm_patterns {
            for row in &existing {
                let holder: String = row.get(1);
                let held_pat: String = row.get(2);
                if holder != session_id && patterns_overlap(req_pat, &held_pat)? {
                    return Err(BrainFsError::PathClaimed {
                        path: req_pat.clone(),
                        session_id: holder,
                        pattern: held_pat,
                    });
                }
            }
        }

        let expires_at = Utc::now() + Duration::seconds(ttl_secs.max(1) as i64);
        let mut created = Vec::with_capacity(norm_patterns.len());
        for req_pat in norm_patterns {
            let row = tx
                .query_one(
                    "INSERT INTO fs_path_claims (workspace_id, session_id, pattern, expires_at)
                     VALUES ($1, $2, $3, $4)
                     RETURNING claim_id, workspace_id, session_id, pattern, expires_at, created_at",
                    &[&workspace_id, &session_id, &req_pat, &expires_at],
                )
                .await
                .map_err(|e| BrainFsError::Storage(format!("insert claim failed: {e}")))?;
            created.push(PathClaim {
                claim_id: row.get(0),
                workspace_id: row.get(1),
                session_id: row.get(2),
                pattern: row.get(3),
                expires_at: row.get(4),
                created_at: row.get(5),
            });
        }

        tx.commit()
            .await
            .map_err(|e| BrainFsError::Storage(format!("commit claims failed: {e}")))?;
        Ok(created)
    }

    async fn release_claim(
        &self,
        workspace_id: &str,
        claim_id: Uuid,
    ) -> Result<bool, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let count = client
            .execute(
                "DELETE FROM fs_path_claims WHERE workspace_id = $1 AND claim_id = $2",
                &[&workspace_id, &claim_id],
            )
            .await
            .map_err(|e| BrainFsError::Storage(format!("release_claim failed: {e}")))?;
        Ok(count > 0)
    }

    async fn list_active_claims(&self, workspace_id: &str) -> Result<Vec<PathClaim>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let rows = client
            .query(
                "SELECT claim_id, workspace_id, session_id, pattern, expires_at, created_at
                 FROM fs_path_claims
                 WHERE workspace_id = $1 AND expires_at > now()
                 ORDER BY created_at ASC",
                &[&workspace_id],
            )
            .await
            .map_err(|e| BrainFsError::Storage(format!("list_active_claims failed: {e}")))?;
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

    async fn list_commits(
        &self,
        workspace_id: &str,
        limit: usize,
    ) -> Result<Vec<CommitSummary>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let lim = limit.max(1) as i64;
        let rows = client
            .query(
                "SELECT commit_id, workspace_id, parent_commit_id, session_id, turn_id,
                        checkpoint_seq, is_checkpoint, superseded_by, message, created_at
                 FROM fs_commits
                 WHERE workspace_id = $1 AND superseded_by IS NULL
                 ORDER BY commit_id DESC
                 LIMIT $2",
                &[&workspace_id, &lim],
            )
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

    async fn file_history(
        &self,
        workspace_id: &str,
        rel_path: &str,
        limit: usize,
    ) -> Result<Vec<FileRevision>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let mut current_path = rel_path.to_string();
        let mut before_commit = i64::MAX;
        let mut out = Vec::new();

        while out.len() < limit.max(1) {
            let rows = client
                .query(
                    "SELECT cc.commit_id, cc.path, cc.previous_path, cc.op, cc.sha256,
                            cc.byte_size, cc.mode, c.message, c.created_at
                     FROM fs_commit_changes cc
                     JOIN fs_commits c ON c.commit_id = cc.commit_id
                     WHERE cc.workspace_id = $1
                       AND cc.path = $2
                       AND cc.commit_id < $3
                       AND c.superseded_by IS NULL
                     ORDER BY cc.commit_id DESC",
                    &[&workspace_id, &current_path, &before_commit],
                )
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

    async fn commit_changes(
        &self,
        workspace_id: &str,
        commit_id: i64,
    ) -> Result<Vec<CommitChange>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let rows = client
            .query(
                "SELECT commit_id, workspace_id, path, previous_path, op, sha256,
                        previous_sha256, mode, symlink_target, byte_size
                 FROM fs_commit_changes
                 WHERE workspace_id = $1 AND commit_id = $2
                 ORDER BY path ASC",
                &[&workspace_id, &commit_id],
            )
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

    async fn commits_since(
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
        let commit_rows = client
            .query(
                "SELECT commit_id, workspace_id, session_id, turn_id, message, created_at
                 FROM fs_commits
                 WHERE workspace_id = $1
                   AND commit_id > $2
                   AND superseded_by IS NULL
                 ORDER BY commit_id ASC
                 LIMIT $3",
                &[&workspace_id, &since_commit_id, &lim],
            )
            .await
            .map_err(|e| BrainFsError::Storage(format!("commits_since failed: {e}")))?;

        let mut events = Vec::with_capacity(commit_rows.len());
        for crow in commit_rows {
            let cid: i64 = crow.get(0);
            let changes = self.commit_changes(workspace_id, cid).await?;
            events.push(CommitEvent {
                commit_id: cid,
                workspace_id: crow.get(1),
                session_id: crow.get(2),
                turn_id: crow.get(3),
                message: crow.get(4),
                created_at: crow.get(5),
                changes,
            });
        }
        Ok(events)
    }

    async fn upsert_gateway_session(
        &self,
        workspace_id: &str,
        session_id: &str,
        max_expires_at: DateTime<Utc>,
    ) -> Result<GatewaySessionRecord, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        client
            .execute(
                "INSERT INTO fs_workspaces (workspace_id) VALUES ($1) ON CONFLICT (workspace_id) DO NOTHING",
                &[&workspace_id],
            )
            .await
            .map_err(|e| BrainFsError::Storage(format!("ensure workspace for session failed: {e}")))?;

        let row = client
            .query_one(
                "INSERT INTO fs_gateway_sessions (workspace_id, session_id, max_expires_at)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (workspace_id, session_id) DO UPDATE
                 SET max_expires_at = EXCLUDED.max_expires_at,
                     revoked_at = NULL
                 RETURNING workspace_id, session_id, max_expires_at, revoked_at, created_at",
                &[&workspace_id, &session_id, &max_expires_at],
            )
            .await
            .map_err(|e| BrainFsError::Storage(format!("upsert_gateway_session failed: {e}")))?;
        Ok(GatewaySessionRecord {
            workspace_id: row.get(0),
            session_id: row.get(1),
            max_expires_at: row.get(2),
            revoked_at: row.get(3),
            created_at: row.get(4),
        })
    }

    async fn get_gateway_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<Option<GatewaySessionRecord>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let row = client
            .query_opt(
                "SELECT workspace_id, session_id, max_expires_at, revoked_at, created_at
                 FROM fs_gateway_sessions
                 WHERE workspace_id = $1 AND session_id = $2",
                &[&workspace_id, &session_id],
            )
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

    async fn revoke_gateway_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<bool, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let updated = client
            .execute(
                "UPDATE fs_gateway_sessions
                 SET revoked_at = COALESCE(revoked_at, now())
                 WHERE workspace_id = $1 AND session_id = $2",
                &[&workspace_id, &session_id],
            )
            .await
            .map_err(|e| BrainFsError::Storage(format!("revoke_gateway_session failed: {e}")))?;
        Ok(updated > 0)
    }

    async fn index_file_chunks(
        &self,
        workspace_id: &str,
        rel_path: &str,
        sha256: &str,
        chunks: &[ChunkInput],
    ) -> Result<(), BrainFsError> {
        let mut client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let tx = client
            .transaction()
            .await
            .map_err(|e| BrainFsError::Storage(format!("index_file_chunks tx failed: {e}")))?;

        tx.execute(
            "DELETE FROM fs_chunks WHERE workspace_id = $1 AND path = $2",
            &[&workspace_id, &rel_path],
        )
        .await
        .map_err(|e| BrainFsError::Storage(format!("clear old chunks failed: {e}")))?;

        for ch in chunks {
            if let Some(raw_emb) = &ch.embedding {
                let norm = normalize_embedding_1536(raw_emb)?;
                let lit = format_pgvector_literal(&norm);
                tx.execute(
                    "INSERT INTO fs_chunks (workspace_id, path, chunk_index, sha256, content, embedding, updated_at)
                     VALUES ($1, $2, $3, $4, $5, $6::text::vector, now())",
                    &[&workspace_id, &rel_path, &ch.chunk_index, &sha256, &ch.content, &lit],
                )
                .await
                .map_err(|e| BrainFsError::Storage(format!("insert vector chunk failed: {e}")))?;
            } else {
                tx.execute(
                    "INSERT INTO fs_chunks (workspace_id, path, chunk_index, sha256, content, embedding, updated_at)
                     VALUES ($1, $2, $3, $4, $5, NULL, now())",
                    &[&workspace_id, &rel_path, &ch.chunk_index, &sha256, &ch.content],
                )
                .await
                .map_err(|e| BrainFsError::Storage(format!("insert text chunk failed: {e}")))?;
            }
        }

        tx.commit()
            .await
            .map_err(|e| BrainFsError::Storage(format!("commit chunks failed: {e}")))?;
        Ok(())
    }

    async fn search_hybrid(
        &self,
        workspace_id: &str,
        query: &str,
        embedding: Option<&[f32]>,
        limit: usize,
    ) -> Result<Vec<SearchHit>, BrainFsError> {
        let client =
            self.pool.get().await.map_err(|e| {
                BrainFsError::Storage(format!("postgres pool checkout failed: {e}"))
            })?;
        let candidate_cap = (limit.max(1) * 4).max(20) as i64;

        let fts_rows = if query.trim().is_empty() {
            Vec::new()
        } else {
            client
                .query(
                    "SELECT path, chunk_index, sha256, content
                     FROM fs_chunks
                     WHERE workspace_id = $1
                       AND tsv @@ websearch_to_tsquery('english', $2)
                     ORDER BY ts_rank_cd(tsv, websearch_to_tsquery('english', $2)) DESC, path ASC, chunk_index ASC
                     LIMIT $3",
                    &[&workspace_id, &query, &candidate_cap],
                )
                .await
                .map_err(|e| BrainFsError::Storage(format!("fts search failed: {e}")))?
        };

        let fts_candidates: Vec<(String, i32, String, String)> = fts_rows
            .into_iter()
            .map(|r| (r.get(0), r.get(1), r.get(2), r.get(3)))
            .collect();

        let vec_candidates: Vec<(String, i32, String, String)> = if let Some(raw_emb) = embedding {
            let norm = normalize_embedding_1536(raw_emb)?;
            let lit = format_pgvector_literal(&norm);
            let vec_rows = client
                .query(
                    "SELECT path, chunk_index, sha256, content
                     FROM fs_chunks
                     WHERE workspace_id = $1 AND embedding IS NOT NULL
                     ORDER BY embedding <=> $2::text::vector ASC, path ASC, chunk_index ASC
                     LIMIT $3",
                    &[&workspace_id, &lit, &candidate_cap],
                )
                .await
                .map_err(|e| BrainFsError::Storage(format!("vector search failed: {e}")))?;
            vec_rows
                .into_iter()
                .map(|r| (r.get(0), r.get(1), r.get(2), r.get(3)))
                .collect()
        } else {
            Vec::new()
        };

        Ok(rrf_fuse(fts_candidates, vec_candidates, limit))
    }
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
    workspaces: BTreeMap<String, WorkspaceStat>,
    files: BTreeMap<(String, String), FileEntry>,
    commits: Vec<CommitSummary>,
    changes: Vec<CommitChange>,
    claims: Vec<PathClaim>,
    sessions: BTreeMap<(String, String), GatewaySessionRecord>,
    chunks: BTreeMap<(String, String, i32), MemoryChunk>,
}

#[derive(Clone)]
struct MemoryBlob {
    byte_size: u64,
    inline: Option<Vec<u8>>,
    storage_key: Option<String>,
    pending_until: Option<DateTime<Utc>>,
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
        bytes: &[u8],
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<BlobInfo, BrainFsError> {
        let digest = sha256_hex(bytes);
        let byte_size = bytes.len() as u64;
        if bytes.len() <= K1_INLINE_BLOB_THRESHOLD {
            let mut st = self.state.lock().await;
            st.blobs
                .entry(digest.clone())
                .or_insert_with(|| MemoryBlob {
                    byte_size,
                    inline: Some(bytes.to_vec()),
                    storage_key: None,
                    pending_until: Some(Utc::now() + Duration::minutes(15)),
                });
            Ok(BlobInfo {
                sha256: digest,
                byte_size,
                inline_bytes: bytes.len(),
                storage_key: None,
                ref_count: 0,
            })
        } else {
            let Some(store) = object_store else {
                return Err(BrainFsError::Storage(format!(
                    "blob '{digest}' exceeds inline threshold and no objectStore configured"
                )));
            };
            {
                let mut st = self.state.lock().await;
                st.blobs
                    .entry(digest.clone())
                    .or_insert_with(|| MemoryBlob {
                        byte_size,
                        inline: None,
                        storage_key: Some(digest.clone()),
                        pending_until: Some(Utc::now() + Duration::minutes(15)),
                    });
            }
            store.put(&digest, bytes).await?;
            Ok(BlobInfo {
                sha256: digest.clone(),
                byte_size,
                inline_bytes: 0,
                storage_key: Some(digest),
                ref_count: 0,
            })
        }
    }

    async fn inspect_blob(&self, sha256: &str) -> Result<Option<BlobInfo>, BrainFsError> {
        let st = self.state.lock().await;
        let Some(b) = st.blobs.get(sha256) else {
            return Ok(None);
        };
        let refs = st.files.values().filter(|f| f.sha256 == sha256).count()
            + st.changes
                .iter()
                .filter(|c| {
                    c.sha256.as_deref() == Some(sha256)
                        || c.previous_sha256.as_deref() == Some(sha256)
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
                updated_at: now,
            })
            .clone();

        if let Some(existing) = st.commits.iter().find(|c| {
            c.workspace_id == input.workspace_id
                && c.session_id == input.session_id
                && c.turn_id == input.turn_id
                && c.checkpoint_seq == input.checkpoint_seq
        }) {
            return Ok(CommitTurnOutcome {
                commit_id: existing.commit_id,
                parent_commit_id: existing.parent_commit_id,
                head_commit_id: ws.head_commit_id,
                used_bytes: ws.used_bytes,
                idempotent: true,
            });
        }

        st.claims.retain(|c| c.expires_at > now);
        for m in &input.mutations {
            let abs = format!("/{}", m.path);
            for claim in &st.claims {
                if claim.workspace_id == input.workspace_id
                    && claim.session_id != input.session_id
                    && pattern_matches_abs_path(&claim.pattern, &abs)?
                {
                    return Err(BrainFsError::PathClaimed {
                        path: m.path.clone(),
                        session_id: claim.session_id.clone(),
                        pattern: claim.pattern.clone(),
                    });
                }
            }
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
            }
        }

        let mut next_files = st.files.clone();
        let commit_id = st.next_commit_id + 1;
        let mut staged_changes = Vec::new();

        for m in &input.mutations {
            match m.op.as_str() {
                "write" => {
                    let sha = m.sha256.clone().unwrap_or_default();
                    let sz = m.byte_size.unwrap_or(0);
                    let mode = m.mode.unwrap_or(MODE_FILE_DEFAULT);
                    let prev = next_files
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
                    staged_changes.push(CommitChange {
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
                    });
                }
                "delete" => {
                    if let Some(removed) =
                        next_files.remove(&(input.workspace_id.clone(), m.path.clone()))
                    {
                        staged_changes.push(CommitChange {
                            commit_id,
                            workspace_id: input.workspace_id.clone(),
                            path: m.path.clone(),
                            previous_path: None,
                            op: "delete".to_string(),
                            sha256: None,
                            previous_sha256: Some(removed.sha256),
                            mode: removed.mode,
                            symlink_target: removed.symlink_target,
                            byte_size: 0,
                        });
                    }
                }
                "rename" => {
                    let from_path = m.from_path.clone().unwrap_or_default();
                    let Some(src) = next_files
                        .get(&(input.workspace_id.clone(), from_path.clone()))
                        .cloned()
                    else {
                        return Err(BrainFsError::NotFound { path: from_path });
                    };
                    if !m.copy_source && from_path != m.path {
                        next_files.remove(&(input.workspace_id.clone(), from_path.clone()));
                    }
                    let sha = m.sha256.clone().unwrap_or_else(|| src.sha256.clone());
                    let sz = m.byte_size.unwrap_or(src.byte_size);
                    let mode = m.mode.unwrap_or(src.mode);
                    let prev_target = next_files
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
                    staged_changes.push(CommitChange {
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
                    });
                }
                _ => {}
            }
        }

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
            if let Some(sha) = &ch.sha256
                && let Some(b) = st.blobs.get_mut(sha)
            {
                b.pending_until = None;
            }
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

    async fn gc_blobs(
        &self,
        workspace_id: &str,
        retain_commits: usize,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> Result<GcResult, BrainFsError> {
        let to_delete: Vec<(String, Option<String>)> = {
            let mut st = self.state.lock().await;
            let head = st
                .workspaces
                .get(workspace_id)
                .map_or(0, |w| w.head_commit_id);
            let cutoff = head.saturating_sub(retain_commits as i64);
            let live_pairs: BTreeSet<(String, String, String)> = st
                .files
                .values()
                .map(|f| (f.workspace_id.clone(), f.path.clone(), f.sha256.clone()))
                .collect();
            st.changes.retain(|cc| {
                if cc.workspace_id != workspace_id || cc.commit_id > cutoff {
                    return true;
                }
                cc.sha256.as_ref().is_some_and(|sha| {
                    live_pairs.contains(&(cc.workspace_id.clone(), cc.path.clone(), sha.clone()))
                })
            });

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
                .collect();

            let mut candidates = Vec::new();
            for (sha, b) in &st.blobs {
                let pending = b.pending_until.is_some_and(|p| p > now);
                if !pending && !referenced.contains(sha) {
                    candidates.push((sha.clone(), b.storage_key.clone()));
                }
            }
            for (sha, _) in &candidates {
                st.blobs.remove(sha);
            }
            candidates
        };

        let mut deleted_blobs = Vec::with_capacity(to_delete.len());
        for (sha, storage_key) in to_delete {
            if let Some(key) = storage_key
                && let Some(store) = object_store
            {
                store.delete(&key).await?;
            }
            deleted_blobs.push(sha);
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
    ) -> Result<bool, BrainFsError> {
        let mut st = self.state.lock().await;
        let before = st.claims.len();
        st.claims
            .retain(|c| !(c.workspace_id == workspace_id && c.claim_id == claim_id));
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
        let superseded: BTreeSet<i64> = st
            .commits
            .iter()
            .filter(|c| c.superseded_by.is_some())
            .map(|c| c.commit_id)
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
                        && !superseded.contains(&cc.commit_id)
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
            .filter(|c| {
                c.workspace_id == workspace_id
                    && c.commit_id > since_commit_id
                    && c.superseded_by.is_none()
            })
            .take(limit.max(1))
            .map(|c| CommitEvent {
                commit_id: c.commit_id,
                workspace_id: c.workspace_id.clone(),
                session_id: c.session_id.clone(),
                turn_id: c.turn_id.clone(),
                message: c.message.clone(),
                created_at: c.created_at,
                changes: st
                    .changes
                    .iter()
                    .filter(|ch| ch.workspace_id == workspace_id && ch.commit_id == c.commit_id)
                    .cloned()
                    .collect(),
            })
            .collect())
    }

    async fn upsert_gateway_session(
        &self,
        workspace_id: &str,
        session_id: &str,
        max_expires_at: DateTime<Utc>,
    ) -> Result<GatewaySessionRecord, BrainFsError> {
        let mut st = self.state.lock().await;
        let rec = GatewaySessionRecord {
            workspace_id: workspace_id.to_string(),
            session_id: session_id.to_string(),
            max_expires_at,
            revoked_at: None,
            created_at: Utc::now(),
        };
        st.sessions.insert(
            (workspace_id.to_string(), session_id.to_string()),
            rec.clone(),
        );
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
    ) -> Result<Vec<SearchHit>, BrainFsError> {
        let st = self.state.lock().await;
        let terms: Vec<String> = query
            .split_whitespace()
            .map(|t| t.to_ascii_lowercase())
            .filter(|t| !t.is_empty())
            .collect();

        let mut fts_scored: Vec<(usize, String, i32, String, String)> = Vec::new();
        for ((ws, path, idx), ch) in &st.chunks {
            if ws != workspace_id {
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
                if ws != workspace_id {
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

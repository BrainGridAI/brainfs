pub mod claims;
pub mod history;
pub mod pins;
pub mod projection;
pub mod search;
pub mod store;
pub mod turn;
pub mod vfs;

use std::sync::Arc;

use serde_json::Value;
use thiserror::Error;
use uuid::Uuid;

use crate::claims::PathClaim;
use crate::history::{FileRevision, HistoryVirtualQuery, parse_history_virtual_path};
use crate::pins::{PinResult, PinnedBlob};
use crate::projection::{ProjectionInvokeOutcome, ProjectionProvider, ProjectionRegistry};
use crate::search::{ChunkInput, SearchHit, chunk_text_default};
use crate::store::{
    BlobInfo, BrainFsStore, CommitTurnOutcome, FileEntry, GcResult, MemoryObjectStore, MemoryStore,
    ObjectStoreBackend, PostgresStore, WorkspaceStat,
};
use crate::turn::{BrainFsTurn, WriteFileOptions};
use crate::vfs::{
    AccessPolicy, PathViolationContext, WriteRules, resolve_symlink_rel, to_abs_path,
};

/// K1: Inline Postgres `fs_blobs.content` threshold (`262,144` bytes = `256 KiB`).
pub const K1_INLINE_BLOB_THRESHOLD: usize = 262_144;

/// K2: Minimum mid-turn checkpoint throttle interval (`3,000` milliseconds).
pub const K2_CHECKPOINT_INTERVAL_MS: u64 = 3_000;

/// K3: Reciprocal Rank Fusion constant (`k = 60`).
pub const K3_RRF_CONSTANT: usize = 60;

/// K4: Extended attribute value ceiling (`65,536` bytes = `64 KiB`).
pub const K4_XATTR_MAX_BYTES: usize = 65_536;

/// Default workspace storage quota (`1 GiB`) when `max_bytes` is omitted.
pub const DEFAULT_WORKSPACE_MAX_BYTES: u64 = 1_073_741_824;

#[derive(Debug, Error)]
pub enum BrainFsError {
    #[error("quota_exceeded: workspace max_bytes ({max_bytes}) exceeded")]
    QuotaExceeded { max_bytes: u64 },

    #[error("cas_conflict on '{path}': expected {expected:?}, actual {actual:?}")]
    CasConflict {
        path: String,
        expected: Option<String>,
        actual: Option<String>,
    },

    #[error("outside_read_roots: '{path}' is outside allowed read_roots")]
    OutsideReadRoots { path: String },

    #[error("outside_write_rule: '{path}' is refused by workspace write_rules")]
    OutsideWriteRule { path: String },

    #[error("path_claimed: '{path}' overlaps active claim '{pattern}' held by '{session_id}'")]
    PathClaimed {
        path: String,
        session_id: String,
        pattern: String,
    },

    #[error("not_found: '{path}'")]
    NotFound { path: String },

    #[error("workspace_mismatch: expected '{expected}', got '{actual}'")]
    WorkspaceMismatch { expected: String, actual: String },

    #[error("projection_read_only: '{path}' is read-only")]
    ProjectionReadOnly { path: String },

    #[error("invalid_argument: {0}")]
    InvalidArgument(String),

    #[error("storage_error: {0}")]
    Storage(String),

    #[error("blob_not_found: {}", pins::summarize_digests(.sha256s))]
    BlobNotFound { sha256s: Vec<String> },
}

impl BrainFsError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::QuotaExceeded { .. } => "quota_exceeded",
            Self::CasConflict { .. } => "cas_conflict",
            Self::OutsideReadRoots { .. } => "outside_read_roots",
            Self::OutsideWriteRule { .. } => "outside_write_rule",
            Self::PathClaimed { .. } => "path_claimed",
            Self::NotFound { .. } => "not_found",
            Self::WorkspaceMismatch { .. } => "workspace_mismatch",
            Self::ProjectionReadOnly { .. } => "projection_read_only",
            Self::InvalidArgument(_) => "invalid_argument",
            Self::Storage(_) => "storage_error",
            Self::BlobNotFound { .. } => "blob_not_found",
        }
    }
}

#[derive(Clone)]
pub struct BrainFsBuilder {
    workspace_id: String,
    store: Option<Arc<dyn BrainFsStore>>,
    object_store: Option<Arc<dyn ObjectStoreBackend>>,
    max_bytes: u64,
    read_roots: Option<Vec<String>>,
    write_rules: Option<WriteRules>,
    projections: Vec<Arc<dyn ProjectionProvider>>,
}

impl BrainFsBuilder {
    pub fn new(workspace_id: impl Into<String>) -> Self {
        Self {
            workspace_id: workspace_id.into(),
            store: None,
            object_store: None,
            max_bytes: DEFAULT_WORKSPACE_MAX_BYTES,
            read_roots: None,
            write_rules: None,
            projections: Vec::new(),
        }
    }

    pub fn store(mut self, store: Arc<dyn BrainFsStore>) -> Self {
        self.store = Some(store);
        self
    }

    pub fn postgres_url(mut self, database_url: &str) -> Result<Self, BrainFsError> {
        let pg = PostgresStore::connect(database_url)?;
        self.store = Some(Arc::new(pg));
        Ok(self)
    }

    pub fn object_store(mut self, object_store: Arc<dyn ObjectStoreBackend>) -> Self {
        self.object_store = Some(object_store);
        self
    }

    pub fn max_bytes(mut self, max_bytes: u64) -> Self {
        self.max_bytes = max_bytes;
        self
    }

    pub fn read_roots(mut self, roots: Vec<String>) -> Self {
        self.read_roots = Some(roots);
        self
    }

    pub fn write_rules(mut self, rules: WriteRules) -> Self {
        self.write_rules = Some(rules);
        self
    }

    pub fn projection(mut self, provider: Arc<dyn ProjectionProvider>) -> Self {
        self.projections.push(provider);
        self
    }

    pub async fn build(self) -> Result<BrainFsHandle, BrainFsError> {
        let ws = self.workspace_id.trim().to_string();
        if ws.is_empty() {
            return Err(BrainFsError::InvalidArgument(
                "workspaceId cannot be empty".to_string(),
            ));
        }
        let policy = AccessPolicy::new(self.read_roots, self.write_rules)?;
        let mut registry = ProjectionRegistry::new();
        for p in self.projections {
            registry.register(p)?;
        }

        let has_custom_store = self.store.is_some();
        let store: Arc<dyn BrainFsStore> = match self.store {
            Some(s) => s,
            None => Arc::new(MemoryStore::new()),
        };
        let object_store: Option<Arc<dyn ObjectStoreBackend>> = match self.object_store {
            Some(os) => Some(os),
            None if !has_custom_store => Some(Arc::new(MemoryObjectStore::new())),
            None => None,
        };

        store.ensure_workspace(&ws, self.max_bytes).await?;

        Ok(BrainFsHandle {
            inner: Arc::new(HandleInner {
                workspace_id: ws,
                max_bytes: self.max_bytes,
                store,
                object_store,
                policy,
                projections: registry,
            }),
        })
    }
}

struct HandleInner {
    workspace_id: String,
    max_bytes: u64,
    store: Arc<dyn BrainFsStore>,
    object_store: Option<Arc<dyn ObjectStoreBackend>>,
    policy: AccessPolicy,
    projections: ProjectionRegistry,
}

#[derive(Clone)]
pub struct BrainFsHandle {
    inner: Arc<HandleInner>,
}

impl BrainFsHandle {
    pub fn builder(workspace_id: impl Into<String>) -> BrainFsBuilder {
        BrainFsBuilder::new(workspace_id)
    }

    pub fn workspace_id(&self) -> &str {
        &self.inner.workspace_id
    }

    pub fn max_bytes(&self) -> u64 {
        self.inner.max_bytes
    }

    pub fn store(&self) -> &dyn BrainFsStore {
        self.inner.store.as_ref()
    }

    pub fn store_arc(&self) -> Arc<dyn BrainFsStore> {
        Arc::clone(&self.inner.store)
    }

    pub fn object_store(&self) -> Option<&dyn ObjectStoreBackend> {
        self.inner.object_store.as_deref()
    }

    pub fn object_store_arc(&self) -> Option<Arc<dyn ObjectStoreBackend>> {
        self.inner.object_store.clone()
    }

    pub fn policy(&self) -> &AccessPolicy {
        &self.inner.policy
    }

    pub fn projections(&self) -> &ProjectionRegistry {
        &self.inner.projections
    }

    pub fn scoped_clone(
        &self,
        read_roots: Option<Vec<String>>,
        write_rules: Option<WriteRules>,
    ) -> Result<Self, BrainFsError> {
        let policy = AccessPolicy::new(read_roots, write_rules)?;
        Ok(Self {
            inner: Arc::new(HandleInner {
                workspace_id: self.inner.workspace_id.clone(),
                max_bytes: self.inner.max_bytes,
                store: Arc::clone(&self.inner.store),
                object_store: self.inner.object_store.clone(),
                policy,
                projections: self.inner.projections.clone(),
            }),
        })
    }

    pub fn begin_turn(
        &self,
        session_id: impl Into<String>,
        turn_id: impl Into<String>,
    ) -> BrainFsTurn {
        BrainFsTurn::new(self.clone(), session_id.into(), turn_id.into())
    }

    pub async fn workspace_stat(&self) -> Result<WorkspaceStat, BrainFsError> {
        self.store()
            .get_workspace(self.workspace_id())
            .await?
            .ok_or_else(|| BrainFsError::NotFound {
                path: format!("workspace:{}", self.workspace_id()),
            })
    }

    pub async fn stat_file(&self, raw_path: &str) -> Result<Option<FileEntry>, BrainFsError> {
        let rel = self.policy().check_read(raw_path)?;
        self.store().get_file(self.workspace_id(), &rel).await
    }

    pub async fn inspect_blob(&self, sha256: &str) -> Result<Option<BlobInfo>, BrainFsError> {
        if self.policy().is_read_restricted() {
            let readable_files = self.list_files(None).await?;
            if !readable_files.iter().any(|f| f.sha256 == sha256) {
                return Ok(None);
            }
        }
        self.store().inspect_blob(self.workspace_id(), sha256).await
    }

    fn filter_revisions_for_policy(&self, revs: Vec<FileRevision>) -> Vec<FileRevision> {
        if !self.policy().is_read_restricted() {
            return revs;
        }
        let mut out = Vec::with_capacity(revs.len());
        for mut rev in revs {
            if !self.policy().is_readable_abs(&to_abs_path(&rev.path)) {
                break;
            }
            if let Some(prev) = &rev.previous_path
                && !self.policy().is_readable_abs(&to_abs_path(prev))
            {
                rev.previous_path = None;
                out.push(rev);
                break;
            }
            out.push(rev);
        }
        out
    }

    pub async fn read_file(&self, raw_path: &str) -> Result<Vec<u8>, BrainFsError> {
        let raw_norm = vfs::normalize_rel_path(raw_path, PathViolationContext::Read)?;
        if let Some(hq) = parse_history_virtual_path(&raw_norm) {
            return match hq {
                HistoryVirtualQuery::ListRevisions { rel_path } => {
                    let checked = self.policy().check_read(&rel_path)?;
                    let revs = self
                        .store()
                        .file_history(self.workspace_id(), &checked, 100)
                        .await?;
                    let filtered = self.filter_revisions_for_policy(revs);
                    let json = serde_json::to_vec_pretty(&filtered)
                        .map_err(|e| BrainFsError::Storage(e.to_string()))?;
                    Ok(json)
                }
                HistoryVirtualQuery::ReadRevision {
                    rel_path,
                    commit_id,
                } => self.read_file_at_commit(&rel_path, commit_id).await,
            };
        }

        let rel = self.policy().check_read(raw_path)?;
        let abs = to_abs_path(&rel);
        if let Some((provider, sub)) = self.projections().resolve(&abs) {
            return provider
                .read(&sub)
                .await?
                .ok_or(BrainFsError::NotFound { path: abs });
        }
        self.read_rel_follow_symlinks(&rel, 0).await
    }

    /// Batch-read multiple files in a single SQL round trip (`UNNEST` join against `fs_files` +
    /// `fs_blobs`), transparently falling back to `read_file` for `.history/`, projections, or
    /// symlinks so behavior matches sequential `read_file` calls byte-for-byte.
    pub async fn read_files(&self, raw_paths: &[String]) -> Result<Vec<Vec<u8>>, BrainFsError> {
        if raw_paths.is_empty() {
            return Ok(Vec::new());
        }
        let mut results: Vec<Option<Vec<u8>>> = vec![None; raw_paths.len()];
        let mut batch_indices: Vec<usize> = Vec::with_capacity(raw_paths.len());
        let mut batch_rels: Vec<String> = Vec::with_capacity(raw_paths.len());

        for (idx, raw) in raw_paths.iter().enumerate() {
            let raw_norm = vfs::normalize_rel_path(raw, PathViolationContext::Read)?;
            if parse_history_virtual_path(&raw_norm).is_some() {
                results[idx] = Some(self.read_file(raw).await?);
                continue;
            }
            let rel = self.policy().check_read(raw)?;
            let abs = to_abs_path(&rel);
            if self.projections().resolve(&abs).is_some() {
                results[idx] = Some(self.read_file(raw).await?);
                continue;
            }
            batch_indices.push(idx);
            batch_rels.push(rel);
        }

        if !batch_rels.is_empty() {
            let mut unique_rels = batch_rels.clone();
            unique_rels.sort();
            unique_rels.dedup();
            let fetched: std::collections::HashMap<String, (FileEntry, Option<Vec<u8>>)> = self
                .store()
                .read_files_batch(self.workspace_id(), &unique_rels, self.object_store())
                .await?
                .into_iter()
                .collect();
            for (idx, rel) in batch_indices.into_iter().zip(batch_rels) {
                let Some((entry, bytes_opt)) = fetched.get(&rel) else {
                    return Err(BrainFsError::NotFound { path: rel });
                };
                if entry.symlink_target.is_some() {
                    results[idx] = Some(self.read_rel_follow_symlinks(&rel, 0).await?);
                } else {
                    let bytes = bytes_opt
                        .clone()
                        .ok_or(BrainFsError::NotFound { path: rel })?;
                    results[idx] = Some(bytes);
                }
            }
        }

        Ok(results
            .into_iter()
            .map(|opt| opt.unwrap_or_default())
            .collect())
    }

    async fn read_rel_follow_symlinks(
        &self,
        rel_path: &str,
        depth: usize,
    ) -> Result<Vec<u8>, BrainFsError> {
        if depth > 16 {
            return Err(BrainFsError::InvalidArgument(format!(
                "symlink recursion depth exceeded at '{rel_path}'"
            )));
        }
        let abs = to_abs_path(rel_path);
        if !self.policy().is_readable_abs(&abs) {
            return Err(BrainFsError::OutsideReadRoots { path: abs });
        }
        let Some((entry, bytes_opt)) = self
            .store()
            .read_file_fast(self.workspace_id(), rel_path, self.object_store())
            .await?
        else {
            return Err(BrainFsError::NotFound {
                path: rel_path.to_string(),
            });
        };
        if let Some(target) = &entry.symlink_target {
            let resolved = resolve_symlink_rel(rel_path, target, PathViolationContext::Read)?;
            return Box::pin(self.read_rel_follow_symlinks(&resolved, depth + 1)).await;
        }
        bytes_opt.ok_or_else(|| BrainFsError::NotFound {
            path: rel_path.to_string(),
        })
    }

    pub async fn write_projection_or_turn(
        &self,
        session_id: &str,
        turn_id: &str,
        raw_path: &str,
        bytes: Vec<u8>,
        opts: WriteFileOptions,
        message: &str,
    ) -> Result<Option<CommitTurnOutcome>, BrainFsError> {
        let rel = self.policy().check_write(raw_path)?;
        let abs = to_abs_path(&rel);
        if let Some((provider, sub)) = self.projections().resolve(&abs) {
            provider.write(&sub, &bytes).await?;
            return Ok(None);
        }
        let turn = self.begin_turn(session_id, turn_id);
        turn.write_file(raw_path, bytes, opts).await?;
        let out = turn.commit(message).await?;
        Ok(Some(out))
    }

    pub async fn list_files(
        &self,
        raw_prefix: Option<&str>,
    ) -> Result<Vec<FileEntry>, BrainFsError> {
        let prefix = match raw_prefix {
            Some(p) => self.policy().check_read_dir(p)?,
            None => String::new(),
        };
        let files = self
            .store()
            .list_files(
                self.workspace_id(),
                if prefix.is_empty() {
                    None
                } else {
                    Some(&prefix)
                },
            )
            .await?;
        Ok(files
            .into_iter()
            .filter(|f| self.policy().is_readable_abs(&to_abs_path(&f.path)))
            .collect())
    }

    pub async fn claim_paths(
        &self,
        session_id: &str,
        patterns: &[String],
        ttl_secs: u64,
    ) -> Result<Vec<PathClaim>, BrainFsError> {
        self.store()
            .acquire_claims(self.workspace_id(), session_id, patterns, ttl_secs)
            .await
    }

    pub async fn release_claim(&self, claim_id: Uuid) -> Result<bool, BrainFsError> {
        self.release_claim_for_session(claim_id, None).await
    }

    pub async fn release_claim_for_session(
        &self,
        claim_id: Uuid,
        session_id: Option<&str>,
    ) -> Result<bool, BrainFsError> {
        self.store()
            .release_claim(self.workspace_id(), claim_id, session_id)
            .await
    }

    pub async fn gc_blobs(&self, retain_commits: usize) -> Result<GcResult, BrainFsError> {
        self.store()
            .gc_blobs(self.workspace_id(), retain_commits, self.object_store())
            .await
    }

    /// The pin calls act on host-wide scopes, so only a handle that sees the whole workspace
    /// may make them: `read_roots` unset or exactly `["/"]`, and `write_rules` with an empty
    /// `deny` and an `allow` that is empty or exactly `["/**"]`.
    fn require_unrestricted_for_pins(&self) -> Result<(), BrainFsError> {
        let policy = self.policy();
        let reads_all = !policy.is_read_restricted() || policy.read_roots() == ["/"];
        let rules = policy.write_rules();
        let writes_all =
            rules.deny.is_empty() && (rules.allow.is_empty() || rules.allow == ["/**"]);
        if reads_all && writes_all {
            Ok(())
        } else {
            Err(BrainFsError::InvalidArgument(
                "pin calls need a handle with no readRoots or writeRules restriction".to_string(),
            ))
        }
    }

    /// Pins `sha256s` under `scope_id`. Each digest must be readable by this workspace or
    /// already pinned by the scope.
    pub async fn pin_blobs(
        &self,
        scope_id: &str,
        sha256s: &[String],
    ) -> Result<PinResult, BrainFsError> {
        self.require_unrestricted_for_pins()?;
        self.store()
            .pin_blobs(self.workspace_id(), scope_id, sha256s)
            .await
    }

    pub async fn unpin_blobs(
        &self,
        scope_id: &str,
        sha256s: &[String],
    ) -> Result<u64, BrainFsError> {
        self.require_unrestricted_for_pins()?;
        self.store().unpin_blobs(scope_id, sha256s).await
    }

    pub async fn unpin_scope(&self, scope_id: &str) -> Result<u64, BrainFsError> {
        self.require_unrestricted_for_pins()?;
        self.store().unpin_scope(scope_id).await
    }

    pub async fn list_pinned_blobs(
        &self,
        scope_id: &str,
        after: Option<&str>,
        limit: Option<u32>,
    ) -> Result<Vec<PinnedBlob>, BrainFsError> {
        self.require_unrestricted_for_pins()?;
        self.store().list_pinned_blobs(scope_id, after, limit).await
    }

    /// Stages digests that `scope_id` pins into this workspace, so a commit can name them.
    pub async fn stage_pinned_blobs(
        &self,
        scope_id: &str,
        sha256s: &[String],
    ) -> Result<u64, BrainFsError> {
        self.require_unrestricted_for_pins()?;
        self.store()
            .stage_pinned_blobs(self.workspace_id(), scope_id, sha256s)
            .await
    }

    /// Reads the whole blob `sha256` through the scope that pins it.
    pub async fn read_pinned_blob(
        &self,
        scope_id: &str,
        sha256: &str,
    ) -> Result<Vec<u8>, BrainFsError> {
        self.require_unrestricted_for_pins()?;
        self.store()
            .read_pinned_blob(scope_id, sha256, self.object_store())
            .await
    }

    pub async fn file_history(
        &self,
        raw_path: &str,
        limit: usize,
    ) -> Result<Vec<FileRevision>, BrainFsError> {
        let rel = self.policy().check_read(raw_path)?;
        let revs = self
            .store()
            .file_history(self.workspace_id(), &rel, limit)
            .await?;
        Ok(self.filter_revisions_for_policy(revs))
    }

    pub async fn read_file_at_commit(
        &self,
        raw_path: &str,
        commit_id: i64,
    ) -> Result<Vec<u8>, BrainFsError> {
        let rel = self.policy().check_read(raw_path)?;
        let revs = self
            .store()
            .file_history(self.workspace_id(), &rel, 1_000)
            .await?;
        let rev = self
            .filter_revisions_for_policy(revs)
            .into_iter()
            .find(|r| r.commit_id <= commit_id)
            .ok_or_else(|| BrainFsError::NotFound {
                path: format!("{rel}@{commit_id}"),
            })?;
        let Some(sha) = rev.sha256 else {
            return Err(BrainFsError::NotFound {
                path: format!("{rel}@{commit_id}"),
            });
        };
        self.store()
            .read_blob_authorized(self.workspace_id(), &sha, None, self.object_store())
            .await
    }

    pub async fn restore_file(
        &self,
        session_id: &str,
        turn_id: &str,
        raw_path: &str,
        commit_id: i64,
    ) -> Result<CommitTurnOutcome, BrainFsError> {
        let bytes = self.read_file_at_commit(raw_path, commit_id).await?;
        let turn = self.begin_turn(session_id, turn_id);
        turn.write_file(raw_path, bytes, WriteFileOptions::default())
            .await?;
        turn.commit(format!("restore {raw_path} from commit {commit_id}"))
            .await
    }

    pub async fn index_file(
        &self,
        raw_path: &str,
        embedding: Option<Vec<f32>>,
    ) -> Result<(), BrainFsError> {
        let rel = self.policy().check_read(raw_path)?;
        let Some((entry, bytes_opt)) = self
            .store()
            .read_file_fast(self.workspace_id(), &rel, self.object_store())
            .await?
        else {
            return Err(BrainFsError::NotFound { path: rel });
        };
        let bytes = match bytes_opt {
            Some(b) => b,
            None => self.read_rel_follow_symlinks(&rel, 0).await?,
        };
        let text = String::from_utf8_lossy(&bytes);
        let pieces = chunk_text_default(&text, 2_048);
        let chunks: Vec<ChunkInput> = pieces
            .into_iter()
            .enumerate()
            .map(|(i, content)| ChunkInput {
                chunk_index: i as i32,
                content,
                embedding: if i == 0 { embedding.clone() } else { None },
            })
            .collect();
        self.store()
            .index_file_chunks(self.workspace_id(), &rel, &entry.sha256, &chunks)
            .await
    }

    pub async fn search(
        &self,
        query: &str,
        embedding: Option<&[f32]>,
        limit: usize,
    ) -> Result<Vec<SearchHit>, BrainFsError> {
        let hits = self
            .store()
            .search_hybrid(self.workspace_id(), query, embedding, limit)
            .await?;
        Ok(hits
            .into_iter()
            .filter(|h| self.policy().is_readable_abs(&to_abs_path(&h.path)))
            .collect())
    }

    pub async fn invoke_projection(
        &self,
        raw_path: &str,
        args: Value,
    ) -> Result<ProjectionInvokeOutcome, BrainFsError> {
        let rel = self.policy().check_read(raw_path)?;
        let _ = self.policy().check_write(raw_path)?;
        let abs = to_abs_path(&rel);
        let Some((provider, sub)) = self.projections().resolve(&abs) else {
            return Err(BrainFsError::NotFound { path: abs });
        };
        provider.invoke(&sub, args).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projection::InMemoryMapProjection;
    use std::collections::BTreeMap;

    #[tokio::test]
    async fn memory_projection_reads_and_writes_without_db_rows() {
        let mut seed = BTreeMap::new();
        seed.insert("task-1.md".to_string(), b"initial".to_vec());
        let proj = Arc::new(InMemoryMapProjection::new("/.domain/tasks", true, seed));
        let fs = BrainFsHandle::builder("kernos")
            .projection(proj)
            .build()
            .await
            .expect("build handle");

        let first = fs
            .read_file("/.domain/tasks/task-1.md")
            .await
            .expect("read");
        assert_eq!(first, b"initial");

        let outcome = fs
            .write_projection_or_turn(
                "s1",
                "t1",
                "/.domain/tasks/task-1.md",
                b"updated".to_vec(),
                WriteFileOptions::default(),
                "update task",
            )
            .await
            .expect("write projection");
        assert!(outcome.is_none());

        let second = fs
            .read_file("/.domain/tasks/task-1.md")
            .await
            .expect("read2");
        assert_eq!(second, b"updated");

        let db_files = fs.list_files(None).await.expect("list");
        assert!(db_files.is_empty());
    }
}

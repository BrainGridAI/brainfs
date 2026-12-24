pub mod claims;
pub mod fsck;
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
use crate::search::{ChunkInput, SearchHit, SearchScope, chunk_text_default};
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
        self.read_rel_follow_symlinks(&rel, 0).await.map(|(_, b)| b)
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
                    results[idx] = Some(self.read_rel_follow_symlinks(&rel, 0).await?.1);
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
    ) -> Result<(FileEntry, Vec<u8>), BrainFsError> {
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
        let bytes = bytes_opt.ok_or_else(|| BrainFsError::NotFound {
            path: rel_path.to_string(),
        })?;
        Ok((entry, bytes))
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
        let (target_entry, bytes) = self.read_rel_follow_symlinks(&rel, 0).await?;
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
            .index_file_chunks(
                self.workspace_id(),
                &target_entry.path,
                &target_entry.sha256,
                &chunks,
            )
            .await
    }

    pub async fn search(
        &self,
        query: &str,
        embedding: Option<&[f32]>,
        limit: usize,
    ) -> Result<Vec<SearchHit>, BrainFsError> {
        let raw_roots = self
            .policy()
            .is_read_restricted()
            .then(|| self.policy().read_roots());
        let scope = SearchScope::from_read_roots(raw_roots);
        if matches!(&scope, SearchScope::Prefixes(roots) if roots.is_empty()) {
            return Ok(Vec::new());
        }
        let hits = self
            .store()
            .search_hybrid(self.workspace_id(), query, embedding, limit, &scope)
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

    fn write_kit_test_report(file_name: &str, test_name: &str) {
        if let Ok(dir) = std::env::var("KIT_TEST_REPORT_DIR") {
            let trimmed = dir.trim();
            if !trimmed.is_empty() {
                std::fs::create_dir_all(trimmed).expect("create KIT_TEST_REPORT_DIR");
                let payload = serde_json::json!({
                    "tests": [
                        {
                            "name": test_name,
                            "passed": true,
                        }
                    ]
                });
                let path = std::path::Path::new(trimmed).join(file_name);
                std::fs::write(&path, payload.to_string()).expect("write KIT_TEST_REPORT_DIR file");
            }
        }
    }

    #[tokio::test]
    async fn bfs_8_ac2_memory_store_fills_limit_from_readable_files() {
        let ws = format!("kernos-{}", Uuid::new_v4());
        let store = Arc::new(MemoryStore::new());
        let writer = BrainFsHandle::builder(&ws)
            .store(store.clone())
            .build()
            .await
            .expect("build writer");

        let turn = writer.begin_turn("s1", "seed-ac2");
        for i in 1..=50 {
            let path = format!("/projects/b/inv-{i:02}.md");
            turn.write_file(
                &path,
                format!("invoice record b-{i:02}\n").into_bytes(),
                WriteFileOptions::default(),
            )
            .await
            .expect("write b");
        }
        for i in 1..=3 {
            let path = format!("/projects/z/q{i}.md");
            turn.write_file(
                &path,
                format!("invoice record z-{i:02}\n").into_bytes(),
                WriteFileOptions::default(),
            )
            .await
            .expect("write z");
        }
        turn.commit("seed ac2").await.expect("commit ac2");

        for i in 1..=50 {
            writer
                .index_file(&format!("/projects/b/inv-{i:02}.md"), None)
                .await
                .expect("index b");
        }
        for i in 1..=3 {
            writer
                .index_file(&format!("/projects/z/q{i}.md"), None)
                .await
                .expect("index z");
        }

        let scoped = BrainFsHandle::builder(&ws)
            .store(store)
            .read_roots(vec!["/projects/z".to_string()])
            .build()
            .await
            .expect("build scoped");

        let hits = scoped.search("invoice", None, 10).await.expect("search");
        assert_eq!(hits.len(), 3);
        assert!(hits.iter().all(|h| h.path.starts_with("projects/z/")));
        assert_eq!(hits[0].fts_rank, Some(1));
        assert_eq!(hits[1].fts_rank, Some(2));
        assert_eq!(hits[2].fts_rank, Some(3));

        write_kit_test_report(
            "bfs-8-ac2.json",
            "BFS-8 AC2: The memory store fills the limit from readable files",
        );
    }

    struct ScopeIgnoringStore {
        inner: Arc<MemoryStore>,
        search_calls: std::sync::atomic::AtomicUsize,
    }

    macro_rules! impl_scope_ignoring_store {
        ($(async fn $name:ident(&self $(, $arg:ident : $ty:ty)* $(,)?) -> $ret:ty;)+) => {
            #[async_trait::async_trait]
            impl BrainFsStore for ScopeIgnoringStore {
                $(
                    async fn $name(&self $(, $arg : $ty)*) -> $ret {
                        self.inner.$name($($arg),*).await
                    }
                )+

                async fn search_hybrid(
                    &self,
                    workspace_id: &str,
                    query: &str,
                    embedding: Option<&[f32]>,
                    limit: usize,
                    _ignored_scope: &SearchScope,
                ) -> Result<Vec<SearchHit>, BrainFsError> {
                    self.search_calls
                        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    self.inner
                        .search_hybrid(workspace_id, query, embedding, limit, &SearchScope::All)
                        .await
                }
            }
        };
    }

    impl_scope_ignoring_store! {
        async fn migrate(&self, with_search: bool) -> Result<(), BrainFsError>;
        async fn ensure_workspace(&self, workspace_id: &str, max_bytes: u64) -> Result<WorkspaceStat, BrainFsError>;
        async fn get_workspace(&self, workspace_id: &str) -> Result<Option<WorkspaceStat>, BrainFsError>;
        async fn stage_blob(&self, workspace_id: &str, bytes: &[u8], object_store: Option<&dyn ObjectStoreBackend>) -> Result<BlobInfo, BrainFsError>;
        async fn inspect_blob(&self, workspace_id: &str, sha256: &str) -> Result<Option<BlobInfo>, BrainFsError>;
        async fn max_checkpoint_seq(&self, workspace_id: &str, session_id: &str, turn_id: &str) -> Result<i32, BrainFsError>;
        async fn read_blob_authorized(&self, workspace_id: &str, sha256: &str, range: Option<(u64, u64)>, object_store: Option<&dyn ObjectStoreBackend>) -> Result<Vec<u8>, BrainFsError>;
        async fn get_file(&self, workspace_id: &str, rel_path: &str) -> Result<Option<FileEntry>, BrainFsError>;
        async fn list_files(&self, workspace_id: &str, rel_prefix: Option<&str>) -> Result<Vec<FileEntry>, BrainFsError>;
        async fn commit_turn(&self, input: crate::store::CommitTurnInput) -> Result<CommitTurnOutcome, BrainFsError>;
        async fn pin_blobs(&self, workspace_id: &str, scope_id: &str, sha256s: &[String]) -> Result<crate::pins::PinResult, BrainFsError>;
        async fn unpin_blobs(&self, scope_id: &str, sha256s: &[String]) -> Result<u64, BrainFsError>;
        async fn unpin_scope(&self, scope_id: &str) -> Result<u64, BrainFsError>;
        async fn list_pinned_blobs(&self, scope_id: &str, after: Option<&str>, limit: Option<u32>) -> Result<Vec<crate::pins::PinnedBlob>, BrainFsError>;
        async fn stage_pinned_blobs(&self, workspace_id: &str, scope_id: &str, sha256s: &[String]) -> Result<u64, BrainFsError>;
        async fn read_pinned_blob(&self, scope_id: &str, sha256: &str, object_store: Option<&dyn ObjectStoreBackend>) -> Result<Vec<u8>, BrainFsError>;
        async fn gc_blobs(&self, workspace_id: &str, retain_commits: usize, object_store: Option<&dyn ObjectStoreBackend>) -> Result<GcResult, BrainFsError>;
        async fn acquire_claims(&self, workspace_id: &str, session_id: &str, patterns: &[String], ttl_secs: u64) -> Result<Vec<PathClaim>, BrainFsError>;
        async fn release_claim(&self, workspace_id: &str, claim_id: Uuid, session_id: Option<&str>) -> Result<bool, BrainFsError>;
        async fn list_active_claims(&self, workspace_id: &str) -> Result<Vec<PathClaim>, BrainFsError>;
        async fn list_commits(&self, workspace_id: &str, limit: usize) -> Result<Vec<crate::history::CommitSummary>, BrainFsError>;
        async fn file_history(&self, workspace_id: &str, rel_path: &str, limit: usize) -> Result<Vec<FileRevision>, BrainFsError>;
        async fn commit_changes(&self, workspace_id: &str, commit_id: i64) -> Result<Vec<crate::history::CommitChange>, BrainFsError>;
        async fn commits_since(&self, workspace_id: &str, since_commit_id: i64, limit: usize) -> Result<Vec<crate::history::CommitEvent>, BrainFsError>;
        async fn upsert_gateway_session(&self, workspace_id: &str, session_id: &str, max_expires_at: chrono::DateTime<chrono::Utc>) -> Result<crate::store::GatewaySessionRecord, BrainFsError>;
        async fn get_gateway_session(&self, workspace_id: &str, session_id: &str) -> Result<Option<crate::store::GatewaySessionRecord>, BrainFsError>;
        async fn revoke_gateway_session(&self, workspace_id: &str, session_id: &str) -> Result<bool, BrainFsError>;
        async fn index_file_chunks(&self, workspace_id: &str, rel_path: &str, sha256: &str, chunks: &[ChunkInput]) -> Result<(), BrainFsError>;
    }

    #[tokio::test]
    async fn bfs_9_ac14_6_custom_store_rejects_with_rls() {
        // ScopeIgnoringStore overrides `migrate(&self, with_search)` only, so it inherits the
        // trait default for `migrate_with_options`.
        let store = ScopeIgnoringStore {
            inner: Arc::new(MemoryStore::new()),
            search_calls: std::sync::atomic::AtomicUsize::new(0),
        };
        let err = store
            .migrate_with_options(crate::store::MigrateOptions {
                with_search: false,
                with_rls: true,
            })
            .await
            .expect_err("withRls must be rejected by a store without RLS support");
        match err {
            BrainFsError::InvalidArgument(msg) => assert!(msg.contains("withRls"), "{msg}"),
            other => panic!("expected InvalidArgument naming withRls, got {other:?}"),
        }
        store
            .migrate_with_options(crate::store::MigrateOptions {
                with_search: true,
                with_rls: false,
            })
            .await
            .expect("withRls false delegates to migrate");
        write_kit_test_report(
            "bfs-9-ac14-6.json",
            "BFS-9 AC14.6: A custom store that overrides only migrate rejects withRls",
        );
    }

    #[tokio::test]
    async fn bfs_8_ac7_store_ignoring_scope_still_leaks_nothing() {
        let ws = format!("kernos-{}", Uuid::new_v4());
        let mem = Arc::new(MemoryStore::new());
        let wrapper = Arc::new(ScopeIgnoringStore {
            inner: mem,
            search_calls: std::sync::atomic::AtomicUsize::new(0),
        });
        let writer = BrainFsHandle::builder(&ws)
            .store(wrapper.clone())
            .build()
            .await
            .expect("build writer");

        let turn = writer.begin_turn("s1", "seed-ac7");
        turn.write_file(
            "/projects/a/allowed.md",
            b"invoice allowed\n".to_vec(),
            WriteFileOptions::default(),
        )
        .await
        .expect("write a");
        turn.write_file(
            "/projects/b/secret.md",
            b"invoice invoice secret\n".to_vec(),
            WriteFileOptions::default(),
        )
        .await
        .expect("write b");
        turn.commit("seed ac7").await.expect("commit ac7");

        writer
            .index_file("/projects/a/allowed.md", None)
            .await
            .expect("index a");
        writer
            .index_file("/projects/b/secret.md", None)
            .await
            .expect("index b");

        let scoped = BrainFsHandle::builder(&ws)
            .store(wrapper.clone())
            .read_roots(vec!["/projects/a".to_string()])
            .build()
            .await
            .expect("build scoped");

        let hits = scoped.search("invoice", None, 10).await.expect("search");
        assert_eq!(hits.len(), 1);
        assert!(hits.iter().all(|h| h.path.starts_with("projects/a/")));
        assert_eq!(
            wrapper
                .search_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            1
        );

        let empty_scoped = BrainFsHandle::builder(&ws)
            .store(wrapper.clone())
            .read_roots(vec![])
            .build()
            .await
            .expect("build empty scoped");
        let empty_hits = empty_scoped
            .search("invoice", None, 10)
            .await
            .expect("empty search");
        assert!(empty_hits.is_empty());
        assert_eq!(
            wrapper
                .search_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            1,
            "empty readRoots must return empty without calling store"
        );

        write_kit_test_report(
            "bfs-8-ac7.json",
            "BFS-8 AC7: A store that ignores the scope still leaks nothing",
        );
    }

    const AC4_SEED_PATHS: [&str; 5] = [
        "projects/a/x.md",
        "projects/ab/y.md",
        "p%_a/z.md",
        "pxxa/w.md",
        "org/n.md",
    ];

    const AC4_BOUNDARY_PATHS: [&str; 6] = [
        "projects/a/x.md",
        "projects/a.md",
        "projects/a-b/y.md",
        "projects/a0/z.md",
        "projects/ab/y.md",
        "projects/ä/u.md",
    ];

    fn ac4_cases() -> Vec<(&'static str, Vec<String>, Vec<&'static str>)> {
        vec![
            (
                "ac4_1",
                vec!["/projects/a".to_string()],
                vec!["projects/a/x.md"],
            ),
            (
                "ac4_2",
                vec!["/projects/a/x.md".to_string()],
                vec!["projects/a/x.md"],
            ),
            (
                "ac4_3",
                vec!["/".to_string()],
                vec![
                    "org/n.md",
                    "p%_a/z.md",
                    "projects/a/x.md",
                    "projects/ab/y.md",
                    "pxxa/w.md",
                ],
            ),
            ("ac4_4", vec![], vec![]),
            (
                "ac4_5",
                vec!["/projects/a".to_string(), "/org".to_string()],
                vec!["org/n.md", "projects/a/x.md"],
            ),
            ("ac4_6", vec!["/p%_a".to_string()], vec!["p%_a/z.md"]),
            (
                "ac4_7",
                (1..=199)
                    .map(|i| format!("/none-{i}"))
                    .chain(std::iter::once("/org".to_string()))
                    .collect(),
                vec!["org/n.md"],
            ),
        ]
    }

    async fn assert_ac4_store_all_modes<S: BrainFsStore>(
        store: &S,
        ws: &str,
        q_emb: &[f32],
        label: &str,
    ) -> std::collections::BTreeMap<String, serde_json::Value> {
        let mut out = std::collections::BTreeMap::new();
        for (key, roots, expected) in ac4_cases() {
            let scope = SearchScope::from_read_roots(Some(roots.as_slice()));
            let expected_vec: Vec<String> = expected.iter().map(|s| (*s).to_string()).collect();

            let mut fts_paths: Vec<String> = store
                .search_hybrid(ws, "invoice", None, 50, &scope)
                .await
                .unwrap_or_else(|e| panic!("{label} fts failed on {key}: {e}"))
                .into_iter()
                .map(|h| h.path)
                .collect();
            fts_paths.sort();
            assert_eq!(fts_paths, expected_vec, "{label} FTS mismatch on {key}");

            let mut vec_paths: Vec<String> = store
                .search_hybrid(ws, "", Some(q_emb), 50, &scope)
                .await
                .unwrap_or_else(|e| panic!("{label} vec failed on {key}: {e}"))
                .into_iter()
                .map(|h| h.path)
                .collect();
            vec_paths.sort();
            assert_eq!(vec_paths, expected_vec, "{label} vector mismatch on {key}");

            let mut hyb_paths: Vec<String> = store
                .search_hybrid(ws, "invoice", Some(q_emb), 50, &scope)
                .await
                .unwrap_or_else(|e| panic!("{label} hybrid failed on {key}: {e}"))
                .into_iter()
                .map(|h| h.path)
                .collect();
            hyb_paths.sort();
            assert_eq!(hyb_paths, expected_vec, "{label} hybrid mismatch on {key}");

            out.insert(
                key.to_string(),
                serde_json::json!({
                    "fts": fts_paths,
                    "vec": vec_paths,
                    "hybrid": hyb_paths,
                }),
            );
        }

        let uncanonical = SearchScope::Prefixes(vec![
            "projects/a".to_string(),
            "/projects/a/".to_string(),
            "projects/a/x.md".to_string(),
        ]);
        for (mode, q, emb) in [
            ("fts", "invoice", None),
            ("vec", "", Some(q_emb)),
            ("hybrid", "invoice", Some(q_emb)),
        ] {
            let hits = store
                .search_hybrid(ws, q, emb, 50, &uncanonical)
                .await
                .unwrap_or_else(|e| panic!("{label} uncanonical {mode} failed: {e}"));
            let paths: Vec<String> = hits.into_iter().map(|h| h.path).collect();
            assert_eq!(
                paths,
                vec!["projects/a/x.md".to_string()],
                "{label} uncanonical SearchScope::Prefixes must deduplicate in {mode}"
            );
        }

        out
    }

    async fn assert_ac4_boundary_bytes<S: BrainFsStore>(
        store: &S,
        ws: &str,
        q_emb: &[f32],
        label: &str,
    ) {
        let scope = SearchScope::from_read_roots(Some(&["/projects/a".to_string()]));
        for (mode, q, emb) in [
            ("fts", "invoice", None),
            ("vec", "", Some(q_emb)),
            ("hybrid", "invoice", Some(q_emb)),
        ] {
            let hits = store
                .search_hybrid(ws, q, emb, 50, &scope)
                .await
                .unwrap_or_else(|e| panic!("{label} boundary {mode} failed: {e}"));
            let paths: Vec<String> = hits.into_iter().map(|h| h.path).collect();
            assert_eq!(
                paths,
                vec!["projects/a/x.md".to_string()],
                "{label} boundary-byte scope must exclude . / - / 0 / UTF-8 siblings in {mode}"
            );
        }
    }

    async fn seed_ac4_memory_store(q_emb: &[f32]) -> (Arc<MemoryStore>, String, String) {
        let mem_store = Arc::new(MemoryStore::new());
        let mem_ws = format!("kernos-ac4-mem-{}", uuid::Uuid::new_v4());
        let writer = BrainFsHandle::builder(&mem_ws)
            .store(mem_store.clone())
            .build()
            .await
            .expect("build mem writer");
        let turn = writer.begin_turn("s1", "seed-ac4-mem");
        for p in AC4_SEED_PATHS {
            turn.write_file(
                &format!("/{p}"),
                b"invoice\n".to_vec(),
                WriteFileOptions::default(),
            )
            .await
            .expect("write mem file");
        }
        turn.commit("seed ac4 mem").await.expect("commit mem");
        for p in AC4_SEED_PATHS {
            writer
                .index_file(&format!("/{p}"), Some(q_emb.to_vec()))
                .await
                .expect("index mem file");
        }

        let boundary_ws = format!("kernos-ac4-mem-bnd-{}", uuid::Uuid::new_v4());
        let bnd_writer = BrainFsHandle::builder(&boundary_ws)
            .store(mem_store.clone())
            .build()
            .await
            .expect("build mem bnd writer");
        let bnd_turn = bnd_writer.begin_turn("s1", "seed-ac4-mem-bnd");
        for p in AC4_BOUNDARY_PATHS {
            bnd_turn
                .write_file(
                    &format!("/{p}"),
                    b"invoice\n".to_vec(),
                    WriteFileOptions::default(),
                )
                .await
                .expect("write mem bnd file");
        }
        bnd_turn
            .commit("seed ac4 mem bnd")
            .await
            .expect("commit mem bnd");
        for p in AC4_BOUNDARY_PATHS {
            bnd_writer
                .index_file(&format!("/{p}"), Some(q_emb.to_vec()))
                .await
                .expect("index mem bnd file");
        }
        (mem_store, mem_ws, boundary_ws)
    }

    #[tokio::test]
    async fn bfs_8_ac4_memory_store_direct_all_modes() {
        let mut q_emb = vec![0.0_f32; 1536];
        q_emb[0] = 1.0;
        let (mem_store, mem_ws, boundary_ws) = seed_ac4_memory_store(&q_emb).await;
        assert_ac4_store_all_modes(mem_store.as_ref(), &mem_ws, &q_emb, "MemoryStore").await;
        assert_ac4_boundary_bytes(mem_store.as_ref(), &boundary_ws, &q_emb, "MemoryStore").await;
    }

    #[tokio::test]
    #[ignore = "driven by vitest integration BFS-8 AC4 with BRAINFS_AC4_TEST_DB_URL"]
    async fn bfs_8_ac4_postgres_store_direct() {
        let db_url = std::env::var("BRAINFS_AC4_TEST_DB_URL")
            .expect("BRAINFS_AC4_TEST_DB_URL must be set for bfs_8_ac4_postgres_store_direct");
        let pg_ws = std::env::var("BRAINFS_AC4_WS")
            .expect("BRAINFS_AC4_WS must be set for bfs_8_ac4_postgres_store_direct");
        let pg_bnd_ws = std::env::var("BRAINFS_AC4_BOUNDARY_WS")
            .expect("BRAINFS_AC4_BOUNDARY_WS must be set for bfs_8_ac4_postgres_store_direct");
        let out_file = std::env::var("BRAINFS_AC4_OUT_FILE")
            .expect("BRAINFS_AC4_OUT_FILE must be set for bfs_8_ac4_postgres_store_direct");

        let mut q_emb = vec![0.0_f32; 1536];
        q_emb[0] = 1.0;

        let (mem_store, mem_ws, mem_bnd_ws) = seed_ac4_memory_store(&q_emb).await;
        let mem_out =
            assert_ac4_store_all_modes(mem_store.as_ref(), &mem_ws, &q_emb, "MemoryStore").await;
        assert_ac4_boundary_bytes(mem_store.as_ref(), &mem_bnd_ws, &q_emb, "MemoryStore").await;

        let pg_store = crate::store::PostgresStore::connect(&db_url).expect("connect pg_store");
        let pg_out = assert_ac4_store_all_modes(&pg_store, &pg_ws, &q_emb, "PostgresStore").await;
        assert_ac4_boundary_bytes(&pg_store, &pg_bnd_ws, &q_emb, "PostgresStore").await;

        if let Some(parent) = std::path::Path::new(&out_file).parent() {
            std::fs::create_dir_all(parent).expect("create AC4 out parent");
        }
        std::fs::write(
            &out_file,
            serde_json::json!({ "pg": pg_out, "mem": mem_out }).to_string(),
        )
        .expect("write BRAINFS_AC4_OUT_FILE");
    }

    #[tokio::test]
    async fn memory_store_symlink_indexing_and_link_chunk_filtering() {
        let store: Arc<dyn BrainFsStore> = Arc::new(MemoryStore::new());
        let ws = format!("kernos-sym-{}", uuid::Uuid::new_v4());
        let unscoped = BrainFsHandle::builder(&ws)
            .store(store.clone())
            .build()
            .await
            .expect("build unscoped");

        let turn = unscoped.begin_turn("s1", "seed-sym");
        turn.write_file(
            "/secret/plan.md",
            b"invoice secret\n".to_vec(),
            WriteFileOptions::default(),
        )
        .await
        .expect("write secret");
        turn.write_file(
            "/projects/a/link.md",
            Vec::new(),
            WriteFileOptions {
                symlink_target: Some("../../secret/plan.md".to_string()),
                ..WriteFileOptions::default()
            },
        )
        .await
        .expect("write link");
        turn.commit("seed symlink").await.expect("commit");

        unscoped
            .index_file("/projects/a/link.md", Some(vec![1.0_f32; 1536]))
            .await
            .expect("index via symlink");

        let scoped_a = BrainFsHandle::builder(&ws)
            .store(store.clone())
            .read_roots(vec!["/projects/a".to_string()])
            .build()
            .await
            .expect("scoped a");
        let scoped_secret = BrainFsHandle::builder(&ws)
            .store(store.clone())
            .read_roots(vec!["/secret".to_string()])
            .build()
            .await
            .expect("scoped secret");

        assert!(
            scoped_a
                .search("invoice", Some(&[1.0_f32; 1536]), 10)
                .await
                .expect("search a")
                .is_empty()
        );
        assert_eq!(
            scoped_secret
                .search("invoice", Some(&[1.0_f32; 1536]), 10)
                .await
                .expect("search secret")
                .into_iter()
                .map(|h| h.path)
                .collect::<Vec<_>>(),
            vec!["secret/plan.md".to_string()]
        );
        assert_eq!(
            unscoped
                .search("invoice", Some(&[1.0_f32; 1536]), 10)
                .await
                .expect("search unscoped")
                .into_iter()
                .map(|h| h.path)
                .collect::<Vec<_>>(),
            vec!["secret/plan.md".to_string()]
        );

        // Re-indexing via the symlink without an embedding replaces the target's chunks cleanly.
        unscoped
            .index_file("/projects/a/link.md", None)
            .await
            .expect("re-index via symlink without embedding");
        assert!(
            unscoped
                .search("", Some(&[1.0_f32; 1536]), 10)
                .await
                .expect("vector-only search after clearing embedding")
                .is_empty(),
            "re-indexing symlink without embedding replaces target chunks with embedding = None"
        );
        assert_eq!(
            unscoped
                .search("invoice", None, 10)
                .await
                .expect("fts search after re-index")
                .into_iter()
                .map(|h| h.path)
                .collect::<Vec<_>>(),
            vec!["secret/plan.md".to_string()]
        );

        // Overwriting /secret/plan.md without re-indexing hides stale chunks from MemoryStore search.
        let overwrite_turn = unscoped.begin_turn("s1", "overwrite-secret");
        overwrite_turn
            .write_file(
                "/secret/plan.md",
                b"revised content\n".to_vec(),
                WriteFileOptions::default(),
            )
            .await
            .expect("overwrite secret");
        overwrite_turn
            .commit("overwrite secret")
            .await
            .expect("commit overwrite");
        assert!(
            unscoped
                .search("invoice", Some(&[1.0_f32; 1536]), 10)
                .await
                .expect("search after overwrite")
                .is_empty(),
            "stale chunks for overwritten file must not appear in MemoryStore search"
        );

        let ws_raw = format!("kernos-sym-raw-{}", uuid::Uuid::new_v4());
        let unscoped_raw = BrainFsHandle::builder(&ws_raw)
            .store(store.clone())
            .build()
            .await
            .expect("build unscoped raw");
        let turn_raw = unscoped_raw.begin_turn("s1", "seed-sym-raw");
        turn_raw
            .write_file(
                "/secret/plan.md",
                b"invoice secret\n".to_vec(),
                WriteFileOptions::default(),
            )
            .await
            .expect("write raw secret");
        turn_raw
            .write_file(
                "/projects/a/link.md",
                Vec::new(),
                WriteFileOptions {
                    symlink_target: Some("../../secret/plan.md".to_string()),
                    ..WriteFileOptions::default()
                },
            )
            .await
            .expect("write raw link");
        turn_raw.commit("seed raw").await.expect("commit raw");

        let link_entry = unscoped_raw
            .stat_file("/projects/a/link.md")
            .await
            .expect("stat link")
            .expect("link exists");
        store
            .index_file_chunks(
                &ws_raw,
                "projects/a/link.md",
                &link_entry.sha256,
                &[ChunkInput {
                    chunk_index: 0,
                    content: "invoice".to_string(),
                    embedding: Some(vec![1.0_f32; 1536]),
                }],
            )
            .await
            .expect("seed raw link chunk");

        let scoped_raw_a = BrainFsHandle::builder(&ws_raw)
            .store(store.clone())
            .read_roots(vec!["/projects/a".to_string()])
            .build()
            .await
            .expect("scoped raw a");
        assert!(
            scoped_raw_a
                .search("invoice", Some(&[1.0_f32; 1536]), 10)
                .await
                .expect("search raw a")
                .is_empty()
        );
        assert!(
            unscoped_raw
                .search("invoice", Some(&[1.0_f32; 1536]), 10)
                .await
                .expect("search raw unscoped")
                .is_empty()
        );
    }
}

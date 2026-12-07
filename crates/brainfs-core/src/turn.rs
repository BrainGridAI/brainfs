use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration as StdDuration, Instant};

use tokio::sync::Mutex as AsyncMutex;

use crate::store::{
    CommitTurnInput, CommitTurnOutcome, DirectChildEntry, FileEntry, PathOrDirStat, RawMutation,
};
use crate::vfs::{
    MODE_FILE_DEFAULT, MODE_SYMLINK, PathViolationContext, normalize_rel_path, resolve_symlink_rel,
    sha256_hex, to_abs_path,
};
use crate::{BrainFsError, BrainFsHandle, K1_INLINE_BLOB_THRESHOLD, K2_CHECKPOINT_INTERVAL_MS};

const MAX_TURN_READ_CACHE_BYTES: usize = 16 * 1024 * 1024;
const MAX_TURN_STAT_CACHE_ENTRIES: usize = 4_096;

#[derive(Debug, Clone, Default)]
pub struct WriteFileOptions {
    pub mode: Option<i32>,
    pub symlink_target: Option<String>,
    pub expected_sha256: Option<Option<String>>,
}

#[derive(Debug, Clone)]
pub struct WriteBatchItem {
    pub path: String,
    pub bytes: Vec<u8>,
    pub opts: WriteFileOptions,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellEntryKind {
    File,
    Directory,
    Symlink,
}

#[derive(Debug, Clone, Copy)]
pub struct ShellStatInfo {
    pub kind: ShellEntryKind,
    pub byte_size: u64,
    pub mode: u32,
}

impl ShellStatInfo {
    #[inline]
    pub fn dir() -> Self {
        Self {
            kind: ShellEntryKind::Directory,
            byte_size: 0,
            mode: 0o755,
        }
    }

    #[inline]
    fn from_file_entry(entry: &FileEntry) -> Self {
        Self {
            kind: if entry.symlink_target.is_some() {
                ShellEntryKind::Symlink
            } else {
                ShellEntryKind::File
            },
            byte_size: entry.byte_size,
            mode: (entry.mode as u32) & 0o7777,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum OverlayEntry {
    Present {
        bytes: Vec<u8>,
        mode: i32,
        symlink_target: Option<String>,
        renamed_from: Option<String>,
        copy_source: bool,
    },
    CopyOrRenameRef {
        from_path: String,
        copy_source: bool,
        mode: Option<i32>,
    },
    Deleted,
}

struct InFlightCheckpoint {
    seq: i32,
    mutations: Vec<RawMutation>,
    inline_blobs: Vec<(String, Vec<u8>)>,
    overlay_snapshot: BTreeMap<String, OverlayEntry>,
    pre_checkpoint_hashes: BTreeMap<String, Option<String>>,
}

struct TurnState {
    session_id: String,
    turn_id: String,
    base_commit_id: Option<i64>,
    overlay: BTreeMap<String, OverlayEntry>,
    checkpointed_ops: BTreeMap<String, String>,
    expected_hashes: BTreeMap<String, Option<String>>,
    read_cache: BTreeMap<String, (FileEntry, Option<Vec<u8>>)>,
    read_cache_bytes: usize,
    stat_cache: BTreeMap<String, PathOrDirStat>,
    known_empty_base_prefixes: BTreeSet<String>,
    virtual_dirs: BTreeSet<String>,
    checkpoint_seq: i32,
    last_checkpoint_at: Option<Instant>,
    dirty_since_checkpoint: bool,
    in_flight_checkpoint: Option<InFlightCheckpoint>,
    committed_outcome: Option<CommitTurnOutcome>,
}

impl TurnState {
    fn clear_base_caches(&mut self) {
        self.read_cache.clear();
        self.read_cache_bytes = 0;
        self.stat_cache.clear();
        self.known_empty_base_prefixes.clear();
    }

    fn is_known_empty_in_base(&self, rel: &str) -> bool {
        if rel.is_empty() || self.known_empty_base_prefixes.is_empty() {
            return false;
        }
        if self.known_empty_base_prefixes.contains(rel) {
            return true;
        }
        let mut idx = 0;
        for part in rel.split('/') {
            let next_idx = if idx == 0 {
                part.len()
            } else {
                idx + 1 + part.len()
            };
            if next_idx < rel.len() && self.known_empty_base_prefixes.contains(&rel[..next_idx]) {
                return true;
            }
            idx = next_idx;
        }
        false
    }

    fn cache_stat(&mut self, rel: String, stat: PathOrDirStat) {
        if matches!(stat, PathOrDirStat::Missing) {
            self.known_empty_base_prefixes.insert(rel.clone());
        }
        if self.stat_cache.len() >= MAX_TURN_STAT_CACHE_ENTRIES
            && !self.stat_cache.contains_key(&rel)
        {
            self.stat_cache.clear();
        }
        self.stat_cache.insert(rel, stat);
    }

    fn cache_read(&mut self, rel: String, entry: FileEntry, bytes_opt: Option<Vec<u8>>) {
        let entry_bytes = bytes_opt.as_ref().map_or(0, Vec::len);
        if entry_bytes <= MAX_TURN_READ_CACHE_BYTES / 2 {
            if self.read_cache_bytes + entry_bytes > MAX_TURN_READ_CACHE_BYTES {
                self.read_cache.clear();
                self.read_cache_bytes = 0;
            }
            if let Some((_, prev_b)) = self
                .read_cache
                .insert(rel.clone(), (entry.clone(), bytes_opt))
            {
                self.read_cache_bytes = self
                    .read_cache_bytes
                    .saturating_sub(prev_b.as_ref().map_or(0, Vec::len));
            }
            self.read_cache_bytes += entry_bytes;
        }
        self.cache_stat(rel, PathOrDirStat::File(entry));
    }

    fn record_parent_vdirs(&mut self, abs: &str) {
        self.virtual_dirs.insert("/".to_string());
        if let Some(parent) = Path::new(abs).parent() {
            let mut cur = PathBuf::from("/");
            for comp in parent.components().skip(1) {
                cur.push(comp);
                self.virtual_dirs.insert(cur.to_string_lossy().into_owned());
            }
        }
    }

    fn overlay_has_deleted_under_prefix(&self, dir_rel: &str) -> bool {
        if dir_rel.is_empty() {
            return self
                .overlay
                .values()
                .any(|v| matches!(v, OverlayEntry::Deleted));
        }
        let pfx = format!("{dir_rel}/");
        for (k, v) in self.overlay.range(pfx.clone()..) {
            if !k.starts_with(&pfx) {
                break;
            }
            if matches!(v, OverlayEntry::Deleted) {
                return true;
            }
        }
        false
    }
}

#[derive(Clone)]
pub struct BrainFsTurn {
    handle: BrainFsHandle,
    state: Arc<Mutex<TurnState>>,
    commit_lock: Arc<AsyncMutex<()>>,
}

impl BrainFsTurn {
    pub(crate) fn new(handle: BrainFsHandle, session_id: String, turn_id: String) -> Self {
        let mut virtual_dirs = BTreeSet::new();
        virtual_dirs.insert("/".to_string());
        virtual_dirs.insert("/tmp".to_string());
        Self {
            handle,
            state: Arc::new(Mutex::new(TurnState {
                session_id,
                turn_id,
                base_commit_id: None,
                overlay: BTreeMap::new(),
                checkpointed_ops: BTreeMap::new(),
                expected_hashes: BTreeMap::new(),
                read_cache: BTreeMap::new(),
                read_cache_bytes: 0,
                stat_cache: BTreeMap::new(),
                known_empty_base_prefixes: BTreeSet::new(),
                virtual_dirs,
                checkpoint_seq: 0,
                last_checkpoint_at: Some(Instant::now()),
                dirty_since_checkpoint: false,
                in_flight_checkpoint: None,
                committed_outcome: None,
            })),
            commit_lock: Arc::new(AsyncMutex::new(())),
        }
    }

    #[inline]
    fn lock_state(&self) -> std::sync::MutexGuard<'_, TurnState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn handle(&self) -> &BrainFsHandle {
        &self.handle
    }

    pub async fn session_and_turn(&self) -> (String, String) {
        let st = self.lock_state();
        (st.session_id.clone(), st.turn_id.clone())
    }

    pub async fn overlay_changes(&self) -> Vec<(String, String)> {
        let (missing_paths, mut known_hashes, checkpointed_ops, overlay_clone) = {
            let st = self.lock_state();
            let missing: Vec<String> = st
                .overlay
                .iter()
                .filter_map(|(path, entry)| match entry {
                    OverlayEntry::Present {
                        renamed_from: None, ..
                    } if !st.expected_hashes.contains_key(path) => Some(path.clone()),
                    _ => None,
                })
                .collect();
            (
                missing,
                st.expected_hashes.clone(),
                st.checkpointed_ops.clone(),
                st.overlay.clone(),
            )
        };

        if !missing_paths.is_empty()
            && let Ok(found) = self
                .handle
                .store()
                .get_file_hashes_batch(self.handle.workspace_id(), &missing_paths)
                .await
        {
            for p in missing_paths {
                known_hashes.insert(p.clone(), found.get(&p).cloned());
            }
        }

        let mut combined = checkpointed_ops;
        for (path, entry) in &overlay_clone {
            let op = overlay_entry_op_name(path, entry, &known_hashes);
            combined.insert(path.clone(), op.to_string());
        }
        combined.into_iter().map(|(path, op)| (op, path)).collect()
    }

    pub async fn read_file(&self, raw_path: &str) -> Result<Vec<u8>, BrainFsError> {
        let rel = self.handle.policy().check_read(raw_path)?;
        let abs = to_abs_path(&rel);
        if let Some((provider, sub)) = self.handle.projections().resolve(&abs) {
            return provider
                .read(&sub)
                .await?
                .ok_or(BrainFsError::NotFound { path: abs });
        }

        self.read_rel(&rel, 0).await
    }

    async fn read_rel(&self, rel_path: &str, depth: usize) -> Result<Vec<u8>, BrainFsError> {
        if depth > 16 {
            return Err(BrainFsError::InvalidArgument(format!(
                "symlink recursion depth exceeded at '{rel_path}'"
            )));
        }

        let abs = to_abs_path(rel_path);
        if !self.handle.policy().is_readable_abs(&abs) {
            return Err(BrainFsError::OutsideReadRoots { path: abs });
        }

        let overlay_hit = {
            let st = self.lock_state();
            st.overlay.get(rel_path).cloned()
        };

        if let Some(entry) = overlay_hit {
            match entry {
                OverlayEntry::Deleted => {
                    return Err(BrainFsError::NotFound {
                        path: rel_path.to_string(),
                    });
                }
                OverlayEntry::Present {
                    bytes,
                    symlink_target,
                    ..
                } => {
                    if let Some(target) = symlink_target {
                        let next_rel =
                            resolve_symlink_rel(rel_path, &target, PathViolationContext::Read)?;
                        return Box::pin(self.read_rel(&next_rel, depth + 1)).await;
                    }
                    return Ok(bytes);
                }
                OverlayEntry::CopyOrRenameRef { from_path, .. } => {
                    return Box::pin(self.read_base_rel(rel_path, &from_path, depth + 1)).await;
                }
            }
        }

        self.read_base_rel(rel_path, rel_path, depth).await
    }

    async fn read_base_rel(
        &self,
        logical_rel_path: &str,
        base_rel_path: &str,
        depth: usize,
    ) -> Result<Vec<u8>, BrainFsError> {
        let _ = self
            .handle
            .policy()
            .check_read(&to_abs_path(base_rel_path))?;

        enum CacheLookup {
            HitBytes(Vec<u8>),
            FollowSymlink(String),
            KnownMissing,
            Miss,
        }

        let lookup = {
            let mut st = self.lock_state();
            if let Some((cached_file, cached_bytes)) = st.read_cache.get(base_rel_path).cloned() {
                st.expected_hashes
                    .entry(base_rel_path.to_string())
                    .or_insert_with(|| Some(cached_file.sha256.clone()));
                if let Some(target) = cached_file.symlink_target {
                    CacheLookup::FollowSymlink(target)
                } else if let Some(bytes) = cached_bytes {
                    CacheLookup::HitBytes(bytes)
                } else {
                    CacheLookup::Miss
                }
            } else if st.is_known_empty_in_base(base_rel_path) {
                st.expected_hashes
                    .entry(base_rel_path.to_string())
                    .or_insert(None);
                CacheLookup::KnownMissing
            } else {
                CacheLookup::Miss
            }
        };

        match lookup {
            CacheLookup::HitBytes(bytes) => return Ok(bytes),
            CacheLookup::FollowSymlink(target) => {
                let next_rel =
                    resolve_symlink_rel(base_rel_path, &target, PathViolationContext::Read)?;
                let _ = self.handle.policy().check_read(&to_abs_path(&next_rel))?;
                return Box::pin(self.read_rel(&next_rel, depth + 1)).await;
            }
            CacheLookup::KnownMissing => {
                return Err(BrainFsError::NotFound {
                    path: logical_rel_path.to_string(),
                });
            }
            CacheLookup::Miss => {}
        }

        let base_opt = self
            .handle
            .store()
            .read_file_fast(
                self.handle.workspace_id(),
                base_rel_path,
                self.handle.object_store(),
            )
            .await?;

        {
            let mut st = self.lock_state();
            st.expected_hashes
                .entry(base_rel_path.to_string())
                .or_insert_with(|| base_opt.as_ref().map(|(f, _)| f.sha256.clone()));
            if let Some((ref f, ref b)) = base_opt {
                st.cache_read(base_rel_path.to_string(), f.clone(), b.clone());
            }
        }

        let Some((file, bytes_opt)) = base_opt else {
            return Err(BrainFsError::NotFound {
                path: logical_rel_path.to_string(),
            });
        };

        if let Some(target) = &file.symlink_target {
            let next_rel = resolve_symlink_rel(base_rel_path, target, PathViolationContext::Read)?;
            let _ = self.handle.policy().check_read(&to_abs_path(&next_rel))?;
            return Box::pin(self.read_rel(&next_rel, depth + 1)).await;
        }

        bytes_opt.ok_or_else(|| BrainFsError::NotFound {
            path: logical_rel_path.to_string(),
        })
    }

    pub async fn read_lines(
        &self,
        raw_path: &str,
        start_line: usize,
        end_line: usize,
    ) -> Result<String, BrainFsError> {
        let bytes = self.read_file(raw_path).await?;
        let text = String::from_utf8_lossy(&bytes);
        let lines: Vec<&str> = text.lines().collect();
        if lines.is_empty() || start_line == 0 || start_line > lines.len() {
            return Ok(String::new());
        }
        let s = start_line - 1;
        let e = end_line.max(start_line).min(lines.len()) - 1;
        Ok(lines[s..=e].join("\n"))
    }

    pub async fn read_files(&self, raw_paths: &[String]) -> Result<Vec<Vec<u8>>, BrainFsError> {
        if raw_paths.is_empty() {
            return Ok(Vec::new());
        }
        let mut results: Vec<Option<Vec<u8>>> = vec![None; raw_paths.len()];
        let mut miss_indices: Vec<usize> = Vec::new();
        let mut miss_rels: Vec<String> = Vec::new();

        for (idx, raw) in raw_paths.iter().enumerate() {
            let raw_norm = normalize_rel_path(raw, PathViolationContext::Read)?;
            if crate::history::parse_history_virtual_path(&raw_norm).is_some() {
                results[idx] = Some(self.read_file(raw).await?);
                continue;
            }
            let rel = self.handle.policy().check_read(raw)?;
            let abs = to_abs_path(&rel);
            if self.handle.projections().resolve(&abs).is_some() {
                results[idx] = Some(self.read_file(raw).await?);
                continue;
            }

            let fast_outcome = {
                let mut st = self.lock_state();
                if let Some(ov) = st.overlay.get(&rel).cloned() {
                    match ov {
                        OverlayEntry::Deleted => {
                            return Err(BrainFsError::NotFound { path: rel });
                        }
                        OverlayEntry::Present {
                            bytes,
                            symlink_target: None,
                            ..
                        } => Some(Ok(bytes)),
                        OverlayEntry::Present {
                            symlink_target: Some(_),
                            ..
                        }
                        | OverlayEntry::CopyOrRenameRef { .. } => Some(Err(())),
                    }
                } else if let Some((cached_file, Some(cached_bytes))) =
                    st.read_cache.get(&rel).cloned()
                {
                    st.expected_hashes
                        .entry(rel.clone())
                        .or_insert_with(|| Some(cached_file.sha256.clone()));
                    if cached_file.symlink_target.is_some() {
                        Some(Err(()))
                    } else {
                        Some(Ok(cached_bytes))
                    }
                } else if st.is_known_empty_in_base(&rel) {
                    st.expected_hashes.entry(rel.clone()).or_insert(None);
                    return Err(BrainFsError::NotFound { path: rel });
                } else {
                    None
                }
            };

            match fast_outcome {
                Some(Ok(bytes)) => results[idx] = Some(bytes),
                Some(Err(())) => results[idx] = Some(self.read_file(raw).await?),
                None => {
                    miss_indices.push(idx);
                    miss_rels.push(rel);
                }
            }
        }

        if !miss_rels.is_empty() {
            let mut unique_rels = miss_rels.clone();
            unique_rels.sort();
            unique_rels.dedup();
            let fetched: std::collections::HashMap<String, (FileEntry, Option<Vec<u8>>)> = self
                .handle
                .store()
                .read_files_batch(
                    self.handle.workspace_id(),
                    &unique_rels,
                    self.handle.object_store(),
                )
                .await?
                .into_iter()
                .collect();
            for (idx, rel) in miss_indices.into_iter().zip(miss_rels) {
                let item = fetched.get(&rel);
                {
                    let mut st = self.lock_state();
                    st.expected_hashes
                        .entry(rel.clone())
                        .or_insert_with(|| item.map(|(f, _)| f.sha256.clone()));
                    if let Some((f, b)) = item {
                        st.cache_read(rel.clone(), f.clone(), b.clone());
                    }
                }
                let Some((entry, bytes_opt)) = item else {
                    return Err(BrainFsError::NotFound { path: rel });
                };
                if entry.symlink_target.is_some() {
                    results[idx] = Some(self.read_rel(&rel, 0).await?);
                } else {
                    results[idx] = Some(
                        bytes_opt
                            .clone()
                            .ok_or(BrainFsError::NotFound { path: rel })?,
                    );
                }
            }
        }

        Ok(results
            .into_iter()
            .map(|opt| opt.unwrap_or_default())
            .collect())
    }

    async fn ensure_base_commit_snapshotted(&self) -> Result<(), BrainFsError> {
        if self.lock_state().base_commit_id.is_some() {
            return Ok(());
        }
        let head = self
            .handle
            .store()
            .get_workspace(self.handle.workspace_id())
            .await?
            .map_or(0, |ws| ws.head_commit_id);
        let mut st = self.lock_state();
        if st.base_commit_id.is_none() {
            st.base_commit_id = Some(head);
        }
        Ok(())
    }

    /// Synchronous fast path when `raw_path` is not a projection and stage-time CAS state
    /// (`base_commit_id` or per-path `expected_hashes`) is already initialized (`0` SQL RTTs).
    pub fn try_write_file_sync(
        &self,
        raw_path: &str,
        bytes: Vec<u8>,
        opts: WriteFileOptions,
    ) -> Result<bool, BrainFsError> {
        let rel = self.handle.policy().check_write(raw_path)?;
        let abs = to_abs_path(&rel);
        if self.handle.projections().resolve(&abs).is_some() {
            return Ok(false);
        }
        if opts.expected_sha256.is_none() {
            let st = self.lock_state();
            if st.base_commit_id.is_none() && !st.expected_hashes.contains_key(&rel) {
                return Ok(false);
            }
        }
        self.apply_overlay_write(rel, &abs, bytes, opts)?;
        Ok(true)
    }

    pub async fn write_files(&self, items: Vec<WriteBatchItem>) -> Result<(), BrainFsError> {
        if items.is_empty() {
            return Ok(());
        }

        let mut any_projection = false;
        let mut any_blind = false;
        let mut validated = Vec::with_capacity(items.len());

        for item in &items {
            let rel = self.handle.policy().check_write(&item.path)?;
            let abs = to_abs_path(&rel);
            if self.handle.projections().resolve(&abs).is_some() {
                any_projection = true;
                break;
            }
            if let Some(target) = &item.opts.symlink_target {
                let resolved = resolve_symlink_rel(&rel, target, PathViolationContext::Write)?;
                if self.handle.policy().is_read_restricted() {
                    self.handle.policy().check_read(&to_abs_path(&resolved))?;
                }
            }
            if item.opts.expected_sha256.is_none() {
                any_blind = true;
            }
            validated.push((rel, abs));
        }

        if any_projection {
            for item in items {
                self.write_file(&item.path, item.bytes, item.opts).await?;
            }
            return Ok(());
        }

        {
            let st = self.lock_state();
            if st.committed_outcome.is_some() {
                return Err(BrainFsError::InvalidArgument(
                    "turn has already been committed; begin a new turn".to_string(),
                ));
            }
        }

        if any_blind {
            self.ensure_base_commit_snapshotted().await?;
        }

        let mut st = self.lock_state();
        if st.committed_outcome.is_some() {
            return Err(BrainFsError::InvalidArgument(
                "turn has already been committed; begin a new turn".to_string(),
            ));
        }
        for (item, (rel, abs)) in items.into_iter().zip(validated) {
            if let Some(explicit_expected) = item.opts.expected_sha256 {
                st.expected_hashes.insert(rel.clone(), explicit_expected);
            }
            let prev_renamed_from = match st.overlay.get(&rel) {
                Some(OverlayEntry::Present { renamed_from, .. }) => renamed_from.clone(),
                Some(OverlayEntry::CopyOrRenameRef {
                    from_path,
                    copy_source: false,
                    ..
                }) => Some(from_path.clone()),
                _ => None,
            };
            let default_mode = if item.opts.symlink_target.is_some() {
                MODE_SYMLINK
            } else {
                MODE_FILE_DEFAULT
            };
            st.record_parent_vdirs(&abs);
            st.overlay.insert(
                rel,
                OverlayEntry::Present {
                    bytes: item.bytes,
                    mode: item.opts.mode.unwrap_or(default_mode),
                    symlink_target: item.opts.symlink_target,
                    renamed_from: prev_renamed_from,
                    copy_source: false,
                },
            );
        }
        st.dirty_since_checkpoint = true;
        Ok(())
    }

    fn apply_overlay_write(
        &self,
        rel: String,
        abs: &str,
        bytes: Vec<u8>,
        opts: WriteFileOptions,
    ) -> Result<(), BrainFsError> {
        if let Some(target) = &opts.symlink_target {
            let resolved = resolve_symlink_rel(&rel, target, PathViolationContext::Write)?;
            if self.handle.policy().is_read_restricted() {
                self.handle.policy().check_read(&to_abs_path(&resolved))?;
            }
        }

        let mut st = self.lock_state();
        if st.committed_outcome.is_some() {
            return Err(BrainFsError::InvalidArgument(
                "turn has already been committed; begin a new turn".to_string(),
            ));
        }
        if let Some(explicit_expected) = opts.expected_sha256 {
            st.expected_hashes.insert(rel.clone(), explicit_expected);
        }

        let prev_renamed_from = match st.overlay.get(&rel) {
            Some(OverlayEntry::Present { renamed_from, .. }) => renamed_from.clone(),
            Some(OverlayEntry::CopyOrRenameRef {
                from_path,
                copy_source: false,
                ..
            }) => Some(from_path.clone()),
            _ => None,
        };

        let default_mode = if opts.symlink_target.is_some() {
            MODE_SYMLINK
        } else {
            MODE_FILE_DEFAULT
        };

        st.record_parent_vdirs(abs);
        st.overlay.insert(
            rel,
            OverlayEntry::Present {
                bytes,
                mode: opts.mode.unwrap_or(default_mode),
                symlink_target: opts.symlink_target,
                renamed_from: prev_renamed_from,
                copy_source: false,
            },
        );
        st.dirty_since_checkpoint = true;
        Ok(())
    }

    pub async fn write_file(
        &self,
        raw_path: &str,
        bytes: Vec<u8>,
        opts: WriteFileOptions,
    ) -> Result<(), BrainFsError> {
        let rel = self.handle.policy().check_write(raw_path)?;
        let abs = to_abs_path(&rel);
        if let Some((provider, sub)) = self.handle.projections().resolve(&abs) {
            return provider.write(&sub, &bytes).await;
        }
        if opts.expected_sha256.is_none() && !self.lock_state().expected_hashes.contains_key(&rel) {
            self.ensure_base_commit_snapshotted().await?;
        }
        self.apply_overlay_write(rel, &abs, bytes, opts)
    }

    pub async fn edit_file(
        &self,
        raw_path: &str,
        old_text: &str,
        new_text: &str,
    ) -> Result<String, BrainFsError> {
        if old_text.is_empty() {
            return Err(BrainFsError::InvalidArgument(
                "edit_file old_text cannot be empty".to_string(),
            ));
        }
        let current_bytes = self.read_file(raw_path).await?;
        let current_str = String::from_utf8(current_bytes).map_err(|_| {
            BrainFsError::InvalidArgument(format!("file '{raw_path}' is not valid UTF-8"))
        })?;
        let matches = current_str.matches(old_text).count();
        if matches == 0 {
            return Err(BrainFsError::InvalidArgument(format!(
                "old_text not found in '{raw_path}'"
            )));
        }
        if matches > 1 {
            return Err(BrainFsError::InvalidArgument(format!(
                "old_text matched {matches} locations in '{raw_path}'; provide more context"
            )));
        }
        let updated = current_str.replacen(old_text, new_text, 1);
        self.write_file(
            raw_path,
            updated.clone().into_bytes(),
            WriteFileOptions::default(),
        )
        .await?;
        Ok(updated)
    }

    pub async fn delete_file(
        &self,
        raw_path: &str,
        expected_sha256: Option<Option<String>>,
    ) -> Result<(), BrainFsError> {
        let rel = self.handle.policy().check_write(raw_path)?;
        {
            let st = self.lock_state();
            if st.committed_outcome.is_some() {
                return Err(BrainFsError::InvalidArgument(
                    "turn has already been committed; begin a new turn".to_string(),
                ));
            }
        }
        if expected_sha256.is_none() && !self.lock_state().expected_hashes.contains_key(&rel) {
            self.ensure_base_commit_snapshotted().await?;
        }
        let mut st = self.lock_state();
        if st.committed_outcome.is_some() {
            return Err(BrainFsError::InvalidArgument(
                "turn has already been committed; begin a new turn".to_string(),
            ));
        }
        if let Some(exp) = expected_sha256 {
            st.expected_hashes.insert(rel.clone(), exp);
        }
        st.overlay.insert(rel, OverlayEntry::Deleted);
        st.dirty_since_checkpoint = true;
        Ok(())
    }

    pub async fn rename_file(
        &self,
        from_raw: &str,
        to_raw: &str,
        copy_source: bool,
        expected_target_sha256: Option<Option<String>>,
    ) -> Result<(), BrainFsError> {
        let from_rel = self.handle.policy().check_read(from_raw)?;
        if !copy_source {
            let _ = self.handle.policy().check_write(from_raw)?;
        }
        let to_rel = self.handle.policy().check_write(to_raw)?;
        let _ = normalize_rel_path(&from_rel, PathViolationContext::Read)?;

        {
            let st = self.lock_state();
            if st.committed_outcome.is_some() {
                return Err(BrainFsError::InvalidArgument(
                    "turn has already been committed; begin a new turn".to_string(),
                ));
            }
        }

        if from_rel == to_rel {
            let overlay_state = {
                let st = self.lock_state();
                st.overlay.get(&from_rel).cloned()
            };
            if let Some(OverlayEntry::Deleted) = overlay_state {
                return Err(BrainFsError::NotFound { path: from_rel });
            }
            if overlay_state.is_none() {
                let base_from = self
                    .handle
                    .store()
                    .get_file(self.handle.workspace_id(), &from_rel)
                    .await?;
                let Some(src_file) = base_from else {
                    return Err(BrainFsError::NotFound { path: from_rel });
                };
                if let Some(exp) = expected_target_sha256
                    && exp.as_deref() != Some(src_file.sha256.as_str())
                {
                    return Err(BrainFsError::CasConflict {
                        path: to_rel,
                        expected: exp,
                        actual: Some(src_file.sha256),
                    });
                }
                let mut st = self.lock_state();
                st.expected_hashes
                    .entry(from_rel)
                    .or_insert_with(|| Some(src_file.sha256));
            }
            return Ok(());
        }

        let has_explicit_target = expected_target_sha256.is_some();
        if !has_explicit_target && !self.lock_state().expected_hashes.contains_key(&to_rel) {
            self.ensure_base_commit_snapshotted().await?;
        }
        let existing_overlay = {
            let mut st = self.lock_state();
            if let Some(exp) = expected_target_sha256 {
                st.expected_hashes.insert(to_rel.clone(), exp);
            }
            st.overlay.get(&from_rel).cloned()
        };

        if let Some(existing_overlay) = existing_overlay {
            match existing_overlay {
                OverlayEntry::Deleted => {
                    return Err(BrainFsError::NotFound { path: from_rel });
                }
                OverlayEntry::Present {
                    bytes,
                    mode,
                    symlink_target,
                    renamed_from,
                    ..
                } => {
                    if let Some(ref sym_t) = symlink_target {
                        let resolved =
                            resolve_symlink_rel(&to_rel, sym_t, crate::PathViolationContext::Read)?;
                        self.handle.policy().check_read(&to_abs_path(&resolved))?;
                    }
                    let origin = if let Some(prev) = renamed_from {
                        Some(prev)
                    } else {
                        let cached_known = {
                            let st = self.lock_state();
                            if let Some(opt) = st.expected_hashes.get(&from_rel) {
                                Some(opt.is_some())
                            } else if st.is_known_empty_in_base(&from_rel) {
                                Some(false)
                            } else {
                                None
                            }
                        };
                        let existed_in_base = match cached_known {
                            Some(b) => b,
                            None => self
                                .handle
                                .store()
                                .get_file(self.handle.workspace_id(), &from_rel)
                                .await?
                                .is_some(),
                        };
                        if existed_in_base {
                            Some(from_rel.clone())
                        } else {
                            None
                        }
                    };
                    let mut st = self.lock_state();
                    st.record_parent_vdirs(&to_abs_path(&to_rel));
                    if !copy_source && from_rel != to_rel {
                        st.overlay.insert(from_rel, OverlayEntry::Deleted);
                    }
                    st.overlay.insert(
                        to_rel,
                        OverlayEntry::Present {
                            bytes,
                            mode,
                            symlink_target,
                            renamed_from: origin,
                            copy_source,
                        },
                    );
                    st.dirty_since_checkpoint = true;
                    return Ok(());
                }
                OverlayEntry::CopyOrRenameRef {
                    from_path: origin_from,
                    mode,
                    ..
                } => {
                    if let Some(origin_file) = self
                        .handle
                        .store()
                        .get_file(self.handle.workspace_id(), &origin_from)
                        .await?
                        && let Some(ref sym_t) = origin_file.symlink_target
                    {
                        let resolved =
                            resolve_symlink_rel(&to_rel, sym_t, crate::PathViolationContext::Read)?;
                        self.handle.policy().check_read(&to_abs_path(&resolved))?;
                    }
                    let mut st = self.lock_state();
                    st.record_parent_vdirs(&to_abs_path(&to_rel));
                    if !copy_source && from_rel != to_rel {
                        st.overlay.insert(from_rel, OverlayEntry::Deleted);
                    }
                    st.overlay.insert(
                        to_rel,
                        OverlayEntry::CopyOrRenameRef {
                            from_path: origin_from,
                            copy_source,
                            mode,
                        },
                    );
                    st.dirty_since_checkpoint = true;
                    return Ok(());
                }
            }
        }

        let Some(src_file) = self
            .handle
            .store()
            .get_file(self.handle.workspace_id(), &from_rel)
            .await?
        else {
            return Err(BrainFsError::NotFound { path: from_rel });
        };
        if let Some(ref sym_t) = src_file.symlink_target {
            let resolved = resolve_symlink_rel(&to_rel, sym_t, crate::PathViolationContext::Read)?;
            self.handle.policy().check_read(&to_abs_path(&resolved))?;
        }

        let mut st = self.lock_state();
        st.expected_hashes
            .entry(from_rel.clone())
            .or_insert_with(|| Some(src_file.sha256.clone()));
        st.cache_stat(from_rel.clone(), PathOrDirStat::File(src_file));
        st.record_parent_vdirs(&to_abs_path(&to_rel));

        if !copy_source && from_rel != to_rel {
            st.overlay.insert(from_rel.clone(), OverlayEntry::Deleted);
        }
        st.overlay.insert(
            to_rel,
            OverlayEntry::CopyOrRenameRef {
                from_path: from_rel,
                copy_source,
                mode: None,
            },
        );
        st.dirty_since_checkpoint = true;
        Ok(())
    }

    async fn resolve_base_file_entry(&self, rel: &str) -> Result<Option<FileEntry>, BrainFsError> {
        {
            let st = self.lock_state();
            if let Some((f, _)) = st.read_cache.get(rel) {
                return Ok(Some(f.clone()));
            }
            if let Some(s) = st.stat_cache.get(rel) {
                return Ok(match s {
                    PathOrDirStat::File(f) => Some(f.clone()),
                    _ => None,
                });
            }
            if st.is_known_empty_in_base(rel) {
                return Ok(None);
            }
        }
        let fetched = self
            .handle
            .store()
            .get_file(self.handle.workspace_id(), rel)
            .await?;
        if let Some(ref f) = fetched {
            let mut st = self.lock_state();
            st.cache_stat(rel.to_string(), PathOrDirStat::File(f.clone()));
        }
        Ok(fetched)
    }

    /// Fast existing-mode lookup for `TurnFsBackend::write` (`0` RTTs when in overlay, cache, or
    /// under a `mkdir` known-empty prefix).
    pub async fn shell_existing_mode(&self, abs: &str) -> Option<i32> {
        let rel = abs.trim_start_matches('/');
        if rel.is_empty() {
            return None;
        }
        {
            let st = self.lock_state();
            match st.overlay.get(rel) {
                Some(OverlayEntry::Present { mode, .. }) => return Some(*mode),
                Some(OverlayEntry::Deleted) => return None,
                Some(OverlayEntry::CopyOrRenameRef { mode: Some(m), .. }) => return Some(*m),
                _ => {}
            }
            if st.is_known_empty_in_base(rel) {
                return None;
            }
            if let Some((f, _)) = st.read_cache.get(rel) {
                return Some(f.mode);
            }
            if let Some(s) = st.stat_cache.get(rel) {
                return match s {
                    PathOrDirStat::File(f) => Some(f.mode),
                    _ => None,
                };
            }
        }
        let stat = self
            .handle
            .store()
            .stat_path_or_dir(self.handle.workspace_id(), rel)
            .await
            .ok()?;
        let mode_opt = match &stat {
            PathOrDirStat::File(f) => Some(f.mode),
            _ => None,
        };
        let mut st = self.lock_state();
        st.cache_stat(rel.to_string(), stat);
        mode_opt
    }

    pub async fn shell_mkdir(&self, abs: &str, recursive: bool) -> Result<(), BrainFsError> {
        let rel = abs.trim_matches('/');
        {
            let mut st = self.lock_state();
            if recursive {
                let mut cur = PathBuf::from("/");
                st.virtual_dirs.insert("/".to_string());
                for comp in Path::new(abs).components().skip(1) {
                    cur.push(comp);
                    st.virtual_dirs.insert(cur.to_string_lossy().into_owned());
                }
            } else {
                st.virtual_dirs.insert(abs.to_string());
            }
            if rel.is_empty()
                || st.is_known_empty_in_base(rel)
                || st.stat_cache.contains_key(rel)
                || self.handle.policy().is_read_restricted()
            {
                return Ok(());
            }
        }

        // Single B-tree probe on newly created directory: if `rel` does not exist in base
        // Postgres, record it in `known_empty_base_prefixes` so subsequent shell writes/stats/ls
        // inside `rel/...` run with 0 SQL round trips!
        if let Ok(stat) = self
            .handle
            .store()
            .stat_path_or_dir(self.handle.workspace_id(), rel)
            .await
        {
            let mut st = self.lock_state();
            st.cache_stat(rel.to_string(), stat);
        }
        Ok(())
    }

    pub fn shell_remove_vdir(&self, abs: &str, recursive: bool) -> bool {
        let mut st = self.lock_state();
        if recursive {
            let dir_prefix = if abs == "/" {
                "/".to_string()
            } else {
                format!("{abs}/")
            };
            let before = st.virtual_dirs.len();
            st.virtual_dirs
                .retain(|d| d == "/" || (d != abs && !d.starts_with(&dir_prefix)));
            st.virtual_dirs.len() != before
        } else if abs != "/" {
            st.virtual_dirs.remove(abs)
        } else {
            false
        }
    }

    pub async fn shell_stat(&self, abs: &str) -> Result<Option<ShellStatInfo>, BrainFsError> {
        if abs == "/" {
            return Ok(Some(ShellStatInfo::dir()));
        }

        {
            let st = self.lock_state();
            if st.virtual_dirs.contains(abs) && self.handle.policy().check_read_dir(abs).is_ok() {
                return Ok(Some(ShellStatInfo::dir()));
            }
        }

        if self.handle.projections().may_overlap(abs) {
            let proj_entries = self.handle.projections().list_all().await?;
            let dir_pfx = format!("{abs}/");
            let mut has_proj_child = false;
            for pe in proj_entries {
                let p_abs = if pe.path.starts_with('/') {
                    pe.path
                } else {
                    format!("/{}", pe.path)
                };
                if !self.handle.policy().is_readable_abs(&p_abs) {
                    continue;
                }
                if p_abs == abs {
                    let mode = if pe.executable {
                        0o555
                    } else if pe.writable {
                        0o644
                    } else {
                        0o444
                    };
                    return Ok(Some(ShellStatInfo {
                        kind: ShellEntryKind::File,
                        byte_size: pe.byte_size,
                        mode,
                    }));
                }
                if p_abs.starts_with(&dir_pfx) {
                    has_proj_child = true;
                }
            }
            if has_proj_child {
                return Ok(Some(ShellStatInfo::dir()));
            }
        }

        let rel = abs.trim_start_matches('/');
        let can_read_file = self.handle.policy().is_readable_abs(abs);
        let can_read_dir = self.handle.policy().check_read_dir(abs).is_ok();
        if !can_read_file && !can_read_dir {
            return Ok(None);
        }

        let (copy_ref, has_deleted_child, is_deleted_exact) = {
            let st = self.lock_state();
            let mut copy_ref = None;
            let mut is_deleted_exact = false;
            if let Some(ov) = st.overlay.get(rel) {
                match ov {
                    OverlayEntry::Present {
                        bytes,
                        mode,
                        symlink_target,
                        ..
                    } => {
                        if can_read_file {
                            return Ok(Some(ShellStatInfo {
                                kind: if symlink_target.is_some() {
                                    ShellEntryKind::Symlink
                                } else {
                                    ShellEntryKind::File
                                },
                                byte_size: bytes.len() as u64,
                                mode: (*mode as u32) & 0o7777,
                            }));
                        }
                        return Ok(None);
                    }
                    OverlayEntry::CopyOrRenameRef {
                        from_path, mode, ..
                    } => {
                        copy_ref = Some((from_path.clone(), *mode));
                    }
                    OverlayEntry::Deleted => {
                        is_deleted_exact = true;
                    }
                }
            }

            if copy_ref.is_none() && can_read_dir {
                let pfx = format!("{rel}/");
                for (k, v) in st.overlay.range(pfx.clone()..) {
                    if !k.starts_with(&pfx) {
                        break;
                    }
                    if !matches!(v, OverlayEntry::Deleted)
                        && self.handle.policy().is_readable_abs(&to_abs_path(k))
                    {
                        return Ok(Some(ShellStatInfo::dir()));
                    }
                }
            }

            let has_deleted_child = st.overlay_has_deleted_under_prefix(rel);

            if copy_ref.is_none()
                && !is_deleted_exact
                && can_read_file
                && let Some((f, _)) = st.read_cache.get(rel)
            {
                return Ok(Some(ShellStatInfo::from_file_entry(f)));
            }

            if copy_ref.is_none() && st.is_known_empty_in_base(rel) {
                return Ok(None);
            }

            if copy_ref.is_none()
                && !self.handle.policy().is_read_restricted()
                && !has_deleted_child
                && let Some(cached) = st.stat_cache.get(rel)
            {
                return Ok(match cached {
                    PathOrDirStat::Missing => None,
                    PathOrDirStat::File(f) => {
                        if is_deleted_exact || !can_read_file {
                            None
                        } else {
                            Some(ShellStatInfo::from_file_entry(f))
                        }
                    }
                    PathOrDirStat::Directory => {
                        if can_read_dir {
                            Some(ShellStatInfo::dir())
                        } else {
                            None
                        }
                    }
                });
            }

            (copy_ref, has_deleted_child, is_deleted_exact)
        };

        if let Some((from_path, mode_override)) = copy_ref {
            if !can_read_file
                || !self
                    .handle
                    .policy()
                    .is_readable_abs(&to_abs_path(&from_path))
            {
                return Ok(None);
            }
            if let Some(mut src) = self.resolve_base_file_entry(&from_path).await? {
                if let Some(m) = mode_override {
                    src.mode = m;
                }
                return Ok(Some(ShellStatInfo::from_file_entry(&src)));
            }
            return Ok(None);
        }

        if self.handle.policy().is_read_restricted() || has_deleted_child {
            let files = self.list_files(Some(abs)).await?;
            if let Some(exact_f) = files.iter().find(|f| f.path == rel) {
                return Ok(Some(ShellStatInfo::from_file_entry(exact_f)));
            }
            if !files.is_empty() {
                return Ok(Some(ShellStatInfo::dir()));
            }
            return Ok(None);
        }

        let stat = self
            .handle
            .store()
            .stat_path_or_dir(self.handle.workspace_id(), rel)
            .await?;
        let out = match &stat {
            PathOrDirStat::Missing => None,
            PathOrDirStat::File(f) => {
                if is_deleted_exact || !can_read_file {
                    None
                } else {
                    Some(ShellStatInfo::from_file_entry(f))
                }
            }
            PathOrDirStat::Directory => {
                if can_read_dir {
                    Some(ShellStatInfo::dir())
                } else {
                    None
                }
            }
        };
        let mut st = self.lock_state();
        st.cache_stat(rel.to_string(), stat);
        Ok(out)
    }

    pub async fn shell_read_dir(
        &self,
        abs: &str,
    ) -> Result<Option<Vec<(String, ShellStatInfo)>>, BrainFsError> {
        let Some(root_stat) = self.shell_stat(abs).await? else {
            return Ok(None);
        };
        if root_stat.kind != ShellEntryKind::Directory {
            return Err(BrainFsError::InvalidArgument("not a directory".to_string()));
        }

        let dir_rel = abs.trim_start_matches('/');
        let dir_prefix_rel = if dir_rel.is_empty() {
            String::new()
        } else {
            format!("{dir_rel}/")
        };
        let abs_prefix = if abs == "/" {
            "/".to_string()
        } else {
            format!("{abs}/")
        };

        let mut direct: BTreeMap<String, ShellStatInfo> = BTreeMap::new();

        let (skip_base, use_filtered_fallback) = {
            let st = self.lock_state();
            let skip = !dir_rel.is_empty() && st.is_known_empty_in_base(dir_rel);
            let fallback = self.handle.policy().is_read_restricted()
                || st.overlay_has_deleted_under_prefix(dir_rel);
            (skip, fallback)
        };

        if !skip_base {
            if use_filtered_fallback {
                let merged_files = self
                    .list_files(if dir_rel.is_empty() { None } else { Some(abs) })
                    .await?;
                for f in merged_files {
                    let rest = if dir_prefix_rel.is_empty() {
                        f.path.as_str()
                    } else if let Some(r) = f.path.strip_prefix(&dir_prefix_rel) {
                        r
                    } else {
                        continue;
                    };
                    if rest.is_empty() {
                        continue;
                    }
                    if let Some((sub_name, _)) = rest.split_once('/') {
                        direct
                            .entry(sub_name.to_string())
                            .or_insert_with(ShellStatInfo::dir);
                    } else {
                        direct.insert(rest.to_string(), ShellStatInfo::from_file_entry(&f));
                    }
                }
            } else {
                let base_entries = self
                    .handle
                    .store()
                    .list_dir_entries(self.handle.workspace_id(), dir_rel)
                    .await?;
                for item in base_entries {
                    match item {
                        DirectChildEntry::Directory { name } => {
                            direct.insert(name, ShellStatInfo::dir());
                        }
                        DirectChildEntry::File(f) => {
                            let name = if dir_prefix_rel.is_empty() {
                                f.path.clone()
                            } else {
                                f.path[dir_prefix_rel.len()..].to_string()
                            };
                            direct.insert(name, ShellStatInfo::from_file_entry(&f));
                        }
                    }
                }
            }
        }

        // Layer uncommitted overlay entries when we didn't already run merged `list_files`
        if !use_filtered_fallback || skip_base {
            let mut pending_copy_refs: Vec<(String, String, Option<i32>)> = Vec::new();
            {
                let st = self.lock_state();
                let iter: Box<dyn Iterator<Item = (&String, &OverlayEntry)>> =
                    if dir_prefix_rel.is_empty() {
                        Box::new(st.overlay.iter())
                    } else {
                        Box::new(
                            st.overlay
                                .range(dir_prefix_rel.clone()..)
                                .take_while(|(k, _)| k.starts_with(&dir_prefix_rel)),
                        )
                    };

                for (ov_rel, ov) in iter {
                    if !self.handle.policy().is_readable_abs(&to_abs_path(ov_rel)) {
                        continue;
                    }
                    let rest = &ov_rel[dir_prefix_rel.len()..];
                    if rest.is_empty() {
                        continue;
                    }
                    if let Some((sub_name, _)) = rest.split_once('/') {
                        if !matches!(ov, OverlayEntry::Deleted) {
                            direct
                                .entry(sub_name.to_string())
                                .or_insert_with(ShellStatInfo::dir);
                        }
                    } else {
                        match ov {
                            OverlayEntry::Deleted => {
                                direct.remove(rest);
                            }
                            OverlayEntry::Present {
                                bytes,
                                mode,
                                symlink_target,
                                ..
                            } => {
                                direct.insert(
                                    rest.to_string(),
                                    ShellStatInfo {
                                        kind: if symlink_target.is_some() {
                                            ShellEntryKind::Symlink
                                        } else {
                                            ShellEntryKind::File
                                        },
                                        byte_size: bytes.len() as u64,
                                        mode: (*mode as u32) & 0o7777,
                                    },
                                );
                            }
                            OverlayEntry::CopyOrRenameRef {
                                from_path, mode, ..
                            } => {
                                pending_copy_refs.push((
                                    rest.to_string(),
                                    from_path.clone(),
                                    *mode,
                                ));
                            }
                        }
                    }
                }
            }

            for (child_name, from_path, mode_override) in pending_copy_refs {
                if self
                    .handle
                    .policy()
                    .is_readable_abs(&to_abs_path(&from_path))
                    && let Some(mut src) = self.resolve_base_file_entry(&from_path).await?
                {
                    if let Some(m) = mode_override {
                        src.mode = m;
                    }
                    direct.insert(child_name, ShellStatInfo::from_file_entry(&src));
                }
            }
        }

        // Layer virtual_dirs (`mkdir`, `/tmp`)
        {
            let st = self.lock_state();
            for vd in &st.virtual_dirs {
                if vd == abs || !vd.starts_with(&abs_prefix) {
                    continue;
                }
                let rest = &vd[abs_prefix.len()..];
                if !rest.is_empty()
                    && !rest.contains('/')
                    && self.handle.policy().check_read_dir(vd).is_ok()
                {
                    direct
                        .entry(rest.to_string())
                        .or_insert_with(ShellStatInfo::dir);
                }
            }
        }

        // Layer projections (`/.tools`, `/.memory`, etc.)
        if self.handle.projections().may_overlap(abs) {
            let proj_entries = self.handle.projections().list_all().await?;
            for pe in proj_entries {
                let p_abs = if pe.path.starts_with('/') {
                    pe.path
                } else {
                    format!("/{}", pe.path)
                };
                if !self.handle.policy().is_readable_abs(&p_abs) || !p_abs.starts_with(&abs_prefix)
                {
                    continue;
                }
                let rest = &p_abs[abs_prefix.len()..];
                if rest.is_empty() {
                    continue;
                }
                if let Some((sub_name, _)) = rest.split_once('/') {
                    direct
                        .entry(sub_name.to_string())
                        .or_insert_with(ShellStatInfo::dir);
                } else {
                    let mode = if pe.executable {
                        0o555
                    } else if pe.writable {
                        0o644
                    } else {
                        0o444
                    };
                    direct.insert(
                        rest.to_string(),
                        ShellStatInfo {
                            kind: ShellEntryKind::File,
                            byte_size: pe.byte_size,
                            mode,
                        },
                    );
                }
            }
        }

        Ok(Some(direct.into_iter().collect()))
    }

    pub async fn shell_read_link(&self, abs: &str) -> Result<Option<String>, BrainFsError> {
        let rel = abs.trim_start_matches('/');
        if !self.handle.policy().is_readable_abs(abs) {
            return Err(BrainFsError::OutsideReadRoots {
                path: abs.to_string(),
            });
        }
        let copy_ref = {
            let st = self.lock_state();
            match st.overlay.get(rel) {
                Some(OverlayEntry::Deleted) => return Ok(None),
                Some(OverlayEntry::Present { symlink_target, .. }) => {
                    return match symlink_target {
                        Some(t) => Ok(Some(t.clone())),
                        None => Err(BrainFsError::InvalidArgument("not a symlink".into())),
                    };
                }
                Some(OverlayEntry::CopyOrRenameRef { from_path, .. }) => Some(from_path.clone()),
                None => None,
            }
        };

        let target_rel = copy_ref.as_deref().unwrap_or(rel);
        let Some(entry) = self.resolve_base_file_entry(target_rel).await? else {
            return Ok(None);
        };
        match entry.symlink_target {
            Some(t) => Ok(Some(t)),
            None => Err(BrainFsError::InvalidArgument("not a symlink".into())),
        }
    }

    /// Lists merged workspace + uncommitted turn overlay files visible under `read_roots`.
    pub async fn list_files(
        &self,
        raw_prefix: Option<&str>,
    ) -> Result<Vec<FileEntry>, BrainFsError> {
        let prefix = match raw_prefix {
            Some(p) => self.handle.policy().check_read_dir(p)?,
            None => String::new(),
        };
        let skip_base = {
            let st = self.lock_state();
            !prefix.is_empty() && st.is_known_empty_in_base(&prefix)
        };
        let base_files = if skip_base {
            Vec::new()
        } else {
            self.handle
                .store()
                .list_files(
                    self.handle.workspace_id(),
                    if prefix.is_empty() {
                        None
                    } else {
                        Some(&prefix)
                    },
                )
                .await?
        };

        let overlay_snapshot = {
            let st = self.lock_state();
            st.overlay.clone()
        };

        let mut by_path: BTreeMap<String, FileEntry> = BTreeMap::new();
        {
            let mut st = self.lock_state();
            for f in base_files {
                if self.handle.policy().is_readable_abs(&to_abs_path(&f.path)) {
                    st.expected_hashes
                        .entry(f.path.clone())
                        .or_insert_with(|| Some(f.sha256.clone()));
                    by_path.insert(f.path.clone(), f);
                }
            }
        }
        let base_by_path = by_path.clone();

        for (rel, ov) in &overlay_snapshot {
            let matches_prefix = prefix.is_empty()
                || rel == &prefix
                || rel
                    .strip_prefix(prefix.as_str())
                    .is_some_and(|rest| rest.starts_with('/'));
            if !matches_prefix || !self.handle.policy().is_readable_abs(&to_abs_path(rel)) {
                continue;
            }
            match ov {
                OverlayEntry::Deleted => {
                    by_path.remove(rel);
                }
                OverlayEntry::Present {
                    bytes,
                    mode,
                    symlink_target,
                    ..
                } => {
                    by_path.insert(
                        rel.clone(),
                        FileEntry {
                            workspace_id: self.handle.workspace_id().to_string(),
                            path: rel.clone(),
                            sha256: sha256_hex(bytes),
                            byte_size: bytes.len() as u64,
                            mode: *mode,
                            symlink_target: symlink_target.clone(),
                            commit_id: 0,
                            updated_at: chrono::Utc::now(),
                        },
                    );
                }
                OverlayEntry::CopyOrRenameRef {
                    from_path, mode, ..
                } => {
                    if !self
                        .handle
                        .policy()
                        .is_readable_abs(&to_abs_path(from_path))
                    {
                        continue;
                    }
                    if let Some(src) = base_by_path.get(from_path).cloned() {
                        by_path.insert(
                            rel.clone(),
                            FileEntry {
                                path: rel.clone(),
                                mode: mode.unwrap_or(src.mode),
                                ..src
                            },
                        );
                    } else if let Some(src) = self.resolve_base_file_entry(from_path).await? {
                        by_path.insert(
                            rel.clone(),
                            FileEntry {
                                path: rel.clone(),
                                mode: mode.unwrap_or(src.mode),
                                ..src
                            },
                        );
                    }
                }
            }
        }

        Ok(by_path.into_values().collect())
    }

    /// Flushes a mid-turn checkpoint (`checkpoint_seq >= 1`, `is_checkpoint = true`) if dirty
    /// paths exist and at least `K2` (`3,000` ms) elapsed since the last checkpoint.
    pub async fn checkpoint_if_due(
        &self,
        force: bool,
    ) -> Result<Option<CommitTurnOutcome>, BrainFsError> {
        let _commit_guard = self.commit_lock.lock().await;
        {
            let st = self.lock_state();
            if st.committed_outcome.is_some() {
                return Err(BrainFsError::InvalidArgument(
                    "turn has already been committed; begin a new turn".to_string(),
                ));
            }
        }

        if let Some(outcome) = self.reconcile_in_flight_checkpoint().await? {
            let st = self.lock_state();
            if !st.dirty_since_checkpoint || st.overlay.is_empty() {
                return Ok(Some(outcome));
            }
        }

        let (
            need_seq_lookup,
            session_id,
            turn_id,
            missing_paths,
            mut pre_checkpoint_hashes,
            overlay_snap,
        ) = {
            let st = self.lock_state();
            if !st.dirty_since_checkpoint || st.overlay.is_empty() {
                return Ok(None);
            }
            if !force
                && let Some(last) = st.last_checkpoint_at
                && last.elapsed() < StdDuration::from_millis(K2_CHECKPOINT_INTERVAL_MS)
            {
                return Ok(None);
            }
            let missing: Vec<String> = st
                .overlay
                .iter()
                .filter_map(|(path, entry)| match entry {
                    OverlayEntry::Present {
                        renamed_from: None, ..
                    } if !st.expected_hashes.contains_key(path) => Some(path.clone()),
                    _ => None,
                })
                .collect();
            (
                st.checkpoint_seq == 0,
                st.session_id.clone(),
                st.turn_id.clone(),
                missing,
                st.expected_hashes.clone(),
                st.overlay.clone(),
            )
        };

        let seq = if need_seq_lookup {
            let existing_max = self
                .handle
                .store()
                .max_checkpoint_seq(self.handle.workspace_id(), &session_id, &turn_id)
                .await?;
            let mut st = self.lock_state();
            if st.checkpoint_seq == 0 {
                st.checkpoint_seq = existing_max;
            }
            st.checkpoint_seq + 1
        } else {
            self.lock_state().checkpoint_seq + 1
        };

        if !missing_paths.is_empty() {
            let found = self
                .handle
                .store()
                .get_file_hashes_batch(self.handle.workspace_id(), &missing_paths)
                .await?;
            for p in missing_paths {
                pre_checkpoint_hashes.insert(p.clone(), found.get(&p).cloned());
            }
        }

        let (mutations, inline_blobs) = self
            .build_raw_mutations(&overlay_snap, &pre_checkpoint_hashes, true)
            .await?;
        {
            let mut st = self.lock_state();
            st.in_flight_checkpoint = Some(InFlightCheckpoint {
                seq,
                mutations,
                inline_blobs,
                overlay_snapshot: overlay_snap,
                pre_checkpoint_hashes,
            });
        }
        self.reconcile_in_flight_checkpoint().await
    }

    async fn reconcile_in_flight_checkpoint(
        &self,
    ) -> Result<Option<CommitTurnOutcome>, BrainFsError> {
        let inflight_req = {
            let st = self.lock_state();
            st.in_flight_checkpoint.as_ref().map(|inf| {
                (
                    inf.seq,
                    inf.mutations.clone(),
                    inf.inline_blobs.clone(),
                    st.session_id.clone(),
                    st.turn_id.clone(),
                    st.base_commit_id,
                )
            })
        };
        let Some((seq, mutations, inline_blobs, session_id, turn_id, base_commit_id)) =
            inflight_req
        else {
            return Ok(None);
        };

        let outcome = match self
            .handle
            .store()
            .stage_and_commit_turn(
                CommitTurnInput {
                    workspace_id: self.handle.workspace_id().to_string(),
                    session_id,
                    turn_id,
                    checkpoint_seq: seq,
                    is_checkpoint: true,
                    message: format!("checkpoint {seq}"),
                    default_max_bytes: self.handle.max_bytes(),
                    mutations,
                    base_commit_id,
                },
                inline_blobs,
            )
            .await
        {
            Ok(out) => out,
            Err(err @ BrainFsError::CasConflict { .. })
            | Err(err @ BrainFsError::QuotaExceeded { .. })
            | Err(err @ BrainFsError::PathClaimed { .. })
            | Err(err @ BrainFsError::InvalidArgument(_))
            | Err(err @ BrainFsError::NotFound { .. }) => {
                let mut st = self.lock_state();
                st.in_flight_checkpoint = None;
                return Err(err);
            }
            Err(err) => {
                return Err(err);
            }
        };

        let mut st = self.lock_state();
        let Some(inflight) = st.in_flight_checkpoint.take() else {
            return Ok(Some(outcome));
        };
        let pre_checkpoint_hashes = inflight.pre_checkpoint_hashes;
        let snapshot_ref = inflight.overlay_snapshot;
        for (rel, ov) in &snapshot_ref {
            let op_name = overlay_entry_op_name(rel, ov, &pre_checkpoint_hashes);
            st.checkpointed_ops.insert(rel.clone(), op_name.to_string());
            match ov {
                OverlayEntry::Deleted => {
                    st.expected_hashes.insert(rel.clone(), None);
                }
                OverlayEntry::Present {
                    bytes,
                    renamed_from,
                    copy_source,
                    ..
                } => {
                    if let Some(src) = renamed_from
                        && !copy_source
                        && src != rel
                        && !snapshot_ref.contains_key(src)
                    {
                        st.expected_hashes.insert(src.clone(), None);
                    }
                    st.expected_hashes
                        .insert(rel.clone(), Some(sha256_hex(bytes)));
                }
                OverlayEntry::CopyOrRenameRef {
                    from_path,
                    copy_source,
                    ..
                } => {
                    if !copy_source && from_path != rel && !snapshot_ref.contains_key(from_path) {
                        st.expected_hashes.insert(from_path.clone(), None);
                    }
                    let verified_src_sha = pre_checkpoint_hashes.get(from_path).cloned().flatten();
                    st.expected_hashes.insert(rel.clone(), verified_src_sha);
                }
            }
            let unchanged = st.overlay.get(rel).is_some_and(|cur| cur == ov);
            if unchanged {
                st.overlay.remove(rel);
            }
        }

        st.clear_base_caches();
        st.checkpoint_seq = seq;
        st.last_checkpoint_at = Some(Instant::now());
        st.dirty_since_checkpoint = !st.overlay.is_empty();
        Ok(Some(outcome))
    }

    pub async fn commit(
        &self,
        message: impl Into<String>,
    ) -> Result<CommitTurnOutcome, BrainFsError> {
        let _commit_guard = self.commit_lock.lock().await;
        {
            let st = self.lock_state();
            if let Some(existing) = &st.committed_outcome {
                if st.overlay.is_empty() {
                    return Ok(CommitTurnOutcome {
                        idempotent: true,
                        ..existing.clone()
                    });
                }
                return Err(BrainFsError::InvalidArgument(
                    "turn has already been committed; begin a new turn".to_string(),
                ));
            }
        }

        let _ = self.reconcile_in_flight_checkpoint().await?;

        let (session_id, turn_id, base_commit_id, overlay_snap, expected_snap) = {
            let st = self.lock_state();
            (
                st.session_id.clone(),
                st.turn_id.clone(),
                st.base_commit_id,
                st.overlay.clone(),
                st.expected_hashes.clone(),
            )
        };

        let (mutations, inline_blobs) = self
            .build_raw_mutations(&overlay_snap, &expected_snap, false)
            .await?;
        let outcome = self
            .handle
            .store()
            .stage_and_commit_turn(
                CommitTurnInput {
                    workspace_id: self.handle.workspace_id().to_string(),
                    session_id,
                    turn_id,
                    checkpoint_seq: 0,
                    is_checkpoint: false,
                    message: message.into(),
                    default_max_bytes: self.handle.max_bytes(),
                    mutations,
                    base_commit_id,
                },
                inline_blobs,
            )
            .await?;

        let mut st = self.lock_state();
        st.overlay.clear();
        st.checkpointed_ops.clear();
        st.clear_base_caches();
        st.dirty_since_checkpoint = false;
        st.committed_outcome = Some(outcome.clone());
        Ok(outcome)
    }

    async fn build_raw_mutations(
        &self,
        overlay: &BTreeMap<String, OverlayEntry>,
        expected_for_cas: &BTreeMap<String, Option<String>>,
        strict_only_explicit_cas: bool,
    ) -> Result<(Vec<RawMutation>, Vec<(String, Vec<u8>)>), BrainFsError> {
        let explicit_cas_snapshot = if strict_only_explicit_cas {
            Some(self.lock_state().expected_hashes.clone())
        } else {
            None
        };
        let cas_map = explicit_cas_snapshot.as_ref().unwrap_or(expected_for_cas);

        let mut consumed_rename_sources: BTreeSet<String> = BTreeSet::new();
        for ov in overlay.values() {
            match ov {
                OverlayEntry::Present {
                    renamed_from: Some(src),
                    copy_source: false,
                    ..
                } => {
                    consumed_rename_sources.insert(src.clone());
                }
                OverlayEntry::CopyOrRenameRef {
                    from_path,
                    copy_source: false,
                    ..
                } => {
                    consumed_rename_sources.insert(from_path.clone());
                }
                _ => {}
            }
        }

        let mut renames_and_writes = Vec::new();
        let mut deletes = Vec::new();
        let mut inline_blobs: Vec<(String, Vec<u8>)> = Vec::new();
        let mut seen_inline: BTreeSet<String> = BTreeSet::new();

        for (rel, ov) in overlay {
            let expected_entry = cas_map.get(rel);
            let (check_expected, expected_sha256) = match expected_entry {
                Some(opt) => (true, opt.clone()),
                None => (false, None),
            };

            match ov {
                OverlayEntry::Present {
                    bytes,
                    mode,
                    symlink_target,
                    renamed_from,
                    copy_source,
                } => {
                    let (blob_sha, blob_byte_size) = if bytes.len() <= K1_INLINE_BLOB_THRESHOLD {
                        let sha = sha256_hex(bytes);
                        if seen_inline.insert(sha.clone()) {
                            inline_blobs.push((sha.clone(), bytes.clone()));
                        }
                        (sha, bytes.len() as u64)
                    } else {
                        let blob = self
                            .handle
                            .store()
                            .stage_blob(
                                self.handle.workspace_id(),
                                bytes,
                                self.handle.object_store(),
                            )
                            .await?;
                        (blob.sha256, blob.byte_size)
                    };
                    if let Some(src_path) = renamed_from {
                        let (check_source_expected, source_expected_sha256) =
                            match cas_map.get(src_path) {
                                Some(opt) => (true, opt.clone()),
                                None => (false, None),
                            };
                        renames_and_writes.push(RawMutation {
                            op: "rename".to_string(),
                            path: rel.clone(),
                            from_path: Some(src_path.clone()),
                            copy_source: *copy_source,
                            check_expected,
                            expected_sha256,
                            check_source_expected,
                            source_expected_sha256,
                            sha256: Some(blob_sha),
                            byte_size: Some(blob_byte_size),
                            mode: Some(*mode),
                            symlink_target: symlink_target.clone(),
                        });
                    } else {
                        renames_and_writes.push(RawMutation {
                            op: "write".to_string(),
                            path: rel.clone(),
                            from_path: None,
                            copy_source: false,
                            check_expected,
                            expected_sha256,
                            check_source_expected: false,
                            source_expected_sha256: None,
                            sha256: Some(blob_sha),
                            byte_size: Some(blob_byte_size),
                            mode: Some(*mode),
                            symlink_target: symlink_target.clone(),
                        });
                    }
                }
                OverlayEntry::CopyOrRenameRef {
                    from_path,
                    copy_source,
                    mode,
                } => {
                    let (check_source_expected, source_expected_sha256) =
                        match cas_map.get(from_path) {
                            Some(opt) => (true, opt.clone()),
                            None => (false, None),
                        };
                    renames_and_writes.push(RawMutation {
                        op: "rename".to_string(),
                        path: rel.clone(),
                        from_path: Some(from_path.clone()),
                        copy_source: *copy_source,
                        check_expected,
                        expected_sha256,
                        check_source_expected,
                        source_expected_sha256,
                        sha256: None,
                        byte_size: None,
                        mode: *mode,
                        symlink_target: None,
                    });
                }
                OverlayEntry::Deleted => {
                    if !consumed_rename_sources.contains(rel) {
                        deletes.push(RawMutation {
                            op: "delete".to_string(),
                            path: rel.clone(),
                            from_path: None,
                            copy_source: false,
                            check_expected,
                            expected_sha256,
                            check_source_expected: false,
                            source_expected_sha256: None,
                            sha256: None,
                            byte_size: None,
                            mode: None,
                            symlink_target: None,
                        });
                    }
                }
            }
        }

        renames_and_writes.sort_by_key(|m| if m.op == "rename" { 0 } else { 1 });
        renames_and_writes.extend(deletes);
        Ok((renames_and_writes, inline_blobs))
    }
}

fn overlay_entry_op_name(
    path: &str,
    entry: &OverlayEntry,
    expected_hashes: &BTreeMap<String, Option<String>>,
) -> &'static str {
    match entry {
        OverlayEntry::Deleted => "delete",
        OverlayEntry::CopyOrRenameRef { copy_source, .. } => {
            if *copy_source {
                "copy"
            } else {
                "rename"
            }
        }
        OverlayEntry::Present { renamed_from, .. } => {
            if renamed_from.is_some() {
                "rename"
            } else if expected_hashes.get(path).and_then(Option::as_ref).is_some() {
                "modify"
            } else {
                "add"
            }
        }
    }
}

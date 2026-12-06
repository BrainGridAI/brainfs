use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::{Duration as StdDuration, Instant};

use tokio::sync::Mutex as AsyncMutex;

use crate::store::{CommitTurnInput, CommitTurnOutcome, FileEntry, RawMutation};
use crate::vfs::{
    MODE_FILE_DEFAULT, MODE_SYMLINK, PathViolationContext, normalize_rel_path, resolve_symlink_rel,
    sha256_hex, to_abs_path,
};
use crate::{BrainFsError, BrainFsHandle, K2_CHECKPOINT_INTERVAL_MS};

#[derive(Debug, Clone, Default)]
pub struct WriteFileOptions {
    pub mode: Option<i32>,
    pub symlink_target: Option<String>,
    pub expected_sha256: Option<Option<String>>,
}

#[derive(Debug, Clone)]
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

struct TurnState {
    session_id: String,
    turn_id: String,
    overlay: BTreeMap<String, OverlayEntry>,
    expected_hashes: BTreeMap<String, Option<String>>,
    checkpoint_seq: i32,
    last_checkpoint_at: Option<Instant>,
    dirty_since_checkpoint: bool,
    committed_outcome: Option<CommitTurnOutcome>,
}

#[derive(Clone)]
pub struct BrainFsTurn {
    handle: BrainFsHandle,
    state: Arc<AsyncMutex<TurnState>>,
}

impl BrainFsTurn {
    pub(crate) fn new(handle: BrainFsHandle, session_id: String, turn_id: String) -> Self {
        Self {
            handle,
            state: Arc::new(AsyncMutex::new(TurnState {
                session_id,
                turn_id,
                overlay: BTreeMap::new(),
                expected_hashes: BTreeMap::new(),
                checkpoint_seq: 0,
                last_checkpoint_at: None,
                dirty_since_checkpoint: false,
                committed_outcome: None,
            })),
        }
    }

    pub fn handle(&self) -> &BrainFsHandle {
        &self.handle
    }

    pub async fn session_and_turn(&self) -> (String, String) {
        let st = self.state.lock().await;
        (st.session_id.clone(), st.turn_id.clone())
    }

    pub async fn overlay_changes(&self) -> Vec<(String, String)> {
        let st = self.state.lock().await;
        st.overlay
            .iter()
            .map(|(path, entry)| {
                let op = match entry {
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
                        } else if st
                            .expected_hashes
                            .get(path)
                            .and_then(Option::as_ref)
                            .is_some()
                        {
                            "modify"
                        } else {
                            "add"
                        }
                    }
                };
                (op.to_string(), path.clone())
            })
            .collect()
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

        let mut st = self.state.lock().await;
        self.read_rel_locked(&mut st, &rel, 0).await
    }

    async fn read_rel_locked(
        &self,
        st: &mut TurnState,
        rel_path: &str,
        depth: usize,
    ) -> Result<Vec<u8>, BrainFsError> {
        if depth > 16 {
            return Err(BrainFsError::InvalidArgument(format!(
                "symlink recursion depth exceeded at '{rel_path}'"
            )));
        }

        let abs = to_abs_path(rel_path);
        if !self.handle.policy().is_readable_abs(&abs) {
            return Err(BrainFsError::OutsideReadRoots { path: abs });
        }

        if let Some(entry) = st.overlay.get(rel_path).cloned() {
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
                        return Box::pin(self.read_rel_locked(st, &next_rel, depth + 1)).await;
                    }
                    return Ok(bytes);
                }
                OverlayEntry::CopyOrRenameRef { from_path, .. } => {
                    return Box::pin(self.read_rel_locked(st, &from_path, depth + 1)).await;
                }
            }
        }

        let base_opt = self
            .handle
            .store()
            .get_file(self.handle.workspace_id(), rel_path)
            .await?;
        st.expected_hashes
            .entry(rel_path.to_string())
            .or_insert_with(|| base_opt.as_ref().map(|f| f.sha256.clone()));

        let Some(file) = base_opt else {
            return Err(BrainFsError::NotFound {
                path: rel_path.to_string(),
            });
        };

        if let Some(target) = &file.symlink_target {
            let next_rel = resolve_symlink_rel(rel_path, target, PathViolationContext::Read)?;
            return Box::pin(self.read_rel_locked(st, &next_rel, depth + 1)).await;
        }

        self.handle
            .store()
            .read_blob_authorized(
                self.handle.workspace_id(),
                &file.sha256,
                None,
                self.handle.object_store(),
            )
            .await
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

        if let Some(target) = &opts.symlink_target {
            let _ = resolve_symlink_rel(&rel, target, PathViolationContext::Write)?;
        }

        let mut st = self.state.lock().await;
        if let Some(explicit_expected) = opts.expected_sha256 {
            st.expected_hashes.insert(rel.clone(), explicit_expected);
        } else if !st.expected_hashes.contains_key(&rel) {
            let base = self
                .handle
                .store()
                .get_file(self.handle.workspace_id(), &rel)
                .await?;
            st.expected_hashes
                .insert(rel.clone(), base.map(|f| f.sha256));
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
        let mut st = self.state.lock().await;
        if let Some(exp) = expected_sha256 {
            st.expected_hashes.insert(rel.clone(), exp);
        } else if !st.expected_hashes.contains_key(&rel) {
            let base = self
                .handle
                .store()
                .get_file(self.handle.workspace_id(), &rel)
                .await?;
            st.expected_hashes
                .insert(rel.clone(), base.map(|f| f.sha256));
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
        let from_rel = if copy_source {
            self.handle.policy().check_read(from_raw)?
        } else {
            self.handle.policy().check_write(from_raw)?
        };
        let to_rel = self.handle.policy().check_write(to_raw)?;
        let _ = normalize_rel_path(&from_rel, PathViolationContext::Read)?;

        let mut st = self.state.lock().await;
        if let Some(exp) = expected_target_sha256 {
            st.expected_hashes.insert(to_rel.clone(), exp);
        } else if !st.expected_hashes.contains_key(&to_rel) {
            let base_to = self
                .handle
                .store()
                .get_file(self.handle.workspace_id(), &to_rel)
                .await?;
            st.expected_hashes
                .insert(to_rel.clone(), base_to.map(|f| f.sha256));
        }

        if let Some(existing_overlay) = st.overlay.get(&from_rel).cloned() {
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
                    if !copy_source && from_rel != to_rel {
                        st.overlay.insert(from_rel.clone(), OverlayEntry::Deleted);
                    }
                    let origin = renamed_from.or_else(|| {
                        if st
                            .expected_hashes
                            .get(&from_rel)
                            .and_then(Option::as_ref)
                            .is_some()
                        {
                            Some(from_rel)
                        } else {
                            None
                        }
                    });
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

        let base_from = self
            .handle
            .store()
            .get_file(self.handle.workspace_id(), &from_rel)
            .await?;
        let Some(src_file) = base_from else {
            return Err(BrainFsError::NotFound { path: from_rel });
        };
        st.expected_hashes
            .entry(from_rel.clone())
            .or_insert_with(|| Some(src_file.sha256));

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

    /// Lists merged workspace + uncommitted turn overlay files visible under `read_roots`.
    pub async fn list_files(
        &self,
        raw_prefix: Option<&str>,
    ) -> Result<Vec<FileEntry>, BrainFsError> {
        let prefix = match raw_prefix {
            Some(p) => self.handle.policy().check_read_dir(p)?,
            None => String::new(),
        };
        let base_files = self
            .handle
            .store()
            .list_files(
                self.handle.workspace_id(),
                if prefix.is_empty() {
                    None
                } else {
                    Some(&prefix)
                },
            )
            .await?;

        let st = self.state.lock().await;
        let mut by_path: BTreeMap<String, FileEntry> = BTreeMap::new();
        for f in base_files {
            if self.handle.policy().is_readable_abs(&to_abs_path(&f.path)) {
                by_path.insert(f.path.clone(), f);
            }
        }

        for (rel, ov) in &st.overlay {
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
                    if let Some(src) = by_path.get(from_path).cloned() {
                        by_path.insert(
                            rel.clone(),
                            FileEntry {
                                path: rel.clone(),
                                mode: mode.unwrap_or(src.mode),
                                ..src
                            },
                        );
                    } else if let Some(src) = self
                        .handle
                        .store()
                        .get_file(self.handle.workspace_id(), from_path)
                        .await?
                    {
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
        let mut st = self.state.lock().await;
        if !st.dirty_since_checkpoint || st.overlay.is_empty() {
            return Ok(None);
        }
        if !force
            && let Some(last) = st.last_checkpoint_at
            && last.elapsed() < StdDuration::from_millis(K2_CHECKPOINT_INTERVAL_MS)
        {
            return Ok(None);
        }

        let seq = st.checkpoint_seq + 1;
        let mutations = self.build_raw_mutations(&st).await?;
        let outcome = self
            .handle
            .store()
            .commit_turn(CommitTurnInput {
                workspace_id: self.handle.workspace_id().to_string(),
                session_id: st.session_id.clone(),
                turn_id: st.turn_id.clone(),
                checkpoint_seq: seq,
                is_checkpoint: true,
                message: format!("checkpoint {seq}"),
                default_max_bytes: self.handle.max_bytes(),
                mutations,
            })
            .await?;

        // Refresh expected_hashes for subsequent edits in this turn so final commit CAS matches checkpoint
        let overlay_snapshot: Vec<(String, OverlayEntry)> = st
            .overlay
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        for (rel, ov) in overlay_snapshot {
            match ov {
                OverlayEntry::Deleted => {
                    st.expected_hashes.insert(rel, None);
                }
                OverlayEntry::Present { bytes, .. } => {
                    st.expected_hashes.insert(rel, Some(sha256_hex(&bytes)));
                }
                OverlayEntry::CopyOrRenameRef { .. } => {
                    let current = self
                        .handle
                        .store()
                        .get_file(self.handle.workspace_id(), &rel)
                        .await?;
                    st.expected_hashes.insert(rel, current.map(|f| f.sha256));
                }
            }
        }

        st.checkpoint_seq = seq;
        st.last_checkpoint_at = Some(Instant::now());
        st.dirty_since_checkpoint = false;
        Ok(Some(outcome))
    }

    pub async fn commit(
        &self,
        message: impl Into<String>,
    ) -> Result<CommitTurnOutcome, BrainFsError> {
        let mut st = self.state.lock().await;
        let mutations = self.build_raw_mutations(&st).await?;
        let outcome = self
            .handle
            .store()
            .commit_turn(CommitTurnInput {
                workspace_id: self.handle.workspace_id().to_string(),
                session_id: st.session_id.clone(),
                turn_id: st.turn_id.clone(),
                checkpoint_seq: 0,
                is_checkpoint: false,
                message: message.into(),
                default_max_bytes: self.handle.max_bytes(),
                mutations,
            })
            .await?;
        st.dirty_since_checkpoint = false;
        st.committed_outcome = Some(outcome.clone());
        Ok(outcome)
    }

    async fn build_raw_mutations(&self, st: &TurnState) -> Result<Vec<RawMutation>, BrainFsError> {
        let mut consumed_rename_sources: BTreeSet<String> = BTreeSet::new();
        for ov in st.overlay.values() {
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

        for (rel, ov) in &st.overlay {
            let expected_entry = st.expected_hashes.get(rel);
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
                    let blob = self
                        .handle
                        .store()
                        .stage_blob(bytes, self.handle.object_store())
                        .await?;
                    if let Some(src_path) = renamed_from {
                        renames_and_writes.push(RawMutation {
                            op: "rename".to_string(),
                            path: rel.clone(),
                            from_path: Some(src_path.clone()),
                            copy_source: *copy_source,
                            check_expected,
                            expected_sha256,
                            sha256: Some(blob.sha256),
                            byte_size: Some(blob.byte_size),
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
                            sha256: Some(blob.sha256),
                            byte_size: Some(blob.byte_size),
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
                    renames_and_writes.push(RawMutation {
                        op: "rename".to_string(),
                        path: rel.clone(),
                        from_path: Some(from_path.clone()),
                        copy_source: *copy_source,
                        check_expected,
                        expected_sha256,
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
                            sha256: None,
                            byte_size: None,
                            mode: None,
                            symlink_target: None,
                        });
                    }
                }
            }
        }

        // Order renames before standalone writes/deletes so copySource reads see intact sources
        renames_and_writes.sort_by_key(|m| if m.op == "rename" { 0 } else { 1 });
        renames_and_writes.extend(deletes);
        Ok(renames_and_writes)
    }
}

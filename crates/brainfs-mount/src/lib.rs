pub mod budget;
pub mod cache;
#[cfg(target_os = "linux")]
pub mod fuse_linux;
#[cfg(target_os = "macos")]
pub mod nfs_macos;
pub mod sync_watch;

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

use brainfs_core::K1_INLINE_BLOB_THRESHOLD;
use brainfs_core::K4_XATTR_MAX_BYTES;
use brainfs_core::history::CommitEvent;
use brainfs_core::projection::ProjectionEntry;
use brainfs_core::store::FileEntry;
use brainfs_core::vfs::sha256_hex;
use serde::{Deserialize, Serialize};

use crate::budget::{
    MountBudgetConfig, MountBudgetTracker, MountErrno, OpenSlotPermit, RamReservation,
};
use crate::cache::{BlobFetcher, BrainFsIgnore, SingleflightBlobCache};

pub const XATTR_NAMES: &[&str] = &[
    "user.brainfs.sha256",
    "user.brainfs.commit_id",
    "user.brainfs.dirty",
    "user.brainfs.tier",
    "user.brainfs.claim",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenBehaviorFlags {
    pub keep_cache: bool,
    pub direct_io: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MountFileNode {
    pub path: String,
    pub sha256: String,
    pub byte_size: u64,
    pub mode: i32,
    pub symlink_target: Option<String>,
    pub commit_id: i64,
    pub mtime_ns: i64,
    pub dirty: bool,
    pub tier: String,
    pub claim: String,
    pub is_projection: bool,
    pub is_executable_tool: bool,
    #[serde(default)]
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub custom_xattrs: BTreeMap<String, Vec<u8>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum XattrReply {
    Size(usize),
    Data(Vec<u8>),
}

struct OpenHandleEntry {
    path: String,
    pinned_sha256: Option<String>,
    snapshot: RwLock<Vec<u8>>,
    writable: bool,
    dirty_written: bool,
    #[allow(dead_code)]
    flags: OpenBehaviorFlags,
    _open_permit: OpenSlotPermit,
    ram_reservation: RamReservation,
}

struct CoreTreeState {
    workspace_id: String,
    head_commit_id: i64,
    files: BTreeMap<String, MountFileNode>,
    dirty_pins: BTreeMap<String, String>,
    explicit_dirs: BTreeSet<String>,
    deleted_expected: BTreeMap<String, Option<String>>,
    /// The commit of each path that a remote delete or rename removed and that no newer write
    /// has filled again. A save that committed before that removal adds no node for the path.
    removed_at: BTreeMap<String, i64>,
    ignore: BrainFsIgnore,
}

/// The most removals that `removed_at` keeps; past it the oldest go first.
const REMOVED_AT_LIMIT: usize = 4096;

impl CoreTreeState {
    fn note_removed(&mut self, rel: &str, commit_id: i64) {
        self.removed_at.insert(rel.to_string(), commit_id);
        if self.removed_at.len() > REMOVED_AT_LIMIT {
            let oldest = self
                .removed_at
                .iter()
                .min_by_key(|(_, cid)| **cid)
                .map(|(p, _)| p.clone());
            if let Some(p) = oldest {
                self.removed_at.remove(&p);
            }
        }
    }
}

pub struct MountVfsCore {
    budget: Arc<MountBudgetTracker>,
    cache: Arc<SingleflightBlobCache>,
    tree: RwLock<CoreTreeState>,
    handles: RwLock<BTreeMap<u64, OpenHandleEntry>>,
    next_fh: AtomicU64,
}

/// A file that a save of the mount wrote or removed, as its mutation sent it. `deleted` marks a
/// delete, or the source path of a rename.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedFile {
    pub path: String,
    pub sha256: Option<String>,
    pub byte_size: u64,
    pub mode: i32,
    pub symlink_target: Option<String>,
    pub deleted: bool,
}

impl MountVfsCore {
    pub fn new(
        workspace_id: impl Into<String>,
        budget_cfg: MountBudgetConfig,
        fetcher: Arc<dyn BlobFetcher>,
        cache_dir: Option<PathBuf>,
    ) -> Arc<Self> {
        let budget = MountBudgetTracker::new(budget_cfg);
        let cache = Arc::new(SingleflightBlobCache::new(
            Arc::clone(&budget),
            fetcher,
            cache_dir,
        ));
        let mut explicit_dirs = BTreeSet::new();
        explicit_dirs.insert(String::new());

        Arc::new(Self {
            budget,
            cache,
            tree: RwLock::new(CoreTreeState {
                workspace_id: workspace_id.into(),
                head_commit_id: 0,
                files: BTreeMap::new(),
                dirty_pins: BTreeMap::new(),
                explicit_dirs,
                deleted_expected: BTreeMap::new(),
                removed_at: BTreeMap::new(),
                ignore: BrainFsIgnore::default(),
            }),
            handles: RwLock::new(BTreeMap::new()),
            next_fh: AtomicU64::new(1),
        })
    }

    pub fn budget(&self) -> &Arc<MountBudgetTracker> {
        &self.budget
    }

    pub fn cache(&self) -> &Arc<SingleflightBlobCache> {
        &self.cache
    }

    pub fn head_commit_id(&self) -> i64 {
        self.tree
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .head_commit_id
    }

    pub fn workspace_id(&self) -> String {
        self.tree
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .workspace_id
            .clone()
    }

    pub fn set_ignore(&self, ignore: BrainFsIgnore) {
        let mut guard = self.tree.write().unwrap_or_else(|e| e.into_inner());
        guard.ignore = ignore;
    }

    pub fn is_ignored(&self, raw_path: &str) -> bool {
        let rel = normalize_mount_rel(raw_path);
        self.tree
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .ignore
            .is_ignored(&rel)
    }

    pub fn dirty_file_count(&self) -> usize {
        let guard = self.tree.read().unwrap_or_else(|e| e.into_inner());
        let dirty_live = guard
            .files
            .values()
            .filter(|n| n.dirty && !n.is_projection && !guard.ignore.is_ignored(&n.path))
            .count();
        dirty_live + guard.deleted_expected.len()
    }

    pub fn seed_remote_file(
        &self,
        raw_path: &str,
        sha256: &str,
        byte_size: u64,
        mode: i32,
        commit_id: i64,
        mtime_ns: i64,
    ) {
        let rel = normalize_mount_rel(raw_path);
        let tier = if byte_size as usize <= K1_INLINE_BLOB_THRESHOLD {
            "inline".to_string()
        } else {
            "object".to_string()
        };
        let prev_pin = {
            let mut guard = self.tree.write().unwrap_or_else(|e| e.into_inner());
            ensure_parent_dirs(&mut guard.explicit_dirs, &rel);
            if commit_id > guard.head_commit_id {
                guard.head_commit_id = commit_id;
            }
            guard.files.insert(
                rel.clone(),
                MountFileNode {
                    path: rel.clone(),
                    sha256: sha256.to_string(),
                    byte_size,
                    mode,
                    symlink_target: None,
                    commit_id,
                    mtime_ns,
                    dirty: false,
                    tier,
                    claim: String::new(),
                    is_projection: false,
                    is_executable_tool: false,
                    expected_sha256: Some(sha256.to_string()),
                    custom_xattrs: BTreeMap::new(),
                },
            );
            guard.dirty_pins.remove(&rel)
        };
        if let Some(old_sha) = prev_pin {
            self.cache.unpin_blob(&old_sha);
        }
    }

    pub fn set_custom_xattr(
        &self,
        raw_path: &str,
        attr_name: &str,
        value: Vec<u8>,
    ) -> Result<(), MountErrno> {
        let rel = normalize_mount_rel(raw_path);
        let mut guard = self.tree.write().unwrap_or_else(|e| e.into_inner());
        let Some(node) = guard.files.get_mut(&rel) else {
            return Err(MountErrno::Enoent);
        };
        node.custom_xattrs.insert(attr_name.to_string(), value);
        Ok(())
    }

    /// A save of this mount committed `paths` as `commit_id`: their nodes take that commit id.
    /// The event of that commit does not apply here, because the save moved the head past it.
    /// BFS-51 R9: after a save, each saved file reports the commit that holds it. A file that
    /// the mount created has no node yet; the save adds one from the saved content, as a seeded
    /// remote file has, so `user.brainfs.commit_id` answers for it too.
    pub fn note_saved_files(&self, saved: &[SavedFile], commit_id: i64) {
        let now_ns = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| i64::try_from(d.as_nanos()).unwrap_or(i64::MAX))
            .unwrap_or(0);
        let mut guard = self.tree.write().unwrap_or_else(|e| e.into_inner());
        for f in saved {
            let rel = normalize_mount_rel(&f.path);
            if f.deleted {
                // A node that a newer commit or a local edit owns stays.
                if guard
                    .files
                    .get(&rel)
                    .is_some_and(|n| !n.dirty && n.commit_id < commit_id)
                {
                    guard.files.remove(&rel);
                }
                continue;
            }
            let tier = if f.byte_size as usize <= K1_INLINE_BLOB_THRESHOLD {
                "inline"
            } else {
                "object"
            };
            if let Some(node) = guard.files.get_mut(&rel) {
                if node.commit_id >= commit_id {
                    continue;
                }
                node.commit_id = commit_id;
                if node.dirty {
                    continue;
                }
                if let Some(sha256) = &f.sha256 {
                    if &node.sha256 != sha256 {
                        node.mtime_ns = now_ns.max(node.mtime_ns + 1_000_000);
                        node.sha256 = sha256.clone();
                    }
                    node.byte_size = f.byte_size;
                    node.mode = f.mode;
                    node.symlink_target = f.symlink_target.clone();
                    node.tier = tier.to_string();
                    node.expected_sha256 = Some(sha256.clone());
                }
                continue;
            }
            let Some(sha256) = f.sha256.clone() else {
                continue;
            };
            // RR8 FND55: a remote delete or rename newer than this save removed the path.
            if guard
                .removed_at
                .get(&rel)
                .is_some_and(|cid| *cid > commit_id)
            {
                continue;
            }
            ensure_parent_dirs(&mut guard.explicit_dirs, &rel);
            guard.files.insert(
                rel.clone(),
                MountFileNode {
                    path: rel,
                    sha256: sha256.clone(),
                    byte_size: f.byte_size,
                    mode: f.mode,
                    symlink_target: f.symlink_target.clone(),
                    commit_id,
                    mtime_ns: now_ns,
                    dirty: false,
                    tier: tier.to_string(),
                    claim: String::new(),
                    is_projection: false,
                    is_executable_tool: false,
                    expected_sha256: Some(sha256),
                    custom_xattrs: BTreeMap::new(),
                },
            );
        }
    }

    pub fn apply_tree_snapshot(
        &self,
        head_commit_id: i64,
        entries: &[FileEntry],
        projections: &[ProjectionEntry],
        observed_now_ns: i64,
    ) {
        let mut guard = self.tree.write().unwrap_or_else(|e| e.into_inner());
        if head_commit_id > guard.head_commit_id {
            guard.head_commit_id = head_commit_id;
        }

        for entry in entries {
            let rel = normalize_mount_rel(&entry.path);
            ensure_parent_dirs(&mut guard.explicit_dirs, &rel);
            let tier = if entry.byte_size as usize <= K1_INLINE_BLOB_THRESHOLD {
                "inline".to_string()
            } else {
                "object".to_string()
            };

            if let Some(existing) = guard.files.get_mut(&rel) {
                if existing.dirty {
                    continue;
                }
                if existing.sha256 != entry.sha256 {
                    // Advance mtime monotonically ONLY when SHA-256 digest changes
                    existing.mtime_ns = observed_now_ns.max(existing.mtime_ns + 1_000_000);
                    existing.sha256 = entry.sha256.clone();
                }
                existing.byte_size = entry.byte_size;
                existing.mode = entry.mode;
                existing.symlink_target = entry.symlink_target.clone();
                existing.commit_id = entry.commit_id;
                existing.tier = tier;
                existing.expected_sha256 = Some(entry.sha256.clone());
            } else {
                let entry_ns = entry
                    .updated_at
                    .timestamp_nanos_opt()
                    .unwrap_or(observed_now_ns);
                guard.files.insert(
                    rel.clone(),
                    MountFileNode {
                        path: rel,
                        sha256: entry.sha256.clone(),
                        byte_size: entry.byte_size,
                        mode: entry.mode,
                        symlink_target: entry.symlink_target.clone(),
                        commit_id: entry.commit_id,
                        mtime_ns: entry_ns,
                        dirty: false,
                        tier,
                        claim: String::new(),
                        is_projection: false,
                        is_executable_tool: false,
                        expected_sha256: Some(entry.sha256.clone()),
                        custom_xattrs: BTreeMap::new(),
                    },
                );
            }
        }

        for proj in projections {
            let rel = normalize_mount_rel(&proj.path);
            ensure_parent_dirs(&mut guard.explicit_dirs, &rel);
            guard.files.insert(
                rel.clone(),
                MountFileNode {
                    path: rel,
                    sha256: "0".repeat(64),
                    byte_size: proj.byte_size,
                    mode: proj.mode,
                    symlink_target: None,
                    commit_id: head_commit_id,
                    mtime_ns: observed_now_ns,
                    dirty: false,
                    tier: "projection".to_string(),
                    claim: String::new(),
                    is_projection: true,
                    is_executable_tool: proj.executable,
                    expected_sha256: None,
                    custom_xattrs: BTreeMap::new(),
                },
            );
        }
    }

    pub fn apply_remote_commit_event(&self, event: &CommitEvent, observed_now_ns: i64) {
        let mut guard = self.tree.write().unwrap_or_else(|e| e.into_inner());
        if event.commit_id <= guard.head_commit_id {
            return;
        }
        guard.head_commit_id = event.commit_id;

        let written_paths_in_event: BTreeSet<String> = event
            .changes
            .iter()
            .filter(|ch| ch.op != "delete")
            .map(|ch| normalize_mount_rel(&ch.path))
            .collect();

        for ch in &event.changes {
            let rel = normalize_mount_rel(&ch.path);
            if ch.op == "delete" {
                if let Some(existing) = guard.files.get(&rel)
                    && existing.dirty
                {
                    continue;
                }
                guard.files.remove(&rel);
                guard.note_removed(&rel, event.commit_id);
                continue;
            }

            if ch.op == "rename"
                && let Some(prev) = &ch.previous_path
            {
                let prev_rel = normalize_mount_rel(prev);
                if prev_rel != rel && !written_paths_in_event.contains(&prev_rel) {
                    let is_dirty = guard.files.get(&prev_rel).is_some_and(|n| n.dirty);
                    if !is_dirty {
                        guard.files.remove(&prev_rel);
                        guard.note_removed(&prev_rel, event.commit_id);
                    }
                }
            }

            let Some(ref new_sha) = ch.sha256 else {
                continue;
            };
            guard.removed_at.remove(&rel);
            ensure_parent_dirs(&mut guard.explicit_dirs, &rel);
            let tier = if ch.byte_size as usize <= K1_INLINE_BLOB_THRESHOLD {
                "inline".to_string()
            } else {
                "object".to_string()
            };

            if let Some(existing) = guard.files.get_mut(&rel) {
                if existing.dirty {
                    continue;
                }
                if &existing.sha256 != new_sha {
                    existing.mtime_ns = observed_now_ns.max(existing.mtime_ns + 1_000_000);
                    existing.sha256 = new_sha.clone();
                }
                existing.byte_size = ch.byte_size;
                existing.mode = ch.mode;
                existing.symlink_target = ch.symlink_target.clone();
                existing.commit_id = event.commit_id;
                existing.tier = tier;
                existing.expected_sha256 = Some(new_sha.clone());
            } else {
                guard.files.insert(
                    rel.clone(),
                    MountFileNode {
                        path: rel,
                        sha256: new_sha.clone(),
                        byte_size: ch.byte_size,
                        mode: ch.mode,
                        symlink_target: ch.symlink_target.clone(),
                        commit_id: event.commit_id,
                        mtime_ns: observed_now_ns,
                        dirty: false,
                        tier,
                        claim: String::new(),
                        is_projection: false,
                        is_executable_tool: false,
                        expected_sha256: Some(new_sha.clone()),
                        custom_xattrs: BTreeMap::new(),
                    },
                );
            }
        }
    }

    pub fn stat_node(&self, raw_path: &str) -> Result<MountFileNode, MountErrno> {
        let rel = normalize_mount_rel(raw_path);
        let guard = self.tree.read().unwrap_or_else(|e| e.into_inner());
        guard.files.get(&rel).cloned().ok_or(MountErrno::Enoent)
    }

    pub async fn open_file(
        &self,
        raw_path: &str,
        writable: bool,
    ) -> Result<(u64, OpenBehaviorFlags), MountErrno> {
        let rel = normalize_mount_rel(raw_path);
        let node = self.stat_node(&rel)?;
        let open_permit = self.budget.acquire_open_slot()?;

        let flags = if node.is_projection {
            OpenBehaviorFlags {
                keep_cache: false,
                direct_io: true,
            }
        } else {
            OpenBehaviorFlags {
                keep_cache: true,
                direct_io: false,
            }
        };

        let hydrated = if node.is_projection {
            Arc::new(Vec::new())
        } else {
            self.cache.get_or_hydrate(&node.sha256).await?
        };

        let ram_reservation = self.budget.reserve_ram_bytes(hydrated.len() as u64)?;
        if !node.is_projection {
            self.cache.pin_blob(&node.sha256);
        }

        let fh = self.next_fh.fetch_add(1, Ordering::SeqCst);
        let entry = OpenHandleEntry {
            path: rel,
            pinned_sha256: if node.is_projection {
                None
            } else {
                Some(node.sha256)
            },
            snapshot: RwLock::new((*hydrated).clone()),
            writable,
            dirty_written: false,
            flags,
            _open_permit: open_permit,
            ram_reservation,
        };

        let mut hguard = self.handles.write().unwrap_or_else(|e| e.into_inner());
        hguard.insert(fh, entry);
        Ok((fh, flags))
    }

    pub fn create_file(
        &self,
        raw_path: &str,
        mode: i32,
        exclusive: bool,
        now_ns: i64,
    ) -> Result<(u64, OpenBehaviorFlags), MountErrno> {
        let rel = normalize_mount_rel(raw_path);
        let open_permit = self.budget.acquire_open_slot()?;
        let ram_reservation = self.budget.reserve_ram_bytes(0)?;

        let empty_sha = sha256_hex(b"");
        {
            let mut guard = self.tree.write().unwrap_or_else(|e| e.into_inner());
            if guard.files.get(&rel).is_some_and(|n| n.is_projection) {
                return Err(MountErrno::Eacces);
            }
            if exclusive && guard.files.contains_key(&rel) {
                return Err(MountErrno::Eexist);
            }
            let prev_expected = guard
                .files
                .get(&rel)
                .and_then(|n| n.expected_sha256.clone());
            ensure_parent_dirs(&mut guard.explicit_dirs, &rel);
            let ignored = guard.ignore.is_ignored(&rel);
            let head_cid = guard.head_commit_id;
            guard.deleted_expected.remove(&rel);
            guard.files.insert(
                rel.clone(),
                MountFileNode {
                    path: rel.clone(),
                    sha256: empty_sha.clone(),
                    byte_size: 0,
                    mode,
                    symlink_target: None,
                    commit_id: head_cid,
                    mtime_ns: now_ns,
                    dirty: !ignored,
                    tier: if ignored {
                        "local-ignored".to_string()
                    } else {
                        "inline".to_string()
                    },
                    claim: String::new(),
                    is_projection: false,
                    is_executable_tool: false,
                    expected_sha256: prev_expected,
                    custom_xattrs: BTreeMap::new(),
                },
            );
        }

        let _ = self.cache.put_clean_blob(&empty_sha, Vec::new());
        // Pin once for the open handle and once for the uncommitted dirty tree node
        self.cache.pin_blob(&empty_sha);
        self.cache.pin_blob(&empty_sha);
        let prev_tree_pin = {
            let mut tguard = self.tree.write().unwrap_or_else(|e| e.into_inner());
            tguard.dirty_pins.insert(rel.clone(), empty_sha.clone())
        };
        if let Some(old_sha) = prev_tree_pin {
            self.cache.unpin_blob(&old_sha);
        }

        let flags = OpenBehaviorFlags {
            keep_cache: true,
            direct_io: false,
        };
        let fh = self.next_fh.fetch_add(1, Ordering::SeqCst);
        let mut hguard = self.handles.write().unwrap_or_else(|e| e.into_inner());
        hguard.insert(
            fh,
            OpenHandleEntry {
                path: rel,
                pinned_sha256: Some(empty_sha),
                snapshot: RwLock::new(Vec::new()),
                writable: true,
                dirty_written: true,
                flags,
                _open_permit: open_permit,
                ram_reservation,
            },
        );
        Ok((fh, flags))
    }

    pub fn read_handle(&self, fh: u64, offset: u64, size: usize) -> Result<Vec<u8>, MountErrno> {
        let hguard = self.handles.read().unwrap_or_else(|e| e.into_inner());
        let Some(entry) = hguard.get(&fh) else {
            return Err(MountErrno::Enoent);
        };
        let snap = entry.snapshot.read().unwrap_or_else(|e| e.into_inner());
        let start = (offset as usize).min(snap.len());
        let end = start.saturating_add(size).min(snap.len());
        Ok(snap[start..end].to_vec())
    }

    pub fn write_handle(
        &self,
        fh: u64,
        offset: u64,
        data: &[u8],
        now_ns: i64,
    ) -> Result<usize, MountErrno> {
        let mut hguard = self.handles.write().unwrap_or_else(|e| e.into_inner());
        let Some(entry) = hguard.get_mut(&fh) else {
            return Err(MountErrno::Enoent);
        };
        if !entry.writable {
            return Err(MountErrno::Eacces);
        }

        let mut snap = entry.snapshot.write().unwrap_or_else(|e| e.into_inner());
        let end = (offset as usize).saturating_add(data.len());
        let target_len = snap.len().max(end);
        self.budget
            .resize_ram_reservation(&mut entry.ram_reservation, target_len as u64)?;

        if snap.len() < end {
            snap.resize(end, 0);
        }
        snap[offset as usize..end].copy_from_slice(data);
        let new_bytes = snap.clone();
        drop(snap);

        entry.dirty_written = true;
        let path_clone = entry.path.clone();
        let new_sha = sha256_hex(&new_bytes);
        let new_len = new_bytes.len() as u64;
        let _ = self.cache.put_clean_blob(&new_sha, new_bytes);
        // Pin once for the open handle and once for the uncommitted dirty tree node
        self.cache.pin_blob(&new_sha);
        self.cache.pin_blob(&new_sha);
        let prev_pinned = entry.pinned_sha256.replace(new_sha.clone());
        drop(hguard);
        if let Some(old_sha) = prev_pinned {
            self.cache.unpin_blob(&old_sha);
        }

        let prev_tree_pin = {
            let mut tguard = self.tree.write().unwrap_or_else(|e| e.into_inner());
            let ignored = tguard.ignore.is_ignored(&path_clone);
            if let Some(node) = tguard.files.get_mut(&path_clone) {
                if node.sha256 != new_sha {
                    node.mtime_ns = now_ns.max(node.mtime_ns + 1_000_000);
                    node.sha256 = new_sha.clone();
                }
                node.byte_size = new_len;
                node.dirty = !ignored;
                node.tier = if ignored {
                    "local-ignored".to_string()
                } else if new_len as usize <= K1_INLINE_BLOB_THRESHOLD {
                    "inline".to_string()
                } else {
                    "object".to_string()
                };
            }
            tguard.dirty_pins.insert(path_clone, new_sha)
        };
        if let Some(old_tree_sha) = prev_tree_pin {
            self.cache.unpin_blob(&old_tree_sha);
        }

        Ok(data.len())
    }

    pub fn release_handle(&self, fh: u64) -> Result<(), MountErrno> {
        let mut hguard = self.handles.write().unwrap_or_else(|e| e.into_inner());
        let Some(entry) = hguard.remove(&fh) else {
            return Err(MountErrno::Enoent);
        };
        if let Some(sha) = &entry.pinned_sha256 {
            self.cache.unpin_blob(sha);
        }
        drop(entry);
        Ok(())
    }

    pub fn listxattr(&self, raw_path: &str, size: usize) -> Result<XattrReply, MountErrno> {
        let rel = normalize_mount_rel(raw_path);
        let guard = self.tree.read().unwrap_or_else(|e| e.into_inner());
        let Some(node) = guard.files.get(&rel) else {
            return Err(MountErrno::Enoent);
        };

        let mut buf = Vec::new();
        for name in XATTR_NAMES {
            buf.extend_from_slice(name.as_bytes());
            buf.push(0);
        }
        for custom_name in node.custom_xattrs.keys() {
            buf.extend_from_slice(custom_name.as_bytes());
            buf.push(0);
        }

        if size == 0 {
            return Ok(XattrReply::Size(buf.len()));
        }
        if size < buf.len() {
            return Err(MountErrno::Erange);
        }
        Ok(XattrReply::Data(buf))
    }

    pub fn getxattr(
        &self,
        raw_path: &str,
        attr_name: &str,
        size: usize,
    ) -> Result<XattrReply, MountErrno> {
        let rel = normalize_mount_rel(raw_path);
        let guard = self.tree.read().unwrap_or_else(|e| e.into_inner());
        let Some(node) = guard.files.get(&rel) else {
            return Err(MountErrno::Enoent);
        };

        let value: Vec<u8> = match attr_name {
            "user.brainfs.sha256" => node.sha256.as_bytes().to_vec(),
            "user.brainfs.commit_id" => node.commit_id.to_string().as_bytes().to_vec(),
            "user.brainfs.dirty" => (if node.dirty { "true" } else { "false" })
                .as_bytes()
                .to_vec(),
            "user.brainfs.tier" => node.tier.as_bytes().to_vec(),
            "user.brainfs.claim" => node.claim.as_bytes().to_vec(),
            other => match node.custom_xattrs.get(other) {
                Some(v) => v.clone(),
                None => return Err(MountErrno::Enodata),
            },
        };

        if value.len() > K4_XATTR_MAX_BYTES {
            return Err(MountErrno::E2big);
        }
        if size == 0 {
            return Ok(XattrReply::Size(value.len()));
        }
        if size < value.len() {
            return Err(MountErrno::Erange);
        }
        Ok(XattrReply::Data(value))
    }
}

pub fn normalize_mount_rel(raw: &str) -> String {
    raw.trim()
        .trim_start_matches('/')
        .trim_end_matches('/')
        .to_string()
}

fn ensure_parent_dirs(dirs: &mut BTreeSet<String>, rel: &str) {
    dirs.insert(String::new());
    let mut parts: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
    if !parts.is_empty() {
        parts.pop();
    }
    let mut acc = String::new();
    for p in parts {
        if !acc.is_empty() {
            acc.push('/');
        }
        acc.push_str(p);
        dirs.insert(acc.clone());
    }
}

pub fn mount_runtime_dir(mountpoint: &Path) -> PathBuf {
    let canonical = std::fs::canonicalize(mountpoint).unwrap_or_else(|_| mountpoint.to_path_buf());
    let digest = sha256_hex(canonical.to_string_lossy().as_bytes());
    std::env::temp_dir().join(format!("brainfs-mnt-{}", &digest[..16]))
}

pub fn mount_control_socket_path(mountpoint: &Path) -> PathBuf {
    mount_runtime_dir(mountpoint).join("control.sock")
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicUsize;

    use async_trait::async_trait;

    use super::*;

    /// BFS-51 R9 (RR1 FND6): a save of a file that the mount created gives it a node with the
    /// save's commit, so its commit_id attribute answers; a save of a known file moves it forward.
    #[test]
    fn a_saved_new_file_reports_its_commit_id() {
        let fetcher = CountingTestFetcher::new(0);
        let core = MountVfsCore::new("kernos", MountBudgetConfig::default(), fetcher, None);
        core.seed_remote_file("/a.txt", &sha256_hex(b"seed"), 4, 0o644, 3, 1000);
        let saved = |path: &str, bytes: &[u8]| SavedFile {
            path: path.to_string(),
            sha256: Some(sha256_hex(bytes)),
            byte_size: bytes.len() as u64,
            mode: 0o644,
            symlink_target: None,
            deleted: false,
        };
        core.note_saved_files(&[saved("new/b.txt", b"fresh"), saved("a.txt", b"next")], 9);
        let read = |p: &str| match core.getxattr(p, "user.brainfs.commit_id", 64) {
            Ok(XattrReply::Data(v)) => String::from_utf8(v).unwrap(),
            other => panic!("{p}: {other:?}"),
        };
        assert_eq!(read("/new/b.txt"), "9");
        assert_eq!(read("/a.txt"), "9");
        let node = core.stat_node("/new/b.txt").unwrap();
        assert_eq!((node.byte_size, node.dirty), (5, false));
        // An older commit never moves a node back.
        core.note_saved_files(&[saved("a.txt", b"next")], 4);
        assert_eq!(read("/a.txt"), "9");
    }

    /// BFS-51 R9 (RR2 FND63, FND64): a save of a known file gives its node the saved content
    /// (size, tier, hash), and a saved delete or rename source removes the node.
    #[test]
    fn a_save_updates_the_node_content_and_removes_deleted_paths() {
        let fetcher = CountingTestFetcher::new(0);
        let core = MountVfsCore::new("kernos", MountBudgetConfig::default(), fetcher, None);
        core.seed_remote_file("/a.txt", &sha256_hex(b"x"), 1, 0o644, 3, 1000);
        core.seed_remote_file("/gone.txt", &sha256_hex(b"g"), 1, 0o644, 3, 1000);
        core.seed_remote_file("/old.txt", &sha256_hex(b"o"), 1, 0o644, 3, 1000);
        let big = vec![7u8; 300_000];
        let file = |path: &str, bytes: &[u8], deleted: bool| SavedFile {
            path: path.to_string(),
            sha256: (!deleted).then(|| sha256_hex(bytes)),
            byte_size: bytes.len() as u64,
            mode: 0o600,
            symlink_target: None,
            deleted,
        };
        core.note_saved_files(
            &[
                file("a.txt", &big, false),
                file("gone.txt", b"", true),
                file("old.txt", b"", true),
                file("new.txt", b"o", false),
            ],
            9,
        );
        let a = core.stat_node("/a.txt").unwrap();
        assert_eq!(a.sha256, sha256_hex(&big));
        assert_eq!(
            a.expected_sha256.as_deref(),
            Some(sha256_hex(&big).as_str())
        );
        assert_eq!(
            (a.byte_size, a.mode, a.tier.as_str()),
            (300_000, 0o600, "object")
        );
        assert!(a.mtime_ns > 1000);
        assert!(core.stat_node("/gone.txt").is_err());
        assert!(core.stat_node("/old.txt").is_err());
        assert_eq!(core.stat_node("/new.txt").unwrap().commit_id, 9);
        // An older save neither removes nor rewrites a node that a newer commit holds.
        core.note_saved_files(&[file("a.txt", b"x", false), file("new.txt", b"", true)], 4);
        assert_eq!(core.stat_node("/a.txt").unwrap().byte_size, 300_000);
        assert!(core.stat_node("/new.txt").is_ok());
    }

    /// BFS-51 R9 (RR8 FND55): a save whose commit is older than a remote delete that the mount
    /// already applied adds no node for the deleted path; a newer save does.
    #[test]
    fn a_save_older_than_a_remote_delete_does_not_bring_the_path_back() {
        let fetcher = CountingTestFetcher::new(0);
        let core = MountVfsCore::new("kernos", MountBudgetConfig::default(), fetcher, None);
        let delete = |commit_id: i64, path: &str| brainfs_core::history::CommitEvent {
            commit_id,
            workspace_id: "kernos".to_string(),
            session_id: "remote".to_string(),
            turn_id: format!("t{commit_id}"),
            message: "delete".to_string(),
            created_at: chrono::Utc::now(),
            changes: vec![brainfs_core::history::CommitChange {
                commit_id,
                workspace_id: "kernos".to_string(),
                path: path.to_string(),
                previous_path: None,
                op: "delete".to_string(),
                sha256: None,
                previous_sha256: Some(sha256_hex(b"fresh")),
                mode: 0o644,
                symlink_target: None,
                byte_size: 0,
            }],
        };
        let saved = |path: &str| SavedFile {
            path: path.to_string(),
            sha256: Some(sha256_hex(b"fresh")),
            byte_size: 5,
            mode: 0o644,
            symlink_target: None,
            deleted: false,
        };
        // The save committed at 5; the catch-up applied a remote delete at 6 before the save
        // reached its bookkeeping.
        core.apply_remote_commit_event(&delete(6, "new.txt"), 1000);
        core.note_saved_files(&[saved("new.txt")], 5);
        assert!(core.stat_node("/new.txt").is_err());
        // A save newer than the delete makes the path again.
        core.note_saved_files(&[saved("new.txt")], 7);
        assert_eq!(core.stat_node("/new.txt").unwrap().commit_id, 7);
    }

    struct CountingTestFetcher {
        blobs: RwLock<BTreeMap<String, Vec<u8>>>,
        fetches: AtomicUsize,
        delay_ms: u64,
    }

    impl CountingTestFetcher {
        fn new(delay_ms: u64) -> Arc<Self> {
            Arc::new(Self {
                blobs: RwLock::new(BTreeMap::new()),
                fetches: AtomicUsize::new(0),
                delay_ms,
            })
        }

        fn insert(&self, bytes: &[u8]) -> String {
            let sha = sha256_hex(bytes);
            self.blobs
                .write()
                .unwrap()
                .insert(sha.clone(), bytes.to_vec());
            sha
        }
    }

    #[async_trait]
    impl BlobFetcher for CountingTestFetcher {
        async fn fetch_blob(&self, sha256: &str) -> Result<Vec<u8>, MountErrno> {
            self.fetches.fetch_add(1, Ordering::SeqCst);
            if self.delay_ms > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(self.delay_ms)).await;
            }
            self.blobs
                .read()
                .unwrap()
                .get(sha256)
                .cloned()
                .ok_or(MountErrno::Enoent)
        }
    }

    #[tokio::test]
    async fn singleflight_coalesces_16_opens_and_preserves_open_snapshot_and_mtime() {
        let fetcher = CountingTestFetcher::new(25);
        let d1 = fetcher.insert(b"version-one-content");
        let d2 = fetcher.insert(b"version-two-updated");

        let core = MountVfsCore::new(
            "kernos",
            MountBudgetConfig::default(),
            fetcher.clone(),
            None,
        );
        let t1 = 1_700_000_000_000_000_000i64;
        core.seed_remote_file("/src/lib.rs", &d1, 19, 0o644, 1, t1);

        let mut tasks = Vec::new();
        for _ in 0..16 {
            let c = Arc::clone(&core);
            tasks.push(tokio::spawn(async move {
                c.open_file("/src/lib.rs", false).await
            }));
        }
        let mut handles = Vec::new();
        for t in tasks {
            let (fh, flags) = t.await.unwrap().unwrap();
            assert!(flags.keep_cache);
            assert!(!flags.direct_io);
            handles.push(fh);
        }

        assert_eq!(fetcher.fetches.load(Ordering::SeqCst), 1);

        let fh1 = handles[0];
        for fh in handles.into_iter().skip(1) {
            core.release_handle(fh).unwrap();
        }

        // Simulate remote SSE update replacing /src/lib.rs with d2 while fh1 stays open
        let ev = CommitEvent {
            commit_id: 2,
            workspace_id: "kernos".to_string(),
            session_id: "remote".to_string(),
            turn_id: "t2".to_string(),
            message: "update".to_string(),
            created_at: chrono::Utc::now(),
            changes: vec![brainfs_core::history::CommitChange {
                commit_id: 2,
                workspace_id: "kernos".to_string(),
                path: "src/lib.rs".to_string(),
                previous_path: None,
                op: "write".to_string(),
                sha256: Some(d2.clone()),
                previous_sha256: Some(d1.clone()),
                mode: 0o644,
                symlink_target: None,
                byte_size: 19,
            }],
        };
        core.apply_remote_commit_event(&ev, t1 + 5_000_000);

        // fh1 still reads exact bytes of d1!
        let old_bytes = core.read_handle(fh1, 0, 1024).unwrap();
        assert_eq!(old_bytes, b"version-one-content");

        let mtime_after_d2 = core.stat_node("/src/lib.rs").unwrap().mtime_ns;
        assert!(mtime_after_d2 > t1);

        // New open sees d2
        let (fh_new, _) = core.open_file("/src/lib.rs", false).await.unwrap();
        assert_eq!(
            core.read_handle(fh_new, 0, 1024).unwrap(),
            b"version-two-updated"
        );

        // Re-observing unchanged digest d2 leaves mtime unchanged!
        core.apply_remote_commit_event(&ev, t1 + 99_000_000);
        assert_eq!(
            core.stat_node("/src/lib.rs").unwrap().mtime_ns,
            mtime_after_d2
        );

        core.release_handle(fh1).unwrap();
        core.release_handle(fh_new).unwrap();
    }

    #[tokio::test]
    async fn enforces_budgets_and_xattr_bounds() {
        let fetcher = CountingTestFetcher::new(40);
        let d_small = fetcher.insert(b"abcd");
        let d_big = fetcher.insert(&vec![b'x'; 40_000]);
        let d_u1 = fetcher.insert(b"uncached-1");
        let d_u2 = fetcher.insert(b"uncached-2");
        let d_u3 = fetcher.insert(b"uncached-3");

        let cfg = MountBudgetConfig {
            max_open_files: 4,
            max_ram_bytes: 65_536,
            max_cache_bytes: 131_072,
            max_inflight_fetches: 2,
        };
        let core = MountVfsCore::new("kernos", cfg, fetcher, None);
        core.seed_remote_file("/src/app.ts", &d_small, 4, 0o644, 7, 1000);
        core.seed_remote_file("/big-1.bin", &d_big, 40_000, 0o644, 7, 1000);
        core.seed_remote_file("/big-2.bin", &d_big, 40_000, 0o644, 7, 1000);
        core.seed_remote_file("/u1.txt", &d_u1, 10, 0o644, 7, 1000);
        core.seed_remote_file("/u2.txt", &d_u2, 10, 0o644, 7, 1000);
        core.seed_remote_file("/u3.txt", &d_u3, 10, 0o644, 7, 1000);

        // 1. EMFILE on 5th open handle
        let mut fhs = Vec::new();
        for _ in 0..4 {
            fhs.push(core.open_file("/src/app.ts", false).await.unwrap().0);
        }
        assert_eq!(
            core.open_file("/src/app.ts", false).await.unwrap_err(),
            MountErrno::Emfile
        );
        for fh in fhs {
            core.release_handle(fh).unwrap();
        }
        // Recovers on release
        let recovered = core.open_file("/src/app.ts", false).await.unwrap().0;
        core.release_handle(recovered).unwrap();

        // 2. ENOSPC when pinned RAM exceeds 65,536
        let b1 = core.open_file("/big-1.bin", false).await.unwrap().0;
        assert_eq!(
            core.open_file("/big-2.bin", false).await.unwrap_err(),
            MountErrno::Enospc
        );
        core.release_handle(b1).unwrap();

        // 3. EAGAIN on 3rd concurrent uncached fetch when max_inflight_fetches = 2
        let c1 = Arc::clone(&core);
        let c2 = Arc::clone(&core);
        let f1 = tokio::spawn(async move { c1.open_file("/u1.txt", false).await });
        let f2 = tokio::spawn(async move { c2.open_file("/u2.txt", false).await });
        tokio::time::sleep(std::time::Duration::from_millis(8)).await;
        assert_eq!(
            core.open_file("/u3.txt", false).await.unwrap_err(),
            MountErrno::Eagain
        );
        let (h1, _) = f1.await.unwrap().unwrap();
        let (h2, _) = f2.await.unwrap().unwrap();
        core.release_handle(h1).unwrap();
        core.release_handle(h2).unwrap();
        // Subsequent open of /u3.txt now succeeds!
        let (h3, _) = core.open_file("/u3.txt", false).await.unwrap();
        core.release_handle(h3).unwrap();

        // 4. xattrs: size 0, exact 64, ERANGE on 8, E2BIG > 65536
        let XattrReply::Size(list_len) = core.listxattr("/src/app.ts", 0).unwrap() else {
            panic!("expected Size");
        };
        assert!(list_len > 60);
        let XattrReply::Data(sha_val) = core
            .getxattr("/src/app.ts", "user.brainfs.sha256", 64)
            .unwrap()
        else {
            panic!("expected Data");
        };
        assert_eq!(sha_val, d_small.as_bytes());
        assert_eq!(
            core.getxattr("/src/app.ts", "user.brainfs.sha256", 8)
                .unwrap_err(),
            MountErrno::Erange
        );
        core.set_custom_xattr("/src/app.ts", "user.brainfs.oversized", vec![b'z'; 70_000])
            .unwrap();
        assert_eq!(
            core.getxattr("/src/app.ts", "user.brainfs.oversized", 80_000)
                .unwrap_err(),
            MountErrno::E2big
        );

        // 5. Transient fetch failure is NOT permanently cached & dirty blobs survive eviction ([LOW #8], [LOW #10])
        struct FlakyFetcher {
            attempts: AtomicUsize,
            target_sha: String,
        }
        #[async_trait]
        impl BlobFetcher for FlakyFetcher {
            async fn fetch_blob(&self, sha256: &str) -> Result<Vec<u8>, MountErrno> {
                let n = self.attempts.fetch_add(1, Ordering::SeqCst);
                if sha256 == self.target_sha && n == 0 {
                    Err(MountErrno::Eio)
                } else {
                    Ok(b"eventual-ok".to_vec())
                }
            }
        }

        let d_retry = sha256_hex(b"eventual-ok");
        let flaky_fetcher: Arc<dyn BlobFetcher> = Arc::new(FlakyFetcher {
            attempts: AtomicUsize::new(0),
            target_sha: d_retry.clone(),
        });
        let core2 = MountVfsCore::new(
            "kernos",
            MountBudgetConfig {
                max_open_files: 16,
                max_ram_bytes: 262_144,
                max_cache_bytes: 64,
                max_inflight_fetches: 4,
            },
            flaky_fetcher,
            None,
        );
        core2.apply_tree_snapshot(
            5,
            &[FileEntry {
                workspace_id: "kernos".to_string(),
                path: "flaky.txt".to_string(),
                sha256: d_retry.clone(),
                byte_size: 11,
                mode: 0o100644,
                symlink_target: None,
                commit_id: 5,
                updated_at: chrono::Utc::now(),
            }],
            &[ProjectionEntry {
                path: "/mem/injected.txt".to_string(),
                mode: 0o100444,
                byte_size: 0,
                writable: false,
                executable: false,
                description: None,
                input_schema: None,
            }],
            1000,
        );
        // First open fails with Eio
        assert_eq!(
            core2.open_file("/flaky.txt", false).await.unwrap_err(),
            MountErrno::Eio
        );
        // Second open retries and succeeds instead of caching error permanently
        let (fh_ok, _) = core2.open_file("/flaky.txt", false).await.unwrap();
        assert_eq!(core2.read_handle(fh_ok, 0, 64).unwrap(), b"eventual-ok");
        core2.release_handle(fh_ok).unwrap();

        // create_file on a projection path is rejected with Eacces ([LOW #10])
        assert_eq!(
            core2.create_file("/mem/injected.txt", 0o644, false, 2000),
            Err(MountErrno::Eacces)
        );

        // Dirty file blob stays pinned even after handle closes while clean cache evicts/rejects ([LOW #10])
        let (dirty_fh, _) = core2.create_file("/dirty.txt", 0o644, false, 2000).unwrap();
        core2.write_handle(dirty_fh, 0, &[b'D'; 48], 2001).unwrap();
        core2.release_handle(dirty_fh).unwrap();
        // Clean 14-byte blob fits by evicting flaky.txt (11B), keeping dirty.txt (48B + 14B = 62B <= 64B)
        core2
            .cache()
            .put_clean_blob(&sha256_hex(&[b'A'; 14]), vec![b'A'; 14])
            .unwrap();
        // Oversized 60-byte clean blob returns Enospc rather than evicting pinned dirty.txt!
        assert_eq!(
            core2
                .cache()
                .put_clean_blob(&sha256_hex(&[b'C'; 60]), vec![b'C'; 60])
                .unwrap_err(),
            MountErrno::Enospc
        );
        let (reopen_dirty, _) = core2.open_file("/dirty.txt", false).await.unwrap();
        assert_eq!(
            core2.read_handle(reopen_dirty, 0, 64).unwrap(),
            vec![b'D'; 48]
        );
        core2.release_handle(reopen_dirty).unwrap();

        // Stale remote commit event (commit_id <= head_commit_id=5) is ignored ([LOW #10])
        core2.apply_remote_commit_event(
            &brainfs_core::history::CommitEvent {
                commit_id: 3,
                workspace_id: "kernos".to_string(),
                session_id: "s".to_string(),
                turn_id: "t".to_string(),
                message: "stale".to_string(),
                created_at: chrono::Utc::now(),
                changes: vec![brainfs_core::history::CommitChange {
                    commit_id: 3,
                    workspace_id: "kernos".to_string(),
                    path: "flaky.txt".to_string(),
                    previous_path: None,
                    op: "delete".to_string(),
                    sha256: None,
                    previous_sha256: Some(d_retry),
                    mode: 0o644,
                    symlink_target: None,
                    byte_size: 0,
                }],
            },
            3000,
        );
        assert!(core2.stat_node("/flaky.txt").is_ok());
    }
}

use std::collections::{BTreeMap, BTreeSet};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use brainfs_core::history::CommitEvent;
use brainfs_core::projection::ProjectionEntry;
use brainfs_core::vfs::{
    MODE_FILE_DEFAULT, MODE_SYMLINK, PathViolationContext, resolve_symlink_rel, sha256_hex,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{Mutex as AsyncMutex, watch};
use uuid::Uuid;

use crate::budget::{MountBudgetConfig, MountErrno};
use crate::cache::{
    BrainFsIgnore, GatewayRemoteClient, GatewayTokenBundle, RemoteBlobUpload, RemoteMutation,
    RemoteTreeSnapshot,
};
use crate::{MountVfsCore, mount_control_socket_path, mount_runtime_dir};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatus {
    pub ok: bool,
    pub workspace_id: String,
    pub backend: String,
    pub mountpoint: String,
    pub head_commit_id: i64,
    pub dirty_files: usize,
    pub open_files: usize,
    pub pinned_ram_bytes: u64,
    pub cached_bytes: u64,
    /// The quiet period (kernel mounts) or the scan interval (`sync --watch`) in use; 0 when
    /// background saves are off.
    pub auto_sync_ms: u64,
    /// The error of the last background save, or `None` after a successful save.
    pub last_auto_sync_error: Option<String>,
}

/// How a daemon saves local changes in the background.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoSync {
    /// No background save: changes save only on flush, unmount or subcommand exit.
    Off,
    /// `sync --watch`: scan the directory at this interval, because outside writers do not go
    /// through the daemon.
    Scan(Duration),
    /// Kernel mounts: save after this quiet period with no local change.
    Quiet(Duration),
}

impl AutoSync {
    pub fn period_ms(&self) -> u64 {
        match self {
            AutoSync::Off => 0,
            AutoSync::Scan(d) | AutoSync::Quiet(d) => d.as_millis() as u64,
        }
    }
}

/// While local changes keep arriving, a kernel mount still saves at least this often.
pub const AUTO_SYNC_MAX_DEFER: Duration = Duration::from_secs(30);
/// How long a shutdown waits for a background save in progress before the final flush.
pub const AUTO_SYNC_SHUTDOWN_WAIT: Duration = Duration::from_secs(10);
/// The shortest wait before a save that met a busy tree runs again, also with a 1 ms quiet
/// period: each try scans the whole mount.
const AUTO_SYNC_BUSY_RETRY_MIN: Duration = Duration::from_millis(50);
/// The waits after 1, 2, 3, 4, 5 and more failed background saves in a row.
const AUTO_SYNC_RETRY_SECS: [u64; 6] = [1, 2, 4, 8, 16, 30];
/// The runtime file that lists the conflict backups on the mount, as a JSON array of paths.
const CONFLICT_BACKUPS_FILE: &str = "conflict_backups";
/// The most local renames a mount keeps for its next saves; past that, the oldest is dropped.
const LOCAL_RENAMES_MAX: usize = 4096;
/// The first and the longest wait before a deferred remote path that failed to apply tries again.
const DEFERRED_RECONCILE_RETRY_MIN: Duration = Duration::from_millis(100);
const DEFERRED_RECONCILE_RETRY_MAX: Duration = Duration::from_secs(30);

/// The full tree that the reconcile tasks share, or the failure of their last fetch. A failure
/// holds a backoff (100 ms, doubled after each failure in a row, at most 30 s) during which no
/// task fetches again; a successful fetch clears it.
struct ReconcileTreeCache<T> {
    tree: Option<T>,
    failure: Option<ReconcileFailure>,
}

struct ReconcileFailure {
    error: String,
    wait: Duration,
    until: tokio::time::Instant,
}

impl<T> Default for ReconcileTreeCache<T> {
    fn default() -> Self {
        Self {
            tree: None,
            failure: None,
        }
    }
}

impl<T: Clone> ReconcileTreeCache<T> {
    /// The answer without a fetch: the tree while it is at or past `head`, else the last error
    /// while its backoff runs. `None` means fetch.
    fn reuse(
        &self,
        head: i64,
        now: tokio::time::Instant,
        head_of: impl Fn(&T) -> i64,
    ) -> Option<Result<T, String>> {
        if let Some(tree) = self.tree.as_ref()
            && head <= head_of(tree)
        {
            return Some(Ok(tree.clone()));
        }
        match self.failure.as_ref() {
            Some(f) if now < f.until => Some(Err(f.error.clone())),
            _ => None,
        }
    }

    /// Forgets the tree and the failure when `idle` (no reconcile task runs).
    fn release_if(&mut self, idle: bool) {
        if idle {
            self.tree = None;
            self.failure = None;
        }
    }

    /// Keeps the result of a fetch for the next tasks.
    fn record(&mut self, fetched: &Result<T, String>, now: tokio::time::Instant) {
        match fetched {
            Ok(tree) => {
                self.tree = Some(tree.clone());
                self.failure = None;
            }
            Err(error) => {
                let wait = self
                    .failure
                    .as_ref()
                    .map_or(DEFERRED_RECONCILE_RETRY_MIN, |f| {
                        (f.wait * 2).min(DEFERRED_RECONCILE_RETRY_MAX)
                    });
                self.failure = Some(ReconcileFailure {
                    error: error.clone(),
                    wait,
                    until: now + wait,
                });
            }
        }
    }
}
const FLUSH_BUSY_ERROR: &str =
    "concurrent rename or hydration modified workspace during flush; retry flush";

/// The result of one background save.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AutoSyncOutcome {
    Committed,
    Nothing,
    /// A rename or a lazy download changed the tree during the scan: try again soon.
    Busy,
    ConflictResolved,
    Failed(String),
}

/// When the next background save of a kernel mount is due.
#[derive(Debug, Default)]
pub(crate) struct SaveSchedule {
    activity_gen: u64,
    saved_gen: u64,
    last_activity: Option<tokio::time::Instant>,
    first_unsaved_at: Option<tokio::time::Instant>,
    retry_at: Option<tokio::time::Instant>,
    failures: usize,
    last_error: Option<String>,
}

impl SaveSchedule {
    fn note_activity(&mut self, now: tokio::time::Instant) {
        self.activity_gen = self.activity_gen.saturating_add(1);
        self.last_activity = Some(now);
        if self.first_unsaved_at.is_none() {
            self.first_unsaved_at = Some(now);
        }
    }

    fn pending(&self) -> bool {
        self.activity_gen != self.saved_gen
    }

    /// The time the next save starts, or `None` when no local change waits.
    fn due_at(&self, quiet: Duration) -> Option<tokio::time::Instant> {
        if !self.pending() {
            return None;
        }
        let mut due = self.last_activity? + quiet;
        if let Some(first) = self.first_unsaved_at {
            due = due.min(first + AUTO_SYNC_MAX_DEFER);
        }
        if let Some(retry) = self.retry_at {
            due = due.max(retry);
        }
        Some(due)
    }

    /// Starts a save and returns the activity generation it covers.
    fn begin_save(&mut self, now: tokio::time::Instant, quiet: Duration) -> u64 {
        // A save that the 30 s limit started while changes still arrive opens the next window
        // now, so saves keep a 30 s rhythm during long activity.
        let still_active = self.last_activity.is_some_and(|last| last + quiet > now);
        self.first_unsaved_at = if still_active { Some(now) } else { None };
        self.retry_at = None;
        self.activity_gen
    }

    fn finish_save(
        &mut self,
        started_gen: u64,
        outcome: &AutoSyncOutcome,
        now: tokio::time::Instant,
        quiet: Duration,
    ) {
        match outcome {
            AutoSyncOutcome::Committed
            | AutoSyncOutcome::Nothing
            | AutoSyncOutcome::ConflictResolved => self.mark_saved(started_gen),
            AutoSyncOutcome::Busy => {
                self.retry_at = Some(now + quiet.max(AUTO_SYNC_BUSY_RETRY_MIN));
            }
            AutoSyncOutcome::Failed(err) => {
                let wait = AUTO_SYNC_RETRY_SECS[self.failures.min(AUTO_SYNC_RETRY_SECS.len() - 1)];
                self.failures = self.failures.saturating_add(1);
                self.retry_at = Some(now + Duration::from_secs(wait));
                self.last_error = Some(err.clone());
                if self.first_unsaved_at.is_none() {
                    self.first_unsaved_at = Some(now);
                }
            }
        }
    }

    /// Records the result of one save of the `sync --watch` scan loop, which uses no quiet
    /// period: it sets the `lastAutoSyncError` that `brainfs status` shows.
    fn record_scan_outcome(&mut self, outcome: &AutoSyncOutcome) {
        match outcome {
            AutoSyncOutcome::Failed(err) => self.last_error = Some(err.clone()),
            AutoSyncOutcome::Busy => {}
            _ => self.last_error = None,
        }
    }

    /// Records a successful save (background or `brainfs flush`) of every change up to `generation`.
    fn mark_saved(&mut self, generation: u64) {
        self.saved_gen = self.saved_gen.max(generation);
        self.failures = 0;
        self.retry_at = None;
        self.last_error = None;
        if !self.pending() {
            self.first_unsaved_at = None;
        }
    }
}

/// The dirty marker state and the save schedule, under one lock.
#[derive(Debug, Default)]
pub(crate) struct LocalChanges {
    dirty_gen: u64,
    marker_set: bool,
    sched: SaveSchedule,
}

impl LocalChanges {
    /// A real local change. Returns true when the dirty marker file must be written.
    fn note_activity(&mut self, now: tokio::time::Instant) -> bool {
        self.sched.note_activity(now);
        self.keep_dirty()
    }

    /// Keeps the workspace dirty with no effect on the save schedule. Returns true when the
    /// dirty marker file must be written.
    fn keep_dirty(&mut self) -> bool {
        self.dirty_gen = self.dirty_gen.saturating_add(1);
        let write_marker = !self.marker_set;
        self.marker_set = true;
        write_marker
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BaselineEntry {
    sha256: String,
    byte_size: u64,
    mode: i32,
    symlink_target: Option<String>,
    mtime_secs: i64,
    mtime_nsec: u32,
}

#[derive(Debug, Clone)]
struct UnhydratedEntry {
    sha256: String,
    byte_size: u64,
    mode: i32,
    mtime_secs: i64,
    mtime_nsec: u32,
}

type RemoteUpdateHook = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Default)]
struct PathIoState {
    open_writers: BTreeMap<String, usize>,
    /// The path of each open FUSE3 handle that can write, by handle id. A rename moves these
    /// paths together with `open_writers`, so a later release decrements the path the file has
    /// now.
    writer_handles: BTreeMap<u64, String>,
    applying_remote: BTreeSet<String>,
    deferred_remote_sync: BTreeSet<String>,
    /// The local renames since the last save that skipped nothing, in order, as (sequence, from,
    /// to). A save maps each open path back through them and keeps the delete of the path the
    /// file had before, so a rename never commits as a delete alone.
    local_renames: std::collections::VecDeque<(u64, String, String)>,
    next_rename_seq: u64,
    /// The log dropped a rename since the last clean save: a save with an open file then keeps
    /// every tracked path.
    local_renames_overflowed: bool,
    /// The paths with a reconcile task, and whether a later request asks it to apply again.
    reconcile_running: BTreeMap<String, bool>,
    /// Paths that a save skipped because a process holds them open for writing. The close of
    /// the last writer starts a new save, also when that writer wrote nothing.
    waiting_on_close: BTreeSet<String>,
}

#[derive(Default)]
struct PathIoCoord {
    state: Mutex<PathIoState>,
    cvar: Condvar,
}

/// The local content of a path at the time of a conflict. A file is an open handle, so the
/// backup copies it in blocks and holds no copy of its bytes.
#[derive(Debug)]
enum LocalVersion {
    Missing,
    Symlink(String),
    File {
        file: std::fs::File,
        mode: u32,
        stamp: LocalStamp,
    },
}

/// What identifies the local content without its bytes: the inode, the size and the
/// modification time of a file, or the target of a link.
#[derive(Debug, Clone, PartialEq, Eq)]
enum LocalStamp {
    Missing,
    Symlink(String),
    File(u64, u64, i64, u32),
}

impl LocalVersion {
    fn stamp(&self) -> LocalStamp {
        match self {
            LocalVersion::Missing => LocalStamp::Missing,
            LocalVersion::Symlink(target) => LocalStamp::Symlink(target.clone()),
            LocalVersion::File { stamp, .. } => stamp.clone(),
        }
    }
}

fn file_stamp(st: &ConfinedStat) -> LocalStamp {
    LocalStamp::File(st.ino, st.size, st.mtime_secs, st.mtime_nsec)
}

/// True only when `rel` does not exist. Any other lstat error (a permission error, a symlink
/// in a parent directory) is not proof that the local content is gone.
fn local_path_not_found(work_dir: &Path, rel: &str) -> bool {
    std::fs::symlink_metadata(work_dir.join(rel))
        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
}

fn read_local_version(work_dir: &Path, rel: &str) -> Result<LocalVersion, String> {
    match lstat_confined(work_dir, rel) {
        Err(_) if local_path_not_found(work_dir, rel) => Ok(LocalVersion::Missing),
        Err(e) => Err(format!("read the local path failed: {e}")),
        Ok(st) if st.is_symlink => readlink_confined(work_dir, rel)
            .map(|(target, _)| LocalVersion::Symlink(target))
            .map_err(|e| format!("read the local link failed: {e}")),
        Ok(st) if st.is_reg => open_confined_regular_file(work_dir, rel)
            .map(|(file, fstat)| LocalVersion::File {
                file,
                mode: fstat.file_mode() as u32,
                stamp: file_stamp(&fstat),
            })
            .map_err(|e| format!("read the local file failed: {e}")),
        Ok(_) => Err("the local path is not a file or a link".to_string()),
    }
}

/// The stamp of the local content now, read with no file content.
fn read_local_stamp(work_dir: &Path, rel: &str) -> Option<LocalStamp> {
    match lstat_confined(work_dir, rel) {
        Err(_) if local_path_not_found(work_dir, rel) => Some(LocalStamp::Missing),
        Err(_) => None,
        Ok(st) if st.is_symlink => readlink_confined(work_dir, rel)
            .ok()
            .map(|(target, _)| LocalStamp::Symlink(target)),
        Ok(st) if st.is_reg => Some(file_stamp(&st)),
        Ok(_) => None,
    }
}

/// What the close of a writer must start.
struct WriterRelease {
    /// The paths whose remote update waited for this writer: the path, and the paths under it
    /// that no writer holds.
    reconcile: Vec<String>,
    /// A save skipped the path for an open writer.
    wake_save: bool,
}

pub struct OpenWriteGuard<'a> {
    daemon: &'a WorkspaceStagingDaemon,
    rel: String,
}

impl Drop for OpenWriteGuard<'_> {
    fn drop(&mut self) {
        if !self.rel.is_empty() {
            self.daemon.dec_open_write(&self.rel);
        }
    }
}

struct RemoteApplyGuard<'a> {
    daemon: &'a WorkspaceStagingDaemon,
    rel: String,
}

impl Drop for RemoteApplyGuard<'_> {
    /// A remote apply that met this guard marked the path. When no writer holds the path, no
    /// close will clear that mark, so the drop starts the reconcile.
    fn drop(&mut self) {
        let reconcile = {
            let coord = &self.daemon.path_io;
            let mut st = coord.state.lock().unwrap_or_else(|e| e.into_inner());
            let reconcile = WorkspaceStagingDaemon::end_remote_apply_locked(&mut st, &self.rel);
            coord.cvar.notify_all();
            reconcile
        };
        if reconcile {
            self.daemon
                .spawn_deferred_reconcile(std::mem::take(&mut self.rel));
        }
    }
}

pub struct WorkspaceStagingDaemon {
    pub workspace_id: String,
    pub backend_label: String,
    pub user_mountpoint: PathBuf,
    pub work_dir: PathBuf,
    pub runtime_dir: PathBuf,
    pub control_sock_path: PathBuf,
    pub brainfs_exe: PathBuf,
    pub client: GatewayRemoteClient,
    pub core: Arc<MountVfsCore>,
    self_weak: std::sync::OnceLock<std::sync::Weak<Self>>,
    rt_handle: tokio::runtime::Handle,
    baseline: AsyncMutex<BTreeMap<String, BaselineEntry>>,
    unhydrated: Mutex<BTreeMap<String, UnhydratedEntry>>,
    unhydrated_epoch: std::sync::atomic::AtomicU64,
    namespace_lock: RwLock<()>,
    path_io: PathIoCoord,
    changes: Mutex<LocalChanges>,
    save_notify: tokio::sync::Notify,
    save_inflight: AsyncMutex<()>,
    saves_stopping: std::sync::atomic::AtomicBool,
    auto_sync_mode: Mutex<AutoSync>,
    projection_hashes: Mutex<BTreeMap<String, String>>,
    /// Serializes the reads and writes of the `conflict_backups` runtime file.
    conflict_backups_io: Mutex<()>,
    /// The last full tree that a reconcile fetched, or its last failure. Reconcile tasks fetch
    /// one at a time and share both, so many deferred paths cost one full fetch, and while the
    /// gateway fails, one fetch per shared backoff.
    reconcile_tree: tokio::sync::Mutex<ReconcileTreeCache<Arc<crate::cache::RemoteTreeSnapshot>>>,
    authorized_peer_uid: Option<u32>,
    projected_tools: Mutex<BTreeMap<String, ProjectionEntry>>,
    remote_update_hook: Mutex<Option<RemoteUpdateHook>>,
    head_commit: Mutex<i64>,
    shutdown_tx: watch::Sender<bool>,
}

impl WorkspaceStagingDaemon {
    pub async fn initialize(
        gateway_url: &str,
        tokens: GatewayTokenBundle,
        user_mountpoint: PathBuf,
        work_dir: PathBuf,
        backend_label: impl Into<String>,
        budget_cfg: MountBudgetConfig,
        lazy_hydrate: bool,
    ) -> Result<Arc<Self>, String> {
        std::fs::create_dir_all(&user_mountpoint).map_err(|e| {
            format!(
                "create mountpoint '{}' failed: {e}",
                user_mountpoint.display()
            )
        })?;
        std::fs::create_dir_all(&work_dir)
            .map_err(|e| format!("create work_dir '{}' failed: {e}", work_dir.display()))?;

        let runtime_dir = mount_runtime_dir(&user_mountpoint);
        ensure_secure_runtime_dir(&runtime_dir)?;
        let blobs_dir = runtime_dir.join("blobs");
        ensure_secure_subdir(&blobs_dir)?;
        if work_dir.starts_with(&runtime_dir) {
            ensure_secure_subdir(&work_dir)?;
        }
        let control_sock_path = mount_control_socket_path(&user_mountpoint);
        let authorized_peer_uid = if unsafe { libc::geteuid() } == 0 {
            std::env::var("SUDO_UID")
                .ok()
                .and_then(|s| s.trim().parse::<u32>().ok())
                .filter(|&uid| uid > 0)
        } else {
            None
        };

        let client = GatewayRemoteClient::new(gateway_url, tokens)?;
        let snapshot = client.fetch_tree(None).await?;

        let core = MountVfsCore::new(
            &snapshot.workspace_id,
            budget_cfg,
            Arc::new(client.clone()),
            Some(blobs_dir),
        );
        let now_ns = chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0);
        core.apply_tree_snapshot(
            snapshot.head_commit_id,
            &snapshot.entries,
            &snapshot.projections,
            now_ns,
        );

        let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("brainfs"));
        let (shutdown_tx, _) = watch::channel(false);

        let daemon = Arc::new(Self {
            workspace_id: snapshot.workspace_id.clone(),
            backend_label: backend_label.into(),
            user_mountpoint,
            work_dir,
            runtime_dir,
            control_sock_path,
            brainfs_exe: exe,
            client,
            core,
            self_weak: std::sync::OnceLock::new(),
            rt_handle: tokio::runtime::Handle::current(),
            baseline: AsyncMutex::new(BTreeMap::new()),
            unhydrated: Mutex::new(BTreeMap::new()),
            unhydrated_epoch: std::sync::atomic::AtomicU64::new(1),
            namespace_lock: RwLock::new(()),
            path_io: PathIoCoord::default(),
            changes: Mutex::new(LocalChanges::default()),
            save_notify: tokio::sync::Notify::new(),
            save_inflight: AsyncMutex::new(()),
            saves_stopping: std::sync::atomic::AtomicBool::new(false),
            auto_sync_mode: Mutex::new(AutoSync::Off),
            projection_hashes: Mutex::new(BTreeMap::new()),
            conflict_backups_io: Mutex::new(()),
            reconcile_tree: tokio::sync::Mutex::new(ReconcileTreeCache::default()),
            authorized_peer_uid,
            projected_tools: Mutex::new(BTreeMap::new()),
            remote_update_hook: Mutex::new(None),
            head_commit: Mutex::new(snapshot.head_commit_id),
            shutdown_tx,
        });
        let _ = daemon.self_weak.set(Arc::downgrade(&daemon));

        daemon
            .materialize_initial_tree(&snapshot, lazy_hydrate)
            .await?;
        Ok(daemon)
    }

    pub fn set_remote_update_hook(&self, hook: RemoteUpdateHook) {
        *self
            .remote_update_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(hook);
    }

    fn notify_remote_path_updated(&self, rel_path: &str) {
        let hook = self
            .remote_update_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(cb) = hook {
            cb(rel_path);
        }
    }

    pub fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.shutdown_tx.subscribe()
    }

    pub fn trigger_shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
    }

    pub fn head_commit_id(&self) -> i64 {
        *self.head_commit.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn authorized_peer_uid(&self) -> Option<u32> {
        self.authorized_peer_uid
    }

    fn is_sync_in_place(&self) -> bool {
        self.work_dir == self.user_mountpoint
    }

    fn load_persisted_sync_baseline(&self) -> Option<BTreeMap<String, BaselineEntry>> {
        if !self.is_sync_in_place() {
            return None;
        }
        let p = self.runtime_dir.join("sync_baseline.json");
        let text = std::fs::read_to_string(p).ok()?;
        serde_json::from_str::<BTreeMap<String, BaselineEntry>>(&text).ok()
    }

    fn save_persisted_sync_baseline(&self, base: &BTreeMap<String, BaselineEntry>) {
        if !self.is_sync_in_place() {
            return;
        }
        if let Ok(json_bytes) = serde_json::to_vec(base) {
            let tmp = self
                .runtime_dir
                .join(format!(".sync_baseline.tmp.{}", Uuid::new_v4().simple()));
            let dest = self.runtime_dir.join("sync_baseline.json");
            if write_private_runtime_file(&tmp, &json_bytes).is_ok() {
                let _ = std::fs::rename(&tmp, &dest);
            } else {
                let _ = std::fs::remove_file(&tmp);
            }
        }
    }

    fn set_head_commit_id(&self, cid: i64) {
        let mut g = self.head_commit.lock().unwrap_or_else(|e| e.into_inner());
        if cid > *g {
            *g = cid;
        }
    }

    pub fn lookup_projected_tool(&self, raw_path: &str) -> Option<ProjectionEntry> {
        let norm = format!("/{}", raw_path.trim_matches('/'));
        self.projected_tools
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&norm)
            .cloned()
    }

    pub fn unhydrated_size(&self, rel_path: &str) -> Option<u64> {
        let cleaned = rel_path.trim_matches('/');
        self.unhydrated
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(cleaned)
            .map(|u| u.byte_size)
    }

    fn lock_changes(&self) -> std::sync::MutexGuard<'_, LocalChanges> {
        self.changes.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Records a real local change from a kernel handler (a write, a create, a rename, a delete,
    /// or the close of a handle that wrote). It keeps the workspace dirty, moves the quiet
    /// deadline of the background save, and wakes the save scheduler.
    pub fn note_local_activity(&self) {
        {
            let mut st = self.lock_changes();
            if st.note_activity(tokio::time::Instant::now()) {
                let _ =
                    write_private_runtime_file(&self.runtime_dir.join("dirty_marker"), b"dirty");
            }
        }
        self.save_notify.notify_one();
    }

    /// Keeps the workspace dirty without counting as local activity. The save path, the remote
    /// apply and the final flush use it, so they never start or delay a background save.
    pub fn keep_dirty(&self) {
        let mut st = self.lock_changes();
        if st.keep_dirty() {
            let _ = write_private_runtime_file(&self.runtime_dir.join("dirty_marker"), b"dirty");
        }
    }

    fn snapshot_dirty_gen(&self) -> u64 {
        self.lock_changes().dirty_gen
    }

    /// Records a conflict backup. While it is on the mount, the dirty marker stays, so a remount
    /// moves the staging files with the backup to a `preserved-dirty-` directory.
    fn record_conflict_backup(&self, backup_rel: &str) {
        let _io = self
            .conflict_backups_io
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let path = self.runtime_dir.join(CONFLICT_BACKUPS_FILE);
        let mut list = std::fs::read_to_string(&path)
            .map(|text| Self::backup_list_entries(&text))
            .unwrap_or_default();
        list.push(backup_rel.to_string());
        let _ = write_private_runtime_file(&path, Self::backup_list_text(&list).as_bytes());
        self.keep_dirty();
    }

    /// The paths of the `conflict_backups` runtime file. The file is a JSON array of strings, so a
    /// path that holds a newline stays one record. A file of an earlier build has one path on
    /// each line; this reads it too.
    fn backup_list_entries(text: &str) -> Vec<String> {
        serde_json::from_str::<Vec<String>>(text).unwrap_or_else(|_| {
            text.lines()
                .filter(|l| !l.is_empty())
                .map(str::to_string)
                .collect()
        })
    }

    /// The text of the `conflict_backups` runtime file for `list`: a JSON array of strings.
    fn backup_list_text(list: &[String]) -> String {
        serde_json::to_string(list).unwrap_or_else(|_| "[]".to_string())
    }

    /// After a local rename of `from` to `to`, moves each recorded conflict backup at `from` or
    /// under it to its new path. Without it, a renamed backup reads as removed, and a remount
    /// deletes the staging files that hold it. The caller holds `conflict_backups_io` across the
    /// rename, so no check reads the list between the rename and this update.
    fn rename_conflict_backups_locked(&self, from: &str, to: &str) {
        let path = self.runtime_dir.join(CONFLICT_BACKUPS_FILE);
        let Ok(text) = std::fs::read_to_string(&path) else {
            return;
        };
        let list = Self::backup_list_entries(&text);
        let moved = Self::renamed_backup_list(&list, from, to);
        if moved != list {
            let _ = write_private_runtime_file(&path, Self::backup_list_text(&moved).as_bytes());
        }
    }

    /// The backup list with each path at `from` or under it moved to `to`.
    fn renamed_backup_list(list: &[String], from: &str, to: &str) -> Vec<String> {
        let from_prefix = format!("{from}/");
        list.iter()
            .map(|rel| {
                if rel == from {
                    to.to_string()
                } else if let Some(rest) = rel.strip_prefix(&from_prefix) {
                    format!("{to}/{rest}")
                } else {
                    rel.clone()
                }
            })
            .collect()
    }

    /// True while a recorded conflict backup is on the mount. It forgets the backups that the
    /// operator removed.
    pub fn has_conflict_backup(&self) -> bool {
        let _io = self
            .conflict_backups_io
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let path = self.runtime_dir.join(CONFLICT_BACKUPS_FILE);
        let Ok(text) = std::fs::read_to_string(&path) else {
            return false;
        };
        let recorded = Self::backup_list_entries(&text);
        let live: Vec<String> = recorded
            .iter()
            .filter(|rel| lstat_confined(&self.work_dir, rel).is_ok())
            .cloned()
            .collect();
        if live.is_empty() {
            let _ = std::fs::remove_file(&path);
            return false;
        }
        if live.len() != recorded.len() {
            let _ = write_private_runtime_file(&path, Self::backup_list_text(&live).as_bytes());
        }
        true
    }

    fn clear_local_dirty_marker_if_unchanged(&self, expected_gen: u64) {
        if self.has_conflict_backup() {
            return;
        }
        let has_open_writers = !self
            .path_io
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .open_writers
            .is_empty();
        if has_open_writers {
            return;
        }
        let mut st = self.lock_changes();
        if st.dirty_gen == expected_gen {
            let _ = std::fs::remove_file(self.runtime_dir.join("dirty_marker"));
            st.marker_set = false;
        }
    }

    pub fn inc_open_write(&self, rel_path: &str) {
        let cleaned = rel_path.trim_matches('/').to_string();
        if cleaned.is_empty() {
            return;
        }
        let mut st = self.path_io.state.lock().unwrap_or_else(|e| e.into_inner());
        while Self::applying_at_or_under(&st, &cleaned) {
            st = self
                .path_io
                .cvar
                .wait(st)
                .unwrap_or_else(|e| e.into_inner());
        }
        *st.open_writers.entry(cleaned).or_insert(0) += 1;
    }

    pub fn acquire_write_guard(&self, rel_path: &str) -> OpenWriteGuard<'_> {
        let cleaned = rel_path.trim_matches('/').to_string();
        self.inc_open_write(&cleaned);
        OpenWriteGuard {
            daemon: self,
            rel: cleaned,
        }
    }

    /// Count an open FUSE3 handle that can write `rel_path`. Release it with
    /// `dec_open_write_handle(handle)`, which follows the file across a rename.
    pub fn inc_open_write_handle(&self, handle: u64, rel_path: &str) {
        let cleaned = rel_path.trim_matches('/').to_string();
        if cleaned.is_empty() {
            return;
        }
        let mut st = self.path_io.state.lock().unwrap_or_else(|e| e.into_inner());
        while Self::applying_at_or_under(&st, &cleaned) {
            st = self
                .path_io
                .cvar
                .wait(st)
                .unwrap_or_else(|e| e.into_inner());
        }
        *st.open_writers.entry(cleaned.clone()).or_insert(0) += 1;
        st.writer_handles.insert(handle, cleaned);
    }

    /// Release a handle counted by `inc_open_write_handle`, at the path the file has now.
    pub fn dec_open_write_handle(&self, handle: u64) {
        let release = {
            let mut st = self.path_io.state.lock().unwrap_or_else(|e| e.into_inner());
            let Some(rel) = st.writer_handles.remove(&handle) else {
                return;
            };
            Self::release_writer_locked(&mut st, &rel)
        };
        self.after_writer_release(release);
    }

    pub fn dec_open_write(&self, rel_path: &str) {
        let cleaned = rel_path.trim_matches('/');
        if cleaned.is_empty() {
            return;
        }
        let release = {
            let mut st = self.path_io.state.lock().unwrap_or_else(|e| e.into_inner());
            Self::release_writer_locked(&mut st, cleaned)
        };
        // A rename waits until no path guard holds its source.
        self.path_io.cvar.notify_all();
        self.after_writer_release(release);
    }

    /// The path guards (one RPC each, for example an NFSv3 WRITE) on `rel` or a path under it.
    /// Open FUSE3 handles are not path guards: a rename moves them with the file.
    fn path_guards_at_or_under(st: &PathIoState, rel: &str) -> usize {
        let prefix = format!("{rel}/");
        let in_scope = |k: &str| k == rel || k.starts_with(&prefix);
        let mut handles: BTreeMap<&str, usize> = BTreeMap::new();
        for p in st.writer_handles.values().filter(|p| in_scope(p)) {
            *handles.entry(p.as_str()).or_insert(0) += 1;
        }
        st.open_writers
            .iter()
            .filter(|(k, _)| in_scope(k))
            .map(|(k, &c)| c.saturating_sub(handles.get(k.as_str()).copied().unwrap_or(0)))
            .sum()
    }

    /// Wait until no path guard holds `rel` or a path under it. A guard is released at the path
    /// it took, so a rename that ran under it would leave the guard on a path the file left: a
    /// save would then read the moved file while the RPC still writes it.
    fn wait_for_path_guards(coord: &PathIoCoord, rel: &str) {
        let mut st = coord.state.lock().unwrap_or_else(|e| e.into_inner());
        while Self::path_guards_at_or_under(&st, rel) > 0 {
            st = coord.cvar.wait(st).unwrap_or_else(|e| e.into_inner());
        }
    }

    fn after_writer_release(&self, release: WriterRelease) {
        if release.wake_save {
            self.note_local_activity();
        }
        for path in release.reconcile {
            self.spawn_deferred_reconcile(path);
        }
    }

    /// Keeps `rel` dirty after a save skipped it for an open writer, and makes the close of
    /// the last writer start a new save. When no writer holds `rel` now, the save starts at once.
    fn defer_save_until_close(&self, rel: &str) {
        self.keep_dirty();
        let wake_now = {
            let mut st = self.path_io.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.open_writers.get(rel).is_some_and(|&c| c > 0) {
                st.waiting_on_close.insert(rel.to_string());
                false
            } else {
                true
            }
        };
        if wake_now {
            self.note_local_activity();
        }
    }

    /// Drop one writer of `cleaned`, and say what the close of the last writer must start.
    fn release_writer_locked(st: &mut PathIoState, cleaned: &str) -> WriterRelease {
        let dropped_to_zero = if let Some(cnt) = st.open_writers.get_mut(cleaned) {
            if *cnt <= 1 {
                st.open_writers.remove(cleaned);
                true
            } else {
                *cnt -= 1;
                false
            }
        } else {
            false
        };
        let mut reconcile = Vec::new();
        if dropped_to_zero {
            if st.deferred_remote_sync.remove(cleaned) {
                reconcile.push(cleaned.to_string());
            }
            // A remote apply under a directory waits while a rename holds the directory.
            let prefix = format!("{cleaned}/");
            let under: Vec<String> = st
                .deferred_remote_sync
                .range(prefix.clone()..)
                .take_while(|k| k.starts_with(&prefix))
                .filter(|k| !st.open_writers.get(k.as_str()).is_some_and(|&c| c > 0))
                .cloned()
                .collect();
            for k in under {
                st.deferred_remote_sync.remove(&k);
                reconcile.push(k);
            }
        }
        WriterRelease {
            reconcile,
            wake_save: dropped_to_zero && st.waiting_on_close.remove(cleaned),
        }
    }

    /// The paths `rel` had before, newest first, through the local renames since the last
    /// clean save.
    fn rename_chain(log: &[(String, String)], rel: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut p = rel.to_string();
        for (from, to) in log.iter().rev() {
            if p == *to {
                p = from.clone();
            } else if let Some(rest) = p.strip_prefix(&format!("{to}/")) {
                p = format!("{from}/{rest}");
            } else {
                continue;
            }
            out.push(p.clone());
        }
        out
    }

    /// The tracked paths a save must keep as they are while files stay open under new names:
    /// each tracked path an open file had before, and, when another file took such a path, the
    /// tracked paths that file had before too. A save neither deletes nor writes them.
    fn held_rename_paths(
        log: &[(String, String)],
        open_paths: &[String],
        tracked: impl Fn(&str) -> bool,
        on_disk: impl Fn(&str) -> bool,
    ) -> BTreeSet<String> {
        let mut held = BTreeSet::new();
        let mut work: Vec<String> = open_paths.to_vec();
        while let Some(x) = work.pop() {
            for q in Self::rename_chain(log, &x) {
                if tracked(&q) && held.insert(q.clone()) && on_disk(&q) {
                    work.push(q);
                }
            }
        }
        held
    }

    /// The rename log, the open paths, the last rename sequence, and whether the log dropped a
    /// rename.
    fn rename_log_snapshot(&self) -> (Vec<(String, String)>, Vec<String>, u64, bool) {
        let st = self.path_io.state.lock().unwrap_or_else(|e| e.into_inner());
        let log = st
            .local_renames
            .iter()
            .map(|(_, f, t)| (f.clone(), t.clone()))
            .collect();
        let open = st
            .open_writers
            .iter()
            .filter(|&(_, &c)| c > 0)
            .map(|(k, _)| k.clone())
            .collect();
        (log, open, st.next_rename_seq, st.local_renames_overflowed)
    }

    /// A save that skipped nothing committed every rename up to `seq`.
    fn forget_local_renames_through(&self, seq: u64) {
        let mut st = self.path_io.state.lock().unwrap_or_else(|e| e.into_inner());
        while st.local_renames.front().is_some_and(|(s, _, _)| *s <= seq) {
            st.local_renames.pop_front();
        }
        if st.local_renames.is_empty() {
            st.local_renames_overflowed = false;
        }
    }

    /// True when a remote apply holds `rel` or a path under it. A rename of a directory waits
    /// for it, so an apply never writes into a directory that a rename moved.
    fn applying_at_or_under(st: &PathIoState, rel: &str) -> bool {
        if st.applying_remote.contains(rel) {
            return true;
        }
        let prefix = format!("{rel}/");
        st.applying_remote
            .range(prefix.clone()..)
            .next()
            .is_some_and(|k| k.starts_with(&prefix))
    }

    /// True when a writer holds `rel` or a directory above it, for example a rename.
    fn written_at_or_above(st: &PathIoState, rel: &str) -> bool {
        let held = |p: &str| st.open_writers.get(p).is_some_and(|&c| c > 0);
        if held(rel) {
            return true;
        }
        let mut cur = rel;
        while let Some((parent, _)) = cur.rsplit_once('/') {
            if held(parent) {
                return true;
            }
            cur = parent;
        }
        false
    }

    /// Ends a remote apply of `rel`. Returns true when a remote version waits on `rel` and no
    /// writer holds it: no close will clear that mark, so the caller starts the reconcile.
    fn end_remote_apply_locked(st: &mut PathIoState, rel: &str) -> bool {
        st.applying_remote.remove(rel);
        let open = st.open_writers.get(rel).is_some_and(|&c| c > 0);
        !open && st.deferred_remote_sync.remove(rel)
    }

    /// Returns true when the caller must start the reconcile task of `rel`; else the running
    /// task applies again when it ends.
    fn claim_reconcile_locked(st: &mut PathIoState, rel: &str) -> bool {
        if let Some(again) = st.reconcile_running.get_mut(rel) {
            *again = true;
            return false;
        }
        st.reconcile_running.insert(rel.to_string(), false);
        true
    }

    /// Ends one apply of the reconcile task of `rel`. Returns true when a request came during
    /// it, so the task applies again; else the task ends.
    fn finish_reconcile_locked(st: &mut PathIoState, rel: &str) -> bool {
        match st.reconcile_running.get_mut(rel) {
            Some(again) if *again => {
                *again = false;
                true
            }
            _ => {
                st.reconcile_running.remove(rel);
                false
            }
        }
    }

    /// Starts the one reconcile task of `path_owned`, or asks the running one to apply again. The
    /// mark that led here is cleared, so the task tries again after a busy tree or a network error
    /// until the apply ends or the mount stops.
    fn spawn_deferred_reconcile(&self, path_owned: String) {
        let Some(weak) = self.self_weak.get().cloned() else {
            return;
        };
        {
            let mut st = self.path_io.state.lock().unwrap_or_else(|e| e.into_inner());
            if !Self::claim_reconcile_locked(&mut st, &path_owned) {
                return;
            }
        }
        self.rt_handle.spawn(async move {
            let mut wait = DEFERRED_RECONCILE_RETRY_MIN;
            loop {
                let Some(daemon) = weak.upgrade() else {
                    return;
                };
                if daemon
                    .reconcile_deferred_remote_path(&path_owned)
                    .await
                    .is_ok()
                {
                    let again = {
                        let mut st = daemon
                            .path_io
                            .state
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        Self::finish_reconcile_locked(&mut st, &path_owned)
                    };
                    if !again {
                        daemon.release_reconcile_tree_if_idle().await;
                        return;
                    }
                    wait = DEFERRED_RECONCILE_RETRY_MIN;
                    continue;
                }
                drop(daemon);
                tokio::time::sleep(wait).await;
                wait = (wait * 2).min(DEFERRED_RECONCILE_RETRY_MAX);
            }
        });
    }

    /// After a rename of `from` to `to`, move the writer handles of `from` and of every path under
    /// it, with the counts they hold. A path guard (one RPC, or the rename itself) keeps its count
    /// on the path it took, because its drop releases that path. A waiting mark moves with the
    /// file unless a writer still holds the old path.
    fn move_open_writers_locked(st: &mut PathIoState, from: &str, to: &str) {
        let from_prefix = format!("{from}/");
        let remap = |k: &str| -> Option<String> {
            if k == from {
                Some(to.to_string())
            } else {
                k.strip_prefix(&from_prefix)
                    .map(|rest| format!("{to}/{rest}"))
            }
        };
        st.next_rename_seq += 1;
        let seq = st.next_rename_seq;
        st.local_renames
            .push_back((seq, from.to_string(), to.to_string()));
        if st.local_renames.len() > LOCAL_RENAMES_MAX {
            st.local_renames.pop_front();
            st.local_renames_overflowed = true;
        }
        let mut moved: BTreeMap<String, (String, usize)> = BTreeMap::new();
        for rel in st.writer_handles.values_mut() {
            if let Some(new) = remap(rel) {
                moved
                    .entry(rel.clone())
                    .or_insert_with(|| (new.clone(), 0))
                    .1 += 1;
                *rel = new;
            }
        }
        for (old, (new, handles)) in moved {
            let Some(count) = st.open_writers.get_mut(&old) else {
                continue;
            };
            let take = handles.min(*count);
            *count -= take;
            if *count == 0 {
                st.open_writers.remove(&old);
            }
            if take > 0 {
                *st.open_writers.entry(new).or_insert(0) += take;
            }
        }
        let held = |st: &PathIoState, p: &str| st.open_writers.get(p).is_some_and(|&c| c > 0);
        for which in 0..2 {
            let set = if which == 0 {
                &st.deferred_remote_sync
            } else {
                &st.waiting_on_close
            };
            let moving: Vec<String> = set
                .iter()
                .filter(|k| remap(k).is_some() && !held(st, k))
                .cloned()
                .collect();
            let set = if which == 0 {
                &mut st.deferred_remote_sync
            } else {
                &mut st.waiting_on_close
            };
            for old in moving {
                set.remove(&old);
                if let Some(new) = remap(&old) {
                    set.insert(new);
                }
            }
        }
    }

    fn try_begin_remote_apply(&self, rel_path: &str) -> Option<RemoteApplyGuard<'_>> {
        let cleaned = rel_path.trim_matches('/').to_string();
        if cleaned.is_empty() {
            return None;
        }
        let mut st = self.path_io.state.lock().unwrap_or_else(|e| e.into_inner());
        if Self::written_at_or_above(&st, &cleaned) || st.applying_remote.contains(&cleaned) {
            st.deferred_remote_sync.insert(cleaned);
            return None;
        }
        st.applying_remote.insert(cleaned.clone());
        Some(RemoteApplyGuard {
            daemon: self,
            rel: cleaned,
        })
    }

    /// When a writer holds `rel_path` open, mark the remote version for the last close and return
    /// true. The check and the mark hold one lock, so a close cannot fall between them and leave
    /// a mark that no close clears.
    fn defer_remote_sync_for_open_writer(&self, rel_path: &str) -> bool {
        let cleaned = rel_path.trim_matches('/');
        if cleaned.is_empty() {
            return false;
        }
        let mut st = self.path_io.state.lock().unwrap_or_else(|e| e.into_inner());
        if !st.open_writers.get(cleaned).is_some_and(|&c| c > 0) {
            return false;
        }
        st.deferred_remote_sync.insert(cleaned.to_string());
        true
    }

    fn is_projected_rel(&self, rel_path: &str) -> bool {
        let abs = format!("/{}", rel_path.trim_matches('/'));
        self.projected_tools
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(&abs)
    }

    pub fn has_open_write(&self, rel_path: &str) -> bool {
        let cleaned = rel_path.trim_matches('/');
        self.path_io
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .open_writers
            .get(cleaned)
            .is_some_and(|&c| c > 0)
    }

    pub fn clear_unhydrated(&self, rel_path: &str) {
        let cleaned = rel_path.trim_matches('/');
        let mut guard = self.unhydrated.lock().unwrap_or_else(|e| e.into_inner());
        if guard.remove(cleaned).is_some() {
            self.unhydrated_epoch
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    }

    pub fn lock_namespace_read(&self) -> std::sync::RwLockReadGuard<'_, ()> {
        self.namespace_lock
            .read()
            .unwrap_or_else(|e| e.into_inner())
    }

    /// Renames a staging entry. With `noreplace` the rename fails with `EEXIST` when the
    /// destination exists, checked atomically by `renameat2(RENAME_NOREPLACE)` (Linux only;
    /// elsewhere it is `EINVAL`).
    pub fn rename_staging_with_unhydrated(
        &self,
        from_rel: &str,
        to_rel: &str,
        noreplace: bool,
    ) -> std::io::Result<()> {
        use std::os::fd::AsRawFd;

        let from_clean = from_rel.trim_matches('/');
        let to_clean = to_rel.trim_matches('/');
        if from_clean.is_empty() || to_clean.is_empty() {
            return Err(std::io::Error::from_raw_os_error(libc::EINVAL));
        }
        // The guards this rename takes on its own source: `to` under `from` holds one more.
        let own_guards = 1 + usize::from(to_clean.starts_with(&format!("{from_clean}/")));

        loop {
            // Wait for each RPC that writes the source, with no lock held, so it never waits on
            // this rename. A guard that comes in after the wait makes the rename start again.
            Self::wait_for_path_guards(&self.path_io, from_clean);

            // Hold exclusive `namespace_lock` across subtree symlink validation AND `renameat`
            // so no concurrent `symlink` or `rename` can race into the moved subtree!
            let _ns_write = self
                .namespace_lock
                .write()
                .unwrap_or_else(|e| e.into_inner());

            let (from_parent_fd, from_leaf) =
                confined_open_parent_and_leaf(&self.work_dir, Path::new(from_clean))?;
            let (to_parent_fd, to_leaf) =
                confined_open_parent_and_leaf(&self.work_dir, Path::new(to_clean))?;

            validate_renamed_entry_symlinks_at(&from_parent_fd, &from_leaf, to_clean)
                .map_err(|_| std::io::Error::from_raw_os_error(libc::EPERM))?;

            let (_g1, _g2) = if from_clean <= to_clean {
                let g1 = self.acquire_write_guard(from_clean);
                let g2 = if from_clean != to_clean {
                    Some(self.acquire_write_guard(to_clean))
                } else {
                    None
                };
                (g1, g2)
            } else {
                let g1 = self.acquire_write_guard(to_clean);
                let g2 = Some(self.acquire_write_guard(from_clean));
                (g1, g2)
            };
            let mut guard = self.unhydrated.lock().unwrap_or_else(|e| e.into_inner());
            self.unhydrated_epoch
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            // The writer counts move in the same critical section as the rename: a save asks
            // `has_open_write` under this lock, so it never sees a new path without its writers.
            let backups_io = self
                .conflict_backups_io
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let mut io = self.path_io.state.lock().unwrap_or_else(|e| e.into_inner());
            if Self::path_guards_at_or_under(&io, from_clean) > own_guards {
                continue;
            }
            let rc = if noreplace {
                #[cfg(target_os = "linux")]
                {
                    // The raw syscall: musl builds have no `renameat2` symbol.
                    // SAFETY: both fds are open directories and both leaves are NUL-terminated.
                    unsafe {
                        libc::syscall(
                            libc::SYS_renameat2,
                            from_parent_fd.as_raw_fd(),
                            from_leaf.as_ptr(),
                            to_parent_fd.as_raw_fd(),
                            to_leaf.as_ptr(),
                            libc::RENAME_NOREPLACE,
                        ) as libc::c_int
                    }
                }
                #[cfg(not(target_os = "linux"))]
                {
                    return Err(std::io::Error::from_raw_os_error(libc::EINVAL));
                }
            } else {
                unsafe {
                    libc::renameat(
                        from_parent_fd.as_raw_fd(),
                        from_leaf.as_ptr(),
                        to_parent_fd.as_raw_fd(),
                        to_leaf.as_ptr(),
                    )
                }
            };
            if rc < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if from_clean != to_clean {
                Self::move_open_writers_locked(&mut io, from_clean, to_clean);
            }
            drop(io);
            if from_clean != to_clean {
                self.rename_conflict_backups_locked(from_clean, to_clean);
            }
            drop(backups_io);
            if from_clean != to_clean {
                let to_prefix = format!("{to_clean}/");
                guard.retain(|k, _| k != to_clean && !k.starts_with(&to_prefix));
                let from_prefix = format!("{from_clean}/");
                let moving: Vec<String> = guard
                    .keys()
                    .filter(|k| *k == from_clean || k.starts_with(&from_prefix))
                    .cloned()
                    .collect();
                for key in moving {
                    if let Some(entry) = guard.remove(&key) {
                        let new_key = if key == from_clean {
                            to_clean.to_string()
                        } else {
                            format!("{to_clean}/{}", &key[from_prefix.len()..])
                        };
                        guard.insert(new_key, entry);
                    }
                }
            }
            self.unhydrated_epoch
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            drop(guard);
            self.note_local_activity();
            return Ok(());
        }
    }

    pub fn rename_unhydrated_prefix(&self, from_rel: &str, to_rel: &str) {
        let from_clean = from_rel.trim_matches('/');
        let to_clean = to_rel.trim_matches('/');
        if from_clean.is_empty() || to_clean.is_empty() || from_clean == to_clean {
            return;
        }
        let mut guard = self.unhydrated.lock().unwrap_or_else(|e| e.into_inner());
        let to_prefix = format!("{to_clean}/");
        guard.retain(|k, _| k != to_clean && !k.starts_with(&to_prefix));

        let from_prefix = format!("{from_clean}/");
        let moving: Vec<String> = guard
            .keys()
            .filter(|k| *k == from_clean || k.starts_with(&from_prefix))
            .cloned()
            .collect();
        for key in moving {
            if let Some(entry) = guard.remove(&key) {
                let new_key = if key == from_clean {
                    to_clean.to_string()
                } else {
                    format!("{to_clean}/{}", &key[from_prefix.len()..])
                };
                guard.insert(new_key, entry);
            }
        }
        self.unhydrated_epoch
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn getxattr_live(
        &self,
        raw_path: &str,
        attr_name: &str,
        size: usize,
    ) -> Result<crate::XattrReply, MountErrno> {
        let rel = raw_path.trim().trim_matches('/').to_string();
        if !rel.is_empty() && lstat_confined(&self.work_dir, &rel).is_err() {
            return Err(MountErrno::Enoent);
        }

        if !rel.is_empty()
            && (attr_name == "user.brainfs.dirty" || attr_name == "user.brainfs.sha256")
        {
            let unhydrated_opt = {
                self.unhydrated
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(&rel)
                    .cloned()
            };
            if let Some(uh) = unhydrated_opt
                && let Ok(st) = lstat_confined(&self.work_dir, &rel)
                && st.is_reg
                && st.size == 0
            {
                let val: &[u8] = if attr_name == "user.brainfs.dirty" {
                    b"false"
                } else {
                    uh.sha256.as_bytes()
                };
                return format_xattr_reply(val, size);
            }
            if let Ok(base_guard) = self.baseline.try_lock()
                && let Ok((live_sha, _)) =
                    hash_confined_regular_file_streaming(&self.work_dir, &rel)
            {
                let is_dirty = match base_guard.get(&rel) {
                    Some(b) => b.sha256 != live_sha,
                    None => !self.core.is_ignored(&rel),
                };
                let val_vec = if attr_name == "user.brainfs.dirty" {
                    (if is_dirty { b"true" as &[u8] } else { b"false" }).to_vec()
                } else {
                    live_sha.into_bytes()
                };
                return format_xattr_reply(&val_vec, size);
            }
        }
        match self.core.getxattr(&rel, attr_name, size) {
            // The local file exists, but no save has written it yet: it has no such attribute.
            Err(MountErrno::Enoent) if !rel.is_empty() => Err(MountErrno::Enodata),
            other => other,
        }
    }

    pub fn ensure_hydrated_blocking(&self, rel_path: &str) -> Result<(), MountErrno> {
        let cleaned = rel_path.trim_matches('/');
        if cleaned.is_empty() {
            return Ok(());
        }
        let is_pending = self
            .unhydrated
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(cleaned);
        if !is_pending {
            return Ok(());
        }
        if tokio::runtime::Handle::try_current().is_ok() {
            tokio::task::block_in_place(|| self.rt_handle.block_on(self.ensure_hydrated(cleaned)))
        } else {
            self.rt_handle.block_on(self.ensure_hydrated(cleaned))
        }
    }

    pub async fn ensure_hydrated(&self, rel_path: &str) -> Result<(), MountErrno> {
        let cleaned = rel_path.trim_matches('/').to_string();
        if cleaned.is_empty() {
            return Ok(());
        }
        let info = {
            self.unhydrated
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&cleaned)
                .cloned()
        };
        let Some(info) = info else {
            return Ok(());
        };

        let bytes: Vec<u8> = if info.byte_size > self.core.cache().in_ram_limit() {
            let _permit = self.core.budget().acquire_inflight_fetch()?;
            self.client
                .fetch_blob_bytes(&info.sha256, None)
                .await
                .map_err(|_| MountErrno::Eio)?
        } else {
            self.core
                .cache()
                .get_or_hydrate(&info.sha256)
                .await?
                .as_ref()
                .clone()
        };

        let mut base = self.baseline.lock().await;
        let still_unhydrated = {
            let mut u = self.unhydrated.lock().unwrap_or_else(|e| e.into_inner());
            if u.get(&cleaned).is_some_and(|cur| cur.sha256 == info.sha256) {
                u.remove(&cleaned);
                self.unhydrated_epoch
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                true
            } else {
                false
            }
        };
        if still_unhydrated {
            let (ms, mn) =
                write_confined_file_with_mode(&self.work_dir, &cleaned, &bytes, info.mode as u32)
                    .map_err(|_| MountErrno::Eio)?;
            // A file renamed before its first read is not at this path in the workspace: its
            // baseline stays at the old path, so the next save sends the rename. A baseline at
            // the new path would expect a version the workspace does not have there.
            if !base
                .get(&cleaned)
                .is_some_and(|b| b.sha256 == info.sha256 && b.symlink_target.is_none())
            {
                return Ok(());
            }
            base.insert(
                cleaned,
                BaselineEntry {
                    sha256: info.sha256,
                    byte_size: bytes.len() as u64,
                    mode: info.mode,
                    symlink_target: None,
                    mtime_secs: ms,
                    mtime_nsec: mn,
                },
            );
        }
        Ok(())
    }

    async fn materialize_initial_tree(
        &self,
        snapshot: &RemoteTreeSnapshot,
        lazy_hydrate: bool,
    ) -> Result<(), String> {
        let mut base = self.baseline.lock().await;
        let in_place_sync = self.is_sync_in_place();
        let prev_sync_base = self.load_persisted_sync_baseline();

        // Load custom `.brainfsignore` if present in workspace
        if let Some(ignore_entry) = snapshot.entries.iter().find(|e| e.path == ".brainfsignore")
            && let Ok(bytes) = self
                .client
                .fetch_blob_bytes(&ignore_entry.sha256, None)
                .await
        {
            let _ = self
                .core
                .cache()
                .put_clean_blob(&ignore_entry.sha256, bytes.clone());
            let ignore = BrainFsIgnore::from_ignore_file_text(&String::from_utf8_lossy(&bytes));
            self.core.set_ignore(ignore);
        }

        // If restarting an in-place `brainfs sync` directory, apply remote deletions ONLY on
        // files that were NOT modified locally while the daemon was offline/stopped.
        if in_place_sync && let Some(ref prev_map) = prev_sync_base {
            let live_remote: BTreeSet<&str> =
                snapshot.entries.iter().map(|e| e.path.as_str()).collect();
            for (old_rel, prev_b) in prev_map {
                if !live_remote.contains(old_rel.as_str())
                    && !self.core.is_ignored(old_rel)
                    && lstat_confined(&self.work_dir, old_rel).is_ok()
                {
                    if !is_locally_modified_confined(&self.work_dir, old_rel, prev_b) {
                        unlink_confined(&self.work_dir, old_rel);
                    } else {
                        self.keep_dirty();
                    }
                }
            }
        }

        // Pre-warm uncached blobs in bounded parallel (`max_inflight_fetches`, capped at `32`)
        // when eager hydration is requested (`lazy_hydrate == false`) so `brainfs sync` over
        // multi-thousand file workspaces does not serialize HTTP blob fetches one-by-one.
        if !lazy_hydrate {
            use futures_util::StreamExt;

            let ram_limit = self.core.cache().in_ram_limit();
            let concurrency = self
                .core
                .budget()
                .config()
                .max_inflight_fetches
                .clamp(1, 32);
            let mut to_prefetch = BTreeSet::new();
            for entry in &snapshot.entries {
                let valid_hex = entry.sha256.len() == 64
                    && entry
                        .sha256
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
                if entry.symlink_target.is_none()
                    && valid_hex
                    && entry.byte_size <= ram_limit
                    && validate_rel_segments(&entry.path).is_ok()
                    && self.core.cache().get_if_cached(&entry.sha256).is_none()
                {
                    to_prefetch.insert(entry.sha256.clone());
                }
            }
            if !to_prefetch.is_empty() {
                let budget = Arc::clone(self.core.budget());
                let mut stream = futures_util::stream::iter(to_prefetch.into_iter().map(|sha| {
                    let client = self.client.clone();
                    let budget = Arc::clone(&budget);
                    async move {
                        let _permit = budget.acquire_inflight_fetch();
                        let res = client.fetch_blob_bytes(&sha, None).await;
                        (sha, res)
                    }
                }))
                .buffer_unordered(concurrency);
                while let Some((sha, res)) = stream.next().await {
                    if let Ok(bytes) = res
                        && sha256_hex(&bytes) == sha
                    {
                        let _ = self.core.cache().put_clean_blob(&sha, bytes);
                    }
                }
            }
        }

        for entry in &snapshot.entries {
            if validate_rel_segments(&entry.path).is_err() {
                continue;
            }
            // On case-insensitive or Unicode-normalizing host filesystems (e.g. macOS APFS),
            // if an earlier remote entry in this snapshot already materialized an inode that
            // collides with `entry.path`, skip this colliding entry without clobbering the first
            // file or adding a phantom second baseline key!
            if is_shadowed_by_host_fs_collision(&self.work_dir, &entry.path, &base) {
                continue;
            }

            // In in-place `sync` mode (`work_dir == user_mountpoint`), never silently overwrite
            // pre-existing untracked files or offline local edits.
            if in_place_sync && let Ok(lstat) = lstat_confined(&self.work_dir, &entry.path) {
                if let Some(ref target) = entry.symlink_target {
                    if let Ok(safe_t) = safe_relative_symlink_target(&entry.path, target)
                        && lstat.is_symlink
                        && readlink_confined(&self.work_dir, &entry.path)
                            .ok()
                            .map(|(t, _)| t)
                            .as_deref()
                            == Some(safe_t.as_str())
                    {
                        base.insert(
                            entry.path.clone(),
                            BaselineEntry {
                                sha256: entry.sha256.clone(),
                                byte_size: entry.byte_size,
                                mode: MODE_SYMLINK,
                                symlink_target: Some(safe_t),
                                mtime_secs: lstat.mtime_secs,
                                mtime_nsec: lstat.mtime_nsec,
                            },
                        );
                        continue;
                    }
                } else if lstat.is_reg
                    && lstat.file_mode() == entry.mode
                    && let Ok((local_sha, _)) =
                        hash_confined_regular_file_streaming(&self.work_dir, &entry.path)
                    && local_sha == entry.sha256
                {
                    base.insert(
                        entry.path.clone(),
                        BaselineEntry {
                            sha256: entry.sha256.clone(),
                            byte_size: lstat.size,
                            mode: entry.mode,
                            symlink_target: None,
                            mtime_secs: lstat.mtime_secs,
                            mtime_nsec: lstat.mtime_nsec,
                        },
                    );
                    continue;
                }

                // Local file exists and differs from remote entry: check 3-way sync baseline.
                match prev_sync_base.as_ref().and_then(|m| m.get(&entry.path)) {
                    Some(prev_b)
                        if !is_locally_modified_confined(&self.work_dir, &entry.path, prev_b) =>
                    {
                        // Local file was untouched since last sync; safe to fast-forward to new remote entry.
                    }
                    Some(prev_b)
                        if prev_b.sha256 == entry.sha256
                            && prev_b.symlink_target == entry.symlink_target =>
                    {
                        // Remote did not change since last sync, and user edited locally while stopped.
                        // Preserve local file on disk and record remote baseline with mtime=(0,0) so flush commits it.
                        base.insert(
                            entry.path.clone(),
                            BaselineEntry {
                                sha256: entry.sha256.clone(),
                                byte_size: entry.byte_size,
                                mode: entry.mode,
                                symlink_target: entry.symlink_target.clone(),
                                mtime_secs: 0,
                                mtime_nsec: 0,
                            },
                        );
                        self.keep_dirty();
                        continue;
                    }
                    Some(prev_b) => {
                        // Both local and remote changed offline: keep local file intact and trigger CAS conflict handling.
                        base.insert(
                            entry.path.clone(),
                            BaselineEntry {
                                mtime_secs: 0,
                                mtime_nsec: 0,
                                ..prev_b.clone()
                            },
                        );
                        self.keep_dirty();
                        continue;
                    }
                    None => {
                        // Pre-existing untracked local file collides with remote path: never overwrite!
                        self.keep_dirty();
                        continue;
                    }
                }
            }

            if let Some(ref target) = entry.symlink_target {
                let Ok(safe_target) = safe_relative_symlink_target(&entry.path, target) else {
                    continue;
                };
                let Ok((mtime_secs, mtime_nsec)) =
                    symlink_confined(&self.work_dir, &entry.path, &safe_target)
                else {
                    continue;
                };
                base.insert(
                    entry.path.clone(),
                    BaselineEntry {
                        sha256: entry.sha256.clone(),
                        byte_size: entry.byte_size,
                        mode: MODE_SYMLINK,
                        symlink_target: Some(safe_target),
                        mtime_secs,
                        mtime_nsec,
                    },
                );
            } else if let Some(cached) = self.core.cache().get_if_cached(&entry.sha256) {
                let (mtime_secs, mtime_nsec) = write_confined_file_with_mode(
                    &self.work_dir,
                    &entry.path,
                    cached.as_slice(),
                    entry.mode as u32,
                )?;
                base.insert(
                    entry.path.clone(),
                    BaselineEntry {
                        sha256: entry.sha256.clone(),
                        byte_size: cached.len() as u64,
                        mode: entry.mode,
                        symlink_target: None,
                        mtime_secs,
                        mtime_nsec,
                    },
                );
            } else if lazy_hydrate {
                let (mtime_secs, mtime_nsec) = write_confined_file_with_mode(
                    &self.work_dir,
                    &entry.path,
                    &[],
                    entry.mode as u32,
                )?;
                self.unhydrated
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(
                        entry.path.clone(),
                        UnhydratedEntry {
                            sha256: entry.sha256.clone(),
                            byte_size: entry.byte_size,
                            mode: entry.mode,
                            mtime_secs,
                            mtime_nsec,
                        },
                    );
                base.insert(
                    entry.path.clone(),
                    BaselineEntry {
                        sha256: entry.sha256.clone(),
                        byte_size: entry.byte_size,
                        mode: entry.mode,
                        symlink_target: None,
                        mtime_secs,
                        mtime_nsec,
                    },
                );
            } else {
                let bytes = self.client.fetch_blob_bytes(&entry.sha256, None).await?;
                let _ = self
                    .core
                    .cache()
                    .put_clean_blob(&entry.sha256, bytes.clone());
                let (mtime_secs, mtime_nsec) = write_confined_file_with_mode(
                    &self.work_dir,
                    &entry.path,
                    &bytes,
                    entry.mode as u32,
                )?;
                base.insert(
                    entry.path.clone(),
                    BaselineEntry {
                        sha256: entry.sha256.clone(),
                        byte_size: bytes.len() as u64,
                        mode: entry.mode,
                        symlink_target: None,
                        mtime_secs,
                        mtime_nsec,
                    },
                );
            }
        }

        // Materialize 0555 executable tool trampolines and dynamic projected files
        {
            let mut pmap = self
                .projected_tools
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for proj in &snapshot.projections {
                let norm = format!("/{}", proj.path.trim_matches('/'));
                pmap.insert(norm, proj.clone());
            }
        }
        for proj in &snapshot.projections {
            let norm = format!("/{}", proj.path.trim_matches('/'));
            let rel = proj.path.trim_matches('/');
            if rel.is_empty() || validate_rel_segments(rel).is_err() {
                continue;
            }
            if in_place_sync
                && proj.executable
                && let Ok((existing, _, _)) = read_confined_regular_file(&self.work_dir, rel)
                && !existing.starts_with(b"#!/bin/sh\nexec '")
            {
                continue;
            }
            if proj.executable {
                let script = format!(
                    "#!/bin/sh\nexec '{}' __invoke-projection --control-sock '{}' --tool-path '{}' -- \"$@\"\n",
                    shell_single_quote(&self.brainfs_exe.to_string_lossy()),
                    shell_single_quote(&self.control_sock_path.to_string_lossy()),
                    shell_single_quote(&norm),
                );
                write_confined_file_with_mode(&self.work_dir, rel, script.as_bytes(), 0o555)?;
            } else if let Ok(bytes) = self.client.read_projection(&norm).await {
                let mode = if proj.writable { 0o644 } else { 0o444 };
                if write_confined_file_with_mode(&self.work_dir, rel, &bytes, mode).is_ok()
                    && proj.writable
                {
                    // The host already holds this content: a save writes it back only on change.
                    self.projection_hashes
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(rel.to_string(), sha256_hex(&bytes));
                }
            }
        }
        self.save_persisted_sync_baseline(&base);
        Ok(())
    }

    pub async fn apply_remote_commit(&self, event: CommitEvent) -> Result<(), String> {
        if event.commit_id <= self.head_commit_id() {
            return Ok(());
        }

        let written_paths_in_event: BTreeSet<String> = event
            .changes
            .iter()
            .filter(|ch| ch.op != "delete")
            .map(|ch| ch.path.trim_matches('/').to_string())
            .collect();

        let mut base = self.baseline.lock().await;
        // A catch-up can apply a newer head while this event waits for the lock.
        if event.commit_id <= self.head_commit_id() {
            return Ok(());
        }
        for ch in &event.changes {
            let rel = ch.path.trim_matches('/').to_string();
            if self.core.is_ignored(&rel) || validate_rel_segments(&rel).is_err() {
                continue;
            }
            if self.defer_remote_sync_for_open_writer(&rel) {
                continue;
            }
            let was_unhydrated = self.unhydrated_size(&rel).is_some();
            let is_proj = self.is_projected_rel(&rel);

            if ch.op == "delete" {
                let Some(_apply_guard) = self.try_begin_remote_apply(&rel) else {
                    continue;
                };
                if is_shadowed_by_host_fs_collision(&self.work_dir, &rel, &base) {
                    continue;
                }
                let was_unhydrated_now = self.unhydrated_size(&rel).is_some();
                if has_unflushed_local_state_confined(
                    &self.work_dir,
                    &rel,
                    base.get(&rel),
                    was_unhydrated_now,
                    is_proj,
                ) {
                    base.remove(&rel);
                    self.keep_dirty();
                    continue;
                }
                self.clear_unhydrated(&rel);
                unlink_confined(&self.work_dir, &rel);
                base.remove(&rel);
                drop(_apply_guard);
                self.notify_remote_path_updated(&rel);
                continue;
            }

            if ch.op == "rename"
                && let Some(ref prev_p) = ch.previous_path
            {
                let prev_rel = prev_p.trim_matches('/');
                if prev_rel != rel
                    && !written_paths_in_event.contains(prev_rel)
                    && validate_rel_segments(prev_rel).is_ok()
                    && !is_shadowed_by_host_fs_collision(&self.work_dir, prev_rel, &base)
                    && let Some(_prev_guard) = self.try_begin_remote_apply(prev_rel)
                {
                    let prev_was_unhydrated = self.unhydrated_size(prev_rel).is_some();
                    let prev_is_proj = self.is_projected_rel(prev_rel);
                    let prev_locally_dirty = has_unflushed_local_state_confined(
                        &self.work_dir,
                        prev_rel,
                        base.get(prev_rel),
                        prev_was_unhydrated,
                        prev_is_proj,
                    );
                    self.clear_unhydrated(prev_rel);
                    base.remove(prev_rel);
                    if !prev_locally_dirty {
                        unlink_confined(&self.work_dir, prev_rel);
                        drop(_prev_guard);
                        self.notify_remote_path_updated(prev_rel);
                    } else {
                        self.keep_dirty();
                    }
                }
            }

            if is_shadowed_by_host_fs_collision(&self.work_dir, &rel, &base) {
                continue;
            }

            // Fast-path: if local regular file already matches the incoming sha256 and mode
            // (e.g. our own commit whose response raced or dropped), advance baseline immediately.
            if ch.symlink_target.is_none()
                && let Some(ref sha) = ch.sha256
                && !was_unhydrated
                && let Ok(lstat) = lstat_confined(&self.work_dir, &rel)
                && lstat.is_reg
                && lstat.file_mode() == ch.mode
                && let Ok((local_sha, _)) =
                    hash_confined_regular_file_streaming(&self.work_dir, &rel)
                && local_sha == *sha
            {
                base.insert(
                    rel,
                    BaselineEntry {
                        sha256: sha.clone(),
                        byte_size: lstat.size,
                        mode: ch.mode,
                        symlink_target: None,
                        mtime_secs: lstat.mtime_secs,
                        mtime_nsec: lstat.mtime_nsec,
                    },
                );
                continue;
            }

            // Do not clobber uncommitted local edits OR untracked local files on destination path
            if has_unflushed_local_state_confined(
                &self.work_dir,
                &rel,
                base.get(&rel),
                was_unhydrated,
                is_proj,
            ) {
                self.keep_dirty();
                continue;
            }

            if let Some(ref target) = ch.symlink_target {
                let Ok(safe_target) = safe_relative_symlink_target(&rel, target) else {
                    continue;
                };
                let Some(_apply_guard) = self.try_begin_remote_apply(&rel) else {
                    continue;
                };
                let was_unhydrated_now = self.unhydrated_size(&rel).is_some();
                if has_unflushed_local_state_confined(
                    &self.work_dir,
                    &rel,
                    base.get(&rel),
                    was_unhydrated_now,
                    is_proj,
                ) {
                    self.keep_dirty();
                    continue;
                }
                let Ok((ms, mn)) = symlink_confined(&self.work_dir, &rel, &safe_target) else {
                    continue;
                };
                self.clear_unhydrated(&rel);
                drop(_apply_guard);
                self.notify_remote_path_updated(&rel);
                base.insert(
                    rel,
                    BaselineEntry {
                        sha256: ch.sha256.clone().unwrap_or_default(),
                        byte_size: ch.byte_size,
                        mode: MODE_SYMLINK,
                        symlink_target: Some(safe_target),
                        mtime_secs: ms,
                        mtime_nsec: mn,
                    },
                );
            } else if let Some(ref sha) = ch.sha256 {
                let bytes = match self.core.cache().get_if_cached(sha) {
                    Some(b) => b.as_ref().clone(),
                    None => {
                        let fetched = self.client.fetch_blob_bytes(sha, None).await?;
                        let _ = self.core.cache().put_clean_blob(sha, fetched.clone());
                        fetched
                    }
                };
                // Acquire per-path apply guard AFTER `.await` so any concurrent writer/create
                // either defers remote apply or blocks for ~50us, and re-verify local cleanliness!
                let Some(_apply_guard) = self.try_begin_remote_apply(&rel) else {
                    continue;
                };
                let was_unhydrated_now = self.unhydrated_size(&rel).is_some();
                if has_unflushed_local_state_confined(
                    &self.work_dir,
                    &rel,
                    base.get(&rel),
                    was_unhydrated_now,
                    is_proj,
                ) {
                    self.keep_dirty();
                    continue;
                }
                let (ms, mn) =
                    write_confined_file_with_mode(&self.work_dir, &rel, &bytes, ch.mode as u32)?;
                self.clear_unhydrated(&rel);
                drop(_apply_guard);
                self.notify_remote_path_updated(&rel);
                base.insert(
                    rel,
                    BaselineEntry {
                        sha256: sha.clone(),
                        byte_size: bytes.len() as u64,
                        mode: ch.mode,
                        symlink_target: None,
                        mtime_secs: ms,
                        mtime_nsec: mn,
                    },
                );
            }
        }
        self.save_persisted_sync_baseline(&base);
        let now_ns = chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0);
        self.core.apply_remote_commit_event(&event, now_ns);
        // The head moves while the baseline lock is held: a conflict resolution that takes the
        // lock next sees that this commit came after its snapshot.
        self.set_head_commit_id(event.commit_id);
        drop(base);
        Ok(())
    }

    pub async fn catch_up_remote_tree(&self) -> Result<(), String> {
        let mut attempt = 0usize;
        let (cur, snap, mut base) = loop {
            let cur = self.head_commit_id();
            let snap = self.client.fetch_tree(Some(cur)).await?;
            if snap.head_commit_id <= cur
                && !snap.full_snapshot
                && snap.entries.is_empty()
                && snap.deleted_paths.is_empty()
            {
                return Ok(());
            }
            let base = self.baseline.lock().await;
            // Every head change holds the baseline lock. The gateway never reports a head newer
            // than its entries, so a snapshot at or past the head is as new as the mount. A head
            // past the snapshot means a newer commit is applied already: fetch again.
            if self.head_commit_id() <= snap.head_commit_id {
                break (cur, snap, base);
            }
            drop(base);
            attempt += 1;
            if attempt >= 4 {
                return Err(FLUSH_BUSY_ERROR.to_string());
            }
        };
        let mut all_deleted: BTreeSet<String> = snap
            .deleted_paths
            .iter()
            .map(|p| p.trim_matches('/').to_string())
            .collect();
        if snap.full_snapshot && cur > 0 {
            let live_remote: BTreeSet<&str> =
                snap.entries.iter().map(|e| e.path.as_str()).collect();
            for existing_rel in base.keys() {
                if !live_remote.contains(existing_rel.as_str()) {
                    all_deleted.insert(existing_rel.clone());
                }
            }
        }
        for rel in all_deleted {
            if self.core.is_ignored(&rel) || validate_rel_segments(&rel).is_err() {
                continue;
            }
            let Some(_apply_guard) = self.try_begin_remote_apply(&rel) else {
                continue;
            };
            if is_shadowed_by_host_fs_collision(&self.work_dir, &rel, &base) {
                continue;
            }
            let was_unhydrated = self.unhydrated_size(&rel).is_some();
            let is_proj = self.is_projected_rel(&rel);
            if has_unflushed_local_state_confined(
                &self.work_dir,
                &rel,
                base.get(&rel),
                was_unhydrated,
                is_proj,
            ) {
                base.remove(&rel);
                self.keep_dirty();
                continue;
            }
            self.clear_unhydrated(&rel);
            unlink_confined(&self.work_dir, &rel);
            base.remove(&rel);
            drop(_apply_guard);
            self.notify_remote_path_updated(&rel);
        }
        for entry in &snap.entries {
            if self.core.is_ignored(&entry.path) || validate_rel_segments(&entry.path).is_err() {
                continue;
            }
            if self.defer_remote_sync_for_open_writer(&entry.path) {
                continue;
            }
            if is_shadowed_by_host_fs_collision(&self.work_dir, &entry.path, &base) {
                continue;
            }
            let was_unhydrated = self.unhydrated_size(&entry.path).is_some();
            let is_proj = self.is_projected_rel(&entry.path);
            if entry.symlink_target.is_none()
                && !was_unhydrated
                && let Ok(lstat) = lstat_confined(&self.work_dir, &entry.path)
                && lstat.is_reg
                && lstat.file_mode() == entry.mode
                && let Ok((local_sha, _)) =
                    hash_confined_regular_file_streaming(&self.work_dir, &entry.path)
                && local_sha == entry.sha256
            {
                base.insert(
                    entry.path.clone(),
                    BaselineEntry {
                        sha256: entry.sha256.clone(),
                        byte_size: lstat.size,
                        mode: entry.mode,
                        symlink_target: None,
                        mtime_secs: lstat.mtime_secs,
                        mtime_nsec: lstat.mtime_nsec,
                    },
                );
                continue;
            }
            if has_unflushed_local_state_confined(
                &self.work_dir,
                &entry.path,
                base.get(&entry.path),
                was_unhydrated,
                is_proj,
            ) {
                self.keep_dirty();
                continue;
            }
            if let Some(ref target) = entry.symlink_target {
                let Ok(safe_target) = safe_relative_symlink_target(&entry.path, target) else {
                    continue;
                };
                let Some(_apply_guard) = self.try_begin_remote_apply(&entry.path) else {
                    continue;
                };
                let was_unhydrated_now = self.unhydrated_size(&entry.path).is_some();
                if has_unflushed_local_state_confined(
                    &self.work_dir,
                    &entry.path,
                    base.get(&entry.path),
                    was_unhydrated_now,
                    is_proj,
                ) {
                    self.keep_dirty();
                    continue;
                }
                let Ok((ms, mn)) = symlink_confined(&self.work_dir, &entry.path, &safe_target)
                else {
                    continue;
                };
                self.clear_unhydrated(&entry.path);
                drop(_apply_guard);
                self.notify_remote_path_updated(&entry.path);
                base.insert(
                    entry.path.clone(),
                    BaselineEntry {
                        sha256: entry.sha256.clone(),
                        byte_size: entry.byte_size,
                        mode: MODE_SYMLINK,
                        symlink_target: Some(safe_target),
                        mtime_secs: ms,
                        mtime_nsec: mn,
                    },
                );
            } else {
                let bytes = match self.core.cache().get_if_cached(&entry.sha256) {
                    Some(b) => b.as_ref().clone(),
                    None => {
                        let fetched = self.client.fetch_blob_bytes(&entry.sha256, None).await?;
                        let _ = self
                            .core
                            .cache()
                            .put_clean_blob(&entry.sha256, fetched.clone());
                        fetched
                    }
                };
                let Some(_apply_guard) = self.try_begin_remote_apply(&entry.path) else {
                    continue;
                };
                let was_unhydrated_now = self.unhydrated_size(&entry.path).is_some();
                if has_unflushed_local_state_confined(
                    &self.work_dir,
                    &entry.path,
                    base.get(&entry.path),
                    was_unhydrated_now,
                    is_proj,
                ) {
                    self.keep_dirty();
                    continue;
                }
                let (ms, mn) = write_confined_file_with_mode(
                    &self.work_dir,
                    &entry.path,
                    &bytes,
                    entry.mode as u32,
                )?;
                self.clear_unhydrated(&entry.path);
                drop(_apply_guard);
                self.notify_remote_path_updated(&entry.path);
                base.insert(
                    entry.path.clone(),
                    BaselineEntry {
                        sha256: entry.sha256.clone(),
                        byte_size: bytes.len() as u64,
                        mode: entry.mode,
                        symlink_target: None,
                        mtime_secs: ms,
                        mtime_nsec: mn,
                    },
                );
            }
        }
        self.save_persisted_sync_baseline(&base);
        let now_ns = chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0);
        self.core.apply_tree_snapshot(
            snap.head_commit_id,
            &snap.entries,
            &snap.projections,
            now_ns,
        );
        self.set_head_commit_id(snap.head_commit_id);
        drop(base);
        Ok(())
    }

    /// After the last reconcile task ends, drops the shared tree, so an idle mount holds no copy of
    /// the whole tree. A task that starts later fetches a new one.
    async fn release_reconcile_tree_if_idle(&self) {
        let mut cache = self.reconcile_tree.lock().await;
        let idle = self
            .path_io
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .reconcile_running
            .is_empty();
        cache.release_if(idle);
    }

    /// A full tree at or past the head. Tasks take turns: the first one fetches, and the others
    /// reuse its tree while the head has not moved past it, or its error while the shared
    /// backoff of a failed fetch runs.
    async fn reconcile_snapshot(&self) -> Result<Arc<crate::cache::RemoteTreeSnapshot>, String> {
        let mut cache = self.reconcile_tree.lock().await;
        let now = tokio::time::Instant::now();
        if let Some(answer) = cache.reuse(self.head_commit_id(), now, |snap| snap.head_commit_id) {
            return answer;
        }
        let fetched = self.client.fetch_tree(None).await.map(Arc::new);
        cache.record(&fetched, tokio::time::Instant::now());
        fetched
    }

    async fn reconcile_deferred_remote_path(&self, rel_path: &str) -> Result<(), String> {
        let rel = rel_path.trim_matches('/').to_string();
        if rel.is_empty() || self.core.is_ignored(&rel) || validate_rel_segments(&rel).is_err() {
            return Ok(());
        }
        // A writer opened the path again: its last close starts this reconcile again.
        if self.defer_remote_sync_for_open_writer(&rel) {
            return Ok(());
        }
        // A newer remote commit can be applied while the full tree is on its way. Apply only a
        // snapshot at or past the head, as catch_up_remote_tree does.
        let mut attempt = 0usize;
        let (snap, mut base) = loop {
            let snap = self.reconcile_snapshot().await?;
            let base = self.baseline.lock().await;
            if self.head_commit_id() <= snap.head_commit_id {
                break (snap, base);
            }
            drop(base);
            attempt += 1;
            if attempt >= 4 {
                return Err(FLUSH_BUSY_ERROR.to_string());
            }
        };
        if self.defer_remote_sync_for_open_writer(&rel) {
            return Ok(());
        }
        if is_shadowed_by_host_fs_collision(&self.work_dir, &rel, &base) {
            return Ok(());
        }
        let was_unhydrated = self.unhydrated_size(&rel).is_some();
        let is_proj = self.is_projected_rel(&rel);
        if has_unflushed_local_state_confined(
            &self.work_dir,
            &rel,
            base.get(&rel),
            was_unhydrated,
            is_proj,
        ) {
            self.keep_dirty();
            return Ok(());
        }
        match snap.entries.iter().find(|e| e.path == rel) {
            None => {
                let Some(_apply_guard) = self.try_begin_remote_apply(&rel) else {
                    return Ok(());
                };
                let was_unhydrated_now = self.unhydrated_size(&rel).is_some();
                if has_unflushed_local_state_confined(
                    &self.work_dir,
                    &rel,
                    base.get(&rel),
                    was_unhydrated_now,
                    is_proj,
                ) {
                    base.remove(&rel);
                    self.keep_dirty();
                    return Ok(());
                }
                self.clear_unhydrated(&rel);
                unlink_confined(&self.work_dir, &rel);
                base.remove(&rel);
                drop(_apply_guard);
                self.notify_remote_path_updated(&rel);
            }
            Some(entry) => {
                if let Some(ref target) = entry.symlink_target {
                    let Ok(safe_target) = safe_relative_symlink_target(&rel, target) else {
                        return Ok(());
                    };
                    let Some(_apply_guard) = self.try_begin_remote_apply(&rel) else {
                        return Ok(());
                    };
                    let was_unhydrated_now = self.unhydrated_size(&rel).is_some();
                    if has_unflushed_local_state_confined(
                        &self.work_dir,
                        &rel,
                        base.get(&rel),
                        was_unhydrated_now,
                        is_proj,
                    ) {
                        self.keep_dirty();
                        return Ok(());
                    }
                    let Ok((ms, mn)) = symlink_confined(&self.work_dir, &rel, &safe_target) else {
                        return Ok(());
                    };
                    self.clear_unhydrated(&rel);
                    drop(_apply_guard);
                    self.notify_remote_path_updated(&rel);
                    base.insert(
                        rel,
                        BaselineEntry {
                            sha256: entry.sha256.clone(),
                            byte_size: entry.byte_size,
                            mode: MODE_SYMLINK,
                            symlink_target: Some(safe_target),
                            mtime_secs: ms,
                            mtime_nsec: mn,
                        },
                    );
                } else {
                    let bytes = match self.core.cache().get_if_cached(&entry.sha256) {
                        Some(b) => b.as_ref().clone(),
                        None => {
                            let fetched = self.client.fetch_blob_bytes(&entry.sha256, None).await?;
                            let _ = self
                                .core
                                .cache()
                                .put_clean_blob(&entry.sha256, fetched.clone());
                            fetched
                        }
                    };
                    let Some(_apply_guard) = self.try_begin_remote_apply(&rel) else {
                        return Ok(());
                    };
                    let was_unhydrated_now = self.unhydrated_size(&rel).is_some();
                    if has_unflushed_local_state_confined(
                        &self.work_dir,
                        &rel,
                        base.get(&rel),
                        was_unhydrated_now,
                        is_proj,
                    ) {
                        self.keep_dirty();
                        return Ok(());
                    }
                    let (ms, mn) = write_confined_file_with_mode(
                        &self.work_dir,
                        &rel,
                        &bytes,
                        entry.mode as u32,
                    )?;
                    self.clear_unhydrated(&rel);
                    drop(_apply_guard);
                    self.notify_remote_path_updated(&rel);
                    base.insert(
                        rel,
                        BaselineEntry {
                            sha256: entry.sha256.clone(),
                            byte_size: bytes.len() as u64,
                            mode: entry.mode,
                            symlink_target: None,
                            mtime_secs: ms,
                            mtime_nsec: mn,
                        },
                    );
                }
            }
        }
        self.save_persisted_sync_baseline(&base);
        Ok(())
    }

    pub async fn count_dirty_files(&self) -> usize {
        let base = self.baseline.lock().await;
        let unhydrated_keys: BTreeSet<String> = self
            .unhydrated
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .cloned()
            .collect();
        let ignore = self.refresh_ignore_if_present();
        let proj_paths: BTreeSet<String> = self
            .projected_tools
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .map(|p| p.trim_matches('/').to_string())
            .collect();

        let raw_disk_files = scan_local_files_confined(&self.work_dir, &ignore, &proj_paths);
        let disk_files =
            normalize_disk_files_against_baseline(&self.work_dir, &base, raw_disk_files);
        let mut count = 0usize;
        for rel in &disk_files {
            match base.get(rel) {
                None => count += 1,
                Some(b) => {
                    if is_unhydrated_placeholder_confined(
                        &self.work_dir,
                        rel,
                        b,
                        unhydrated_keys.contains(rel),
                    ) {
                        continue;
                    }
                    if is_locally_modified_confined(&self.work_dir, rel, b) {
                        count += 1;
                    }
                }
            }
        }
        for rel in base.keys() {
            if !ignore.is_ignored(rel)
                && !proj_paths.contains(rel)
                && !disk_files.contains(rel)
                && lstat_confined(&self.work_dir, rel).is_err()
            {
                count += 1;
            }
        }
        count
    }

    pub async fn flush_dirty(&self, message: &str) -> Result<Option<i64>, String> {
        let flush_start_gen = self.snapshot_dirty_gen();
        // First catch up any missed remote commits (including refreshing expired accessToken!)
        // A busy catch up means the head moved on each try: the event stream applies remote
        // commits as they land. The commit goes on; its expected hashes guard each path.
        match self.catch_up_remote_tree().await {
            Err(e) if e != FLUSH_BUSY_ERROR => return Err(e),
            _ => {}
        }

        let mut base = self.baseline.lock().await;
        let ignore = self.refresh_ignore_if_present();
        let proj_paths: BTreeSet<String> = self
            .projected_tools
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .map(|p| p.trim_matches('/').to_string())
            .collect();

        // Check writable projections first and propagate any write failures (never follow symlinks)
        for proj_abs in proj_paths.iter() {
            let proj_rel = proj_abs.trim_matches('/');
            if let Some(proj) = self.lookup_projected_tool(proj_abs)
                && proj.writable
                && !proj.executable
            {
                // A projection write runs host code: never send content that a process is still
                // writing. The close of its last writer starts the next save.
                if self.has_open_write(proj_rel) {
                    self.defer_save_until_close(proj_rel);
                    continue;
                }
                let Ok((bytes, fstat_before, fstat_after)) =
                    read_confined_regular_file(&self.work_dir, proj_rel)
                else {
                    continue;
                };
                // A writer that opened during the read: never send what it may have half written.
                let raced = self.has_open_write(proj_rel)
                    || fstat_before.size != bytes.len() as u64
                    || fstat_after.size != bytes.len() as u64
                    || (fstat_before.mtime_secs, fstat_before.mtime_nsec)
                        != (fstat_after.mtime_secs, fstat_after.mtime_nsec);
                if raced {
                    self.defer_save_until_close(proj_rel);
                    continue;
                }
                // Send it only when the content changed.
                let digest = sha256_hex(&bytes);
                let unchanged = self
                    .projection_hashes
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(proj_abs)
                    .is_some_and(|last| *last == digest);
                if unchanged {
                    continue;
                }
                self.client
                    .write_projection(&format!("/{proj_abs}"), &bytes)
                    .await?;
                self.projection_hashes
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(proj_abs.clone(), digest);
            }
        }

        // Snapshot unhydrated_map and local disk files atomically with respect to concurrent
        // directory renames / hydrations (`unhydrated_epoch` changed = retry).
        let (unhydrated_map, raw_disk_files) = {
            let mut attempt = 0usize;
            loop {
                let epoch_before = self
                    .unhydrated_epoch
                    .load(std::sync::atomic::Ordering::SeqCst);
                let map_snap: BTreeMap<String, UnhydratedEntry> = self
                    .unhydrated
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                let scanned = scan_local_files_confined(&self.work_dir, &ignore, &proj_paths);
                let epoch_after = self
                    .unhydrated_epoch
                    .load(std::sync::atomic::Ordering::SeqCst);
                if epoch_before == epoch_after {
                    break (map_snap, scanned);
                }
                if attempt >= 16 {
                    return Err(FLUSH_BUSY_ERROR.to_string());
                }
                attempt += 1;
                tokio::task::yield_now().await;
            }
        };
        let disk_files =
            normalize_disk_files_against_baseline(&self.work_dir, &base, raw_disk_files);

        let mut raw_uploads_by_sha: BTreeMap<String, Vec<u8>> = BTreeMap::new();
        let mut mutations: Vec<RemoteMutation> = Vec::new();
        let mut next_baseline_updates: Vec<(String, BaselineEntry, bool)> = Vec::new();
        let mut deleted_keys: Vec<String> = Vec::new();

        // Track deleted regular files by sha256 so local `mv` / `git mv` emits `op='rename'`.
        // Guard with `lstat_confined.is_err()` so case-folded or Unicode-normalized spellings
        // on APFS never trigger a spurious remote delete!
        let mut deleted_candidates_by_sha: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut unmatched_deletes: BTreeMap<String, String> = BTreeMap::new();
        // A tracked file renamed while a handle holds it open: the new path is skipped below,
        // so its old path stays too, and the whole rename commits after the close.
        let (rename_log, open_paths, rename_seq, renames_overflowed) = self.rename_log_snapshot();
        let hold_all_tracked = renames_overflowed && !open_paths.is_empty();
        let held_paths = Self::held_rename_paths(
            &rename_log,
            &open_paths,
            |p| base.contains_key(p),
            |p| disk_files.contains(p),
        );
        let held =
            |rel: &str| held_paths.contains(rel) || (hold_all_tracked && base.contains_key(rel));
        let mut skipped_raced_file = false;
        // A held path waits for the close of an open file: each open file's last close starts
        // a new save, also when that file wrote nothing.
        let mut held_hit = false;
        for (rel, b) in base.iter() {
            if held(rel) {
                skipped_raced_file = true;
                held_hit = true;
                continue;
            }
            if !ignore.is_ignored(rel)
                && !proj_paths.contains(rel)
                && !disk_files.contains(rel)
                && lstat_confined(&self.work_dir, rel).is_err()
            {
                if b.symlink_target.is_none() {
                    deleted_candidates_by_sha
                        .entry(b.sha256.clone())
                        .or_default()
                        .push(rel.clone());
                }
                unmatched_deletes.insert(rel.clone(), b.sha256.clone());
                deleted_keys.push(rel.clone());
            }
        }

        for rel in &disk_files {
            if held(rel) {
                skipped_raced_file = true;
                held_hit = true;
                self.keep_dirty();
                continue;
            }
            let lstat = match lstat_confined(&self.work_dir, rel) {
                Ok(m) => m,
                Err(_) => continue,
            };

            if let Some(b) = base.get(rel) {
                if is_unhydrated_placeholder_confined(
                    &self.work_dir,
                    rel,
                    b,
                    unhydrated_map.contains_key(rel),
                ) {
                    continue;
                }
                // A file that a process holds open for writing is not hashed or read: a large
                // open log costs no read on each save. Its last close starts a new save.
                if lstat.is_reg && self.has_open_write(rel) {
                    if !stat_matches_baseline(&lstat, b) {
                        skipped_raced_file = true;
                        self.defer_save_until_close(rel);
                    }
                    continue;
                }
                if !is_locally_modified_confined(&self.work_dir, rel, b) {
                    continue;
                }
            }

            let expected_sha = base.get(rel).map(|b| b.sha256.clone());

            if lstat.is_symlink {
                let Ok((raw_target, (ms, mn))) = readlink_confined(&self.work_dir, rel) else {
                    continue;
                };
                // Skip invalid/escaping local symlinks rather than failing flush for the whole workspace
                let Ok(target) = safe_relative_symlink_target(rel, &raw_target) else {
                    continue;
                };
                let raw = target.as_bytes();
                let sha = sha256_hex(raw);
                raw_uploads_by_sha
                    .entry(sha.clone())
                    .or_insert_with(|| raw.to_vec());
                mutations.push(RemoteMutation {
                    op: "write".to_string(),
                    path: rel.clone(),
                    from_path: None,
                    sha256: Some(sha.clone()),
                    byte_size: Some(raw.len() as u64),
                    mode: Some(MODE_SYMLINK),
                    symlink_target: Some(target.clone()),
                    check_expected: true,
                    expected_sha256: expected_sha,
                    check_source_expected: false,
                    source_expected_sha256: None,
                });
                next_baseline_updates.push((
                    rel.clone(),
                    BaselineEntry {
                        sha256: sha,
                        byte_size: raw.len() as u64,
                        mode: MODE_SYMLINK,
                        symlink_target: Some(target),
                        mtime_secs: ms,
                        mtime_nsec: mn,
                    },
                    false,
                ));
            } else if lstat.is_reg {
                if lstat.size == 0
                    && let Some(uh) = unhydrated_map.get(rel)
                    && (lstat.mtime_secs, lstat.mtime_nsec) == (uh.mtime_secs, uh.mtime_nsec)
                {
                    let mode = lstat.file_mode();
                    let renamed_from = if expected_sha.is_none() {
                        deleted_candidates_by_sha
                            .get_mut(&uh.sha256)
                            .and_then(|list| {
                                if list.is_empty() {
                                    None
                                } else {
                                    Some(list.remove(0))
                                }
                            })
                    } else {
                        None
                    };
                    if let Some(from_rel) = renamed_from {
                        let src_old_sha = unmatched_deletes.remove(&from_rel);
                        mutations.push(RemoteMutation {
                            op: "rename".to_string(),
                            path: rel.clone(),
                            from_path: Some(from_rel),
                            sha256: Some(uh.sha256.clone()),
                            byte_size: Some(uh.byte_size),
                            mode: Some(mode),
                            symlink_target: None,
                            check_expected: true,
                            expected_sha256: expected_sha,
                            check_source_expected: src_old_sha.is_some(),
                            source_expected_sha256: src_old_sha,
                        });
                    } else {
                        mutations.push(RemoteMutation {
                            op: "write".to_string(),
                            path: rel.clone(),
                            from_path: None,
                            sha256: Some(uh.sha256.clone()),
                            byte_size: Some(uh.byte_size),
                            mode: Some(mode),
                            symlink_target: None,
                            check_expected: true,
                            expected_sha256: expected_sha,
                            check_source_expected: false,
                            source_expected_sha256: None,
                        });
                    }
                    next_baseline_updates.push((
                        rel.clone(),
                        BaselineEntry {
                            sha256: uh.sha256.clone(),
                            byte_size: uh.byte_size,
                            mode,
                            symlink_target: None,
                            mtime_secs: lstat.mtime_secs,
                            mtime_nsec: lstat.mtime_nsec,
                        },
                        true,
                    ));
                    continue;
                }

                // A file that a process holds open for writing is not saved, and not read: a large
                // open log is not read again on each save. Its close starts a new quiet period.
                if self.has_open_write(rel) {
                    skipped_raced_file = true;
                    self.defer_save_until_close(rel);
                    continue;
                }

                // Confined `*at` regular-file read (never follows symlinks on any ancestor or leaf)
                let Ok((bytes, fstat_before, fstat_after)) =
                    read_confined_regular_file(&self.work_dir, rel)
                else {
                    skipped_raced_file = true;
                    self.keep_dirty();
                    continue;
                };
                let lstat_after = lstat_confined(&self.work_dir, rel).ok();
                let raced_during_read = self.has_open_write(rel)
                    || fstat_before.size != bytes.len() as u64
                    || fstat_after.size != bytes.len() as u64
                    || (fstat_before.mtime_secs, fstat_before.mtime_nsec)
                        != (fstat_after.mtime_secs, fstat_after.mtime_nsec)
                    || lstat_after.as_ref().is_none_or(|la| {
                        la.ino != fstat_before.ino
                            || la.size != bytes.len() as u64
                            || (la.mtime_secs, la.mtime_nsec)
                                != (fstat_before.mtime_secs, fstat_before.mtime_nsec)
                    });
                if raced_during_read {
                    // Never upload a torn/raced read; save again when the file is quiet.
                    skipped_raced_file = true;
                    self.defer_save_until_close(rel);
                    continue;
                }

                let mode = fstat_before.file_mode();
                let sha = sha256_hex(&bytes);
                if base.get(rel).is_some_and(|b| {
                    b.sha256 == sha && b.symlink_target.is_none() && b.mode == mode
                }) {
                    next_baseline_updates.push((
                        rel.clone(),
                        BaselineEntry {
                            sha256: sha,
                            byte_size: bytes.len() as u64,
                            mode,
                            symlink_target: None,
                            mtime_secs: fstat_before.mtime_secs,
                            mtime_nsec: fstat_before.mtime_nsec,
                        },
                        false,
                    ));
                    continue;
                }

                let renamed_from = if expected_sha.is_none() {
                    deleted_candidates_by_sha.get_mut(&sha).and_then(|list| {
                        if list.is_empty() {
                            None
                        } else {
                            Some(list.remove(0))
                        }
                    })
                } else {
                    None
                };

                if let Some(from_rel) = renamed_from {
                    let src_old_sha = unmatched_deletes.remove(&from_rel);
                    raw_uploads_by_sha
                        .entry(sha.clone())
                        .or_insert_with(|| bytes.clone());
                    mutations.push(RemoteMutation {
                        op: "rename".to_string(),
                        path: rel.clone(),
                        from_path: Some(from_rel),
                        sha256: Some(sha.clone()),
                        byte_size: Some(bytes.len() as u64),
                        mode: Some(mode),
                        symlink_target: None,
                        check_expected: true,
                        expected_sha256: expected_sha,
                        check_source_expected: src_old_sha.is_some(),
                        source_expected_sha256: src_old_sha,
                    });
                } else {
                    raw_uploads_by_sha
                        .entry(sha.clone())
                        .or_insert_with(|| bytes.clone());
                    mutations.push(RemoteMutation {
                        op: "write".to_string(),
                        path: rel.clone(),
                        from_path: None,
                        sha256: Some(sha.clone()),
                        byte_size: Some(bytes.len() as u64),
                        mode: Some(mode),
                        symlink_target: None,
                        check_expected: true,
                        expected_sha256: expected_sha,
                        check_source_expected: false,
                        source_expected_sha256: None,
                    });
                }
                next_baseline_updates.push((
                    rel.clone(),
                    BaselineEntry {
                        sha256: sha,
                        byte_size: bytes.len() as u64,
                        mode,
                        symlink_target: None,
                        mtime_secs: fstat_before.mtime_secs,
                        mtime_nsec: fstat_before.mtime_nsec,
                    },
                    false,
                ));
            }
        }
        if held_hit {
            for p in &open_paths {
                self.defer_save_until_close(p);
            }
        }

        for (rel, old_sha) in unmatched_deletes {
            mutations.push(RemoteMutation {
                op: "delete".to_string(),
                path: rel,
                from_path: None,
                sha256: None,
                byte_size: None,
                mode: None,
                symlink_target: None,
                check_expected: true,
                expected_sha256: Some(old_sha),
                check_source_expected: false,
                source_expected_sha256: None,
            });
        }

        if mutations.is_empty() {
            for (k, v, _) in next_baseline_updates {
                base.insert(k, v);
            }
            self.save_persisted_sync_baseline(&base);
            if !skipped_raced_file {
                self.forget_local_renames_through(rename_seq);
                self.clear_local_dirty_marker_if_unchanged(flush_start_gen);
            }
            return Ok(None);
        }

        // Stream blobs > 256 KiB (or once inline JSON payload exceeds 1 MiB) via binary PUT /v1/blobs/{sha256}
        let mut blobs: Vec<RemoteBlobUpload> = Vec::new();
        let mut inline_bytes_acc = 0usize;
        for (sha256, raw_bytes) in raw_uploads_by_sha {
            if raw_bytes.len() > brainfs_core::K1_INLINE_BLOB_THRESHOLD
                || inline_bytes_acc.saturating_add(raw_bytes.len()) > 1024 * 1024
            {
                self.client.put_blob_bytes(&sha256, &raw_bytes).await?;
            } else {
                inline_bytes_acc = inline_bytes_acc.saturating_add(raw_bytes.len());
                blobs.push(RemoteBlobUpload {
                    sha256,
                    content_base64: BASE64_STD.encode(&raw_bytes),
                });
            }
        }

        let saved_files = saved_files_of(&mutations);
        let head_before_commit = self.head_commit_id();
        let turn_id = format!("mnt-{}", Uuid::new_v4());
        let outcome = self
            .client
            .commit_mutations(&turn_id, message, blobs, mutations)
            .await?;

        for (k, v, keep_unhydrated) in next_baseline_updates {
            if !keep_unhydrated {
                self.clear_unhydrated(&k);
            }
            base.insert(k, v);
        }
        for del in deleted_keys {
            self.clear_unhydrated(&del);
            base.remove(&del);
        }
        self.save_persisted_sync_baseline(&base);
        // A removed path that the user wrote again during the save keeps its node: the next save
        // sends the new file, and its node must still answer until then.
        let saved_files: Vec<crate::SavedFile> = saved_files
            .into_iter()
            .filter(|f| !f.deleted || local_path_not_found(&self.work_dir, &f.path))
            .collect();
        self.core.note_saved_files(&saved_files, outcome.commit_id);
        let foreign_commit_intervened = outcome.head_commit_id > outcome.commit_id;
        if !foreign_commit_intervened && outcome.commit_id == head_before_commit + 1 {
            self.set_head_commit_id(outcome.commit_id);
        }
        drop(base);
        if foreign_commit_intervened || outcome.commit_id != head_before_commit + 1 {
            // Catch up any intervening commit in this workspace. When the catch-up fails, the
            // head stays: moving it past the foreign commits would drop them on this mount. The
            // next save starts with a catch-up from this head, and the events of those commits
            // still apply.
            let _ = self.catch_up_remote_tree().await;
        }
        if !skipped_raced_file {
            self.forget_local_renames_through(rename_seq);
            self.clear_local_dirty_marker_if_unchanged(flush_start_gen);
        }
        Ok(Some(outcome.commit_id))
    }

    pub async fn status_snapshot(&self) -> DaemonStatus {
        let dirty_files = self.count_dirty_files().await;
        DaemonStatus {
            ok: true,
            workspace_id: self.workspace_id.clone(),
            backend: self.backend_label.clone(),
            mountpoint: self.user_mountpoint.to_string_lossy().to_string(),
            head_commit_id: self.head_commit_id(),
            dirty_files,
            open_files: self.core.budget().open_files(),
            pinned_ram_bytes: self.core.budget().pinned_ram_bytes(),
            cached_bytes: self.core.cache().cached_bytes(),
            auto_sync_ms: self.auto_sync_mode().period_ms(),
            last_auto_sync_error: self.lock_changes().sched.last_error.clone(),
        }
    }

    pub fn auto_sync_mode(&self) -> AutoSync {
        *self
            .auto_sync_mode
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    /// `brainfs flush`: saves every closed changed file now, with no wait. A success also counts
    /// as a save for the background scheduler, so it does not save the same change again.
    pub async fn flush_now(&self, message: &str) -> Result<Option<i64>, String> {
        let started_gen = self.lock_changes().sched.activity_gen;
        let result = self.flush_dirty(message).await;
        if result.is_ok() {
            self.lock_changes().sched.mark_saved(started_gen);
        }
        result
    }

    /// Stops new background saves and waits up to `AUTO_SYNC_SHUTDOWN_WAIT` for the save in
    /// progress, so a final flush never races a background save.
    pub async fn stop_background_saves(&self) {
        self.saves_stopping
            .store(true, std::sync::atomic::Ordering::SeqCst);
        self.save_notify.notify_one();
        let _ = tokio::time::timeout(AUTO_SYNC_SHUTDOWN_WAIT, self.save_inflight.lock()).await;
    }

    /// Starts background saves again after a final flush that did not end the mount.
    pub fn resume_background_saves(&self) {
        self.saves_stopping
            .store(false, std::sync::atomic::Ordering::SeqCst);
        self.save_notify.notify_one();
    }

    fn background_saves_stopped(&self) -> bool {
        self.saves_stopping
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    /// The save loop of a kernel mount. It waits on a wake signal while no local change is
    /// pending, so an idle mount runs no timer, no scan and no request.
    async fn run_quiet_saves(self: Arc<Self>, quiet: Duration) {
        let mut shutdown = self.subscribe_shutdown();
        loop {
            if *shutdown.borrow() {
                break;
            }
            let due = if self.background_saves_stopped() {
                None
            } else {
                self.lock_changes().sched.due_at(quiet)
            };
            let wait_for_due = async {
                match due {
                    Some(at) => tokio::time::sleep_until(at).await,
                    None => std::future::pending::<()>().await,
                }
            };
            tokio::select! {
                _ = wait_for_due => {}
                _ = self.save_notify.notified() => continue,
                changed = shutdown.changed() => {
                    if changed.is_err() || *shutdown.borrow() {
                        break;
                    }
                    continue;
                }
            }
            let _inflight = self.save_inflight.lock().await;
            if self.background_saves_stopped() {
                continue;
            }
            let now = tokio::time::Instant::now();
            let started_gen = {
                let mut st = self.lock_changes();
                match st.sched.due_at(quiet) {
                    Some(at) if at <= now => st.sched.begin_save(now, quiet),
                    _ => continue,
                }
            };
            let outcome = self.auto_sync_tick().await;
            self.lock_changes().sched.finish_save(
                started_gen,
                &outcome,
                tokio::time::Instant::now(),
                quiet,
            );
        }
    }

    pub async fn auto_sync_tick(&self) -> AutoSyncOutcome {
        let err = match self.flush_dirty("auto-sync").await {
            Ok(Some(_)) => return AutoSyncOutcome::Committed,
            Ok(None) => return AutoSyncOutcome::Nothing,
            Err(err) => err,
        };
        if err.contains(FLUSH_BUSY_ERROR) {
            return AutoSyncOutcome::Busy;
        }
        // If one file hit a CAS conflict during background auto-sync, keep the local edit in a
        // local backup and show the remote version at the path.
        if let Some(conflict_rel) = extract_cas_conflict_path(&err) {
            let clean_rel = conflict_rel.trim_matches('/').to_string();
            if validate_rel_segments(&clean_rel).is_err() {
                return AutoSyncOutcome::Failed(err);
            }
            return self.resolve_save_conflict(&clean_rel).await;
        }
        AutoSyncOutcome::Failed(err)
    }

    /// A background save met a newer remote version of `rel`. Keep the local content at
    /// `<rel>.brainfs-conflict` (or `<rel>.<8 hex>.brainfs-conflict` when that name exists),
    /// which the ignore rules keep on the mount, put the remote version at `rel`, and save the
    /// other files again.
    async fn resolve_save_conflict(&self, rel: &str) -> AutoSyncOutcome {
        if self.has_open_write(rel) {
            return self.conflict_path_busy(rel);
        }

        // Fetch the remote version first, so no network wait happens under the path guards.
        let snap = match self.client.fetch_tree(None).await {
            Ok(snap) => snap,
            Err(e) => {
                self.keep_dirty();
                return AutoSyncOutcome::Failed(format!("conflict on '{rel}': {e}"));
            }
        };
        let remote_entry = snap.entries.iter().find(|e| e.path == rel).cloned();
        let remote_bytes = match remote_entry.as_ref() {
            Some(entry) if entry.symlink_target.is_none() => {
                match self.client.fetch_blob_bytes(&entry.sha256, None).await {
                    Ok(bytes) => Some(bytes),
                    Err(e) => {
                        self.keep_dirty();
                        return AutoSyncOutcome::Failed(format!("conflict on '{rel}': {e}"));
                    }
                }
            }
            _ => None,
        };

        let default_backup = format!("{rel}.brainfs-conflict");
        let backup_rel = if lstat_confined(&self.work_dir, &default_backup).is_ok() {
            format!(
                "{rel}.{}.brainfs-conflict",
                &Uuid::new_v4().simple().to_string()[..8]
            )
        } else {
            default_backup
        };
        if validate_rel_segments(&backup_rel).is_err() {
            self.keep_dirty();
            return AutoSyncOutcome::Failed(format!(
                "conflict on '{rel}': the backup name is not valid"
            ));
        }

        // No process can open the path or the backup for writing while these guards are held.
        // A guard that is not free means a writer opened the path, or a remote apply or a
        // rename holds it.
        let Some(path_guard) = self.try_begin_remote_apply(rel) else {
            return self.conflict_path_busy(rel);
        };
        let Some(backup_guard) = self.try_begin_remote_apply(&backup_rel) else {
            drop(path_guard);
            return self.conflict_path_busy(rel);
        };

        let local = match read_local_version(&self.work_dir, rel) {
            Ok(local) => local,
            Err(e) => {
                self.keep_dirty();
                return AutoSyncOutcome::Failed(format!("conflict on '{rel}': {e}"));
            }
        };
        let local_stamp = local.stamp();
        let backup_saved = match &local {
            LocalVersion::Missing => true,
            LocalVersion::Symlink(target) => safe_relative_symlink_target(&backup_rel, target)
                .is_ok_and(|safe_t| symlink_confined(&self.work_dir, &backup_rel, &safe_t).is_ok()),
            LocalVersion::File { file, mode, .. } => {
                write_confined_file_from(&self.work_dir, &backup_rel, &mut { file }, *mode).is_ok()
            }
        };
        drop(local);
        if !backup_saved {
            // Never overwrite or unlink a conflicted local file unless its backup succeeded.
            self.keep_dirty();
            return AutoSyncOutcome::Failed(format!(
                "conflict on '{rel}': saving the local backup failed"
            ));
        }
        // The local content must still be the content in the backup, else the replacement
        // would lose an edit: keep the local file and try again at the next save.
        if read_local_stamp(&self.work_dir, rel).as_ref() != Some(&local_stamp) {
            if local_stamp != LocalStamp::Missing {
                unlink_confined(&self.work_dir, &backup_rel);
            }
            self.keep_dirty();
            return AutoSyncOutcome::Busy;
        }

        let mut base = self.baseline.lock().await;
        // A remote commit that came after the snapshot can change `rel` again. Its apply kept
        // the local file because the file is dirty, so the snapshot is old now: never write it.
        // Try again with a new snapshot.
        if self.head_commit_id() > snap.head_commit_id {
            drop(base);
            if local_stamp != LocalStamp::Missing {
                unlink_confined(&self.work_dir, &backup_rel);
            }
            self.keep_dirty();
            return AutoSyncOutcome::Busy;
        }
        match (&remote_entry, remote_bytes) {
            (Some(entry), _) if entry.symlink_target.is_some() => {
                let target = entry.symlink_target.as_deref().unwrap_or_default();
                if let Ok(safe_target) = safe_relative_symlink_target(rel, target)
                    && let Ok((ms, mn)) = symlink_confined(&self.work_dir, rel, &safe_target)
                {
                    self.clear_unhydrated(rel);
                    base.insert(
                        rel.to_string(),
                        BaselineEntry {
                            sha256: entry.sha256.clone(),
                            byte_size: entry.byte_size,
                            mode: MODE_SYMLINK,
                            symlink_target: Some(safe_target),
                            mtime_secs: ms,
                            mtime_nsec: mn,
                        },
                    );
                }
            }
            (Some(entry), Some(bytes)) => {
                if let Ok((ms, mn)) =
                    write_confined_file_with_mode(&self.work_dir, rel, &bytes, entry.mode as u32)
                {
                    let byte_size = bytes.len() as u64;
                    let _ = self.core.cache().put_clean_blob(&entry.sha256, bytes);
                    self.clear_unhydrated(rel);
                    base.insert(
                        rel.to_string(),
                        BaselineEntry {
                            sha256: entry.sha256.clone(),
                            byte_size,
                            mode: entry.mode,
                            symlink_target: None,
                            mtime_secs: ms,
                            mtime_nsec: mn,
                        },
                    );
                }
            }
            _ => {
                unlink_confined(&self.work_dir, rel);
                self.clear_unhydrated(rel);
                base.remove(rel);
            }
        }
        self.save_persisted_sync_baseline(&base);
        if local_stamp != LocalStamp::Missing {
            self.record_conflict_backup(&backup_rel);
        }
        drop(backup_guard);
        drop(path_guard);
        drop(base);
        // The kernel caches of the path and of the new backup are stale now.
        self.notify_remote_path_updated(rel);
        self.notify_remote_path_updated(&backup_rel);

        match self.flush_dirty("auto-sync-retry").await {
            Ok(_) => AutoSyncOutcome::ConflictResolved,
            Err(retry_err) if retry_err.contains(FLUSH_BUSY_ERROR) => AutoSyncOutcome::Busy,
            Err(retry_err) => AutoSyncOutcome::Failed(retry_err),
        }
    }

    /// The conflict path is in use. The next save comes after the quiet period: it skips the
    /// path while a writer holds it open and saves the other files. The close of the last writer
    /// starts the save that resolves the conflict.
    fn conflict_path_busy(&self, rel: &str) -> AutoSyncOutcome {
        if self.has_open_write(rel) {
            self.defer_save_until_close(rel);
        } else {
            self.keep_dirty();
        }
        AutoSyncOutcome::Busy
    }

    pub fn spawn_background_loops(
        self: &Arc<Self>,
        auto_sync: AutoSync,
        unmount_hook: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> Result<(), String> {
        *self
            .auto_sync_mode
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = auto_sync;
        let _ = std::fs::remove_file(&self.control_sock_path);
        let listener = UnixListener::bind(&self.control_sock_path).map_err(|e| {
            format!(
                "bind control socket '{}' failed: {e}",
                self.control_sock_path.display()
            )
        })?;
        let euid = unsafe { libc::geteuid() };
        if euid == 0 {
            #[cfg(target_os = "linux")]
            {
                // Traverse-only (0711) on runtime_dir so staging/ and blobs/ (0700) stay private
                // while unprivileged sandbox user processes can connect to control.sock.
                let _ = std::fs::set_permissions(
                    &self.runtime_dir,
                    std::fs::Permissions::from_mode(0o711),
                );
                let _ = std::fs::set_permissions(
                    &self.control_sock_path,
                    std::fs::Permissions::from_mode(0o666),
                );
            }
            #[cfg(not(target_os = "linux"))]
            {
                let _ = std::fs::set_permissions(
                    &self.control_sock_path,
                    std::fs::Permissions::from_mode(0o600),
                );
            }
        } else {
            let _ = std::fs::set_permissions(
                &self.control_sock_path,
                std::fs::Permissions::from_mode(0o600),
            );
        }

        // 1. SSE live replication + reconnect loop
        let daemon_sse = Arc::clone(self);
        let mut shutdown_sse = self.subscribe_shutdown();
        tokio::spawn(async move {
            loop {
                if *shutdown_sse.borrow() {
                    break;
                }
                let _ = daemon_sse.catch_up_remote_tree().await;
                let cursor = daemon_sse.head_commit_id();
                let (ev_tx, mut ev_rx) = tokio::sync::mpsc::unbounded_channel::<CommitEvent>();
                let d_apply = Arc::clone(&daemon_sse);
                let apply_handle = tokio::spawn(async move {
                    while let Some(ev) = ev_rx.recv().await {
                        if d_apply.apply_remote_commit(ev).await.is_err() {
                            let _ = d_apply.catch_up_remote_tree().await;
                        }
                    }
                });

                let _ = daemon_sse
                    .client
                    .connect_sse_once(
                        cursor,
                        move |ev| {
                            let _ = ev_tx.send(ev);
                        },
                        shutdown_sse.clone(),
                    )
                    .await;
                apply_handle.abort();

                if *shutdown_sse.borrow() {
                    break;
                }
                tokio::select! {
                    _ = shutdown_sse.changed() => {
                        if *shutdown_sse.borrow() {
                            break;
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_millis(350)) => {}
                }
            }
        });

        // 2. Background saves: a periodic scan for `sync --watch`, or a quiet-period save for
        //    kernel mounts, whose handlers report every local change.
        match auto_sync {
            AutoSync::Scan(interval) => {
                let daemon_watch = Arc::clone(self);
                let mut shutdown_watch = self.subscribe_shutdown();
                tokio::spawn(async move {
                    loop {
                        tokio::select! {
                            _ = shutdown_watch.changed() => {
                                if *shutdown_watch.borrow() {
                                    break;
                                }
                            }
                            _ = tokio::time::sleep(interval) => {
                                let _inflight = daemon_watch.save_inflight.lock().await;
                                if !daemon_watch.background_saves_stopped() {
                                    let outcome = daemon_watch.auto_sync_tick().await;
                                    daemon_watch.lock_changes().sched.record_scan_outcome(&outcome);
                                }
                            }
                        }
                    }
                });
            }
            AutoSync::Quiet(quiet) => {
                tokio::spawn(Arc::clone(self).run_quiet_saves(quiet));
            }
            AutoSync::Off => {}
        }

        // 3. Control Unix domain socket server (`flush`, `status`, `invoke_projection`, `unmount`)
        let daemon_ctrl = Arc::clone(self);
        let mut shutdown_ctrl = self.subscribe_shutdown();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_ctrl.changed() => {
                        if *shutdown_ctrl.borrow() {
                            let _ = std::fs::remove_file(&daemon_ctrl.control_sock_path);
                            break;
                        }
                    }
                    acc = listener.accept() => {
                        let Ok((stream, _)) = acc else {
                            continue;
                        };
                        let d_conn = Arc::clone(&daemon_ctrl);
                        let hook_clone = unmount_hook.clone();
                        tokio::spawn(async move {
                            handle_control_client(d_conn, stream, hook_clone).await;
                        });
                    }
                }
            }
        });

        Ok(())
    }

    fn refresh_ignore_if_present(&self) -> BrainFsIgnore {
        if let Ok((bytes, _, _)) = read_confined_regular_file(&self.work_dir, ".brainfsignore") {
            let text = String::from_utf8_lossy(&bytes);
            let ig = BrainFsIgnore::from_ignore_file_text(&text);
            self.core.set_ignore(ig.clone());
            ig
        } else {
            BrainFsIgnore::default()
        }
    }
}

pub(crate) fn confined_open_dir_fd(
    work_dir: &Path,
    dir_rel: &Path,
) -> std::io::Result<std::os::fd::OwnedFd> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;

    let c_root = CString::new(work_dir.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    let root_raw = unsafe {
        libc::open(
            c_root.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if root_raw < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let mut cur_fd = unsafe { OwnedFd::from_raw_fd(root_raw) };

    for comp in dir_rel.components() {
        let std::path::Component::Normal(seg) = comp else {
            return Err(std::io::Error::from_raw_os_error(libc::EACCES));
        };
        let seg_bytes = seg.as_bytes();
        if seg_bytes.is_empty() || seg_bytes == b"." || seg_bytes == b".." {
            return Err(std::io::Error::from_raw_os_error(libc::EACCES));
        }
        let c_seg =
            CString::new(seg_bytes).map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
        let next_raw = unsafe {
            libc::openat(
                cur_fd.as_raw_fd(),
                c_seg.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if next_raw < 0 {
            return Err(std::io::Error::last_os_error());
        }
        cur_fd = unsafe { OwnedFd::from_raw_fd(next_raw) };
    }
    Ok(cur_fd)
}

pub(crate) fn confined_open_parent_and_leaf(
    work_dir: &Path,
    rel: &Path,
) -> std::io::Result<(std::os::fd::OwnedFd, std::ffi::CString)> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let mut comps: Vec<&std::ffi::OsStr> = Vec::new();
    for comp in rel.components() {
        let std::path::Component::Normal(seg) = comp else {
            return Err(std::io::Error::from_raw_os_error(libc::EACCES));
        };
        let b = seg.as_bytes();
        if b.is_empty() || b == b"." || b == b".." {
            return Err(std::io::Error::from_raw_os_error(libc::EACCES));
        }
        comps.push(seg);
    }
    let Some(leaf) = comps.pop() else {
        return Err(std::io::Error::from_raw_os_error(libc::EINVAL));
    };
    let mut parent_rel = PathBuf::new();
    for seg in comps {
        parent_rel.push(seg);
    }
    let parent_fd = confined_open_dir_fd(work_dir, &parent_rel)?;
    let c_leaf = CString::new(leaf.as_bytes())
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    Ok((parent_fd, c_leaf))
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct ConfinedNodeStat {
    pub mode: u32,
    pub size: u64,
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    pub blocks: u64,
    pub atime_sec: i64,
    pub atime_nsec: i64,
    pub mtime_sec: i64,
    pub mtime_nsec: i64,
    pub ctime_sec: i64,
    pub ctime_nsec: i64,
}

impl ConfinedNodeStat {
    #[allow(clippy::unnecessary_cast)]
    pub fn from_libc_stat(st: &libc::stat) -> Self {
        Self {
            mode: st.st_mode as u32,
            size: st.st_size.max(0) as u64,
            blocks: st.st_blocks.max(0) as u64,
            atime_sec: st.st_atime as i64,
            atime_nsec: st.st_atime_nsec as i64,
            mtime_sec: st.st_mtime as i64,
            mtime_nsec: st.st_mtime_nsec as i64,
            ctime_sec: st.st_ctime as i64,
            ctime_nsec: st.st_ctime_nsec as i64,
        }
    }

    // `mode_t` is u16 on macOS and u32 on Linux, so the cast is needed on one host only.
    #[allow(clippy::unnecessary_cast)]
    pub fn is_symlink(&self) -> bool {
        (self.mode & (libc::S_IFMT as u32)) == (libc::S_IFLNK as u32)
    }

    // `mode_t` is u16 on macOS and u32 on Linux, so the cast is needed on one host only.
    #[allow(clippy::unnecessary_cast)]
    pub fn is_dir(&self) -> bool {
        (self.mode & (libc::S_IFMT as u32)) == (libc::S_IFDIR as u32)
    }

    // `mode_t` is u16 on macOS and u32 on Linux, so the cast is needed on one host only.
    #[allow(clippy::unnecessary_cast)]
    pub fn is_file(&self) -> bool {
        (self.mode & (libc::S_IFMT as u32)) == (libc::S_IFREG as u32)
    }
}

pub(crate) fn confined_lstat(work_dir: &Path, rel: &Path) -> std::io::Result<ConfinedNodeStat> {
    confined_fstatat(work_dir, rel).map(|st| ConfinedNodeStat::from_libc_stat(&st))
}

#[cfg_attr(target_os = "linux", allow(dead_code))]
pub(crate) fn confined_utimensat(
    work_dir: &Path,
    rel: &Path,
    times: &[libc::timespec; 2],
) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;

    if rel.as_os_str().is_empty() {
        let root_fd = confined_open_dir_fd(work_dir, Path::new(""))?;
        let rc = unsafe { libc::futimens(root_fd.as_raw_fd(), times.as_ptr()) };
        if rc < 0 {
            return Err(std::io::Error::last_os_error());
        }
        return Ok(());
    }
    let (parent_fd, c_leaf) = confined_open_parent_and_leaf(work_dir, rel)?;
    let rc = unsafe {
        libc::utimensat(
            parent_fd.as_raw_fd(),
            c_leaf.as_ptr(),
            times.as_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if rc < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

pub(crate) fn confined_fstatat(work_dir: &Path, rel: &Path) -> std::io::Result<libc::stat> {
    use std::os::fd::AsRawFd;

    if rel.as_os_str().is_empty() {
        let root_fd = confined_open_dir_fd(work_dir, Path::new(""))?;
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::fstat(root_fd.as_raw_fd(), &mut st) };
        if rc < 0 {
            return Err(std::io::Error::last_os_error());
        }
        return Ok(st);
    }
    let (parent_fd, c_leaf) = confined_open_parent_and_leaf(work_dir, rel)?;
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    let rc = unsafe {
        libc::fstatat(
            parent_fd.as_raw_fd(),
            c_leaf.as_ptr(),
            &mut st,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if rc < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(st)
}

pub(crate) fn confined_openat_file(
    work_dir: &Path,
    rel: &Path,
    flags: libc::c_int,
    mode: u32,
) -> std::io::Result<std::fs::File> {
    use std::os::fd::{AsRawFd, FromRawFd};

    let (parent_fd, c_leaf) = confined_open_parent_and_leaf(work_dir, rel)?;
    let raw = unsafe {
        libc::openat(
            parent_fd.as_raw_fd(),
            c_leaf.as_ptr(),
            flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            (mode & 0o7777) as libc::c_uint,
        )
    };
    if raw < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(unsafe { std::fs::File::from_raw_fd(raw) })
}

pub(crate) fn confined_mkdirat(work_dir: &Path, rel: &Path, mode: u32) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;

    let (parent_fd, c_leaf) = confined_open_parent_and_leaf(work_dir, rel)?;
    let rc = unsafe {
        libc::mkdirat(
            parent_fd.as_raw_fd(),
            c_leaf.as_ptr(),
            (mode & 0o777) as libc::mode_t,
        )
    };
    if rc < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

pub(crate) fn confined_unlinkat(
    work_dir: &Path,
    rel: &Path,
    remove_dir: bool,
) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;

    let (parent_fd, c_leaf) = confined_open_parent_and_leaf(work_dir, rel)?;
    let flags = if remove_dir { libc::AT_REMOVEDIR } else { 0 };
    let rc = unsafe { libc::unlinkat(parent_fd.as_raw_fd(), c_leaf.as_ptr(), flags) };
    if rc < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

pub(crate) fn confined_symlinkat_new(
    work_dir: &Path,
    rel: &Path,
    safe_target: &str,
) -> std::io::Result<()> {
    use std::ffi::CString;
    use std::os::fd::AsRawFd;

    let (parent_fd, c_leaf) = confined_open_parent_and_leaf(work_dir, rel)?;
    let c_target = CString::new(safe_target.as_bytes())
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    let rc = unsafe { libc::symlinkat(c_target.as_ptr(), parent_fd.as_raw_fd(), c_leaf.as_ptr()) };
    if rc < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

pub(crate) fn confined_readlinkat(work_dir: &Path, rel: &Path) -> std::io::Result<Vec<u8>> {
    use std::os::fd::AsRawFd;

    let (parent_fd, c_leaf) = confined_open_parent_and_leaf(work_dir, rel)?;
    readlinkat_fd_bytes(parent_fd.as_raw_fd(), &c_leaf)
}

fn readlinkat_fd_bytes(
    dir_fd: libc::c_int,
    c_name: &std::ffi::CString,
) -> std::io::Result<Vec<u8>> {
    let mut buf = vec![0u8; 4096];
    let n = unsafe {
        libc::readlinkat(
            dir_fd,
            c_name.as_ptr(),
            buf.as_mut_ptr() as *mut libc::c_char,
            buf.len(),
        )
    };
    if n < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let len = n as usize;
    if len >= buf.len() {
        return Err(std::io::Error::from_raw_os_error(libc::ENAMETOOLONG));
    }
    buf.truncate(len);
    Ok(buf)
}

pub(crate) fn confined_readdir_entries(
    work_dir: &Path,
    dir_rel: &Path,
) -> std::io::Result<Vec<(String, libc::stat)>> {
    use std::os::fd::AsRawFd;

    let dir_fd = confined_open_dir_fd(work_dir, dir_rel)?;
    readdir_entries_from_fd(dir_fd.as_raw_fd())
}

fn readdir_entries_from_fd(dir_fd: libc::c_int) -> std::io::Result<Vec<(String, libc::stat)>> {
    use std::ffi::{CStr, CString};

    let dup_fd = unsafe { libc::fcntl(dir_fd, libc::F_DUPFD_CLOEXEC, 0) };
    if dup_fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let dirp = unsafe { libc::fdopendir(dup_fd) };
    if dirp.is_null() {
        let err = std::io::Error::last_os_error();
        unsafe {
            libc::close(dup_fd);
        }
        return Err(err);
    }

    let mut names = Vec::new();
    loop {
        unsafe {
            #[cfg(target_os = "macos")]
            {
                *libc::__error() = 0;
            }
            #[cfg(target_os = "linux")]
            {
                *libc::__errno_location() = 0;
            }
        }
        let ent = unsafe { libc::readdir(dirp) };
        if ent.is_null() {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error().unwrap_or(0) != 0 {
                unsafe {
                    libc::closedir(dirp);
                }
                return Err(err);
            }
            break;
        }
        let c_name = unsafe { CStr::from_ptr((*ent).d_name.as_ptr()) };
        if let Ok(s) = c_name.to_str()
            && s != "."
            && s != ".."
        {
            names.push(s.to_string());
        }
    }
    unsafe {
        libc::closedir(dirp);
    }

    names.sort();
    let mut out = Vec::with_capacity(names.len());
    for name in names {
        let Ok(c_name) = CString::new(name.as_bytes()) else {
            continue;
        };
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        let rc =
            unsafe { libc::fstatat(dir_fd, c_name.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) };
        if rc == 0 {
            out.push((name, st));
        }
    }
    Ok(out)
}

fn validate_renamed_entry_symlinks_at(
    from_parent_fd: &std::os::fd::OwnedFd,
    from_leaf: &std::ffi::CString,
    to_clean: &str,
) -> Result<(), String> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    let rc = unsafe {
        libc::fstatat(
            from_parent_fd.as_raw_fd(),
            from_leaf.as_ptr(),
            &mut st,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if rc < 0 {
        return Err(format!(
            "fstatat failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    let ftype = st.st_mode & libc::S_IFMT;
    if ftype == libc::S_IFLNK {
        let raw_bytes = readlinkat_fd_bytes(from_parent_fd.as_raw_fd(), from_leaf)
            .map_err(|e| format!("readlinkat failed: {e}"))?;
        let raw_target = String::from_utf8_lossy(&raw_bytes);
        safe_relative_symlink_target(to_clean, &raw_target)?;
        return Ok(());
    }
    if ftype == libc::S_IFDIR {
        let dir_raw = unsafe {
            libc::openat(
                from_parent_fd.as_raw_fd(),
                from_leaf.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if dir_raw < 0 {
            return Err(format!(
                "openat directory failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        let dir_fd = unsafe { OwnedFd::from_raw_fd(dir_raw) };
        validate_renamed_dir_symlinks_rec_at(&dir_fd, "", to_clean)?;
    }
    Ok(())
}

fn validate_renamed_dir_symlinks_rec_at(
    cur_dir_fd: &std::os::fd::OwnedFd,
    rel_sub: &str,
    to_clean: &str,
) -> Result<(), String> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let entries = readdir_entries_from_fd(cur_dir_fd.as_raw_fd())
        .map_err(|e| format!("readdir failed: {e}"))?;
    for (name, st) in entries {
        let child_sub = if rel_sub.is_empty() {
            name.clone()
        } else {
            format!("{rel_sub}/{name}")
        };
        let c_name = CString::new(name.as_bytes()).map_err(|e| format!("invalid name: {e}"))?;
        let ftype = st.st_mode & libc::S_IFMT;
        if ftype == libc::S_IFLNK {
            let dest_link_rel = if to_clean.is_empty() {
                child_sub
            } else {
                format!("{to_clean}/{child_sub}")
            };
            let raw_bytes = readlinkat_fd_bytes(cur_dir_fd.as_raw_fd(), &c_name)
                .map_err(|e| format!("readlinkat failed: {e}"))?;
            let raw_target = String::from_utf8_lossy(&raw_bytes);
            safe_relative_symlink_target(&dest_link_rel, &raw_target)?;
        } else if ftype == libc::S_IFDIR {
            let sub_raw = unsafe {
                libc::openat(
                    cur_dir_fd.as_raw_fd(),
                    c_name.as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                )
            };
            if sub_raw < 0 {
                return Err(format!(
                    "openat subdir failed: {}",
                    std::io::Error::last_os_error()
                ));
            }
            let sub_fd = unsafe { OwnedFd::from_raw_fd(sub_raw) };
            validate_renamed_dir_symlinks_rec_at(&sub_fd, &child_sub, to_clean)?;
        }
    }
    Ok(())
}

pub fn safe_relative_symlink_target(
    rel_link_path: &str,
    raw_target: &str,
) -> Result<String, String> {
    let cleaned_link = rel_link_path.trim_matches('/');
    let _resolved_rel =
        resolve_symlink_rel(cleaned_link, raw_target, PathViolationContext::Read)
            .map_err(|e| format!("symlink target '{raw_target}' escapes workspace root: {e}"))?;
    let trimmed = raw_target.strip_suffix('/').unwrap_or(raw_target);
    if trimmed.is_empty() || trimmed.starts_with('/') {
        return Err(format!("symlink target '{raw_target}' is not relative"));
    }
    Ok(trimmed.to_string())
}

/// Returns `true` when `rel_path` is NOT tracked under its exact spelling in `base`, yet on
/// the host filesystem (e.g. case-insensitive or Unicode-normalizing macOS APFS) `rel_path`
/// resolves to a directory, collides with a file ancestor, or shares the exact same `st_ino`
/// as an already-materialized `base` entry.
fn is_shadowed_by_host_fs_collision(
    work_dir: &Path,
    rel_path: &str,
    base: &BTreeMap<String, BaselineEntry>,
) -> bool {
    if base.contains_key(rel_path) {
        return false;
    }
    let segs: Vec<&str> = rel_path.split('/').filter(|s| !s.is_empty()).collect();
    if segs.len() > 1 {
        let mut prefix = String::new();
        for seg in &segs[..segs.len() - 1] {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(seg);
            if let Ok(anc_st) = lstat_confined(work_dir, &prefix)
                && !anc_st.is_dir
            {
                return true;
            }
        }
    }

    let Ok(target_st) = lstat_confined(work_dir, rel_path) else {
        return false;
    };
    if target_st.is_dir {
        return true;
    }
    let rel_seg_cnt = segs.len();
    let rel_is_ascii = rel_path.is_ascii();
    for k in base.keys() {
        if k == rel_path {
            continue;
        }
        let candidate = if rel_is_ascii && k.is_ascii() {
            k.eq_ignore_ascii_case(rel_path)
        } else {
            k.split('/').filter(|s| !s.is_empty()).count() == rel_seg_cnt
        };
        if candidate
            && let Ok(k_st) = lstat_confined(work_dir, k)
            && k_st.ino == target_st.ino
        {
            return true;
        }
    }
    false
}

/// Reconciles `readdir`-discovered disk paths against `base` by `st_ino` so directory case
/// sharing (`src/` vs `SRC/`) or APFS Unicode NFD/NFC normalization maps back to the canonical
/// `base` key instead of triggering spurious renames or deletes.
fn normalize_disk_files_against_baseline(
    work_dir: &Path,
    base: &BTreeMap<String, BaselineEntry>,
    raw_disk_files: BTreeSet<String>,
) -> BTreeSet<String> {
    let missing_base: Vec<(&String, u64)> = base
        .keys()
        .filter(|k| !raw_disk_files.contains(*k))
        .filter_map(|k| lstat_confined(work_dir, k).ok().map(|st| (k, st.ino)))
        .collect();
    if missing_base.is_empty() {
        return raw_disk_files;
    }

    let mut base_by_ino: BTreeMap<u64, String> = BTreeMap::new();
    for (k, ino) in missing_base {
        base_by_ino.entry(ino).or_insert_with(|| k.clone());
    }

    let mut normalized = BTreeSet::new();
    for disk_rel in raw_disk_files {
        if !base.contains_key(&disk_rel)
            && let Ok(st) = lstat_confined(work_dir, &disk_rel)
            && let Some(orig_base_key) = base_by_ino.get(&st.ino)
        {
            normalized.insert(orig_base_key.clone());
        } else {
            normalized.insert(disk_rel);
        }
    }
    normalized
}

async fn handle_control_client(
    daemon: Arc<WorkspaceStagingDaemon>,
    stream: UnixStream,
    unmount_hook: Option<Arc<dyn Fn() + Send + Sync>>,
) {
    let daemon_euid = unsafe { libc::geteuid() };
    let Ok(cred) = stream.peer_cred() else {
        return;
    };
    let peer_uid = cred.uid();
    let allowed =
        peer_uid == daemon_euid || peer_uid == 0 || daemon.authorized_peer_uid == Some(peer_uid);
    if !allowed {
        return;
    }

    let (reader, mut writer) = stream.into_split();
    let mut lines = BufReader::new(reader).lines();
    let Ok(Some(line)) = lines.next_line().await else {
        return;
    };
    let Ok(req) = serde_json::from_str::<Value>(&line) else {
        return;
    };
    let cmd = req.get("cmd").and_then(Value::as_str).unwrap_or("");

    let resp = match cmd {
        "status" => serde_json::to_value(daemon.status_snapshot().await).unwrap_or(json!({})),
        "flush" => match daemon.flush_now("brainfs flush").await {
            Ok(commit_id) => {
                let st = daemon.status_snapshot().await;
                json!({
                    "ok": true,
                    "commitId": commit_id,
                    "headCommitId": st.head_commit_id,
                    "dirtyFiles": st.dirty_files,
                })
            }
            Err(err) => json!({ "ok": false, "error": err }),
        },
        "invoke_projection" => {
            let path = req.get("path").and_then(Value::as_str).unwrap_or("");
            if req.get("help").and_then(Value::as_bool).unwrap_or(false) {
                let schema_help = render_projection_help(&daemon, path);
                json!({
                    "ok": true,
                    "outcome": { "status": "text", "output": schema_help }
                })
            } else {
                let args = req.get("arguments").cloned().unwrap_or_else(|| json!({}));
                match daemon.client.invoke_projection(path, args).await {
                    Ok(outcome) => json!({ "ok": true, "outcome": outcome }),
                    Err(err) => json!({ "ok": false, "error": err }),
                }
            }
        }
        "unmount" => {
            let force = req.get("force").and_then(Value::as_bool).unwrap_or(false);
            daemon.stop_background_saves().await;
            if !force && let Err(err) = daemon.flush_dirty("unmount flush").await {
                // The mount stays up, so its background saves go on.
                daemon.resume_background_saves();
                if daemon.count_dirty_files().await > 0 {
                    let _ = write_private_runtime_file(
                        &daemon.runtime_dir.join("dirty_marker"),
                        err.as_bytes(),
                    );
                }
                let reply = json!({ "ok": false, "error": err });
                let _ = writer.write_all(format!("{reply}\n").as_bytes()).await;
                let _ = writer.flush().await;
                return;
            }
            // Unmount kernel VFS BEFORE computing final `dirty_marker` state so no concurrent
            // kernel write can land after `dirty_marker` is cleared!
            if let Some(hook) = unmount_hook {
                hook();
            }
            if !force {
                let _ = daemon.flush_dirty("post-unmount final flush").await;
            }
            if daemon.count_dirty_files().await == 0 && !daemon.has_conflict_backup() {
                let _ = std::fs::remove_file(daemon.runtime_dir.join("dirty_marker"));
            } else {
                let _ = write_private_runtime_file(
                    &daemon.runtime_dir.join("dirty_marker"),
                    b"unflushed",
                );
            }
            let reply = json!({ "ok": true });
            let _ = writer.write_all(format!("{reply}\n").as_bytes()).await;
            let _ = writer.flush().await;
            daemon.trigger_shutdown();
            let _ = std::fs::remove_file(&daemon.control_sock_path);
            return;
        }
        other => json!({ "ok": false, "error": format!("unknown control command '{other}'") }),
    };

    let _ = writer.write_all(format!("{resp}\n").as_bytes()).await;
    let _ = writer.flush().await;
}

pub async fn send_control_request(mountpoint: &Path, request: &Value) -> Result<Value, String> {
    let sock_path = mount_control_socket_path(mountpoint);
    send_control_request_by_sock(&sock_path, request)
        .await
        .map_err(|e| {
            format!(
                "no active brainfs mount/sync found for '{}' ({}): {e}",
                mountpoint.display(),
                sock_path.display()
            )
        })
}

pub async fn send_control_request_by_sock(
    sock_path: &Path,
    request: &Value,
) -> Result<Value, String> {
    let stream = UnixStream::connect(sock_path).await.map_err(|e| {
        format!(
            "connect control socket '{}' failed: {e}",
            sock_path.display()
        )
    })?;
    let (reader, mut writer) = stream.into_split();
    let line = format!("{}\n", serde_json::to_string(request).unwrap());
    writer
        .write_all(line.as_bytes())
        .await
        .map_err(|e| format!("write control socket failed: {e}"))?;
    writer
        .flush()
        .await
        .map_err(|e| format!("flush control socket failed: {e}"))?;

    let mut buf_reader = BufReader::new(reader).lines();
    let Some(resp_line) = buf_reader
        .next_line()
        .await
        .map_err(|e| format!("read control socket failed: {e}"))?
    else {
        return Err("empty response from brainfs mount daemon".to_string());
    };
    serde_json::from_str::<Value>(&resp_line)
        .map_err(|e| format!("parse control response failed: {e}"))
}

fn render_projection_help(daemon: &WorkspaceStagingDaemon, raw_path: &str) -> String {
    let Some(entry) = daemon.lookup_projected_tool(raw_path) else {
        return format!("Usage: {raw_path} [--key value ...]\n");
    };
    let mut out = format!("Usage: {} [OPTIONS]\n", entry.path);
    if let Some(desc) = &entry.description
        && !desc.is_empty()
    {
        out.push('\n');
        out.push_str(desc);
        out.push('\n');
    }
    if let Some(schema) = &entry.input_schema
        && let Some(props) = schema.get("properties").and_then(Value::as_object)
        && !props.is_empty()
    {
        out.push_str("\nOptions:\n");
        for (name, prop) in props {
            let ty = prop.get("type").and_then(Value::as_str).unwrap_or("value");
            let desc = prop
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("");
            out.push_str(&format!("  --{name} <{ty}>  {desc}\n"));
        }
    }
    out
}

#[derive(Debug, Clone, Copy)]
struct ConfinedStat {
    ino: u64,
    mode: u32,
    size: u64,
    mtime_secs: i64,
    mtime_nsec: u32,
    is_reg: bool,
    is_dir: bool,
    is_symlink: bool,
}

impl ConfinedStat {
    #[allow(clippy::unnecessary_cast)]
    fn from_libc_stat(st: &libc::stat) -> Self {
        let mode = st.st_mode as u32;
        let fmt = mode & (libc::S_IFMT as u32);
        Self {
            ino: st.st_ino as u64,
            mode,
            size: st.st_size.max(0) as u64,
            mtime_secs: st.st_mtime as i64,
            mtime_nsec: st.st_mtime_nsec.max(0) as u32,
            is_reg: fmt == (libc::S_IFREG as u32),
            is_dir: fmt == (libc::S_IFDIR as u32),
            is_symlink: fmt == (libc::S_IFLNK as u32),
        }
    }

    fn from_std_meta(meta: &std::fs::Metadata) -> Self {
        let mode = meta.mode();
        Self {
            ino: meta.ino(),
            mode,
            size: meta.len(),
            mtime_secs: meta.mtime(),
            mtime_nsec: meta.mtime_nsec().max(0) as u32,
            is_reg: meta.is_file(),
            is_dir: meta.is_dir(),
            is_symlink: meta.file_type().is_symlink(),
        }
    }

    fn file_mode(&self) -> i32 {
        let m = (self.mode & 0o777) as i32;
        if m & 0o111 != 0 { 0o755 } else { 0o644 }
    }
}

fn validate_rel_segments(rel_path: &str) -> Result<Vec<&str>, String> {
    if rel_path.is_empty() || rel_path.contains('\0') {
        return Err(format!("invalid relative path '{rel_path}'"));
    }
    let parts: Vec<&str> = rel_path.split('/').collect();
    if parts
        .iter()
        .any(|seg| seg.is_empty() || *seg == "." || *seg == "..")
    {
        return Err(format!("invalid path segments in '{rel_path}'"));
    }
    Ok(parts)
}

fn open_root_dir_fd(work_dir: &Path) -> Result<std::os::fd::OwnedFd, String> {
    use std::ffi::CString;
    use std::os::fd::{FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;

    let c_root = CString::new(work_dir.as_os_str().as_bytes())
        .map_err(|_| format!("invalid work_dir '{}'", work_dir.display()))?;
    let raw = unsafe {
        libc::open(
            c_root.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if raw < 0 {
        let err = std::io::Error::last_os_error();
        return Err(format!(
            "open work_dir '{}' failed: {err}",
            work_dir.display()
        ));
    }
    Ok(unsafe { OwnedFd::from_raw_fd(raw) })
}

fn open_confined_parent_dir_fd(
    work_dir: &Path,
    rel_path: &str,
    create_parents: bool,
) -> Result<(std::os::fd::OwnedFd, std::ffi::CString), String> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let parts = validate_rel_segments(rel_path)?;
    let mut cur = open_root_dir_fd(work_dir)?;

    for seg in &parts[..parts.len() - 1] {
        let c_seg = CString::new(*seg).map_err(|_| format!("invalid segment '{seg}'"))?;
        let mut next_raw = unsafe {
            libc::openat(
                cur.as_raw_fd(),
                c_seg.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if next_raw < 0 {
            let err = std::io::Error::last_os_error();
            if create_parents && err.raw_os_error() == Some(libc::ENOENT) {
                let mk = unsafe { libc::mkdirat(cur.as_raw_fd(), c_seg.as_ptr(), 0o755) };
                if mk < 0 {
                    let mk_err = std::io::Error::last_os_error();
                    if mk_err.raw_os_error() != Some(libc::EEXIST) {
                        return Err(format!("mkdirat '{seg}' failed: {mk_err}"));
                    }
                }
                next_raw = unsafe {
                    libc::openat(
                        cur.as_raw_fd(),
                        c_seg.as_ptr(),
                        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                    )
                };
            }
            if next_raw < 0 {
                let final_err = std::io::Error::last_os_error();
                return Err(format!(
                    "openat ancestor '{seg}' for '{rel_path}' failed: {final_err}"
                ));
            }
        }
        cur = unsafe { OwnedFd::from_raw_fd(next_raw) };
    }

    let leaf = parts[parts.len() - 1];
    let c_leaf = CString::new(leaf).map_err(|_| format!("invalid leaf '{leaf}'"))?;
    Ok((cur, c_leaf))
}

fn lstat_in_parent(
    parent_fd: &std::os::fd::OwnedFd,
    leaf: &std::ffi::CStr,
) -> Result<ConfinedStat, std::io::Error> {
    use std::os::fd::AsRawFd;

    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    let rc = unsafe {
        libc::fstatat(
            parent_fd.as_raw_fd(),
            leaf.as_ptr(),
            &mut st,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if rc < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(ConfinedStat::from_libc_stat(&st))
}

fn lstat_confined(work_dir: &Path, rel_path: &str) -> Result<ConfinedStat, String> {
    let (parent_fd, leaf) = open_confined_parent_dir_fd(work_dir, rel_path, false)?;
    lstat_in_parent(&parent_fd, &leaf).map_err(|e| format!("fstatat '{rel_path}' failed: {e}"))
}

fn readlink_confined(work_dir: &Path, rel_path: &str) -> Result<(String, (i64, u32)), String> {
    use std::os::fd::AsRawFd;

    let (parent_fd, leaf) = open_confined_parent_dir_fd(work_dir, rel_path, false)?;
    let st = lstat_in_parent(&parent_fd, &leaf)
        .map_err(|e| format!("fstatat '{rel_path}' failed: {e}"))?;
    if !st.is_symlink {
        return Err(format!("'{rel_path}' is not a symlink"));
    }
    let mut buf = vec![0u8; 4096];
    let n = unsafe {
        libc::readlinkat(
            parent_fd.as_raw_fd(),
            leaf.as_ptr(),
            buf.as_mut_ptr() as *mut libc::c_char,
            buf.len(),
        )
    };
    if n < 0 {
        let err = std::io::Error::last_os_error();
        return Err(format!("readlinkat '{rel_path}' failed: {err}"));
    }
    let raw = String::from_utf8_lossy(&buf[..n as usize]).to_string();
    Ok((raw, (st.mtime_secs, st.mtime_nsec)))
}

fn open_confined_regular_file(
    work_dir: &Path,
    rel_path: &str,
) -> Result<(std::fs::File, ConfinedStat), String> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let (parent_fd, leaf) = open_confined_parent_dir_fd(work_dir, rel_path, false)?;
    let raw = unsafe {
        libc::openat(
            parent_fd.as_raw_fd(),
            leaf.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK,
        )
    };
    if raw < 0 {
        let err = std::io::Error::last_os_error();
        return Err(format!("openat '{rel_path}' failed: {err}"));
    }
    let owned = unsafe { OwnedFd::from_raw_fd(raw) };
    let file = std::fs::File::from(owned);
    let meta = file
        .metadata()
        .map_err(|e| format!("fstat '{rel_path}' failed: {e}"))?;
    let st = ConfinedStat::from_std_meta(&meta);
    if !st.is_reg {
        return Err(format!("refusing to read non-regular file '{rel_path}'"));
    }
    unsafe {
        let flags = libc::fcntl(file.as_raw_fd(), libc::F_GETFL);
        if flags >= 0 && (flags & libc::O_NONBLOCK) != 0 {
            let _ = libc::fcntl(file.as_raw_fd(), libc::F_SETFL, flags & !libc::O_NONBLOCK);
        }
    }
    Ok((file, st))
}

fn read_confined_regular_file(
    work_dir: &Path,
    rel_path: &str,
) -> Result<(Vec<u8>, ConfinedStat, ConfinedStat), String> {
    use std::io::Read;

    let (mut file, st_before) = open_confined_regular_file(work_dir, rel_path)?;
    let mut out = Vec::with_capacity((st_before.size as usize).min(16 * 1024 * 1024));
    file.read_to_end(&mut out)
        .map_err(|e| format!("read '{rel_path}' failed: {e}"))?;
    let meta_after = file
        .metadata()
        .map_err(|e| format!("fstat after read '{rel_path}' failed: {e}"))?;
    Ok((out, st_before, ConfinedStat::from_std_meta(&meta_after)))
}

fn hash_confined_regular_file_streaming(
    work_dir: &Path,
    rel_path: &str,
) -> Result<(String, i32), String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;

    let (mut file, st) = open_confined_regular_file(work_dir, rel_path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("read '{rel_path}' failed: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok((hex::encode(hasher.finalize()), st.file_mode()))
}

fn write_confined_file_with_mode(
    work_dir: &Path,
    rel_path: &str,
    bytes: &[u8],
    mode: u32,
) -> Result<(i64, u32), String> {
    write_confined_file_from(work_dir, rel_path, &mut &bytes[..], mode)
}

/// Writes all of `reader` to `rel_path` in blocks, through a temporary file and a rename.
fn write_confined_file_from(
    work_dir: &Path,
    rel_path: &str,
    reader: &mut impl std::io::Read,
    mode: u32,
) -> Result<(i64, u32), String> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let (parent_fd, leaf) = open_confined_parent_dir_fd(work_dir, rel_path, true)?;
    if let Ok(existing) = lstat_in_parent(&parent_fd, &leaf)
        && existing.is_dir
    {
        return Err(format!("refusing to overwrite directory '{rel_path}'"));
    }

    let clean_mode = if mode == 0 {
        MODE_FILE_DEFAULT as u32
    } else {
        mode & 0o777
    };
    let tmp_name = format!(".brainfs.tmp.{}", Uuid::new_v4().simple());
    let c_tmp = CString::new(tmp_name).map_err(|_| "invalid tmp name".to_string())?;
    let raw_tmp = unsafe {
        libc::openat(
            parent_fd.as_raw_fd(),
            c_tmp.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            clean_mode as libc::c_uint,
        )
    };
    if raw_tmp < 0 {
        let err = std::io::Error::last_os_error();
        return Err(format!("openat tmp for '{rel_path}' failed: {err}"));
    }

    let mut tmp_file = std::fs::File::from(unsafe { OwnedFd::from_raw_fd(raw_tmp) });
    if let Err(e) = std::io::copy(reader, &mut tmp_file) {
        drop(tmp_file);
        unsafe {
            libc::unlinkat(parent_fd.as_raw_fd(), c_tmp.as_ptr(), 0);
        }
        return Err(format!("write tmp for '{rel_path}' failed: {e}"));
    }
    let _ = tmp_file.set_permissions(std::fs::Permissions::from_mode(clean_mode));
    let (ms, mn) = tmp_file
        .metadata()
        .map(|m| (m.mtime(), m.mtime_nsec().max(0) as u32))
        .unwrap_or((0, 0));
    drop(tmp_file);

    let rc = unsafe {
        libc::renameat(
            parent_fd.as_raw_fd(),
            c_tmp.as_ptr(),
            parent_fd.as_raw_fd(),
            leaf.as_ptr(),
        )
    };
    if rc < 0 {
        let err = std::io::Error::last_os_error();
        unsafe {
            libc::unlinkat(parent_fd.as_raw_fd(), c_tmp.as_ptr(), 0);
        }
        return Err(format!("renameat tmp -> '{rel_path}' failed: {err}"));
    }
    let final_mtime = lstat_in_parent(&parent_fd, &leaf)
        .map(|s| (s.mtime_secs, s.mtime_nsec))
        .unwrap_or((ms, mn));
    Ok(final_mtime)
}

fn symlink_confined(
    work_dir: &Path,
    rel_path: &str,
    safe_target: &str,
) -> Result<(i64, u32), String> {
    use std::ffi::CString;
    use std::os::fd::AsRawFd;

    let (parent_fd, leaf) = open_confined_parent_dir_fd(work_dir, rel_path, true)?;
    if let Ok(existing) = lstat_in_parent(&parent_fd, &leaf)
        && existing.is_dir
    {
        return Err(format!(
            "refusing to overwrite directory '{rel_path}' with symlink"
        ));
    }

    let c_target = CString::new(safe_target).map_err(|_| "invalid symlink target".to_string())?;
    let tmp_name = format!(".brainfs.tmp.{}", Uuid::new_v4().simple());
    let c_tmp = CString::new(tmp_name).map_err(|_| "invalid tmp name".to_string())?;

    let mk = unsafe { libc::symlinkat(c_target.as_ptr(), parent_fd.as_raw_fd(), c_tmp.as_ptr()) };
    if mk < 0 {
        let err = std::io::Error::last_os_error();
        return Err(format!("symlinkat '{rel_path}' failed: {err}"));
    }
    let rc = unsafe {
        libc::renameat(
            parent_fd.as_raw_fd(),
            c_tmp.as_ptr(),
            parent_fd.as_raw_fd(),
            leaf.as_ptr(),
        )
    };
    if rc < 0 {
        let err = std::io::Error::last_os_error();
        unsafe {
            libc::unlinkat(parent_fd.as_raw_fd(), c_tmp.as_ptr(), 0);
        }
        return Err(format!("renameat symlink '{rel_path}' failed: {err}"));
    }
    let st = lstat_in_parent(&parent_fd, &leaf)
        .map_err(|e| format!("fstatat symlink '{rel_path}' failed: {e}"))?;
    Ok((st.mtime_secs, st.mtime_nsec))
}

fn unlink_confined(work_dir: &Path, rel_path: &str) {
    use std::os::fd::AsRawFd;

    if let Ok((parent_fd, leaf)) = open_confined_parent_dir_fd(work_dir, rel_path, false) {
        unsafe {
            libc::unlinkat(parent_fd.as_raw_fd(), leaf.as_ptr(), 0);
        }
    }
}

fn scan_local_files_confined(
    root: &Path,
    ignore: &BrainFsIgnore,
    projected: &BTreeSet<String>,
) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let Ok(canon_root) = std::fs::canonicalize(root) else {
        return out;
    };
    walk_dir_confined_rec(&canon_root, "", ignore, projected, &mut out);
    out
}

fn walk_dir_confined_rec(
    dir: &Path,
    rel_prefix: &str,
    ignore: &BrainFsIgnore,
    projected: &BTreeSet<String>,
    out: &mut BTreeSet<String>,
) {
    let Ok(dir_meta) = std::fs::symlink_metadata(dir) else {
        return;
    };
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name.is_empty()
            || name == "."
            || name == ".."
            || name.starts_with(".brainfs.tmp.")
            || name.starts_with("._")
        {
            continue;
        }
        let rel = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{rel_prefix}/{name}")
        };
        if ignore.is_ignored(&rel) || projected.contains(&rel) {
            continue;
        }
        let p = dir.join(&name);
        let Ok(meta) = std::fs::symlink_metadata(&p) else {
            continue;
        };
        if meta.file_type().is_symlink() || meta.is_file() {
            out.insert(rel);
        } else if meta.is_dir() {
            walk_dir_confined_rec(&p, &rel, ignore, projected, out);
        }
    }
}

fn has_unflushed_local_state_confined(
    work_dir: &Path,
    rel_path: &str,
    prev_base: Option<&BaselineEntry>,
    was_unhydrated: bool,
    is_projected: bool,
) -> bool {
    if is_projected {
        return false;
    }
    match prev_base {
        Some(b) => {
            !is_unhydrated_placeholder_confined(work_dir, rel_path, b, was_unhydrated)
                && is_locally_modified_confined(work_dir, rel_path, b)
        }
        None => lstat_confined(work_dir, rel_path).is_ok(),
    }
}

fn is_unhydrated_placeholder_confined(
    work_dir: &Path,
    rel_path: &str,
    base: &BaselineEntry,
    is_marked_unhydrated: bool,
) -> bool {
    if !is_marked_unhydrated {
        return false;
    }
    let Ok(st) = lstat_confined(work_dir, rel_path) else {
        return false;
    };
    if st.is_symlink || !st.is_reg || st.size != 0 {
        return false;
    }
    st.mtime_secs == base.mtime_secs && st.mtime_nsec == base.mtime_nsec
}

/// True when the size, the modification time and the mode of a file are the baseline's.
fn stat_matches_baseline(st: &ConfinedStat, base: &BaselineEntry) -> bool {
    st.size == base.byte_size
        && st.mtime_secs == base.mtime_secs
        && st.mtime_nsec == base.mtime_nsec
        && st.file_mode() == base.mode
}

fn is_locally_modified_confined(work_dir: &Path, rel_path: &str, base: &BaselineEntry) -> bool {
    let Ok(st) = lstat_confined(work_dir, rel_path) else {
        return true;
    };
    if st.is_symlink != base.symlink_target.is_some() {
        return true;
    }
    if st.is_symlink {
        let cur_target = readlink_confined(work_dir, rel_path).ok().map(|(t, _)| t);
        return cur_target != base.symlink_target;
    }
    if !st.is_reg {
        return true;
    }
    if stat_matches_baseline(&st, base) {
        return false;
    }
    match hash_confined_regular_file_streaming(work_dir, rel_path) {
        Ok((sha, mode)) => sha != base.sha256 || mode != base.mode,
        Err(_) => true,
    }
}

fn shell_single_quote(raw: &str) -> String {
    raw.replace('\'', "'\"'\"'")
}

pub fn ensure_secure_runtime_dir(runtime_dir: &Path) -> Result<(), String> {
    ensure_secure_dir_fd_verified(runtime_dir, "runtime_dir")
}

pub fn ensure_secure_subdir(dir: &Path) -> Result<(), String> {
    ensure_secure_dir_fd_verified(dir, "subdir")
}

fn write_private_runtime_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;

    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?;
    f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    f.write_all(bytes)?;
    f.flush()
}

fn ensure_secure_dir_fd_verified(dir: &Path, label: &str) -> Result<(), String> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::DirBuilderExt;

    if let Some(parent) = dir.parent()
        && !parent.as_os_str().is_empty()
        && std::fs::symlink_metadata(parent).is_err()
    {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)
            .map_err(|e| format!("create parent of {label} '{}' failed: {e}", dir.display()))?;
    }

    let c_dir = CString::new(dir.as_os_str().as_bytes())
        .map_err(|_| format!("invalid {label} path '{}'", dir.display()))?;
    let mk_rc = unsafe { libc::mkdir(c_dir.as_ptr(), 0o700) };
    if mk_rc < 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::EEXIST) {
            return Err(format!("mkdir {label} '{}' failed: {err}", dir.display()));
        }
    }

    let raw_fd = unsafe {
        libc::open(
            c_dir.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if raw_fd < 0 {
        return Err(format!(
            "refusing insecure {label} '{}' (open O_NOFOLLOW|O_DIRECTORY failed: {})",
            dir.display(),
            std::io::Error::last_os_error()
        ));
    }
    let fd = unsafe { OwnedFd::from_raw_fd(raw_fd) };

    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd.as_raw_fd(), &mut st) } < 0 {
        return Err(format!(
            "fstat {label} '{}' failed: {}",
            dir.display(),
            std::io::Error::last_os_error()
        ));
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFDIR {
        return Err(format!(
            "refusing insecure {label} '{}' (not a directory)",
            dir.display()
        ));
    }
    let euid = unsafe { libc::geteuid() };
    if st.st_uid != euid {
        return Err(format!(
            "refusing {label} '{}' owned by uid {} (expected {euid})",
            dir.display(),
            st.st_uid
        ));
    }
    if unsafe { libc::fchmod(fd.as_raw_fd(), 0o700) } < 0 {
        return Err(format!(
            "fchmod {label} '{}' failed: {}",
            dir.display(),
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

fn format_xattr_reply(val: &[u8], size: usize) -> Result<crate::XattrReply, MountErrno> {
    if val.len() > brainfs_core::K4_XATTR_MAX_BYTES {
        return Err(MountErrno::E2big);
    }
    if size == 0 {
        return Ok(crate::XattrReply::Size(val.len()));
    }
    if size < val.len() {
        return Err(MountErrno::Erange);
    }
    Ok(crate::XattrReply::Data(val.to_vec()))
}

fn extract_cas_conflict_path(err: &str) -> Option<String> {
    let idx = err.find('{')?;
    let val: Value = serde_json::from_str(&err[idx..]).ok()?;
    let err_obj = val.get("error")?;
    if err_obj.get("code")?.as_str()? != "cas_conflict" {
        return None;
    }
    err_obj.get("path")?.as_str().map(ToString::to_string)
}

/// What a save tells the mount core: each written path with its content, and each path it
/// removed (a delete, or the source of a rename that the same save does not write again).
fn saved_files_of(mutations: &[RemoteMutation]) -> Vec<crate::SavedFile> {
    let written: BTreeSet<&str> = mutations
        .iter()
        .filter(|m| m.op != "delete")
        .map(|m| m.path.as_str())
        .collect();
    let removed = |path: &str| crate::SavedFile {
        path: path.to_string(),
        sha256: None,
        byte_size: 0,
        mode: 0,
        symlink_target: None,
        deleted: true,
    };
    let mut out = Vec::new();
    for m in mutations {
        if m.op == "delete" {
            out.push(removed(&m.path));
            continue;
        }
        if m.op == "rename"
            && let Some(from) = m.from_path.as_deref()
            && from != m.path
            && !written.contains(from)
        {
            out.push(removed(from));
        }
        out.push(crate::SavedFile {
            path: m.path.clone(),
            sha256: m.sha256.clone(),
            byte_size: m.byte_size.unwrap_or(0),
            mode: m.mode.unwrap_or(0o644),
            symlink_target: m.symlink_target.clone(),
            deleted: false,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// BFS-51 R9 (RR2 FND64): a save reports each delete and each rename source as removed,
    /// except a source that the same save writes again.
    #[test]
    fn a_save_reports_deletes_and_rename_sources_as_removed() {
        let m = |op: &str, path: &str, from: Option<&str>| RemoteMutation {
            op: op.to_string(),
            path: path.to_string(),
            from_path: from.map(str::to_string),
            sha256: (op != "delete").then(|| "ab".repeat(32)),
            byte_size: Some(3),
            mode: Some(0o644),
            symlink_target: None,
            check_expected: false,
            expected_sha256: None,
            check_source_expected: false,
            source_expected_sha256: None,
        };
        let saved = saved_files_of(&[
            m("delete", "d.txt", None),
            m("rename", "b.txt", Some("a.txt")),
            m("rename", "y.txt", Some("x.txt")),
            m("write", "x.txt", None),
        ]);
        let view: Vec<(&str, bool)> = saved.iter().map(|f| (f.path.as_str(), f.deleted)).collect();
        assert_eq!(
            view,
            vec![
                ("d.txt", true),
                ("a.txt", true),
                ("b.txt", false),
                ("y.txt", false),
                ("x.txt", false)
            ]
        );
    }

    #[test]
    fn confined_at_helpers_block_symlink_escape_and_shallow_dir_rename() {
        let tmp_dir =
            std::env::temp_dir().join(format!("brainfs-confined-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).expect("create temp test dir");
        let outside = tmp_dir.join("outside_secret.txt");
        std::fs::write(&outside, b"host-secret").expect("write outside");

        // 1. `ensure_secure_runtime_dir` refuses a symlink planted at `runtime_dir`
        let outside_dir = tmp_dir.join("outside_dir");
        std::fs::create_dir(&outside_dir).expect("mkdir outside_dir");
        let symlinked_rt = tmp_dir.join("rt_link");
        std::os::unix::fs::symlink(&outside_dir, &symlinked_rt).expect("symlink rt_link");
        assert!(
            ensure_secure_runtime_dir(&symlinked_rt).is_err(),
            "ensure_secure_runtime_dir must reject symlinked runtime_dir"
        );

        let rt = tmp_dir.join("rt_real");
        ensure_secure_runtime_dir(&rt).expect("create secure runtime_dir");
        let work_dir = rt.join("staging");
        ensure_secure_subdir(&work_dir).expect("create secure work_dir");

        // 2. `confined_*` helpers reject intermediate symlinks inside `work_dir`
        std::os::unix::fs::symlink(&outside_dir, work_dir.join("escape_dir")).expect("symlink dir");
        assert!(
            confined_openat_file(
                &work_dir,
                Path::new("escape_dir/pwn.txt"),
                libc::O_CREAT | libc::O_RDWR,
                0o644,
            )
            .is_err(),
            "confined_openat_file must refuse intermediate symlink directory"
        );
        assert!(!outside_dir.join("pwn.txt").exists());

        // 3. `validate_renamed_entry_symlinks_at` blocks moving a nested relative symlink shallower
        confined_mkdirat(&work_dir, Path::new("p1"), 0o700).unwrap();
        confined_mkdirat(&work_dir, Path::new("p1/p2"), 0o700).unwrap();
        confined_mkdirat(&work_dir, Path::new("p1/p2/sub"), 0o700).unwrap();
        confined_symlinkat_new(&work_dir, Path::new("p1/p2/sub/rel_up"), "../../target.txt")
            .unwrap();

        let (from_parent, from_leaf) =
            confined_open_parent_and_leaf(&work_dir, Path::new("p1/p2/sub")).unwrap();
        assert!(
            validate_renamed_entry_symlinks_at(&from_parent, &from_leaf, "moved_top").is_err(),
            "moving p1/p2/sub -> moved_top would cause ../../target.txt to escape workspace root"
        );
        assert!(
            validate_renamed_entry_symlinks_at(&from_parent, &from_leaf, "q1/q2/sub").is_ok(),
            "moving p1/p2/sub -> q1/q2/sub preserves depth and stays confined"
        );

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    /// A clock for the save scheduler: every time is `base` plus an offset in milliseconds.
    struct SimClock {
        base: tokio::time::Instant,
    }

    impl SimClock {
        fn new() -> Self {
            Self {
                base: tokio::time::Instant::now(),
            }
        }
        fn at(&self, ms: u64) -> tokio::time::Instant {
            self.base + Duration::from_millis(ms)
        }
        fn ms(&self, t: tokio::time::Instant) -> u64 {
            t.duration_since(self.base).as_millis() as u64
        }
    }

    /// Runs the scheduler event by event: each local change at its time, and each save when it
    /// falls due before the next change. Returns the start time of each save, in ms.
    fn simulate_saves(
        changes_ms: &[u64],
        until_ms: u64,
        quiet: Duration,
        outcome: impl Fn(usize) -> AutoSyncOutcome,
    ) -> Vec<u64> {
        let clock = SimClock::new();
        let mut st = LocalChanges::default();
        let mut saves = Vec::new();
        let mut next_change = 0usize;
        loop {
            let due = st.sched.due_at(quiet).map(|t| clock.ms(t));
            let change = changes_ms.get(next_change).copied();
            match (due, change) {
                (Some(d), Some(c)) if d <= c && d <= until_ms => {
                    let started = st.sched.begin_save(clock.at(d), quiet);
                    let result = outcome(saves.len());
                    saves.push(d);
                    st.sched.finish_save(started, &result, clock.at(d), quiet);
                }
                (Some(d), None) if d <= until_ms => {
                    let started = st.sched.begin_save(clock.at(d), quiet);
                    let result = outcome(saves.len());
                    saves.push(d);
                    st.sched.finish_save(started, &result, clock.at(d), quiet);
                }
                (_, Some(c)) if c <= until_ms => {
                    st.note_activity(clock.at(c));
                    next_change += 1;
                }
                _ => break,
            }
        }
        saves
    }

    #[test]
    fn bfs_17_ac6_a_chatty_writer_cannot_starve_the_saves() {
        // One local change every 200 ms from 0 s to 65 s, with a quiet period of 1000 ms.
        let changes: Vec<u64> = (0..=325).map(|i| i * 200).collect();
        let saves = simulate_saves(&changes, 120_000, Duration::from_millis(1000), |_| {
            AutoSyncOutcome::Committed
        });
        assert_eq!(saves, vec![30_000, 60_000, 66_000]);
    }

    #[test]
    fn bfs_17_ac12_the_retry_delays_grow_and_then_stay_at_30_seconds() {
        // One change at 0 s, then 8 saves fail in a row.
        let saves = simulate_saves(&[0], 600_000, Duration::from_millis(1000), |n| {
            if n < 8 {
                AutoSyncOutcome::Failed("gateway unreachable".into())
            } else {
                AutoSyncOutcome::Committed
            }
        });
        let gaps: Vec<u64> = saves
            .windows(2)
            .take(7)
            .map(|w| (w[1] - w[0]) / 1000)
            .collect();
        assert_eq!(gaps, vec![1, 2, 4, 8, 16, 30, 30]);
        assert_eq!(
            saves.len(),
            9,
            "the 9th save succeeds and nothing more is due"
        );
    }

    #[test]
    fn bfs_17_ac12_a_failure_shows_until_the_next_successful_save() {
        let clock = SimClock::new();
        let quiet = Duration::from_millis(1000);
        let mut st = LocalChanges::default();
        st.note_activity(clock.at(0));
        let started = st.sched.begin_save(clock.at(1000), quiet);
        st.sched.finish_save(
            started,
            &AutoSyncOutcome::Failed("boom".into()),
            clock.at(1000),
            quiet,
        );
        assert_eq!(st.sched.last_error.as_deref(), Some("boom"));
        assert_eq!(st.sched.due_at(quiet).map(|t| clock.ms(t)), Some(2000));
        let started = st.sched.begin_save(clock.at(2000), quiet);
        st.sched
            .finish_save(started, &AutoSyncOutcome::Committed, clock.at(2000), quiet);
        assert_eq!(st.sched.last_error, None);
        assert_eq!(st.sched.due_at(quiet), None);
    }

    #[test]
    fn bfs_17_ac20_only_local_activity_starts_a_save() {
        let quiet = Duration::from_millis(1000);
        let mut st = LocalChanges::default();
        // A remote commit applied, a save that skipped a raced file, and a final flush that kept
        // a file dirty all call keep_dirty, never note_activity.
        assert!(st.keep_dirty(), "the first keep_dirty writes the marker");
        assert!(!st.keep_dirty());
        assert!(!st.keep_dirty());
        assert_eq!(st.sched.due_at(quiet), None, "no save is due");
        assert_eq!(st.sched.last_activity, None, "the quiet deadline is unset");
        assert!(st.marker_set);
    }

    #[test]
    fn bfs_17_ac20_a_remote_apply_does_not_move_the_quiet_deadline() {
        let clock = SimClock::new();
        let quiet = Duration::from_millis(1000);
        let mut st = LocalChanges::default();
        st.note_activity(clock.at(0));
        st.keep_dirty();
        st.keep_dirty();
        assert_eq!(st.sched.due_at(quiet).map(|t| clock.ms(t)), Some(1000));
    }

    #[test]
    fn bfs_17_ac21_a_save_that_meets_a_busy_tree_retries_without_backoff() {
        let clock = SimClock::new();
        let quiet = Duration::from_millis(1000);
        let mut st = LocalChanges::default();
        st.note_activity(clock.at(0));
        let started = st.sched.begin_save(clock.at(1000), quiet);
        st.sched
            .finish_save(started, &AutoSyncOutcome::Busy, clock.at(1000), quiet);
        assert_eq!(st.sched.due_at(quiet).map(|t| clock.ms(t)), Some(2000));
        assert_eq!(st.sched.last_error, None);
        assert_eq!(st.sched.failures, 0);
    }

    #[test]
    fn bfs_17_a_busy_retry_waits_at_least_50_ms() {
        let clock = SimClock::new();
        let quiet = Duration::from_millis(1);
        let mut st = LocalChanges::default();
        st.note_activity(clock.at(0));
        let started = st.sched.begin_save(clock.at(1), quiet);
        st.sched
            .finish_save(started, &AutoSyncOutcome::Busy, clock.at(1), quiet);
        assert_eq!(st.sched.due_at(quiet).map(|t| clock.ms(t)), Some(51));
    }

    #[test]
    fn bfs_17_a_save_that_saved_nothing_of_a_change_stays_due() {
        let clock = SimClock::new();
        let quiet = Duration::from_millis(1000);
        for outcome in [
            AutoSyncOutcome::Busy,
            AutoSyncOutcome::Failed("x".to_string()),
        ] {
            let mut st = LocalChanges::default();
            st.note_activity(clock.at(0));
            let started = st.sched.begin_save(clock.at(1000), quiet);
            st.sched
                .finish_save(started, &outcome, clock.at(1000), quiet);
            assert!(
                st.sched.due_at(quiet).is_some(),
                "{outcome:?} must keep a save due"
            );
        }
    }

    #[test]
    fn bfs_17_ac5_a_save_that_skipped_an_open_file_does_not_repeat() {
        let clock = SimClock::new();
        let quiet = Duration::from_millis(1000);
        let mut st = LocalChanges::default();
        st.note_activity(clock.at(0));
        let started = st.sched.begin_save(clock.at(1000), quiet);
        // flush_dirty skipped the open file and kept it dirty.
        st.keep_dirty();
        st.sched
            .finish_save(started, &AutoSyncOutcome::Nothing, clock.at(1000), quiet);
        assert_eq!(st.sched.due_at(quiet), None);
        // The close of the handle that wrote is new activity.
        st.note_activity(clock.at(5000));
        assert_eq!(st.sched.due_at(quiet).map(|t| clock.ms(t)), Some(6000));
    }

    #[test]
    fn bfs_17_ac3_a_burst_makes_one_save() {
        let changes: Vec<u64> = (0..50).map(|i| i * 20).collect();
        let saves = simulate_saves(&changes, 60_000, Duration::from_millis(1000), |_| {
            AutoSyncOutcome::Committed
        });
        assert_eq!(saves, vec![1980]);
    }

    #[test]
    fn bfs_17_flush_counts_as_a_save() {
        let clock = SimClock::new();
        let quiet = Duration::from_millis(1000);
        let mut st = LocalChanges::default();
        st.note_activity(clock.at(0));
        let generation = st.sched.activity_gen;
        st.sched.mark_saved(generation);
        assert_eq!(st.sched.due_at(quiet), None);
    }

    #[test]
    fn bfs_17_auto_sync_period_reports_the_mode() {
        assert_eq!(AutoSync::Off.period_ms(), 0);
        assert_eq!(
            AutoSync::Quiet(Duration::from_millis(1000)).period_ms(),
            1000
        );
        assert_eq!(AutoSync::Scan(Duration::from_millis(300)).period_ms(), 300);
    }

    #[test]
    fn bfs_17_conflict_never_reads_an_unreadable_path_as_missing() {
        use std::os::unix::fs::PermissionsExt;
        let work_dir =
            std::env::temp_dir().join(format!("brainfs-bfs17-missing-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(work_dir.join("locked")).expect("mkdir locked");
        std::fs::write(work_dir.join("locked/x.txt"), b"local edit").expect("write x.txt");

        assert!(matches!(
            read_local_version(&work_dir, "gone.txt"),
            Ok(LocalVersion::Missing)
        ));
        assert_eq!(
            read_local_stamp(&work_dir, "gone.txt"),
            Some(LocalStamp::Missing)
        );

        std::fs::set_permissions(
            work_dir.join("locked"),
            std::fs::Permissions::from_mode(0o000),
        )
        .expect("chmod 000");
        // A root process reads through mode 000, so the check means nothing there.
        let blocked = std::fs::read_dir(work_dir.join("locked")).is_err();
        let version = read_local_version(&work_dir, "locked/x.txt");
        let stamp = read_local_stamp(&work_dir, "locked/x.txt");
        std::fs::set_permissions(
            work_dir.join("locked"),
            std::fs::Permissions::from_mode(0o700),
        )
        .expect("chmod 700");
        let _ = std::fs::remove_dir_all(&work_dir);
        if blocked {
            assert!(
                version.is_err(),
                "an unreadable file is not missing: {version:?}"
            );
            assert_eq!(stamp, None);
        }
    }

    #[test]
    fn bfs_17_the_scan_loop_reports_the_last_error() {
        let mut sched = SaveSchedule::default();
        sched.record_scan_outcome(&AutoSyncOutcome::Failed("gateway down".to_string()));
        assert_eq!(sched.last_error.as_deref(), Some("gateway down"));
        sched.record_scan_outcome(&AutoSyncOutcome::Busy);
        assert_eq!(sched.last_error.as_deref(), Some("gateway down"));
        sched.record_scan_outcome(&AutoSyncOutcome::Committed);
        assert_eq!(sched.last_error, None);
        sched.record_scan_outcome(&AutoSyncOutcome::Failed("again".to_string()));
        sched.record_scan_outcome(&AutoSyncOutcome::Nothing);
        assert_eq!(sched.last_error, None);
    }

    #[test]
    fn bfs_17_the_last_close_wakes_a_save_that_waits_for_it() {
        let mut st = PathIoState::default();
        st.open_writers.insert("logs/run.log".to_string(), 2);
        st.waiting_on_close.insert("logs/run.log".to_string());

        let first = WorkspaceStagingDaemon::release_writer_locked(&mut st, "logs/run.log");
        assert!(!first.wake_save, "a writer still holds the file");
        let last = WorkspaceStagingDaemon::release_writer_locked(&mut st, "logs/run.log");
        assert!(last.wake_save, "the last close starts the save");
        assert!(last.reconcile.is_empty());
        assert!(st.waiting_on_close.is_empty());

        st.open_writers.insert("logs/run.log".to_string(), 1);
        let unwatched = WorkspaceStagingDaemon::release_writer_locked(&mut st, "logs/run.log");
        assert!(!unwatched.wake_save, "no save waits for this close");
    }

    #[test]
    fn bfs_17_a_remote_version_that_met_a_busy_apply_reconciles_when_the_apply_ends() {
        let mut st = PathIoState::default();
        st.applying_remote.insert("other/x.txt".to_string());
        // A second apply met the first and marked the path; no writer holds it.
        st.deferred_remote_sync.insert("other/x.txt".to_string());
        assert!(WorkspaceStagingDaemon::end_remote_apply_locked(
            &mut st,
            "other/x.txt"
        ));
        assert!(!st.deferred_remote_sync.contains("other/x.txt"));
        assert!(!st.applying_remote.contains("other/x.txt"));

        // With a writer open, the last close reconciles instead.
        st.applying_remote.insert("other/x.txt".to_string());
        st.deferred_remote_sync.insert("other/x.txt".to_string());
        st.open_writers.insert("other/x.txt".to_string(), 1);
        assert!(!WorkspaceStagingDaemon::end_remote_apply_locked(
            &mut st,
            "other/x.txt"
        ));
        assert!(st.deferred_remote_sync.contains("other/x.txt"));

        // An apply that nothing met starts nothing.
        st.applying_remote.insert("other/y.txt".to_string());
        assert!(!WorkspaceStagingDaemon::end_remote_apply_locked(
            &mut st,
            "other/y.txt"
        ));
    }

    #[test]
    fn bfs_17_one_path_has_one_reconcile_task() {
        let mut st = PathIoState::default();
        assert!(WorkspaceStagingDaemon::claim_reconcile_locked(
            &mut st,
            "other/z.txt"
        ));
        // Two more closes while the task runs start no task; they ask it to apply again.
        assert!(!WorkspaceStagingDaemon::claim_reconcile_locked(
            &mut st,
            "other/z.txt"
        ));
        assert!(!WorkspaceStagingDaemon::claim_reconcile_locked(
            &mut st,
            "other/z.txt"
        ));
        assert!(WorkspaceStagingDaemon::finish_reconcile_locked(
            &mut st,
            "other/z.txt"
        ));
        assert!(!WorkspaceStagingDaemon::finish_reconcile_locked(
            &mut st,
            "other/z.txt"
        ));
        assert!(st.reconcile_running.is_empty());
        assert!(WorkspaceStagingDaemon::claim_reconcile_locked(
            &mut st,
            "other/z.txt"
        ));
    }

    #[test]
    fn bfs_17_a_rename_and_a_remote_apply_under_it_wait_for_each_other() {
        let mut st = PathIoState::default();
        // An apply of a file under notes holds notes: a rename of notes waits.
        st.applying_remote.insert("notes/a.txt".to_string());
        assert!(WorkspaceStagingDaemon::applying_at_or_under(&st, "notes"));
        assert!(WorkspaceStagingDaemon::applying_at_or_under(
            &st,
            "notes/a.txt"
        ));
        assert!(!WorkspaceStagingDaemon::applying_at_or_under(&st, "notes2"));
        assert!(!WorkspaceStagingDaemon::applying_at_or_under(&st, "note"));
        st.applying_remote.clear();

        // A rename holds notes2: an apply under it defers, and the release reconciles it.
        st.open_writers.insert("notes2".to_string(), 1);
        assert!(WorkspaceStagingDaemon::written_at_or_above(
            &st,
            "notes2/a.txt"
        ));
        assert!(WorkspaceStagingDaemon::written_at_or_above(
            &st,
            "notes2/sub/b.txt"
        ));
        assert!(!WorkspaceStagingDaemon::written_at_or_above(
            &st,
            "notes2x/a.txt"
        ));
        st.deferred_remote_sync.insert("notes2/a.txt".to_string());
        st.deferred_remote_sync
            .insert("notes2/open.txt".to_string());
        st.open_writers.insert("notes2/open.txt".to_string(), 1);
        st.deferred_remote_sync.insert("notes2x/c.txt".to_string());
        let rel = WorkspaceStagingDaemon::release_writer_locked(&mut st, "notes2");
        assert_eq!(rel.reconcile, vec!["notes2/a.txt".to_string()]);
        // An open file under it waits for its own close; another directory is not touched.
        assert!(st.deferred_remote_sync.contains("notes2/open.txt"));
        assert!(st.deferred_remote_sync.contains("notes2x/c.txt"));
    }

    #[test]
    fn bfs_17_a_rename_moves_handle_counts_and_leaves_path_guards() {
        let mut st = PathIoState::default();
        // An NFSv3 WRITE holds a path guard on notes/a.txt; a FUSE3 handle holds notes/b.txt.
        st.open_writers.insert("notes/a.txt".to_string(), 1);
        st.open_writers.insert("notes/b.txt".to_string(), 1);
        st.writer_handles.insert(7, "notes/b.txt".to_string());
        st.waiting_on_close.insert("notes/a.txt".to_string());
        st.waiting_on_close.insert("notes/b.txt".to_string());
        // The rename holds guards on notes and docs.
        st.open_writers.insert("notes".to_string(), 1);
        st.open_writers.insert("docs".to_string(), 1);
        WorkspaceStagingDaemon::move_open_writers_locked(&mut st, "notes", "docs");

        assert_eq!(st.open_writers.get("notes/a.txt"), Some(&1));
        assert_eq!(st.open_writers.get("docs/a.txt"), None);
        assert_eq!(st.open_writers.get("docs/b.txt"), Some(&1));
        assert_eq!(st.open_writers.get("notes/b.txt"), None);
        assert_eq!(
            st.writer_handles.get(&7).map(String::as_str),
            Some("docs/b.txt")
        );
        assert_eq!(st.open_writers.get("notes"), Some(&1));
        assert!(st.waiting_on_close.contains("notes/a.txt"));
        assert!(st.waiting_on_close.contains("docs/b.txt"));

        // The WRITE ends: its drop releases the path it took, and no count stays behind.
        let rel = WorkspaceStagingDaemon::release_writer_locked(&mut st, "notes/a.txt");
        assert!(rel.wake_save);
        assert!(!st.open_writers.contains_key("notes/a.txt"));
        assert!(!st.open_writers.contains_key("docs/a.txt"));
    }

    #[test]
    fn bfs_17_a_file_renamed_while_open_keeps_its_old_path_until_the_close() {
        let held = |log: &[(&str, &str)], open: &[&str], tracked: &[&str], disk: &[&str]| {
            let log: Vec<(String, String)> = log
                .iter()
                .map(|(f, t)| (f.to_string(), t.to_string()))
                .collect();
            let open: Vec<String> = open.iter().map(|p| p.to_string()).collect();
            WorkspaceStagingDaemon::held_rename_paths(
                &log,
                &open,
                |p| tracked.contains(&p),
                |p| disk.contains(&p),
            )
            .into_iter()
            .collect::<Vec<_>>()
        };
        // AC17.4: mv notes docs, then open docs/a.txt.
        assert_eq!(
            held(
                &[("notes", "docs")],
                &["docs/a.txt"],
                &["notes/a.txt"],
                &["docs/a.txt"]
            ),
            vec!["notes/a.txt"]
        );
        // G19: a committed rename a to b stays in the log; then b opens and moves to c.
        assert_eq!(
            held(
                &[
                    ("notes/a.txt", "notes/b.txt"),
                    ("notes/b.txt", "notes/c.txt")
                ],
                &["notes/c.txt"],
                &["notes/b.txt"],
                &["notes/c.txt"],
            ),
            vec!["notes/b.txt"]
        );
        // G20: mv a c, mv b a, open c: a keeps alpha and b keeps beta.
        assert_eq!(
            held(&[("a", "c"), ("b", "a")], &["c"], &["a", "b"], &["a", "c"]),
            vec!["a", "b"]
        );
        // An open file that no rename moved holds nothing.
        assert!(
            held(
                &[("x", "y")],
                &["logs/run.log"],
                &["x"],
                &["y", "logs/run.log"]
            )
            .is_empty()
        );
        // A rename back to the first name holds nothing but that name.
        assert_eq!(
            held(&[("a", "b"), ("b", "a")], &["a"], &["a"], &["a"]),
            vec!["a"]
        );
    }

    #[test]
    fn bfs_17_a_rename_moves_the_conflict_backups_under_it() {
        let owned = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let rename = WorkspaceStagingDaemon::renamed_backup_list;
        let list = owned(&[
            "other/x.txt.brainfs-conflict",
            "other2/y.brainfs-conflict",
            "z.brainfs-conflict",
        ]);
        // mv other docs: only the backup under other moves.
        assert_eq!(
            rename(&list, "other", "docs"),
            owned(&[
                "docs/x.txt.brainfs-conflict",
                "other2/y.brainfs-conflict",
                "z.brainfs-conflict",
            ])
        );
        // A rename of the backup itself moves its record.
        assert_eq!(
            rename(&list, "z.brainfs-conflict", "keep/z"),
            owned(&[
                "other/x.txt.brainfs-conflict",
                "other2/y.brainfs-conflict",
                "keep/z",
            ])
        );
        // A rename of an unrelated path changes nothing.
        assert_eq!(rename(&list, "oth", "x"), list);
    }

    #[test]
    fn bfs_17_reconcile_tasks_share_a_failed_tree_fetch() {
        // 05e5: while the gateway fails, N waiting paths must not send N full-tree requests in
        // each backoff. A failure is shared until its backoff ends; the backoff doubles to 30 s.
        let t0 = tokio::time::Instant::now();
        let head_of = |t: &i64| *t;
        let mut cache = ReconcileTreeCache::<i64>::default();
        assert!(
            cache.reuse(5, t0, head_of).is_none(),
            "an empty cache fetches"
        );
        cache.record(&Err("HTTP 503".to_string()), t0);
        for _ in 0..100 {
            assert_eq!(
                cache.reuse(5, t0 + Duration::from_millis(50), head_of),
                Some(Err("HTTP 503".to_string()))
            );
        }
        assert!(
            cache
                .reuse(5, t0 + Duration::from_millis(100), head_of)
                .is_none()
        );
        let mut at = t0;
        for _ in 0..12 {
            cache.record(&Err("HTTP 503".to_string()), at);
            at += Duration::from_millis(1);
        }
        let failure = cache.failure.as_ref().expect("a failure is kept");
        assert_eq!(failure.wait, Duration::from_secs(30));
        // A successful fetch clears the failure, and its tree serves every head up to its own.
        cache.record(&Ok(7), at);
        assert!(cache.failure.is_none());
        assert_eq!(cache.reuse(7, at, head_of), Some(Ok(7)));
        assert!(cache.reuse(8, at, head_of).is_none());
        // While a task runs the tree stays; after the last one ends, the mount holds no copy.
        cache.release_if(false);
        assert!(cache.tree.is_some());
        cache.release_if(true);
        assert!(cache.tree.is_none() && cache.failure.is_none());
        assert!(cache.reuse(7, at, head_of).is_none());
    }

    #[test]
    fn bfs_17_a_backup_path_with_a_newline_stays_one_record() {
        let entries = WorkspaceStagingDaemon::backup_list_entries;
        let text = WorkspaceStagingDaemon::backup_list_text;
        // 233db38: mv other $'a\nb' must keep one record at the new path, never two paths that
        // do not exist.
        let list = vec!["other/x.txt.brainfs-conflict".to_string()];
        let moved = WorkspaceStagingDaemon::renamed_backup_list(&list, "other", "a\nb");
        assert_eq!(moved, vec!["a\nb/x.txt.brainfs-conflict".to_string()]);
        assert_eq!(entries(&text(&moved)), moved);
        // A backup recorded at a path with a newline reads back as the same one path.
        let odd = vec!["dir\nname/f.brainfs-conflict".to_string(), "g".to_string()];
        assert_eq!(entries(&text(&odd)), odd);
        // The file of an earlier build (one path on each line) still reads.
        assert_eq!(
            entries("a.brainfs-conflict\n\nb/c.brainfs-conflict\n"),
            vec![
                "a.brainfs-conflict".to_string(),
                "b/c.brainfs-conflict".to_string()
            ]
        );
        assert!(entries("").is_empty());
    }

    #[test]
    fn bfs_17_a_rename_waits_for_each_path_guard_on_its_source() {
        let mut st = PathIoState::default();
        // G22, G23: an NFSv3 WRITE holds a path guard on dir/a.txt; a FUSE3 handle holds
        // dir/b.txt and two more on dir/c.txt, one of them with a path guard as well.
        st.open_writers.insert("dir/a.txt".to_string(), 1);
        st.open_writers.insert("dir/b.txt".to_string(), 1);
        st.writer_handles.insert(1, "dir/b.txt".to_string());
        st.open_writers.insert("dir/c.txt".to_string(), 3);
        st.writer_handles.insert(2, "dir/c.txt".to_string());
        st.writer_handles.insert(3, "dir/c.txt".to_string());
        st.open_writers.insert("dir2/x.txt".to_string(), 1);
        assert_eq!(
            WorkspaceStagingDaemon::path_guards_at_or_under(&st, "dir"),
            2
        );
        assert_eq!(
            WorkspaceStagingDaemon::path_guards_at_or_under(&st, "dir/a.txt"),
            1
        );
        assert_eq!(
            WorkspaceStagingDaemon::path_guards_at_or_under(&st, "dir/b.txt"),
            0
        );
        assert_eq!(
            WorkspaceStagingDaemon::path_guards_at_or_under(&st, "di"),
            0
        );

        // The rename waits until the WRITE releases its guard, and goes on at once after it.
        let coord = std::sync::Arc::new(PathIoCoord::default());
        coord
            .state
            .lock()
            .unwrap()
            .open_writers
            .insert("a".to_string(), 1);
        let (tx, rx) = std::sync::mpsc::channel();
        let waiter = {
            let coord = coord.clone();
            std::thread::spawn(move || {
                WorkspaceStagingDaemon::wait_for_path_guards(&coord, "a");
                tx.send(()).unwrap();
            })
        };
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(200))
                .is_err()
        );
        {
            let mut st = coord.state.lock().unwrap();
            WorkspaceStagingDaemon::release_writer_locked(&mut st, "a");
        }
        coord.cvar.notify_all();
        rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        waiter.join().unwrap();
    }

    #[test]
    fn bfs_17_a_rename_log_that_overflows_holds_every_tracked_path_until_a_clean_save() {
        let mut st = PathIoState::default();
        for i in 0..=LOCAL_RENAMES_MAX {
            WorkspaceStagingDaemon::move_open_writers_locked(
                &mut st,
                &format!("f{i}"),
                &format!("g{i}"),
            );
        }
        assert!(st.local_renames_overflowed);
        assert_eq!(st.local_renames.len(), LOCAL_RENAMES_MAX);
    }
}

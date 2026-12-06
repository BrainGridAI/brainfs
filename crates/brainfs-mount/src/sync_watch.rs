use std::collections::{BTreeMap, BTreeSet};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use brainfs_core::history::CommitEvent;
use brainfs_core::projection::ProjectionEntry;
use brainfs_core::vfs::{MODE_FILE_DEFAULT, MODE_SYMLINK, sha256_hex};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{Mutex as AsyncMutex, watch};
use uuid::Uuid;

use crate::budget::MountBudgetConfig;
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
}

#[derive(Debug, Clone)]
struct BaselineEntry {
    sha256: String,
    byte_size: u64,
    mode: i32,
    symlink_target: Option<String>,
    mtime_secs: i64,
    mtime_nsec: u32,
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
    baseline: AsyncMutex<BTreeMap<String, BaselineEntry>>,
    projected_tools: Mutex<BTreeMap<String, ProjectionEntry>>,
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
        std::fs::create_dir_all(&runtime_dir)
            .map_err(|e| format!("create runtime_dir '{}' failed: {e}", runtime_dir.display()))?;
        let control_sock_path = mount_control_socket_path(&user_mountpoint);

        let client = GatewayRemoteClient::new(gateway_url, tokens)?;
        let snapshot = client.fetch_tree(None).await?;

        let core = MountVfsCore::new(
            &snapshot.workspace_id,
            budget_cfg,
            Arc::new(client.clone()),
            Some(runtime_dir.join("blobs")),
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
            baseline: AsyncMutex::new(BTreeMap::new()),
            projected_tools: Mutex::new(BTreeMap::new()),
            head_commit: Mutex::new(snapshot.head_commit_id),
            shutdown_tx,
        });

        daemon
            .materialize_initial_tree(&snapshot, lazy_hydrate)
            .await?;
        Ok(daemon)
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

    async fn materialize_initial_tree(
        &self,
        snapshot: &RemoteTreeSnapshot,
        _lazy_hydrate: bool,
    ) -> Result<(), String> {
        let mut base = self.baseline.lock().await;

        // Load custom `.brainfsignore` if present in workspace
        if let Some(ignore_entry) = snapshot.entries.iter().find(|e| e.path == ".brainfsignore")
            && let Ok(bytes) = self
                .client
                .fetch_blob_bytes(&ignore_entry.sha256, None)
                .await
        {
            let ignore = BrainFsIgnore::from_ignore_file_text(&String::from_utf8_lossy(&bytes));
            self.core.set_ignore(ignore);
        }

        for entry in &snapshot.entries {
            let dest = self.work_dir.join(&entry.path);
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("mkdir '{}' failed: {e}", parent.display()))?;
            }
            if let Some(ref target) = entry.symlink_target {
                let _ = std::fs::remove_file(&dest);
                std::os::unix::fs::symlink(target, &dest)
                    .map_err(|e| format!("symlink '{}' failed: {e}", dest.display()))?;
                let (mtime_secs, mtime_nsec) = read_mtime(&dest);
                base.insert(
                    entry.path.clone(),
                    BaselineEntry {
                        sha256: entry.sha256.clone(),
                        byte_size: entry.byte_size,
                        mode: MODE_SYMLINK,
                        symlink_target: Some(target.clone()),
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
                write_file_with_mode(&dest, &bytes, entry.mode as u32)?;
                let (mtime_secs, mtime_nsec) = read_mtime(&dest);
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
            if rel.is_empty() {
                continue;
            }
            let dest = self.work_dir.join(rel);
            if let Some(parent) = dest.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if proj.executable {
                let script = format!(
                    "#!/bin/sh\nexec '{}' __invoke-projection --control-sock '{}' --tool-path '{}' -- \"$@\"\n",
                    shell_single_quote(&self.brainfs_exe.to_string_lossy()),
                    shell_single_quote(&self.control_sock_path.to_string_lossy()),
                    shell_single_quote(&norm),
                );
                write_file_with_mode(&dest, script.as_bytes(), 0o555)?;
            } else if let Ok(bytes) = self.client.read_projection(&norm).await {
                let mode = if proj.writable { 0o644 } else { 0o444 };
                let _ = write_file_with_mode(&dest, &bytes, mode);
            }
        }
        Ok(())
    }

    pub async fn apply_remote_commit(&self, event: CommitEvent) -> Result<(), String> {
        let now_ns = chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0);
        self.core.apply_remote_commit_event(&event, now_ns);
        self.set_head_commit_id(event.commit_id);

        let mut base = self.baseline.lock().await;
        for ch in &event.changes {
            let rel = ch.path.trim_matches('/').to_string();
            if self.core.is_ignored(&rel) {
                continue;
            }
            let dest = self.work_dir.join(&rel);

            // Do not clobber uncommitted local edits on this path
            if let Some(prev_base) = base.get(&rel)
                && is_locally_modified(&dest, prev_base)
            {
                continue;
            }

            if ch.op == "delete" {
                let _ = std::fs::remove_file(&dest);
                base.remove(&rel);
                continue;
            }

            if ch.op == "rename"
                && let Some(ref prev_p) = ch.previous_path
            {
                let prev_rel = prev_p.trim_matches('/');
                if prev_rel != rel {
                    let _ = std::fs::remove_file(self.work_dir.join(prev_rel));
                    base.remove(prev_rel);
                }
            }

            if let Some(parent) = dest.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if let Some(ref target) = ch.symlink_target {
                let _ = std::fs::remove_file(&dest);
                let _ = std::os::unix::fs::symlink(target, &dest);
                let (ms, mn) = read_mtime(&dest);
                base.insert(
                    rel,
                    BaselineEntry {
                        sha256: ch.sha256.clone().unwrap_or_default(),
                        byte_size: ch.byte_size,
                        mode: MODE_SYMLINK,
                        symlink_target: Some(target.clone()),
                        mtime_secs: ms,
                        mtime_nsec: mn,
                    },
                );
            } else if let Some(ref sha) = ch.sha256 {
                // Skip network download when local file already matches new sha256 (e.g. our own commit!)
                if let Ok(local_bytes) = std::fs::read(&dest)
                    && sha256_hex(&local_bytes) == *sha
                {
                    let (ms, mn) = read_mtime(&dest);
                    base.insert(
                        rel,
                        BaselineEntry {
                            sha256: sha.clone(),
                            byte_size: local_bytes.len() as u64,
                            mode: ch.mode,
                            symlink_target: None,
                            mtime_secs: ms,
                            mtime_nsec: mn,
                        },
                    );
                    continue;
                }
                let bytes = self.client.fetch_blob_bytes(sha, None).await?;
                let _ = self.core.cache().put_clean_blob(sha, bytes.clone());
                write_file_with_mode(&dest, &bytes, ch.mode as u32)?;
                let (ms, mn) = read_mtime(&dest);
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
        Ok(())
    }

    pub async fn catch_up_remote_tree(&self) -> Result<(), String> {
        let cur = self.head_commit_id();
        let snap = self.client.fetch_tree(Some(cur)).await?;
        if snap.head_commit_id <= cur && snap.entries.is_empty() {
            return Ok(());
        }
        let mut base = self.baseline.lock().await;
        for entry in &snap.entries {
            if self.core.is_ignored(&entry.path) {
                continue;
            }
            let dest = self.work_dir.join(&entry.path);
            if let Some(prev_base) = base.get(&entry.path)
                && is_locally_modified(&dest, prev_base)
            {
                continue;
            }
            if let Some(parent) = dest.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if let Some(ref target) = entry.symlink_target {
                let _ = std::fs::remove_file(&dest);
                let _ = std::os::unix::fs::symlink(target, &dest);
                let (ms, mn) = read_mtime(&dest);
                base.insert(
                    entry.path.clone(),
                    BaselineEntry {
                        sha256: entry.sha256.clone(),
                        byte_size: entry.byte_size,
                        mode: MODE_SYMLINK,
                        symlink_target: Some(target.clone()),
                        mtime_secs: ms,
                        mtime_nsec: mn,
                    },
                );
            } else {
                let bytes = self.client.fetch_blob_bytes(&entry.sha256, None).await?;
                let _ = self
                    .core
                    .cache()
                    .put_clean_blob(&entry.sha256, bytes.clone());
                write_file_with_mode(&dest, &bytes, entry.mode as u32)?;
                let (ms, mn) = read_mtime(&dest);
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
        drop(base);
        let now_ns = chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0);
        self.core.apply_tree_snapshot(
            snap.head_commit_id,
            &snap.entries,
            &snap.projections,
            now_ns,
        );
        self.set_head_commit_id(snap.head_commit_id);
        Ok(())
    }

    pub async fn count_dirty_files(&self) -> usize {
        let base = self.baseline.lock().await;
        let ignore = self.refresh_ignore_if_present();
        let proj_paths: BTreeSet<String> = self
            .projected_tools
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .map(|p| p.trim_matches('/').to_string())
            .collect();

        let disk_files = scan_local_files(&self.work_dir, &ignore, &proj_paths);
        let mut count = 0usize;
        for (rel, path) in &disk_files {
            match base.get(rel) {
                None => count += 1,
                Some(b) => {
                    if is_locally_modified(path, b) {
                        count += 1;
                    }
                }
            }
        }
        for rel in base.keys() {
            if !ignore.is_ignored(rel) && !proj_paths.contains(rel) && !disk_files.contains_key(rel)
            {
                count += 1;
            }
        }
        count
    }

    pub async fn flush_dirty(&self, message: &str) -> Result<Option<i64>, String> {
        // First catch up any missed remote commits (including refreshing expired accessToken!)
        self.catch_up_remote_tree().await?;

        let mut base = self.baseline.lock().await;
        let ignore = self.refresh_ignore_if_present();
        let proj_paths: BTreeSet<String> = self
            .projected_tools
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .map(|p| p.trim_matches('/').to_string())
            .collect();

        // Check writable projections first
        for proj_abs in proj_paths.iter() {
            if let Some(proj) = self.lookup_projected_tool(proj_abs)
                && proj.writable
                && !proj.executable
            {
                let disk_p = self.work_dir.join(proj_abs.trim_matches('/'));
                if let Ok(bytes) = std::fs::read(&disk_p) {
                    let _ = self
                        .client
                        .write_projection(&format!("/{proj_abs}"), &bytes)
                        .await;
                }
            }
        }

        let disk_files = scan_local_files(&self.work_dir, &ignore, &proj_paths);

        let mut uploads_by_sha: BTreeMap<String, String> = BTreeMap::new();
        let mut mutations: Vec<RemoteMutation> = Vec::new();
        let mut next_baseline_updates: Vec<(String, BaselineEntry)> = Vec::new();
        let mut deleted_keys: Vec<String> = Vec::new();

        for (rel, full_path) in &disk_files {
            let meta = match std::fs::symlink_metadata(full_path) {
                Ok(m) => m,
                Err(_) => continue,
            };

            if let Some(b) = base.get(rel)
                && !is_locally_modified(full_path, b)
            {
                continue;
            }

            let expected_sha = base.get(rel).map(|b| b.sha256.clone());

            if meta.file_type().is_symlink() {
                let target = std::fs::read_link(full_path)
                    .map_err(|e| format!("read_link '{}' failed: {e}", full_path.display()))?
                    .to_string_lossy()
                    .to_string();
                let raw = target.as_bytes();
                let sha = sha256_hex(raw);
                uploads_by_sha
                    .entry(sha.clone())
                    .or_insert_with(|| BASE64_STD.encode(raw));
                mutations.push(RemoteMutation {
                    op: "write".to_string(),
                    path: rel.clone(),
                    sha256: Some(sha.clone()),
                    byte_size: Some(raw.len() as u64),
                    mode: Some(MODE_SYMLINK),
                    symlink_target: Some(target.clone()),
                    check_expected: true,
                    expected_sha256: expected_sha,
                });
                let (ms, mn) = read_mtime(full_path);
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
                ));
            } else if meta.is_file() {
                let bytes = std::fs::read(full_path)
                    .map_err(|e| format!("read '{}' failed: {e}", full_path.display()))?;
                let sha = sha256_hex(&bytes);
                if base.get(rel).is_some_and(|b| {
                    b.sha256 == sha
                        && b.symlink_target.is_none()
                        && b.mode == file_mode_from_meta(&meta)
                }) {
                    let (ms, mn) = read_mtime(full_path);
                    next_baseline_updates.push((
                        rel.clone(),
                        BaselineEntry {
                            sha256: sha,
                            byte_size: bytes.len() as u64,
                            mode: file_mode_from_meta(&meta),
                            symlink_target: None,
                            mtime_secs: ms,
                            mtime_nsec: mn,
                        },
                    ));
                    continue;
                }
                let mode = file_mode_from_meta(&meta);
                uploads_by_sha
                    .entry(sha.clone())
                    .or_insert_with(|| BASE64_STD.encode(&bytes));
                mutations.push(RemoteMutation {
                    op: "write".to_string(),
                    path: rel.clone(),
                    sha256: Some(sha.clone()),
                    byte_size: Some(bytes.len() as u64),
                    mode: Some(mode),
                    symlink_target: None,
                    check_expected: true,
                    expected_sha256: expected_sha,
                });
                let (ms, mn) = read_mtime(full_path);
                next_baseline_updates.push((
                    rel.clone(),
                    BaselineEntry {
                        sha256: sha,
                        byte_size: bytes.len() as u64,
                        mode,
                        symlink_target: None,
                        mtime_secs: ms,
                        mtime_nsec: mn,
                    },
                ));
            }
        }

        for (rel, b) in base.iter() {
            if !ignore.is_ignored(rel) && !proj_paths.contains(rel) && !disk_files.contains_key(rel)
            {
                mutations.push(RemoteMutation {
                    op: "delete".to_string(),
                    path: rel.clone(),
                    sha256: None,
                    byte_size: None,
                    mode: None,
                    symlink_target: None,
                    check_expected: true,
                    expected_sha256: Some(b.sha256.clone()),
                });
                deleted_keys.push(rel.clone());
            }
        }

        if mutations.is_empty() {
            for (k, v) in next_baseline_updates {
                base.insert(k, v);
            }
            return Ok(None);
        }

        let blobs: Vec<RemoteBlobUpload> = uploads_by_sha
            .into_iter()
            .map(|(sha256, content_base64)| RemoteBlobUpload {
                sha256,
                content_base64,
            })
            .collect();

        let turn_id = format!("mnt-{}", Uuid::new_v4());
        let outcome = self
            .client
            .commit_mutations(&turn_id, message, blobs, mutations)
            .await?;

        for (k, v) in next_baseline_updates {
            base.insert(k, v);
        }
        for del in deleted_keys {
            base.remove(&del);
        }
        self.set_head_commit_id(outcome.head_commit_id);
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
        }
    }

    pub fn spawn_background_loops(
        self: &Arc<Self>,
        auto_sync_local_writes: bool,
        unmount_hook: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> Result<(), String> {
        let _ = std::fs::remove_file(&self.control_sock_path);
        let listener = UnixListener::bind(&self.control_sock_path).map_err(|e| {
            format!(
                "bind control socket '{}' failed: {e}",
                self.control_sock_path.display()
            )
        })?;
        #[cfg(target_os = "linux")]
        if unsafe { libc::geteuid() } == 0 {
            let _ =
                std::fs::set_permissions(&self.runtime_dir, std::fs::Permissions::from_mode(0o755));
            let _ = std::fs::set_permissions(
                &self.control_sock_path,
                std::fs::Permissions::from_mode(0o666),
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
                let cursor = daemon_sse.head_commit_id();
                let (ev_tx, mut ev_rx) = tokio::sync::mpsc::unbounded_channel::<CommitEvent>();
                let d_apply = Arc::clone(&daemon_sse);
                let apply_handle = tokio::spawn(async move {
                    while let Some(ev) = ev_rx.recv().await {
                        let _ = d_apply.apply_remote_commit(ev).await;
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

        // 2. Periodic auto-sync watcher when running in `sync --watch` mode
        if auto_sync_local_writes {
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
                        _ = tokio::time::sleep(Duration::from_millis(300)) => {
                            let _ = daemon_watch.flush_dirty("auto-sync").await;
                        }
                    }
                }
            });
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
        let p = self.work_dir.join(".brainfsignore");
        if let Ok(text) = std::fs::read_to_string(&p) {
            let ig = BrainFsIgnore::from_ignore_file_text(&text);
            self.core.set_ignore(ig.clone());
            ig
        } else {
            BrainFsIgnore::default()
        }
    }
}

async fn handle_control_client(
    daemon: Arc<WorkspaceStagingDaemon>,
    stream: UnixStream,
    unmount_hook: Option<Arc<dyn Fn() + Send + Sync>>,
) {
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
        "flush" => match daemon.flush_dirty("brainfs flush").await {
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
            let _ = daemon.flush_dirty("unmount flush").await;
            if let Some(hook) = unmount_hook {
                hook();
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

fn scan_local_files(
    root: &Path,
    ignore: &BrainFsIgnore,
    projected: &BTreeSet<String>,
) -> BTreeMap<String, PathBuf> {
    let mut out = BTreeMap::new();
    walk_dir_rec(root, root, ignore, projected, &mut out);
    out
}

fn walk_dir_rec(
    base: &Path,
    dir: &Path,
    ignore: &BrainFsIgnore,
    projected: &BTreeSet<String>,
    out: &mut BTreeMap<String, PathBuf>,
) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for item in entries.flatten() {
        let p = item.path();
        let Ok(rel_os) = p.strip_prefix(base) else {
            continue;
        };
        let rel = rel_os
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join("/");
        if rel.is_empty() || ignore.is_ignored(&rel) || projected.contains(&rel) {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&p) else {
            continue;
        };
        if meta.is_dir() {
            walk_dir_rec(base, &p, ignore, projected, out);
        } else if meta.is_file() || meta.file_type().is_symlink() {
            out.insert(rel, p);
        }
    }
}

fn is_locally_modified(path: &Path, base: &BaselineEntry) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return true;
    };
    if meta.file_type().is_symlink() != base.symlink_target.is_some() {
        return true;
    }
    if meta.file_type().is_symlink() {
        let cur_target = std::fs::read_link(path)
            .ok()
            .map(|p| p.to_string_lossy().to_string());
        return cur_target != base.symlink_target;
    }
    let (ms, mn) = mtime_from_meta(&meta);
    if meta.len() == base.byte_size
        && ms == base.mtime_secs
        && mn == base.mtime_nsec
        && file_mode_from_meta(&meta) == base.mode
    {
        return false;
    }
    match std::fs::read(path) {
        Ok(bytes) => sha256_hex(&bytes) != base.sha256 || file_mode_from_meta(&meta) != base.mode,
        Err(_) => true,
    }
}

fn write_file_with_mode(dest: &Path, bytes: &[u8], mode: u32) -> Result<(), String> {
    if let Ok(meta) = std::fs::symlink_metadata(dest)
        && (meta.permissions().mode() & 0o200 == 0 || meta.file_type().is_symlink())
    {
        let _ = std::fs::remove_file(dest);
    }
    std::fs::write(dest, bytes).map_err(|e| format!("write '{}' failed: {e}", dest.display()))?;
    let clean_mode = if mode == 0 {
        MODE_FILE_DEFAULT as u32
    } else {
        mode & 0o777
    };
    let _ = std::fs::set_permissions(dest, std::fs::Permissions::from_mode(clean_mode));
    Ok(())
}

fn file_mode_from_meta(meta: &std::fs::Metadata) -> i32 {
    let m = (meta.permissions().mode() & 0o777) as i32;
    if m & 0o111 != 0 { 0o755 } else { 0o644 }
}

fn read_mtime(path: &Path) -> (i64, u32) {
    std::fs::symlink_metadata(path)
        .map(|m| mtime_from_meta(&m))
        .unwrap_or((0, 0))
}

fn mtime_from_meta(meta: &std::fs::Metadata) -> (i64, u32) {
    use std::os::unix::fs::MetadataExt;
    (meta.mtime(), meta.mtime_nsec() as u32)
}

fn shell_single_quote(raw: &str) -> String {
    raw.replace('\'', "'\"'\"'")
}

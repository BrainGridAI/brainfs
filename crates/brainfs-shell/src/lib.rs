pub mod builtins;

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Error as IoError, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::SystemTime;

use async_trait::async_trait;
use bashkit::{
    Bash, DirEntry, ExecutionLimits, FileType, FsBackend, Metadata, PosixFs,
    Result as BashkitResult, normalize_path, vfs_join,
};
use brainfs_core::BrainFsError;
use brainfs_core::turn::{BrainFsTurn, WriteFileOptions};
use serde::{Deserialize, Serialize};

use crate::builtins::{
    BoundedYesBuiltin, ChangesBuiltin, HtmlToMarkdownBuiltin, ProjectionInvokeBuiltin,
    Sqlite3Builtin, XanBuiltin,
};

pub const K5_DEFAULT_MAX_LOOP_ITERATIONS: usize = 100_000;
pub const K5_DEFAULT_MAX_FUEL: usize = 1_000_000;
pub const K5_DEFAULT_MAX_OUTPUT_BYTES: usize = 16 * 1024 * 1024;
pub const K5_DEFAULT_MAX_MEMORY_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellLimits {
    #[serde(default = "default_loops")]
    pub max_loop_iterations: usize,
    #[serde(default = "default_fuel")]
    pub max_fuel: usize,
    #[serde(default = "default_output")]
    pub max_output_bytes: usize,
    #[serde(default = "default_memory")]
    pub max_memory_bytes: usize,
}

fn default_loops() -> usize {
    K5_DEFAULT_MAX_LOOP_ITERATIONS
}
fn default_fuel() -> usize {
    K5_DEFAULT_MAX_FUEL
}
fn default_output() -> usize {
    K5_DEFAULT_MAX_OUTPUT_BYTES
}
fn default_memory() -> usize {
    K5_DEFAULT_MAX_MEMORY_BYTES
}

impl Default for ShellLimits {
    fn default() -> Self {
        Self {
            max_loop_iterations: K5_DEFAULT_MAX_LOOP_ITERATIONS,
            max_fuel: K5_DEFAULT_MAX_FUEL,
            max_output_bytes: K5_DEFAULT_MAX_OUTPUT_BYTES,
            max_memory_bytes: K5_DEFAULT_MAX_MEMORY_BYTES,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellExecOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub limit_exceeded: bool,
}

fn map_fs_err(err: BrainFsError) -> bashkit::Error {
    match err {
        BrainFsError::NotFound { path } => {
            IoError::new(ErrorKind::NotFound, format!("{path}: not found")).into()
        }
        BrainFsError::OutsideReadRoots { path }
        | BrainFsError::OutsideWriteRule { path }
        | BrainFsError::ProjectionReadOnly { path } => IoError::new(
            ErrorKind::PermissionDenied,
            format!("{path}: permission denied"),
        )
        .into(),
        e @ BrainFsError::PathClaimed { .. } => {
            IoError::new(ErrorKind::PermissionDenied, e.to_string()).into()
        }
        other => IoError::other(other.to_string()).into(),
    }
}

pub struct TurnFsBackend {
    turn: Arc<BrainFsTurn>,
    virtual_dirs: RwLock<BTreeSet<String>>,
    cached_snapshot: tokio::sync::Mutex<Option<BTreeMap<String, Metadata>>>,
}

impl TurnFsBackend {
    pub fn new(turn: Arc<BrainFsTurn>) -> Self {
        let mut dirs = BTreeSet::new();
        dirs.insert("/".to_string());
        dirs.insert("/tmp".to_string());
        Self {
            turn,
            virtual_dirs: RwLock::new(dirs),
            cached_snapshot: tokio::sync::Mutex::new(None),
        }
    }

    async fn invalidate_snapshot_cache(&self) {
        let mut guard = self.cached_snapshot.lock().await;
        *guard = None;
    }

    fn norm_abs(path: &Path) -> String {
        normalize_path(path).to_string_lossy().into_owned()
    }

    fn dir_meta() -> Metadata {
        Metadata {
            file_type: FileType::Directory,
            size: 0,
            mode: 0o755,
            uid: 1000,
            gid: 1000,
            modified: SystemTime::now(),
            created: SystemTime::now(),
        }
    }

    fn record_parent_dirs(&self, abs: &str) {
        let mut guard = self.virtual_dirs.write().unwrap_or_else(|e| e.into_inner());
        let mut cur = PathBuf::from("/");
        for comp in Path::new(abs)
            .parent()
            .into_iter()
            .flat_map(Path::components)
            .skip(1)
        {
            cur = vfs_join(&cur, comp);
            guard.insert(cur.to_string_lossy().into_owned());
        }
    }

    async fn collect_tree_snapshot(&self) -> BashkitResult<BTreeMap<String, Metadata>> {
        {
            let guard = self.cached_snapshot.lock().await;
            if let Some(existing) = guard.as_ref() {
                return Ok(existing.clone());
            }
        }

        let mut map = BTreeMap::new();
        {
            let guard = self.virtual_dirs.read().unwrap_or_else(|e| e.into_inner());
            for d in guard.iter() {
                if d == "/" || self.turn.handle().policy().check_read_dir(d).is_ok() {
                    map.insert(d.clone(), Self::dir_meta());
                }
            }
        }

        let proj_entries = self
            .turn
            .handle()
            .projections()
            .list_all()
            .await
            .map_err(map_fs_err)?;
        for pe in proj_entries {
            let abs = if pe.path.starts_with('/') {
                pe.path.clone()
            } else {
                format!("/{}", pe.path)
            };
            if !self.turn.handle().policy().is_readable_abs(&abs) {
                continue;
            }
            add_ancestor_dirs(&mut map, &abs);
            let mode = if pe.executable {
                0o555
            } else if pe.writable {
                0o644
            } else {
                0o444
            };
            map.insert(
                abs,
                Metadata {
                    file_type: FileType::File,
                    size: pe.byte_size,
                    mode,
                    uid: 1000,
                    gid: 1000,
                    modified: SystemTime::now(),
                    created: SystemTime::now(),
                },
            );
        }

        let files = self.turn.list_files(None).await.map_err(map_fs_err)?;
        for f in files {
            let abs = format!("/{}", f.path.trim_start_matches('/'));
            add_ancestor_dirs(&mut map, &abs);
            let ft = if f.symlink_target.is_some() {
                FileType::Symlink
            } else {
                FileType::File
            };
            map.insert(
                abs,
                Metadata {
                    file_type: ft,
                    size: f.byte_size,
                    mode: (f.mode as u32) & 0o7777,
                    uid: 1000,
                    gid: 1000,
                    modified: SystemTime::now(),
                    created: SystemTime::now(),
                },
            );
        }

        let mut guard = self.cached_snapshot.lock().await;
        *guard = Some(map.clone());
        Ok(map)
    }
}

fn add_ancestor_dirs(map: &mut BTreeMap<String, Metadata>, abs_file: &str) {
    let mut cur = PathBuf::from("/");
    map.entry("/".to_string())
        .or_insert_with(TurnFsBackend::dir_meta);
    if let Some(parent) = Path::new(abs_file).parent() {
        for comp in parent.components().skip(1) {
            cur = vfs_join(&cur, comp);
            map.entry(cur.to_string_lossy().into_owned())
                .or_insert_with(TurnFsBackend::dir_meta);
        }
    }
}

#[async_trait]
impl FsBackend for TurnFsBackend {
    async fn read(&self, path: &Path) -> BashkitResult<Vec<u8>> {
        let abs = Self::norm_abs(path);
        self.turn
            .handle()
            .policy()
            .check_read(&abs)
            .map_err(map_fs_err)?;
        if let Some((provider, sub)) = self.turn.handle().projections().resolve(&abs) {
            let entries = provider.list().await.map_err(map_fs_err)?;
            let matched = entries.iter().find(|e| e.path == abs && e.executable);
            if matched.is_some() && sub.is_empty() {
                let script = format!("#!/bin/sh\nexec __brainfs_invoke \"{abs}\" \"$@\"\n");
                return Ok(script.into_bytes());
            }
        }
        self.turn.read_file(&abs).await.map_err(map_fs_err)
    }

    async fn write(&self, path: &Path, content: &[u8]) -> BashkitResult<()> {
        let abs = Self::norm_abs(path);
        self.turn
            .handle()
            .policy()
            .check_write(&abs)
            .map_err(map_fs_err)?;
        if let Some((provider, sub)) = self.turn.handle().projections().resolve(&abs) {
            let res = provider.write(&sub, content).await.map_err(map_fs_err);
            self.invalidate_snapshot_cache().await;
            return res;
        }
        let existing_mode = self
            .turn
            .list_files(Some(abs.trim_start_matches('/')))
            .await
            .ok()
            .and_then(|list| {
                let rel = abs.trim_start_matches('/');
                list.into_iter().find(|f| f.path == rel).map(|f| f.mode)
            });
        self.record_parent_dirs(&abs);
        let res = self
            .turn
            .write_file(
                &abs,
                content.to_vec(),
                WriteFileOptions {
                    mode: existing_mode,
                    symlink_target: None,
                    expected_sha256: None,
                },
            )
            .await
            .map_err(map_fs_err);
        self.invalidate_snapshot_cache().await;
        res
    }

    async fn append(&self, path: &Path, content: &[u8]) -> BashkitResult<()> {
        let mut existing: Vec<u8> = self.read(path).await.unwrap_or_default();
        existing.extend_from_slice(content);
        self.write(path, &existing).await
    }

    async fn mkdir(&self, path: &Path, recursive: bool) -> BashkitResult<()> {
        let abs = Self::norm_abs(path);
        {
            let mut guard = self.virtual_dirs.write().unwrap_or_else(|e| e.into_inner());
            if recursive {
                let mut cur = PathBuf::from("/");
                guard.insert("/".to_string());
                for comp in Path::new(&abs).components().skip(1) {
                    cur = vfs_join(&cur, comp);
                    guard.insert(cur.to_string_lossy().into_owned());
                }
            } else {
                guard.insert(abs);
            }
        }
        self.invalidate_snapshot_cache().await;
        Ok(())
    }

    async fn remove(&self, path: &Path, recursive: bool) -> BashkitResult<()> {
        let abs = Self::norm_abs(path);
        let rel = abs.trim_start_matches('/');
        let res = if recursive {
            let files = self.turn.list_files(Some(rel)).await.map_err(map_fs_err)?;
            let prefix = format!("{rel}/");
            for f in files {
                if f.path == rel || f.path.starts_with(&prefix) {
                    self.turn
                        .delete_file(&format!("/{}", f.path), None)
                        .await
                        .map_err(map_fs_err)?;
                }
            }
            let dir_prefix = if abs == "/" {
                "/".to_string()
            } else {
                format!("{abs}/")
            };
            let mut guard = self.virtual_dirs.write().unwrap_or_else(|e| e.into_inner());
            guard.retain(|d| d == "/" || (d != &abs && !d.starts_with(&dir_prefix)));
            Ok(())
        } else {
            let is_vdir = {
                let mut guard = self.virtual_dirs.write().unwrap_or_else(|e| e.into_inner());
                guard.remove(&abs)
            };
            if is_vdir {
                self.invalidate_snapshot_cache().await;
                return Ok(());
            }
            self.turn.delete_file(&abs, None).await.map_err(map_fs_err)
        };
        self.invalidate_snapshot_cache().await;
        res
    }

    async fn stat(&self, path: &Path) -> BashkitResult<Metadata> {
        let abs = Self::norm_abs(path);
        let snap = self.collect_tree_snapshot().await?;
        snap.get(&abs)
            .cloned()
            .ok_or_else(|| IoError::new(ErrorKind::NotFound, format!("{abs}: not found")).into())
    }

    async fn read_dir(&self, path: &Path) -> BashkitResult<Vec<DirEntry>> {
        self.read_dir_limited(path, usize::MAX).await
    }

    async fn read_dir_limited(
        &self,
        path: &Path,
        max_entries: usize,
    ) -> BashkitResult<Vec<DirEntry>> {
        let abs = Self::norm_abs(path);
        let snap = self.collect_tree_snapshot().await?;
        let Some(root_meta) = snap.get(&abs) else {
            return Err(IoError::new(ErrorKind::NotFound, format!("{abs}: not found")).into());
        };
        if !root_meta.file_type.is_dir() {
            return Err(IoError::other("not a directory").into());
        }

        let prefix = if abs == "/" {
            "/".to_string()
        } else {
            format!("{abs}/")
        };

        let mut direct: BTreeMap<String, Metadata> = BTreeMap::new();
        for (entry_abs, meta) in &snap {
            if entry_abs == &abs || !entry_abs.starts_with(&prefix) {
                continue;
            }
            let rest = &entry_abs[prefix.len()..];
            if !rest.is_empty() && !rest.contains('/') {
                direct.insert(rest.to_string(), meta.clone());
            }
        }

        let mut entries = Vec::with_capacity(direct.len().min(max_entries));
        for (name, metadata) in direct {
            if entries.len() >= max_entries {
                return Err(
                    IoError::new(ErrorKind::StorageFull, "directory entry limit exceeded").into(),
                );
            }
            entries.push(DirEntry { name, metadata });
        }
        Ok(entries)
    }

    async fn exists(&self, path: &Path) -> BashkitResult<bool> {
        Ok(self.stat(path).await.is_ok())
    }

    async fn rename(&self, from: &Path, to: &Path) -> BashkitResult<()> {
        let from_abs = Self::norm_abs(from);
        let to_abs = Self::norm_abs(to);
        self.record_parent_dirs(&to_abs);
        let res = self
            .turn
            .rename_file(&from_abs, &to_abs, false, None)
            .await
            .map_err(map_fs_err);
        self.invalidate_snapshot_cache().await;
        res
    }

    async fn copy(&self, from: &Path, to: &Path) -> BashkitResult<()> {
        let from_abs = Self::norm_abs(from);
        let to_abs = Self::norm_abs(to);
        self.record_parent_dirs(&to_abs);
        let res = self
            .turn
            .rename_file(&from_abs, &to_abs, true, None)
            .await
            .map_err(map_fs_err);
        self.invalidate_snapshot_cache().await;
        res
    }

    async fn symlink(&self, target: &Path, link: &Path) -> BashkitResult<()> {
        let link_abs = Self::norm_abs(link);
        let target_str = target.to_string_lossy().into_owned();
        self.record_parent_dirs(&link_abs);
        let res = self
            .turn
            .write_file(
                &link_abs,
                target_str.clone().into_bytes(),
                WriteFileOptions {
                    mode: Some(0o120777),
                    symlink_target: Some(target_str),
                    expected_sha256: None,
                },
            )
            .await
            .map_err(map_fs_err);
        self.invalidate_snapshot_cache().await;
        res
    }

    async fn read_link(&self, path: &Path) -> BashkitResult<PathBuf> {
        let abs = Self::norm_abs(path);
        let rel = abs.trim_start_matches('/');
        let files = self.turn.list_files(Some(rel)).await.map_err(map_fs_err)?;
        let entry = files
            .into_iter()
            .find(|f| f.path == rel)
            .ok_or_else(|| IoError::new(ErrorKind::NotFound, "not found"))?;
        let target = entry
            .symlink_target
            .ok_or_else(|| IoError::new(ErrorKind::InvalidInput, "not a symlink"))?;
        Ok(PathBuf::from(target))
    }

    async fn chmod(&self, path: &Path, mode: u32) -> BashkitResult<()> {
        let abs = Self::norm_abs(path);
        let rel = abs.trim_start_matches('/');
        let files = self.turn.list_files(Some(rel)).await.map_err(map_fs_err)?;
        if let Some(entry) = files.into_iter().find(|f| f.path == rel)
            && entry.symlink_target.is_some()
        {
            return Ok(());
        }
        let bytes = self.turn.read_file(&abs).await.map_err(map_fs_err)?;
        let res = self
            .turn
            .write_file(
                &abs,
                bytes,
                WriteFileOptions {
                    mode: Some((mode & 0o7777) as i32),
                    symlink_target: None,
                    expected_sha256: None,
                },
            )
            .await
            .map_err(map_fs_err);
        self.invalidate_snapshot_cache().await;
        res
    }
}

pub struct VirtualShell {
    turn: Arc<BrainFsTurn>,
    limits: ShellLimits,
}

impl VirtualShell {
    pub fn new(turn: Arc<BrainFsTurn>, limits: ShellLimits) -> Self {
        Self { turn, limits }
    }

    pub async fn exec(&self, command: &str) -> ShellExecOutput {
        let backend = TurnFsBackend::new(Arc::clone(&self.turn));
        let fs = Arc::new(PosixFs::new(backend));

        let exec_limits = ExecutionLimits::new()
            .max_loop_iterations(self.limits.max_loop_iterations)
            .max_total_loop_iterations(self.limits.max_loop_iterations)
            .max_commands(self.limits.max_fuel)
            .max_work_units(self.limits.max_fuel as u64)
            .max_stdout_bytes(self.limits.max_output_bytes)
            .max_stderr_bytes(self.limits.max_output_bytes)
            .max_live_intermediate_bytes(self.limits.max_memory_bytes as u64)
            .max_aggregate_input_bytes(self.limits.max_memory_bytes as u64);

        let mut bash = Bash::builder()
            .fs(fs)
            .cwd("/")
            .username("agent")
            .hostname("brainfs")
            .env("HOME", "/")
            .env("PATH", "/usr/local/bin:/usr/bin:/bin:/.tools")
            .env("USER", "agent")
            .limits(exec_limits)
            .builtin(
                "__brainfs_invoke",
                Box::new(ProjectionInvokeBuiltin {
                    turn: Arc::clone(&self.turn),
                }),
            )
            .builtin(
                "yes",
                Box::new(BoundedYesBuiltin {
                    max_bytes: self.limits.max_output_bytes,
                }),
            )
            .builtin(
                "changes",
                Box::new(ChangesBuiltin {
                    turn: Arc::clone(&self.turn),
                }),
            )
            .builtin("xan", Box::new(XanBuiltin))
            .builtin("html-to-markdown", Box::new(HtmlToMarkdownBuiltin))
            .builtin("sqlite3", Box::new(Sqlite3Builtin))
            .build();

        match bash.exec(command).await {
            Ok(res) => {
                if res.stdout_truncated || res.stderr_truncated {
                    let kind = if res.stdout_truncated {
                        "output"
                    } else {
                        "stderr output"
                    };
                    let mut stderr = res.stderr.to_string();
                    if !stderr.is_empty() && !stderr.ends_with('\n') {
                        stderr.push('\n');
                    }
                    stderr.push_str(&format!(
                        "{kind} limit exceeded (max {} bytes)\n",
                        self.limits.max_output_bytes
                    ));
                    ShellExecOutput {
                        exit_code: 124,
                        stdout: res.stdout.to_string(),
                        stderr,
                        limit_exceeded: true,
                    }
                } else {
                    ShellExecOutput {
                        exit_code: res.exit_code,
                        stdout: res.stdout.to_string(),
                        stderr: res.stderr.to_string(),
                        limit_exceeded: false,
                    }
                }
            }
            Err(bashkit::Error::ResourceLimit(lim)) => ShellExecOutput {
                exit_code: 124,
                stdout: String::new(),
                stderr: format!("resource limit exceeded: {lim}\n"),
                limit_exceeded: true,
            },
            Err(bashkit::Error::Cancelled) => ShellExecOutput {
                exit_code: 124,
                stdout: String::new(),
                stderr: "execution timeout or cancellation limit exceeded\n".to_string(),
                limit_exceeded: true,
            },
            Err(bashkit::Error::Parse { message, line, .. }) => ShellExecOutput {
                exit_code: 2,
                stdout: String::new(),
                stderr: format!("bash: line {line}: {message}\n"),
                limit_exceeded: false,
            },
            Err(bashkit::Error::Execution(msg))
                if msg.contains("limit exceeded") || msg.contains("timeout") =>
            {
                ShellExecOutput {
                    exit_code: 124,
                    stdout: String::new(),
                    stderr: format!("fuel or loop limit exceeded: {msg}\n"),
                    limit_exceeded: true,
                }
            }
            Err(other) => ShellExecOutput {
                exit_code: 1,
                stdout: String::new(),
                stderr: format!("{other}\n"),
                limit_exceeded: false,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use brainfs_core::BrainFsHandle;
    use brainfs_core::projection::{ExecutableToolProjection, ProjectionInvokeOutcome};
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn virtual_shell_runs_pipelines_xan_sqlite_and_enforces_k5_limits() {
        let handle = BrainFsHandle::builder("kernos").build().await.unwrap();
        let turn = Arc::new(handle.begin_turn("s1", "t1"));

        let mut csv_text = String::from("id,name,score\n");
        for i in 1..=50 {
            csv_text.push_str(&format!("{i},item-{i},{}\n", i * 10));
        }
        turn.write_file(
            "data.csv",
            csv_text.into_bytes(),
            WriteFileOptions::default(),
        )
        .await
        .unwrap();
        turn.write_file(
            "src/main.ts",
            b"export const version = 1;\n".to_vec(),
            WriteFileOptions::default(),
        )
        .await
        .unwrap();

        let shell = VirtualShell::new(Arc::clone(&turn), ShellLimits::default());

        let r1 = shell
            .exec("rg -n \"export\" src/ | awk -F':' '{print $1}'")
            .await;
        assert_eq!(r1.exit_code, 0, "stderr: {}", r1.stderr);
        assert_eq!(r1.stdout.trim(), "src/main.ts");

        let r2 = shell
            .exec("jq -c '.items | length' <<< '{\"items\":[1,2,3]}'")
            .await;
        assert_eq!(r2.exit_code, 0, "stderr: {}", r2.stderr);
        assert_eq!(r2.stdout.trim(), "3");

        let r_xan = shell.exec("xan count data.csv").await;
        assert_eq!(r_xan.exit_code, 0);
        assert_eq!(r_xan.stdout.trim(), "50");

        let r_sql = shell
            .exec("sqlite3 :memory: \"CREATE TABLE t (id INT, name TEXT); INSERT INTO t VALUES (1, 'alpha'); SELECT name FROM t;\"")
            .await;
        assert_eq!(r_sql.exit_code, 0);
        assert_eq!(r_sql.stdout.trim(), "alpha");

        let r_loop = shell.exec("while true; do :; done").await;
        assert_eq!(r_loop.exit_code, 124, "r_loop={r_loop:?}");
        assert!(r_loop.stderr.contains("limit"));

        let r_out = shell.exec("yes \"x\" | head -c 20000000").await;
        assert_eq!(r_out.exit_code, 124);
        assert!(r_out.stderr.contains("limit"));
    }

    #[tokio::test]
    async fn projected_tool_prints_help_and_invokes_host_without_secret_leakage() {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_cb = Arc::clone(&calls);
        let secret = "HOST_ONLY_TOKEN_99".to_string();

        let tool = ExecutableToolProjection::new(
            "/.tools/search_docs",
            "Search product documentation",
            json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search query" },
                    "limit": { "type": "integer", "description": "Max hits" }
                },
                "required": ["query"]
            }),
            Arc::new(move |args| {
                let calls_inner = Arc::clone(&calls_cb);
                let _host_secret_used_only_here = secret.clone();
                Box::pin(async move {
                    calls_inner.fetch_add(1, Ordering::SeqCst);
                    Ok(ProjectionInvokeOutcome::Json(json!({
                        "received": args,
                        "hits": ["streaming-guide.md"]
                    })))
                })
            }),
        );

        let handle = BrainFsHandle::builder("kernos")
            .projection(Arc::new(tool))
            .build()
            .await
            .unwrap();
        let turn = Arc::new(handle.begin_turn("s1", "t1"));
        let shell = VirtualShell::new(Arc::clone(&turn), ShellLimits::default());

        let env_out = shell.exec("env && cat /.tools/search_docs").await;
        assert_eq!(env_out.exit_code, 0);
        assert!(!env_out.stdout.contains("HOST_ONLY_TOKEN_99"));

        let help_out = shell.exec("/.tools/search_docs --help").await;
        assert_eq!(help_out.exit_code, 0);
        assert!(help_out.stdout.contains("Usage: /.tools/search_docs"));
        assert!(help_out.stdout.contains("--query"));
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        let run_out = shell
            .exec("/.tools/search_docs --query 'streaming' --limit=1")
            .await;
        assert_eq!(run_out.exit_code, 0, "stderr: {}", run_out.stderr);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let parsed: serde_json::Value = serde_json::from_str(run_out.stdout.trim()).unwrap();
        assert_eq!(
            parsed["received"],
            json!({"query": "streaming", "limit": 1})
        );

        // Passing --query="--help" must NOT be hijacked by --help check ([LOW #6])
        let run_help_val = shell.exec("/.tools/search_docs --query '--help'").await;
        assert_eq!(run_help_val.exit_code, 0);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn projected_mounts_respect_read_roots_and_write_rules() {
        use brainfs_core::projection::{InMemoryMapProjection, ProjectionProvider};
        use brainfs_core::vfs::WriteRules;
        use std::collections::BTreeMap;

        let calls = Arc::new(AtomicUsize::new(0));
        let calls_cb = Arc::clone(&calls);
        let mut init_map = BTreeMap::new();
        init_map.insert("secrets.txt".to_string(), b"SUPER_SECRET_PROJ_KEY".to_vec());
        let mem = Arc::new(InMemoryMapProjection::new("/memory", true, init_map));

        let tool = ExecutableToolProjection::new(
            "/.tools/deploy",
            "Trigger deploy",
            json!({ "type": "object", "properties": {} }),
            Arc::new(move |_args| {
                let c = Arc::clone(&calls_cb);
                Box::pin(async move {
                    c.fetch_add(1, Ordering::SeqCst);
                    Ok(ProjectionInvokeOutcome::Text("deployed\n".to_string()))
                })
            }),
        );

        let handle = BrainFsHandle::builder("kernos")
            .read_roots(vec!["/src".to_string()])
            .write_rules(WriteRules {
                allow: vec!["/src/**".to_string()],
                deny: Vec::new(),
            })
            .projection(mem.clone())
            .projection(Arc::new(tool))
            .build()
            .await
            .unwrap();

        let turn = Arc::new(handle.begin_turn("s-restricted", "t-restricted"));
        turn.write_file(
            "/src/index.ts",
            b"export const ok = 1;\n".to_vec(),
            brainfs_core::turn::WriteFileOptions::default(),
        )
        .await
        .unwrap();

        let shell = VirtualShell::new(Arc::clone(&turn), ShellLimits::default());

        // Allowed path works
        let ok_cat = shell.exec("cat /src/index.ts").await;
        assert_eq!(ok_cat.exit_code, 0);
        assert!(ok_cat.stdout.contains("ok = 1"));

        // Projected read outside read_roots is denied ([HIGH #5])
        let bad_cat = shell.exec("cat /memory/secrets.txt").await;
        assert_ne!(bad_cat.exit_code, 0);
        assert!(!bad_cat.stdout.contains("SUPER_SECRET_PROJ_KEY"));

        // Projected directory listing outside read_roots is hidden/denied ([HIGH #5])
        let root_ls = shell.exec("ls /").await;
        assert!(!root_ls.stdout.contains("memory"));
        assert!(!root_ls.stdout.contains(".tools"));

        // Projected write outside write_rules is denied ([HIGH #5])
        let bad_write = shell.exec("echo 'pwned' > /memory/secrets.txt").await;
        assert_ne!(bad_write.exit_code, 0);
        assert_eq!(
            mem.read("secrets.txt").await.unwrap().unwrap(),
            b"SUPER_SECRET_PROJ_KEY"
        );

        // Projected tool outside read_roots is hidden (127), and direct builtin invoke is denied with 126 ([HIGH #5])
        let bad_invoke = shell.exec("/.tools/deploy").await;
        assert_eq!(bad_invoke.exit_code, 127);
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        let direct_invoke = shell.exec("__brainfs_invoke /.tools/deploy").await;
        assert_eq!(direct_invoke.exit_code, 126);
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }
}

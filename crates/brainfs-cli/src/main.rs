use std::collections::BTreeSet;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, ExitCode, Stdio};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use brainfs_core::BrainFsHandle;
use brainfs_core::projection::parse_tool_invocation_args;
use brainfs_core::search::EMBEDDING_DIM;
use brainfs_core::store::{BrainFsStore, LocalDirObjectStore, MigrateOptions, PostgresStore};
use brainfs_core::turn::WriteFileOptions;
use brainfs_core::vfs::{MODE_FILE_DEFAULT, WriteRules, sha256_hex};
use brainfs_gateway::GatewayService;
use brainfs_gateway::token::{MintTokenOptions, mint_session_tokens};
use brainfs_mount::budget::MountBudgetConfig;
use brainfs_mount::cache::{
    GatewayRemoteClient, GatewayTokenBundle, RemoteBlobUpload, RemoteMutation,
};
use brainfs_mount::mount_runtime_dir;
use brainfs_mount::sync_watch::{
    AutoSync, WorkspaceStagingDaemon, send_control_request, send_control_request_by_sock,
};
use brainfs_shell::{ShellLimits, VirtualShell};
use clap::{Parser, Subcommand};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

#[derive(Parser, Debug)]
#[command(
    name = "brainfs",
    version,
    about = "Postgres-native agent workspace filesystem CLI, gateway, and POSIX mount daemon"
)]
struct Cli {
    /// Postgres connection URL (for direct host operations)
    #[arg(long, global = true, env = "BRAINFS_DATABASE_URL")]
    database_url: Option<String>,

    /// Mount Gateway base URL (for sandbox / remote CLI operations)
    #[arg(long, global = true, env = "BRAINFS_GATEWAY_URL")]
    gateway_url: Option<String>,

    /// Scoped Mount Gateway access token
    #[arg(long, global = true, env = "BRAINFS_TOKEN")]
    token: Option<String>,

    /// Scoped Mount Gateway refresh token
    #[arg(long, global = true, env = "BRAINFS_REFRESH_TOKEN")]
    refresh_token: Option<String>,

    /// Target workspace identifier
    #[arg(
        short = 'w',
        long = "workspace",
        global = true,
        env = "BRAINFS_WORKSPACE"
    )]
    workspace: Option<String>,

    /// Local directory object-store tier for blobs > 256 KiB
    #[arg(long, global = true, env = "BRAINFS_OBJECT_STORE_DIR")]
    object_store_dir: Option<PathBuf>,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Apply idempotent Postgres schema migrations
    Migrate {
        /// Also install pgvector + tsvector hybrid search tables (`fs_chunks`)
        #[arg(long)]
        with_search: bool,
        /// Enable Postgres 16+ workspace row-level security (stays on once enabled)
        #[arg(long)]
        with_rls: bool,
    },

    /// Run standalone HTTP/SSE Mount Gateway server
    Serve {
        /// Listen address (`host:port`)
        #[arg(long, default_value = "127.0.0.1:7480", env = "BRAINFS_LISTEN")]
        listen: String,

        /// HMAC-SHA256 signing secret (>= 16 bytes)
        #[arg(long, env = "BRAINFS_SECRET")]
        secret: String,

        /// Default per-workspace storage quota in bytes (default 10 GiB)
        #[arg(long, default_value_t = 10_737_418_240)]
        max_workspace_bytes: u64,
    },

    /// Mint or revoke scoped gateway tokens
    Token {
        #[command(subcommand)]
        action: TokenAction,
    },

    /// List files in a workspace directory
    Ls {
        #[arg(default_value = "/")]
        path: String,
        #[arg(long)]
        json: bool,
    },

    /// Print recursive workspace file tree
    Tree {
        #[arg(default_value = "/")]
        path: String,
        #[arg(long)]
        json: bool,
    },

    /// Print file contents (or `.history/<path>` virtual history)
    Cat { path: String },

    /// Upload a local file or directory into the workspace
    Push {
        local_path: PathBuf,
        workspace_path: String,
        #[arg(short = 'm', long, default_value = "brainfs push")]
        message: String,
        /// Index pushed file chunks for hybrid FTS + pgvector search
        #[arg(long)]
        with_search: bool,
    },

    /// Download a workspace file to local disk
    Pull {
        workspace_path: String,
        local_path: PathBuf,
    },

    /// Rename or move a workspace file within a single commit (preserving history)
    Mv {
        from_path: String,
        to_path: String,
        /// Optional replacement file contents from local path during rename
        #[arg(long)]
        from_local: Option<PathBuf>,
        #[arg(short = 'm', long, default_value = "brainfs mv")]
        message: String,
        /// Index updated file chunks for hybrid search
        #[arg(long)]
        with_search: bool,
    },

    /// Check the stored invariants of one workspace (exit 0 clean, 1 broken, 2 cannot check)
    Fsck {
        #[arg(long)]
        json: bool,
    },

    /// Show rename-aware commit history for a file
    Log {
        path: String,
        #[arg(long, default_value_t = 50)]
        limit: usize,
        #[arg(long)]
        json: bool,
    },

    /// Show changed paths between two workspace commit ids
    Diff {
        from_commit: i64,
        to_commit: i64,
        #[arg(long)]
        json: bool,
    },

    /// Restore a workspace file from a historical commit id in a new commit
    Restore {
        path: String,
        /// Historical commit id to restore from
        #[arg(long = "commit")]
        commit_id: i64,
        #[arg(long)]
        json: bool,
    },

    /// Index a workspace file for hybrid FTS + pgvector search
    Index { path: String },

    /// Run RRF hybrid FTS + pgvector search across the workspace
    Search {
        query: String,
        #[arg(long, default_value_t = 10)]
        limit: usize,
        /// Include deterministic feature-hash query vector alongside FTS
        #[arg(long, default_value_t = true)]
        hybrid: bool,
        #[arg(long)]
        json: bool,
    },

    /// Execute a command in the in-memory Rust virtual Bash shell (`brainfs-shell`)
    Exec {
        command: String,
        /// Commit mutated files back to the workspace when command exits 0
        #[arg(long)]
        commit: bool,
        #[arg(short = 'm', long, default_value = "brainfs exec")]
        message: String,
    },

    /// Mount workspace over Linux FUSE3 or macOS loopback NFSv3 (or `--auto` sync fallback)
    Mount {
        mountpoint: PathBuf,
        /// Fall back to `sync --watch` automatically if kernel mount is unavailable (`ENOENT`/`EPERM`/`ENOSYS`)
        #[arg(long)]
        auto: bool,
        /// Detach into background once mount/sync control socket is ready
        #[arg(long)]
        daemon: bool,
        /// Deterministic probe override for testing `--auto` fallback (`enoent` or `eperm`)
        #[arg(long, env = "BRAINFS_FUSE_PROBE_OVERRIDE", hide = true)]
        fuse_probe_override: Option<String>,
        #[arg(long, default_value_t = 1024)]
        max_open_files: usize,
        #[arg(long, default_value_t = 256)]
        max_ram_mb: u64,
        #[arg(long, default_value_t = 2048)]
        max_cache_mb: u64,
        #[arg(long, default_value_t = 64)]
        max_inflight_fetches: usize,
        /// Save closed changed files after MS ms with no local change (default 1000 on FUSE3 and
        /// NFSv3; a 300 ms scan on the sync fallback). 0 saves only on flush, unmount or
        /// subcommand exit. Range: 0 to 3600000.
        #[arg(
            long = "auto-sync-ms",
            value_name = "MS",
            allow_negative_numbers = true,
            value_parser = parse_auto_sync_ms
        )]
        auto_sync_ms: Option<u64>,
        /// Optional subshell command to run inside mounted workspace (`-- <cmd...>`)
        #[arg(last = true)]
        subcommand: Vec<String>,
    },

    /// Materialize workspace onto local disk and synchronize bidirectionally without FUSE/NFS
    Sync {
        dir: PathBuf,
        /// Watch local edits and live SSE commits continuously
        #[arg(long)]
        watch: bool,
        /// Detach into background once sync control socket is ready
        #[arg(long)]
        daemon: bool,
        #[arg(long, default_value_t = 1024)]
        max_open_files: usize,
        #[arg(long, default_value_t = 256)]
        max_ram_mb: u64,
        #[arg(long, default_value_t = 2048)]
        max_cache_mb: u64,
        #[arg(long, default_value_t = 64)]
        max_inflight_fetches: usize,
    },

    /// Flush all dirty local files on a mounted or synced directory to the Mount Gateway
    Flush {
        #[arg(default_value = ".")]
        mountpoint: PathBuf,
        #[arg(long)]
        json: bool,
    },

    /// Query health, head commit, dirty count, and budget metrics of a mount/sync directory
    Status {
        #[arg(default_value = ".")]
        mountpoint: PathBuf,
        #[arg(long)]
        json: bool,
    },

    /// Flush dirty writes, unmount, and stop the mount/sync daemon for a directory
    Unmount {
        mountpoint: PathBuf,
        /// Unmount even when flushing dirty local changes fails (preserving staging files on disk)
        #[arg(long)]
        force: bool,
    },

    /// Internal trampoline invoked by `0555` projected tools inside mounted workspaces
    #[command(name = "__invoke-projection", hide = true)]
    InvokeProjection {
        #[arg(long)]
        control_sock: PathBuf,
        #[arg(long)]
        tool_path: String,
        #[arg(last = true)]
        tool_args: Vec<String>,
    },
}

#[derive(Subcommand, Debug)]
enum TokenAction {
    /// Mint a scoped accessToken + refreshToken pair for a workspace session
    Mint {
        #[arg(long, env = "BRAINFS_SECRET")]
        secret: String,
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        session: Option<String>,
        #[arg(long, default_value_t = 900)]
        ttl_secs: u64,
        #[arg(long, default_value_t = 28_800)]
        max_session_secs: u64,
        #[arg(long = "read-root")]
        read_roots: Vec<String>,
        #[arg(long = "allow-write")]
        allow_writes: Vec<String>,
        #[arg(long = "deny-write")]
        deny_writes: Vec<String>,
        #[arg(long)]
        json: bool,
    },
    /// Immediately revoke an active gateway session
    Revoke {
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        session: String,
    },
}

fn main() -> ExitCode {
    let cli = Cli::parse();

    // Handle `--daemon` detachment BEFORE spawning Tokio worker threads!
    if should_detach_daemon(&cli.command) {
        return match spawn_detached_self_and_wait(&cli) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("brainfs: {e}");
                ExitCode::from(1)
            }
        };
    }

    // On Linux, if `brainfs mount <dir> -- <cmd...>` is invoked by a non-root user (and no
    // test probe override is active), enter an unprivileged user+mount namespace BEFORE
    // starting Tokio's multi-threaded runtime (`unshare(CLONE_NEWUSER)` requires 1 thread!).
    let mut entered_linux_userns = false;
    #[cfg(target_os = "linux")]
    {
        if let Commands::Mount {
            subcommand,
            fuse_probe_override,
            ..
        } = &cli.command
            && !subcommand.is_empty()
            && fuse_probe_override.is_none()
            && unsafe { libc::geteuid() } != 0
            && brainfs_mount::fuse_linux::enter_user_and_mount_namespace().is_ok()
        {
            entered_linux_userns = true;
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = &mut entered_linux_userns;

    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("brainfs: failed to initialize Tokio runtime: {e}");
            return ExitCode::from(1);
        }
    };

    match rt.block_on(run_async(cli, entered_linux_userns)) {
        Ok(code) => ExitCode::from(code),
        Err(err) => {
            eprintln!("brainfs: {err}");
            ExitCode::from(1)
        }
    }
}

fn should_detach_daemon(cmd: &Commands) -> bool {
    match cmd {
        Commands::Mount {
            daemon, subcommand, ..
        } => *daemon && subcommand.is_empty(),
        Commands::Sync { daemon, .. } => *daemon,
        _ => false,
    }
}

fn target_dir_for_daemon(cmd: &Commands) -> Option<PathBuf> {
    match cmd {
        Commands::Mount { mountpoint, .. } => Some(mountpoint.clone()),
        Commands::Sync { dir, .. } => Some(dir.clone()),
        _ => None,
    }
}

fn spawn_detached_self_and_wait(cli: &Cli) -> Result<(), String> {
    let raw_target_dir = target_dir_for_daemon(&cli.command)
        .ok_or_else(|| "missing mountpoint for --daemon".to_string())?;
    std::fs::create_dir_all(&raw_target_dir)
        .map_err(|e| format!("create '{}' failed: {e}", raw_target_dir.display()))?;
    let target_dir = std::fs::canonicalize(&raw_target_dir).unwrap_or(raw_target_dir);

    let exe = std::env::current_exe().map_err(|e| format!("resolve current_exe failed: {e}"))?;
    let filtered_args: Vec<String> = std::env::args()
        .skip(1)
        .filter(|a| a != "--daemon")
        .collect();

    let runtime_dir = mount_runtime_dir(&target_dir);
    let _ = std::fs::create_dir_all(&runtime_dir);
    let log_path = runtime_dir.join("daemon.log");
    let log_file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| format!("open daemon log '{}' failed: {e}", log_path.display()))?;
    let err_file = log_file
        .try_clone()
        .map_err(|e| format!("clone daemon log handle failed: {e}"))?;

    let mut child = Command::new(exe)
        .args(&filtered_args)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(err_file))
        .spawn()
        .map_err(|e| format!("spawn background daemon failed: {e}"))?;

    let sock_path = brainfs_mount::mount_control_socket_path(&target_dir);
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    while std::time::Instant::now() < deadline {
        if let Ok(Some(status)) = child.try_wait() {
            let log_tail = std::fs::read_to_string(&log_path).unwrap_or_default();
            return Err(format!(
                "background daemon exited prematurely with {status}: {}",
                log_tail.trim()
            ));
        }
        if sock_path.exists() && std::os::unix::net::UnixStream::connect(&sock_path).is_ok() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Err(format!(
        "timed out waiting for mount daemon socket '{}'",
        sock_path.display()
    ))
}

fn require_db_url(cli_db: &Option<String>) -> Result<String, String> {
    if let Some(u) = cli_db {
        return Ok(u.clone());
    }
    if let Ok(u) = std::env::var("DATABASE_URL")
        && !u.trim().is_empty()
    {
        return Ok(u);
    }
    Err(
        "missing Postgres URL: pass --database-url or set BRAINFS_DATABASE_URL / DATABASE_URL"
            .to_string(),
    )
}

/// `brainfs fsck`: 0 when no invariant is broken, 1 when one is, 2 when it cannot check.
async fn run_fsck(db_url: &Option<String>, workspace: &Option<String>, as_json: bool) -> u8 {
    let url = match require_db_url(db_url) {
        Ok(u) => u,
        Err(e) => {
            eprintln!("brainfs: {e}");
            return 2;
        }
    };
    let Some(ws) = workspace.clone().filter(|w| !w.trim().is_empty()) else {
        eprintln!("brainfs: missing --workspace (or BRAINFS_WORKSPACE)");
        return 2;
    };
    let report = match brainfs_core::fsck::check_workspace(&url, &ws).await {
        Ok(r) => r,
        Err(e) => {
            eprintln!("brainfs: {e}");
            return 2;
        }
    };
    if as_json {
        println!("{}", serde_json::to_string_pretty(&report).unwrap());
    } else {
        println!(
            "{}: {} invariants checked, {} broken",
            report.workspace_id,
            report.checked.len(),
            report.broken.len()
        );
        for b in &report.broken {
            println!("  {}: {}", b.id, b.rule);
            for row in &b.rows {
                println!("    {row}");
            }
        }
    }
    if report.ok { 0 } else { 1 }
}

fn require_gateway_client(
    gateway_url: &Option<String>,
    token: &Option<String>,
    refresh_token: &Option<String>,
) -> Result<(String, GatewayTokenBundle, GatewayRemoteClient), String> {
    let gw = gateway_url
        .clone()
        .ok_or_else(|| "missing --gateway-url (or BRAINFS_GATEWAY_URL)".to_string())?;
    let tok = token
        .clone()
        .ok_or_else(|| "missing --token (or BRAINFS_TOKEN)".to_string())?;
    let bundle = GatewayTokenBundle {
        access_token: tok,
        refresh_token: refresh_token.clone(),
        expires_at: None,
    };
    let client = GatewayRemoteClient::new(&gw, bundle.clone())?;
    Ok((gw, bundle, client))
}

async fn open_direct_handle(
    db_url: &str,
    workspace: &Option<String>,
    object_store_dir: &Option<PathBuf>,
) -> Result<BrainFsHandle, String> {
    let ws = workspace
        .clone()
        .ok_or_else(|| "missing --workspace (or BRAINFS_WORKSPACE)".to_string())?;
    let mut builder = BrainFsHandle::builder(ws)
        .postgres_url(db_url)
        .map_err(|e| e.to_string())?;
    if let Some(dir) = object_store_dir {
        let _ = std::fs::create_dir_all(dir);
        builder = builder.object_store(Arc::new(LocalDirObjectStore::new(dir)));
    }
    builder.build().await.map_err(|e| e.to_string())
}

/// Deterministic 1536-dim L2-normalized feature-hash vector for CLI hybrid search (`K3`).
fn deterministic_text_embedding_1536(text: &str) -> Vec<f32> {
    let mut vec = vec![0.0f32; EMBEDDING_DIM];
    let lowered = text.to_lowercase();
    let tokens: Vec<&str> = lowered
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect();
    if tokens.is_empty() {
        vec[0] = 1.0;
        return vec;
    }
    for tok in tokens {
        let digest = Sha256::digest(tok.as_bytes());
        for &chunk in digest.as_chunks::<4>().0 {
            let h = u32::from_le_bytes(chunk);
            let idx = (h as usize) % EMBEDDING_DIM;
            let sign = if (h >> 31) == 0 { 1.0f32 } else { -1.0f32 };
            vec[idx] += sign;
        }
    }
    let norm: f32 = vec.iter().map(|v| v * v).sum::<f32>().sqrt();
    if norm > 0.0 {
        for v in &mut vec {
            *v /= norm;
        }
    }
    vec
}

async fn run_async(cli: Cli, entered_linux_userns: bool) -> Result<u8, String> {
    let db_url_opt = cli.database_url.clone();
    let gw_url_opt = cli.gateway_url.clone();
    let tok_opt = cli.token.clone();
    let refresh_opt = cli.refresh_token.clone();
    let ws_opt = cli.workspace.clone();
    let obj_dir_opt = cli.object_store_dir.clone();

    match cli.command {
        Commands::Migrate {
            with_search,
            with_rls,
        } => {
            let db_url = require_db_url(&db_url_opt)?;
            let store = PostgresStore::connect(&db_url).map_err(|e| e.to_string())?;
            store
                .migrate_with_options(MigrateOptions {
                    with_search,
                    with_rls,
                })
                .await
                .map_err(|e| e.to_string())?;
            let rls_enabled = store.is_rls_enabled().await.map_err(|e| e.to_string())?;
            println!(
                "{}",
                json!({
                    "ok": true,
                    "withSearch": with_search,
                    "withRls": with_rls,
                    "rlsEnabled": rls_enabled,
                })
            );
            Ok(0)
        }

        Commands::Serve {
            listen,
            secret,
            max_workspace_bytes,
        } => {
            let db_url = require_db_url(&db_url_opt)?;
            let store = Arc::new(PostgresStore::connect(&db_url).map_err(|e| e.to_string())?);
            let obj_store = obj_dir_opt.map(|d| {
                let _ = std::fs::create_dir_all(&d);
                Arc::new(LocalDirObjectStore::new(d))
                    as Arc<dyn brainfs_core::store::ObjectStoreBackend>
            });
            let gw =
                GatewayService::new(store, obj_store, secret.into_bytes(), max_workspace_bytes)
                    .map_err(|e| e.to_string())?;

            let (bound_addr, shutdown_tx) =
                gw.bind_tcp(&listen).await.map_err(|e| e.to_string())?;
            println!("brainfs gateway listening on http://{bound_addr}");
            let _ = tokio::signal::ctrl_c().await;
            let _ = shutdown_tx.send(());
            Ok(0)
        }

        Commands::Token { action } => match action {
            TokenAction::Mint {
                secret,
                workspace,
                session,
                ttl_secs,
                max_session_secs,
                read_roots,
                allow_writes,
                deny_writes,
                json: as_json,
            } => {
                let db_url = require_db_url(&db_url_opt)?;
                let store = PostgresStore::connect(&db_url).map_err(|e| e.to_string())?;
                let session_id = session.unwrap_or_else(|| format!("cli-{}", Uuid::new_v4()));
                let write_rules = if allow_writes.is_empty() && deny_writes.is_empty() {
                    None
                } else {
                    Some(WriteRules {
                        allow: allow_writes,
                        deny: deny_writes,
                    })
                };
                let minted = mint_session_tokens(
                    &store,
                    secret.as_bytes(),
                    MintTokenOptions {
                        workspace_id: workspace,
                        session_id,
                        read_roots: if read_roots.is_empty() {
                            None
                        } else {
                            Some(read_roots)
                        },
                        write_rules,
                        ttl_secs,
                        max_session_secs,
                        now_epoch_secs: None,
                    },
                )
                .await
                .map_err(|e| e.to_string())?;

                if as_json {
                    println!("{}", serde_json::to_string(&minted).unwrap());
                } else {
                    println!("{}", minted.access_token);
                }
                Ok(0)
            }
            TokenAction::Revoke { workspace, session } => {
                let db_url = require_db_url(&db_url_opt)?;
                let store = PostgresStore::connect(&db_url).map_err(|e| e.to_string())?;
                let revoked = store
                    .revoke_gateway_session(&workspace, &session)
                    .await
                    .map_err(|e| e.to_string())?;
                println!("{}", json!({ "ok": true, "revoked": revoked }));
                Ok(0)
            }
        },

        Commands::Ls {
            path,
            json: as_json,
        } => {
            if gw_url_opt.is_some() {
                let (_, _, client) = require_gateway_client(&gw_url_opt, &tok_opt, &refresh_opt)?;
                let prefix = path.trim_matches('/');
                let snap = client.fetch_tree(None).await?;
                let filtered: Vec<_> = snap
                    .entries
                    .into_iter()
                    .filter(|e| {
                        prefix.is_empty()
                            || e.path == prefix
                            || e.path.starts_with(&format!("{prefix}/"))
                    })
                    .collect();
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&filtered).unwrap());
                } else {
                    for e in &filtered {
                        println!("{}", e.path);
                    }
                }
            } else {
                let db_url = require_db_url(&db_url_opt)?;
                let handle = open_direct_handle(&db_url, &ws_opt, &obj_dir_opt).await?;
                let entries = handle
                    .list_files(Some(&path))
                    .await
                    .map_err(|e| e.to_string())?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&entries).unwrap());
                } else {
                    for e in &entries {
                        println!("{}", e.path);
                    }
                }
            }
            Ok(0)
        }

        Commands::Tree {
            path,
            json: as_json,
        } => {
            if gw_url_opt.is_some() {
                let (_, _, client) = require_gateway_client(&gw_url_opt, &tok_opt, &refresh_opt)?;
                let snap = client.fetch_tree(None).await?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&snap).unwrap());
                } else {
                    for e in &snap.entries {
                        println!("{} ({} B)", e.path, e.byte_size);
                    }
                }
            } else {
                let db_url = require_db_url(&db_url_opt)?;
                let handle = open_direct_handle(&db_url, &ws_opt, &obj_dir_opt).await?;
                let entries = handle
                    .list_files(Some(&path))
                    .await
                    .map_err(|e| e.to_string())?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&entries).unwrap());
                } else {
                    for e in &entries {
                        println!("{} ({} B)", e.path, e.byte_size);
                    }
                }
            }
            Ok(0)
        }

        Commands::Cat { path } => {
            let bytes = if gw_url_opt.is_some() {
                let (_, _, client) = require_gateway_client(&gw_url_opt, &tok_opt, &refresh_opt)?;
                let rel = path.trim_matches('/');
                let snap = client.fetch_tree(None).await?;
                let entry = snap
                    .entries
                    .iter()
                    .find(|e| e.path.trim_matches('/') == rel)
                    .ok_or_else(|| format!("file not found: {path}"))?;
                use brainfs_mount::cache::BlobFetcher;
                client
                    .fetch_blob(&entry.sha256)
                    .await
                    .map_err(|e| e.to_string())?
            } else {
                let db_url = require_db_url(&db_url_opt)?;
                let handle = open_direct_handle(&db_url, &ws_opt, &obj_dir_opt).await?;
                handle.read_file(&path).await.map_err(|e| e.to_string())?
            };
            use std::io::Write;
            std::io::stdout()
                .write_all(&bytes)
                .map_err(|e| e.to_string())?;
            Ok(0)
        }

        Commands::Push {
            local_path,
            workspace_path,
            message,
            with_search,
        } => {
            let bytes = std::fs::read(&local_path)
                .map_err(|e| format!("read '{}' failed: {e}", local_path.display()))?;
            let rel_ws = workspace_path.trim_matches('/').to_string();

            if gw_url_opt.is_some() {
                let (_, _, client) = require_gateway_client(&gw_url_opt, &tok_opt, &refresh_opt)?;
                let sha = sha256_hex(&bytes);
                let outcome = client
                    .commit_mutations(
                        &format!("cli-{}", Uuid::new_v4()),
                        &message,
                        vec![RemoteBlobUpload {
                            sha256: sha.clone(),
                            content_base64: BASE64_STD.encode(&bytes),
                        }],
                        vec![RemoteMutation {
                            op: "write".to_string(),
                            path: rel_ws.clone(),
                            from_path: None,
                            sha256: Some(sha),
                            byte_size: Some(bytes.len() as u64),
                            mode: Some(MODE_FILE_DEFAULT),
                            symlink_target: None,
                            check_expected: false,
                            expected_sha256: None,
                            check_source_expected: false,
                            source_expected_sha256: None,
                        }],
                    )
                    .await?;
                println!(
                    "{}",
                    json!({ "ok": true, "commitId": outcome.commit_id, "path": rel_ws })
                );
            } else {
                let db_url = require_db_url(&db_url_opt)?;
                let handle = open_direct_handle(&db_url, &ws_opt, &obj_dir_opt).await?;
                let turn = handle.begin_turn("cli", Uuid::new_v4().to_string());
                turn.write_file(&rel_ws, bytes.clone(), WriteFileOptions::default())
                    .await
                    .map_err(|e| e.to_string())?;
                let outcome = turn.commit(&message).await.map_err(|e| e.to_string())?;
                if with_search {
                    let text = String::from_utf8_lossy(&bytes);
                    let emb = deterministic_text_embedding_1536(&text);
                    handle
                        .index_file(&rel_ws, Some(emb))
                        .await
                        .map_err(|e| e.to_string())?;
                }
                println!(
                    "{}",
                    json!({ "ok": true, "commitId": outcome.commit_id, "path": rel_ws })
                );
            }
            Ok(0)
        }

        Commands::Pull {
            workspace_path,
            local_path,
        } => {
            let bytes = if gw_url_opt.is_some() {
                let (_, _, client) = require_gateway_client(&gw_url_opt, &tok_opt, &refresh_opt)?;
                let rel = workspace_path.trim_matches('/');
                let snap = client.fetch_tree(None).await?;
                let entry = snap
                    .entries
                    .iter()
                    .find(|e| e.path.trim_matches('/') == rel)
                    .ok_or_else(|| format!("file not found: {workspace_path}"))?;
                use brainfs_mount::cache::BlobFetcher;
                client
                    .fetch_blob(&entry.sha256)
                    .await
                    .map_err(|e| e.to_string())?
            } else {
                let db_url = require_db_url(&db_url_opt)?;
                let handle = open_direct_handle(&db_url, &ws_opt, &obj_dir_opt).await?;
                handle
                    .read_file(&workspace_path)
                    .await
                    .map_err(|e| e.to_string())?
            };
            if let Some(parent) = local_path.parent()
                && !parent.as_os_str().is_empty()
            {
                let _ = std::fs::create_dir_all(parent);
            }
            std::fs::write(&local_path, &bytes)
                .map_err(|e| format!("write '{}' failed: {e}", local_path.display()))?;
            Ok(0)
        }

        Commands::Mv {
            from_path,
            to_path,
            from_local,
            message,
            with_search,
        } => {
            let db_url = require_db_url(&db_url_opt)?;
            let handle = open_direct_handle(&db_url, &ws_opt, &obj_dir_opt).await?;
            let turn = handle.begin_turn("cli", Uuid::new_v4().to_string());
            turn.rename_file(&from_path, &to_path, false, None)
                .await
                .map_err(|e| e.to_string())?;
            if let Some(local_p) = from_local {
                let new_bytes = std::fs::read(&local_p)
                    .map_err(|e| format!("read '{}' failed: {e}", local_p.display()))?;
                turn.write_file(&to_path, new_bytes, WriteFileOptions::default())
                    .await
                    .map_err(|e| e.to_string())?;
            }
            let outcome = turn.commit(&message).await.map_err(|e| e.to_string())?;
            if with_search {
                let final_bytes = handle
                    .read_file(&to_path)
                    .await
                    .map_err(|e| e.to_string())?;
                let text = String::from_utf8_lossy(&final_bytes);
                let emb = deterministic_text_embedding_1536(&text);
                handle
                    .index_file(&to_path, Some(emb))
                    .await
                    .map_err(|e| e.to_string())?;
            }
            println!(
                "{}",
                json!({
                    "ok": true,
                    "commitId": outcome.commit_id,
                    "from": from_path,
                    "to": to_path,
                })
            );
            Ok(0)
        }

        Commands::Fsck { json: as_json } => Ok(run_fsck(&db_url_opt, &ws_opt, as_json).await),

        Commands::Log {
            path,
            limit,
            json: as_json,
        } => {
            let db_url = require_db_url(&db_url_opt)?;
            let handle = open_direct_handle(&db_url, &ws_opt, &obj_dir_opt).await?;
            let revs = handle
                .file_history(&path, limit)
                .await
                .map_err(|e| e.to_string())?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&revs).unwrap());
            } else {
                for r in &revs {
                    println!(
                        "commit {} [{}] {} ({})",
                        r.commit_id, r.op, r.path, r.message
                    );
                }
            }
            Ok(0)
        }

        Commands::Diff {
            from_commit,
            to_commit,
            json: as_json,
        } => {
            let db_url = require_db_url(&db_url_opt)?;
            let handle = open_direct_handle(&db_url, &ws_opt, &obj_dir_opt).await?;
            let events = handle
                .store()
                .commits_since(handle.workspace_id(), from_commit.saturating_sub(1), 10_000)
                .await
                .map_err(|e| e.to_string())?;
            let filtered: Vec<_> = events
                .into_iter()
                .filter(|ev| ev.commit_id > from_commit && ev.commit_id <= to_commit)
                .collect();
            if as_json {
                println!("{}", serde_json::to_string_pretty(&filtered).unwrap());
            } else {
                let mut seen = BTreeSet::new();
                for ev in &filtered {
                    for ch in &ev.changes {
                        let line = format!("commit {}: {} {}", ev.commit_id, ch.op, ch.path);
                        if seen.insert(line.clone()) {
                            println!("{line}");
                        }
                    }
                }
            }
            Ok(0)
        }

        Commands::Restore {
            path,
            commit_id,
            json: as_json,
        } => {
            let db_url = require_db_url(&db_url_opt)?;
            let handle = open_direct_handle(&db_url, &ws_opt, &obj_dir_opt).await?;
            let outcome = handle
                .restore_file("cli", &Uuid::new_v4().to_string(), &path, commit_id)
                .await
                .map_err(|e| e.to_string())?;
            let payload = json!({
                "ok": true,
                "restoredFromCommit": commit_id,
                "commitId": outcome.commit_id,
                "path": path,
            });
            if as_json {
                println!("{}", serde_json::to_string_pretty(&payload).unwrap());
            } else {
                println!("{payload}");
            }
            Ok(0)
        }

        Commands::Index { path } => {
            let db_url = require_db_url(&db_url_opt)?;
            let handle = open_direct_handle(&db_url, &ws_opt, &obj_dir_opt).await?;
            let bytes = handle.read_file(&path).await.map_err(|e| e.to_string())?;
            let emb = deterministic_text_embedding_1536(&String::from_utf8_lossy(&bytes));
            handle
                .index_file(&path, Some(emb))
                .await
                .map_err(|e| e.to_string())?;
            println!("{}", json!({ "ok": true, "indexed": path }));
            Ok(0)
        }

        Commands::Search {
            query,
            limit,
            hybrid,
            json: as_json,
        } => {
            let db_url = require_db_url(&db_url_opt)?;
            let handle = open_direct_handle(&db_url, &ws_opt, &obj_dir_opt).await?;
            let emb = if hybrid {
                Some(deterministic_text_embedding_1536(&query))
            } else {
                None
            };
            let hits = handle
                .search(&query, emb.as_deref(), limit)
                .await
                .map_err(|e| e.to_string())?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&hits).unwrap());
            } else {
                for h in &hits {
                    println!(
                        "{}\t{:.6}\t{}",
                        h.path,
                        h.score,
                        h.content.replace('\n', " ")
                    );
                }
            }
            Ok(0)
        }

        Commands::Exec {
            command,
            commit,
            message,
        } => {
            let db_url = require_db_url(&db_url_opt)?;
            let handle = open_direct_handle(&db_url, &ws_opt, &obj_dir_opt).await?;
            let turn = Arc::new(handle.begin_turn("cli", Uuid::new_v4().to_string()));
            let shell = VirtualShell::new(Arc::clone(&turn), ShellLimits::default());
            let res = shell.exec(&command).await;
            if !res.stdout.is_empty() {
                print!("{}", res.stdout);
            }
            if !res.stderr.is_empty() {
                eprint!("{}", res.stderr);
            }
            if commit && res.exit_code == 0 {
                let _ = turn.commit(&message).await.map_err(|e| e.to_string())?;
            }
            Ok((res.exit_code.clamp(0, 255)) as u8)
        }

        Commands::Mount {
            mountpoint,
            auto,
            daemon: _,
            fuse_probe_override,
            max_open_files,
            max_ram_mb,
            max_cache_mb,
            max_inflight_fetches,
            auto_sync_ms,
            subcommand,
        } => {
            let (gw_url, tokens, _) = require_gateway_client(&gw_url_opt, &tok_opt, &refresh_opt)?;
            let kernel_sync = kernel_auto_sync(auto_sync_ms);
            let fallback_sync = fallback_auto_sync(auto_sync_ms);
            let budget_cfg = MountBudgetConfig {
                max_open_files,
                max_ram_bytes: max_ram_mb * 1024 * 1024,
                max_cache_bytes: max_cache_mb * 1024 * 1024,
                max_inflight_fetches,
            };

            std::fs::create_dir_all(&mountpoint)
                .map_err(|e| format!("create mountpoint '{}' failed: {e}", mountpoint.display()))?;
            let abs_mp = std::fs::canonicalize(&mountpoint).unwrap_or(mountpoint.clone());

            // Check explicit probe override for deterministic AC17 testing
            if let Some(ref probe) = fuse_probe_override {
                let p = probe.to_lowercase();
                if p == "enoent" || p == "eperm" || p == "enosys" {
                    if !auto {
                        return Err(format!(
                            "kernel FUSE mount unavailable ({p}); pass --auto to fall back to sync --watch"
                        ));
                    }
                    eprintln!(
                        "brainfs: kernel mount unavailable ({p}); falling back to sync --watch on {}",
                        abs_mp.display()
                    );
                    return run_sync_mode(
                        &gw_url,
                        tokens,
                        abs_mp,
                        budget_cfg,
                        true,
                        fallback_sync,
                        subcommand,
                    )
                    .await;
                }
            }

            let runtime_dir = mount_runtime_dir(&abs_mp);
            brainfs_mount::sync_watch::ensure_secure_runtime_dir(&runtime_dir)?;
            let staging_dir = runtime_dir.join("staging");
            if let Ok(st_meta) = std::fs::symlink_metadata(&staging_dir) {
                if st_meta.file_type().is_symlink() {
                    let _ = std::fs::remove_file(&staging_dir);
                } else {
                    let dirty_marker = runtime_dir.join("dirty_marker");
                    if std::fs::symlink_metadata(&dirty_marker).is_ok() {
                        let backup = runtime_dir.join(format!(
                            "preserved-dirty-{}",
                            std::time::SystemTime::now()
                                .duration_since(std::time::UNIX_EPOCH)
                                .map(|d| d.as_millis())
                                .unwrap_or(0)
                        ));
                        if std::fs::rename(&staging_dir, &backup).is_ok() {
                            let _ = std::fs::remove_file(&dirty_marker);
                            eprintln!(
                                "brainfs: preserved uncommitted staging files at '{}'",
                                backup.display()
                            );
                        }
                    } else {
                        let _ = std::fs::remove_dir_all(&staging_dir);
                    }
                }
            }

            #[cfg(target_os = "macos")]
            {
                let _ = entered_linux_userns;
                let daemon = WorkspaceStagingDaemon::initialize(
                    &gw_url,
                    tokens.clone(),
                    abs_mp.clone(),
                    staging_dir,
                    "nfs-macos",
                    budget_cfg,
                    true,
                )
                .await?;
                match brainfs_mount::nfs_macos::mount_nfs_macos(Arc::clone(&daemon), kernel_sync)
                    .await
                {
                    Ok(()) => finish_mount_lifecycle(daemon, subcommand).await,
                    Err(err) if auto => {
                        eprintln!(
                            "brainfs: NFS mount unavailable ({err}); falling back to sync --watch"
                        );
                        run_sync_mode(
                            &gw_url,
                            tokens,
                            abs_mp,
                            budget_cfg,
                            true,
                            fallback_sync,
                            subcommand,
                        )
                        .await
                    }
                    Err(err) => Err(err),
                }
            }

            #[cfg(target_os = "linux")]
            {
                let daemon = WorkspaceStagingDaemon::initialize(
                    &gw_url,
                    tokens.clone(),
                    abs_mp.clone(),
                    staging_dir,
                    if entered_linux_userns {
                        "fuse3-userns"
                    } else {
                        "fuse3-linux"
                    },
                    budget_cfg,
                    true,
                )
                .await?;

                match brainfs_mount::fuse_linux::mount_fuse_linux(
                    Arc::clone(&daemon),
                    entered_linux_userns,
                    kernel_sync,
                ) {
                    Ok(()) => finish_mount_lifecycle(daemon, subcommand).await,
                    Err(fuse_err) => {
                        // Fall back cleanly if `--auto` was passed OR if running `-- <cmd...>` in a
                        // gVisor/container sandbox whose sentry omits `/dev/fuse` or `mount(2)`.
                        if auto || !subcommand.is_empty() {
                            eprintln!(
                                "brainfs: FUSE mount unavailable ({}); using sync --watch fallback on {}",
                                fuse_err.message,
                                abs_mp.display()
                            );
                            run_sync_mode(
                                &gw_url,
                                tokens,
                                abs_mp,
                                budget_cfg,
                                true,
                                fallback_sync,
                                subcommand,
                            )
                            .await
                        } else {
                            Err(fuse_err.message)
                        }
                    }
                }
            }

            #[cfg(not(any(target_os = "macos", target_os = "linux")))]
            {
                let _ = entered_linux_userns;
                if auto {
                    return run_sync_mode(
                        &gw_url,
                        tokens,
                        abs_mp,
                        budget_cfg,
                        true,
                        fallback_sync,
                        subcommand,
                    )
                    .await;
                }
                Err("kernel mount is only supported on Linux (FUSE3) and macOS (NFSv3); use --auto or brainfs sync --watch".to_string())
            }
        }

        Commands::Sync {
            dir,
            watch,
            daemon: _,
            max_open_files,
            max_ram_mb,
            max_cache_mb,
            max_inflight_fetches,
        } => {
            let (gw_url, tokens, _) = require_gateway_client(&gw_url_opt, &tok_opt, &refresh_opt)?;
            std::fs::create_dir_all(&dir)
                .map_err(|e| format!("create dir '{}' failed: {e}", dir.display()))?;
            let abs_dir = std::fs::canonicalize(&dir).unwrap_or(dir);
            let budget_cfg = MountBudgetConfig {
                max_open_files,
                max_ram_bytes: max_ram_mb * 1024 * 1024,
                max_cache_bytes: max_cache_mb * 1024 * 1024,
                max_inflight_fetches,
            };
            run_sync_mode(
                &gw_url,
                tokens,
                abs_dir,
                budget_cfg,
                watch,
                AutoSync::Scan(SYNC_WATCH_SCAN_INTERVAL),
                Vec::new(),
            )
            .await
        }

        Commands::Flush {
            mountpoint,
            json: as_json,
        } => {
            let abs = std::fs::canonicalize(&mountpoint).unwrap_or(mountpoint);
            let resp = send_control_request(&abs, &json!({ "cmd": "flush" })).await?;
            let ok = resp.get("ok").and_then(Value::as_bool).unwrap_or(false);
            if as_json {
                println!("{}", serde_json::to_string_pretty(&resp).unwrap());
            } else if ok {
                println!("{resp}");
            } else {
                let err = resp
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("flush failed");
                return Err(err.to_string());
            }
            Ok(if ok { 0 } else { 1 })
        }

        Commands::Status {
            mountpoint,
            json: as_json,
        } => {
            let abs = std::fs::canonicalize(&mountpoint).unwrap_or(mountpoint);
            let resp = send_control_request(&abs, &json!({ "cmd": "status" })).await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&resp).unwrap());
            } else {
                println!("{resp}");
            }
            Ok(0)
        }

        Commands::Unmount { mountpoint, force } => {
            let abs = std::fs::canonicalize(&mountpoint).unwrap_or(mountpoint);
            let resp =
                send_control_request(&abs, &json!({ "cmd": "unmount", "force": force })).await?;
            let ok = resp.get("ok").and_then(Value::as_bool).unwrap_or(false);
            if !ok {
                let err = resp
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("unmount flush failed");
                return Err(err.to_string());
            }
            println!("{resp}");
            Ok(0)
        }

        Commands::InvokeProjection {
            control_sock,
            tool_path,
            tool_args,
        } => {
            if tool_args.len() == 1 && (tool_args[0] == "--help" || tool_args[0] == "-h") {
                let resp = send_control_request_by_sock(
                    &control_sock,
                    &json!({
                        "cmd": "invoke_projection",
                        "path": tool_path,
                        "help": true,
                    }),
                )
                .await?;
                if let Some(out) = resp
                    .get("outcome")
                    .and_then(|o| o.get("output"))
                    .and_then(Value::as_str)
                {
                    print!("{out}");
                }
                return Ok(0);
            }

            let mut stdin_buf = String::new();
            if tool_args.is_empty() && unsafe { libc::isatty(libc::STDIN_FILENO) } == 0 {
                let _ = std::io::stdin().read_to_string(&mut stdin_buf);
            }
            let stdin_opt = if stdin_buf.trim().is_empty() {
                None
            } else {
                Some(stdin_buf.as_str())
            };
            let parsed = parse_tool_invocation_args(&tool_args, stdin_opt.unwrap_or(""), None)
                .map_err(|e| format!("invalid tool arguments: {e}"))?
                .unwrap_or_else(|| json!({}));

            let resp = send_control_request_by_sock(
                &control_sock,
                &json!({
                    "cmd": "invoke_projection",
                    "path": tool_path,
                    "arguments": parsed,
                }),
            )
            .await?;

            if !resp.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                let err = resp
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("projection invocation failed");
                eprintln!("{err}");
                return Ok(1);
            }

            if let Some(outcome) = resp.get("outcome") {
                let status = outcome.get("status").and_then(Value::as_str).unwrap_or("");
                match status {
                    "json" => {
                        if let Some(val) = outcome.get("output").or_else(|| outcome.get("value")) {
                            println!("{}", serde_json::to_string(val).unwrap());
                        }
                        Ok(0)
                    }
                    "text" => {
                        if let Some(out) = outcome.get("output").and_then(Value::as_str) {
                            print!("{out}");
                        }
                        Ok(0)
                    }
                    "error" => {
                        let inner = outcome.get("output").unwrap_or(outcome);
                        let msg = inner
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("tool error");
                        let code = inner
                            .get("code")
                            .or_else(|| inner.get("exitCode"))
                            .or_else(|| inner.get("exit_code"))
                            .and_then(Value::as_i64)
                            .unwrap_or(1);
                        eprintln!("{msg}");
                        Ok((code.clamp(1, 255)) as u8)
                    }
                    _ => {
                        println!("{outcome}");
                        Ok(0)
                    }
                }
            } else {
                Ok(0)
            }
        }
    }
}

/// The largest `--auto-sync-ms` value: one hour.
const AUTO_SYNC_MS_MAX: u64 = 3_600_000;
/// The quiet period of a kernel mount when `--auto-sync-ms` is absent.
const KERNEL_QUIET_PERIOD_DEFAULT_MS: u64 = 1000;
/// The scan interval of `sync --watch`, and of the mount fallback when `--auto-sync-ms` is absent.
const SYNC_WATCH_SCAN_INTERVAL: Duration = Duration::from_millis(300);

fn parse_auto_sync_ms(raw: &str) -> Result<u64, String> {
    match raw.trim().parse::<u64>() {
        Ok(ms) if ms <= AUTO_SYNC_MS_MAX => Ok(ms),
        _ => Err(format!(
            "--auto-sync-ms must be a whole number from 0 to {AUTO_SYNC_MS_MAX}"
        )),
    }
}

/// The background save of a FUSE3 or NFSv3 mount: a quiet period, or off for 0.
fn kernel_auto_sync(auto_sync_ms: Option<u64>) -> AutoSync {
    match auto_sync_ms.unwrap_or(KERNEL_QUIET_PERIOD_DEFAULT_MS) {
        0 => AutoSync::Off,
        ms => AutoSync::Quiet(Duration::from_millis(ms)),
    }
}

/// The background scan of the `sync --watch` fallback (R7): a given value is the interval, or
/// off for 0; with no value, today's 300 ms scan. The scan loop waits the interval after each
/// scan ends, so a small value cannot start scans faster than they finish.
fn fallback_auto_sync(auto_sync_ms: Option<u64>) -> AutoSync {
    match auto_sync_ms {
        None => AutoSync::Scan(SYNC_WATCH_SCAN_INTERVAL),
        Some(0) => AutoSync::Off,
        Some(ms) => AutoSync::Scan(Duration::from_millis(ms)),
    }
}

async fn run_sync_mode(
    gw_url: &str,
    tokens: GatewayTokenBundle,
    abs_dir: PathBuf,
    budget_cfg: MountBudgetConfig,
    watch: bool,
    auto_sync: AutoSync,
    subcommand: Vec<String>,
) -> Result<u8, String> {
    let daemon = WorkspaceStagingDaemon::initialize(
        gw_url,
        tokens,
        abs_dir.clone(),
        abs_dir,
        "sync-watch",
        budget_cfg,
        false,
    )
    .await?;

    if !watch && subcommand.is_empty() {
        daemon.flush_dirty("brainfs sync").await?;
        return Ok(0);
    }

    daemon.spawn_background_loops(auto_sync, None)?;
    finish_mount_lifecycle(daemon, subcommand).await
}

async fn finish_mount_lifecycle(
    daemon: Arc<WorkspaceStagingDaemon>,
    subcommand: Vec<String>,
) -> Result<u8, String> {
    if !subcommand.is_empty() {
        let status = Command::new(&subcommand[0])
            .args(&subcommand[1..])
            .current_dir(&daemon.user_mountpoint)
            .status()
            .map_err(|e| format!("execute '{}' failed: {e}", subcommand[0]))?;
        daemon.stop_background_saves().await;
        let flush_res = daemon.flush_dirty("subcommand exit flush").await;
        if flush_res.is_err() && daemon.count_dirty_files().await > 0 {
            daemon.keep_dirty();
        }
        let _ = send_control_request(
            &daemon.user_mountpoint,
            &json!({ "cmd": "unmount", "force": true }),
        )
        .await;
        let mut code = status.code().unwrap_or(1).clamp(0, 255) as u8;
        if let Err(flush_err) = flush_res {
            eprintln!("brainfs: final flush before unmount failed: {flush_err}");
            if code == 0 {
                code = 1;
            }
        }
        return Ok(code);
    }

    let mut shutdown_rx = daemon.subscribe_shutdown();
    #[cfg(unix)]
    let mut sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(|e| format!("install SIGTERM handler failed: {e}"))?;
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {
            daemon.stop_background_saves().await;
            let flush_res = daemon.flush_dirty("sigint flush").await;
            if flush_res.is_err() && daemon.count_dirty_files().await > 0 {
                daemon.keep_dirty();
            }
            let _ = send_control_request(
                &daemon.user_mountpoint,
                &json!({ "cmd": "unmount", "force": true }),
            )
            .await;
            if let Err(flush_err) = flush_res {
                eprintln!("brainfs: sigint flush failed: {flush_err}");
                return Ok(1);
            }
        }
        _ = async {
            #[cfg(unix)]
            {
                let _ = sigterm.recv().await;
            }
            #[cfg(not(unix))]
            {
                std::future::pending::<()>().await;
            }
        } => {
            daemon.stop_background_saves().await;
            let flush_res = daemon.flush_dirty("sigterm flush").await;
            if flush_res.is_err() && daemon.count_dirty_files().await > 0 {
                daemon.keep_dirty();
            }
            let _ = send_control_request(
                &daemon.user_mountpoint,
                &json!({ "cmd": "unmount", "force": true }),
            )
            .await;
            if let Err(flush_err) = flush_res {
                eprintln!("brainfs: sigterm flush failed: {flush_err}");
                return Ok(1);
            }
        }
        _ = async {
            loop {
                if *shutdown_rx.borrow() {
                    break;
                }
                if shutdown_rx.changed().await.is_err() {
                    break;
                }
            }
        } => {}
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bfs_17_fallback_scan_interval_is_the_given_value() {
        assert_eq!(fallback_auto_sync(None).period_ms(), 300);
        assert_eq!(fallback_auto_sync(Some(0)).period_ms(), 0);
        assert_eq!(fallback_auto_sync(Some(1)).period_ms(), 1);
        assert_eq!(fallback_auto_sync(Some(49)).period_ms(), 49);
        assert_eq!(fallback_auto_sync(Some(2000)).period_ms(), 2000);
    }
}

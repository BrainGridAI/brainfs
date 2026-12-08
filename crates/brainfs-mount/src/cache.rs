use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use brainfs_core::history::CommitEvent;
use brainfs_core::projection::{ProjectionEntry, ProjectionInvokeOutcome};
use brainfs_core::store::{CommitTurnOutcome, FileEntry};
use brainfs_core::vfs::sha256_hex;
use chrono::Utc;
use futures_util::StreamExt;
use globset::{Glob, GlobSet, GlobSetBuilder};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{Mutex as AsyncMutex, Notify};

use crate::budget::{MountBudgetTracker, MountErrno};

pub const DEFAULT_IGNORE_PATTERNS: &[&str] = &[
    "node_modules",
    "**/node_modules",
    "**/node_modules/**",
    ".next",
    "**/.next",
    "**/.next/**",
    "target",
    "**/target",
    "**/target/**",
    ".git/objects/pack/tmp_*",
    "**/.git/objects/pack/tmp_*",
    ".brainfs.tmp.*",
    "**/.brainfs.tmp.*",
    "*.brainfs-conflict",
    "**/*.brainfs-conflict",
    "._*",
    "**/._*",
];

#[derive(Debug, Clone)]
pub struct BrainFsIgnore {
    glob_set: GlobSet,
}

impl Default for BrainFsIgnore {
    fn default() -> Self {
        Self::from_rules(&[])
    }
}

impl BrainFsIgnore {
    pub fn from_rules(extra_lines: &[String]) -> Self {
        let mut builder = GlobSetBuilder::new();
        for pat in DEFAULT_IGNORE_PATTERNS {
            if let Ok(g) = Glob::new(pat) {
                builder.add(g);
            }
        }
        for raw in extra_lines {
            let line = raw.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let cleaned = line.trim_start_matches('/').trim_end_matches('/');
            if cleaned.is_empty() {
                continue;
            }
            for variant in [
                cleaned.to_string(),
                format!("{cleaned}/**"),
                format!("**/{cleaned}"),
                format!("**/{cleaned}/**"),
            ] {
                if let Ok(g) = Glob::new(&variant) {
                    builder.add(g);
                }
            }
        }
        let glob_set = builder
            .build()
            .unwrap_or_else(|_| GlobSetBuilder::new().build().unwrap());
        Self { glob_set }
    }

    pub fn from_ignore_file_text(text: &str) -> Self {
        let lines: Vec<String> = text.lines().map(str::to_string).collect();
        Self::from_rules(&lines)
    }

    pub fn is_ignored(&self, rel_path: &str) -> bool {
        let trimmed = rel_path.trim_matches('/');
        if trimmed.is_empty() {
            return false;
        }
        self.glob_set.is_match(trimmed)
    }
}

#[async_trait]
pub trait BlobFetcher: Send + Sync {
    async fn fetch_blob(&self, sha256: &str) -> Result<Vec<u8>, MountErrno>;
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayTokenBundle {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub expires_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTreeSnapshot {
    pub workspace_id: String,
    pub head_commit_id: i64,
    #[serde(default)]
    pub full_snapshot: bool,
    pub entries: Vec<FileEntry>,
    #[serde(default)]
    pub projections: Vec<ProjectionEntry>,
    #[serde(default)]
    pub deleted_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBlobUpload {
    pub sha256: String,
    pub content_base64: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteMutation {
    pub op: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub byte_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symlink_target: Option<String>,
    #[serde(default)]
    pub check_expected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub check_source_expected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_expected_sha256: Option<String>,
}

#[derive(Clone)]
pub struct GatewayRemoteClient {
    base_url: String,
    /// Every request but the event stream. A read that makes no progress for
    /// `GATEWAY_READ_TIMEOUT` ends with an error, so a stalled gateway cannot hold a save open.
    http: reqwest::Client,
    /// The `/v1/events` stream only: it may stay silent for a long time, so it has no read timeout.
    stream_http: reqwest::Client,
    tokens: Arc<AsyncMutex<GatewayTokenBundle>>,
}

/// The longest wait for the next bytes of a gateway response, except the event stream.
pub const GATEWAY_READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

impl GatewayRemoteClient {
    pub fn new(base_url: impl Into<String>, tokens: GatewayTokenBundle) -> Result<Self, String> {
        let cleaned = base_url.into().trim_end_matches('/').to_string();
        let mut default_headers = reqwest::header::HeaderMap::new();
        default_headers.insert(
            "ngrok-skip-browser-warning",
            reqwest::header::HeaderValue::from_static("true"),
        );
        let builder = || {
            reqwest::Client::builder()
                .user_agent("brainfs-mount/0.1.0")
                .default_headers(default_headers.clone())
                .connect_timeout(std::time::Duration::from_secs(10))
        };
        let http = builder()
            .read_timeout(GATEWAY_READ_TIMEOUT)
            .build()
            .map_err(|e| format!("failed to build HTTP client: {e}"))?;
        let stream_http = builder()
            .build()
            .map_err(|e| format!("failed to build HTTP stream client: {e}"))?;
        Ok(Self {
            base_url: cleaned,
            http,
            stream_http,
            tokens: Arc::new(AsyncMutex::new(tokens)),
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub async fn current_access_token(&self) -> Result<String, String> {
        let mut guard = self.tokens.lock().await;
        let now = Utc::now().timestamp();
        if let Some(exp) = guard.expires_at
            && now + 5 >= exp
            && guard.refresh_token.is_some()
        {
            self.refresh_locked(&mut guard).await?;
        }
        Ok(guard.access_token.clone())
    }

    pub async fn force_refresh(&self) -> Result<String, String> {
        let mut guard = self.tokens.lock().await;
        self.refresh_locked(&mut guard).await?;
        Ok(guard.access_token.clone())
    }

    async fn refresh_locked(&self, guard: &mut GatewayTokenBundle) -> Result<(), String> {
        let Some(ref rt) = guard.refresh_token else {
            return Err("access token expired and no refreshToken is configured".to_string());
        };
        let resp = self
            .http
            .post(format!("{}/v1/token/refresh", self.base_url))
            .json(&json!({ "refreshToken": rt }))
            .send()
            .await
            .map_err(|e| format!("token refresh HTTP error: {e}"))?;

        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(format!("token refresh failed ({status}): {text}"));
        }

        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct RefreshResp {
            access_token: String,
            expires_at: i64,
        }

        let parsed: RefreshResp = resp
            .json()
            .await
            .map_err(|e| format!("parse token refresh response failed: {e}"))?;
        guard.access_token = parsed.access_token;
        guard.expires_at = Some(parsed.expires_at);
        Ok(())
    }

    pub async fn fetch_tree(
        &self,
        since_commit: Option<i64>,
    ) -> Result<RemoteTreeSnapshot, String> {
        let mut url = format!("{}/v1/tree", self.base_url);
        if let Some(sc) = since_commit {
            url.push_str(&format!("?since_commit={sc}"));
        }

        for attempt in 0..2 {
            let tok = if attempt == 0 {
                self.current_access_token().await?
            } else {
                self.force_refresh().await?
            };
            let resp = self
                .http
                .get(&url)
                .bearer_auth(&tok)
                .send()
                .await
                .map_err(|e| format!("GET /v1/tree failed: {e}"))?;

            if resp.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
                continue;
            }
            if !resp.status().is_success() {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                return Err(format!("GET /v1/tree returned {status}: {body}"));
            }
            return resp
                .json::<RemoteTreeSnapshot>()
                .await
                .map_err(|e| format!("decode /v1/tree failed: {e}"));
        }
        Err("GET /v1/tree unauthorized after token refresh".to_string())
    }

    pub async fn fetch_blob_bytes(
        &self,
        sha256: &str,
        range: Option<(u64, u64)>,
    ) -> Result<Vec<u8>, String> {
        let url = format!("{}/v1/blobs/{sha256}", self.base_url);
        for attempt in 0..2 {
            let tok = if attempt == 0 {
                self.current_access_token().await?
            } else {
                self.force_refresh().await?
            };
            let mut req = self.http.get(&url).bearer_auth(&tok);
            if let Some((start, end)) = range {
                req = req.header(reqwest::header::RANGE, format!("bytes={start}-{end}"));
            }
            let resp = req
                .send()
                .await
                .map_err(|e| format!("GET /v1/blobs/{sha256} failed: {e}"))?;
            if resp.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
                continue;
            }
            if !resp.status().is_success() {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                return Err(format!("GET /v1/blobs/{sha256} returned {status}: {body}"));
            }
            let bytes = resp
                .bytes()
                .await
                .map_err(|e| format!("read blob bytes failed: {e}"))?
                .to_vec();
            if range.is_none() && sha256_hex(&bytes) != sha256 {
                return Err(format!("SHA-256 mismatch downloading blob {sha256}"));
            }
            return Ok(bytes);
        }
        Err(format!(
            "GET /v1/blobs/{sha256} unauthorized after token refresh"
        ))
    }

    pub async fn put_blob_bytes(&self, sha256: &str, bytes: &[u8]) -> Result<(), String> {
        let url = format!("{}/v1/blobs/{sha256}", self.base_url);
        for attempt in 0..2 {
            let tok = if attempt == 0 {
                self.current_access_token().await?
            } else {
                self.force_refresh().await?
            };
            let resp = self
                .http
                .put(&url)
                .bearer_auth(&tok)
                .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
                .body(bytes.to_vec())
                .send()
                .await
                .map_err(|e| format!("PUT /v1/blobs/{sha256} failed: {e}"))?;
            if resp.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
                continue;
            }
            if !resp.status().is_success() {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                return Err(format!("PUT /v1/blobs/{sha256} returned {status}: {body}"));
            }
            return Ok(());
        }
        Err(format!(
            "PUT /v1/blobs/{sha256} unauthorized after token refresh"
        ))
    }

    pub async fn commit_mutations(
        &self,
        turn_id: &str,
        message: &str,
        blobs: Vec<RemoteBlobUpload>,
        mutations: Vec<RemoteMutation>,
    ) -> Result<CommitTurnOutcome, String> {
        let url = format!("{}/v1/commits", self.base_url);
        let payload = json!({
            "turnId": turn_id,
            "message": message,
            "blobs": blobs,
            "mutations": mutations,
        });

        let mut refreshed = false;
        let mut last_err = String::new();
        for attempt in 0..3 {
            let tok = if refreshed {
                self.force_refresh().await?
            } else {
                self.current_access_token().await?
            };
            let send_res = self
                .http
                .post(&url)
                .bearer_auth(&tok)
                .json(&payload)
                .send()
                .await;
            let resp = match send_res {
                Ok(r) => r,
                Err(e) => {
                    last_err = format!("POST /v1/commits failed: {e}");
                    if attempt < 2 {
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                        continue;
                    }
                    return Err(last_err);
                }
            };
            if resp.status() == StatusCode::UNAUTHORIZED && !refreshed {
                refreshed = true;
                continue;
            }
            if !resp.status().is_success() {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                return Err(format!("POST /v1/commits returned {status}: {body}"));
            }
            match resp.json::<CommitTurnOutcome>().await {
                Ok(outcome) => return Ok(outcome),
                Err(e) => {
                    last_err = format!("decode POST /v1/commits failed: {e}");
                    if attempt < 2 {
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                        continue;
                    }
                    return Err(last_err);
                }
            }
        }
        Err(if last_err.is_empty() {
            "POST /v1/commits unauthorized after token refresh".to_string()
        } else {
            last_err
        })
    }

    pub async fn invoke_projection(
        &self,
        path: &str,
        arguments: Value,
    ) -> Result<ProjectionInvokeOutcome, String> {
        let url = format!("{}/v1/projections/invoke", self.base_url);
        let payload = json!({
            "path": path,
            "arguments": arguments,
        });
        for attempt in 0..2 {
            let tok = if attempt == 0 {
                self.current_access_token().await?
            } else {
                self.force_refresh().await?
            };
            let resp = self
                .http
                .post(&url)
                .bearer_auth(&tok)
                .json(&payload)
                .send()
                .await
                .map_err(|e| format!("POST /v1/projections/invoke failed: {e}"))?;
            if resp.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
                continue;
            }
            if !resp.status().is_success() {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                return Err(format!(
                    "POST /v1/projections/invoke returned {status}: {body}"
                ));
            }
            return resp
                .json::<ProjectionInvokeOutcome>()
                .await
                .map_err(|e| format!("decode projection invoke failed: {e}"));
        }
        Err("POST /v1/projections/invoke unauthorized after token refresh".to_string())
    }

    pub async fn read_projection(&self, path: &str) -> Result<Vec<u8>, String> {
        let url = format!("{}/v1/projections/read", self.base_url);
        for attempt in 0..2 {
            let tok = if attempt == 0 {
                self.current_access_token().await?
            } else {
                self.force_refresh().await?
            };
            let resp = self
                .http
                .get(&url)
                .query(&[("path", path)])
                .bearer_auth(&tok)
                .send()
                .await
                .map_err(|e| format!("GET /v1/projections/read failed: {e}"))?;
            if resp.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
                continue;
            }
            if !resp.status().is_success() {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                return Err(format!(
                    "GET /v1/projections/read returned {status}: {body}"
                ));
            }
            return resp
                .bytes()
                .await
                .map(|b| b.to_vec())
                .map_err(|e| format!("read projection body failed: {e}"));
        }
        Err("GET /v1/projections/read unauthorized after token refresh".to_string())
    }

    pub async fn write_projection(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        let url = format!("{}/v1/projections/write", self.base_url);
        let payload = json!({
            "path": path,
            "contentBase64": BASE64_STD.encode(bytes),
        });
        for attempt in 0..2 {
            let tok = if attempt == 0 {
                self.current_access_token().await?
            } else {
                self.force_refresh().await?
            };
            let resp = self
                .http
                .put(&url)
                .bearer_auth(&tok)
                .json(&payload)
                .send()
                .await
                .map_err(|e| format!("PUT /v1/projections/write failed: {e}"))?;
            if resp.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
                continue;
            }
            if !resp.status().is_success() {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                return Err(format!(
                    "PUT /v1/projections/write returned {status}: {body}"
                ));
            }
            return Ok(());
        }
        Err("PUT /v1/projections/write unauthorized after token refresh".to_string())
    }

    pub async fn connect_sse_once<F>(
        &self,
        last_event_id: i64,
        mut on_event: F,
        mut shutdown_rx: tokio::sync::watch::Receiver<bool>,
    ) -> Result<i64, String>
    where
        F: FnMut(CommitEvent) + Send,
    {
        let mut cursor = last_event_id;
        let url = format!("{}/v1/events", self.base_url);
        let mut resp_opt = None;

        for attempt in 0..2 {
            let tok = if attempt == 0 {
                self.current_access_token().await?
            } else {
                self.force_refresh().await?
            };
            let resp = self
                .stream_http
                .get(&url)
                .bearer_auth(&tok)
                .header("Last-Event-ID", cursor.to_string())
                .send()
                .await
                .map_err(|e| format!("GET /v1/events failed: {e}"))?;
            if resp.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
                continue;
            }
            if !resp.status().is_success() {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                return Err(format!("GET /v1/events returned {status}: {body}"));
            }
            resp_opt = Some(resp);
            break;
        }

        let Some(resp) = resp_opt else {
            return Err("GET /v1/events unauthorized after refresh".to_string());
        };

        let mut stream = resp.bytes_stream();
        let mut buffer = String::new();

        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        return Ok(cursor);
                    }
                }
                next = stream.next() => {
                    match next {
                        Some(Ok(chunk)) => {
                            buffer.push_str(&String::from_utf8_lossy(&chunk));
                            while let Some(idx) = buffer.find("\n\n") {
                                let raw_frame = buffer[..idx].to_string();
                                buffer.drain(..idx + 2);
                                if raw_frame.lines().any(|l| l.trim() == "event: resync") {
                                    return Err("SSE resync required after history prune".to_string());
                                }
                                if let Some(data_line) = raw_frame.lines().find(|l| l.starts_with("data: "))
                                    && let Ok(ev) = serde_json::from_str::<CommitEvent>(&data_line[6..])
                                {
                                    if ev.commit_id > cursor {
                                        cursor = ev.commit_id;
                                    }
                                    on_event(ev);
                                }
                            }
                        }
                        Some(Err(err)) => {
                            return Err(format!("SSE stream read error at cursor {cursor}: {err}"));
                        }
                        None => {
                            return Err(format!("SSE stream closed at cursor {cursor}"));
                        }
                    }
                }
            }
        }
    }
}

#[async_trait]
impl BlobFetcher for GatewayRemoteClient {
    async fn fetch_blob(&self, sha256: &str) -> Result<Vec<u8>, MountErrno> {
        self.fetch_blob_bytes(sha256, None)
            .await
            .map_err(|_| MountErrno::Eio)
    }
}

#[derive(Debug)]
struct CachedBlobMeta {
    bytes: Arc<Vec<u8>>,
    last_access_tick: u64,
    pin_count: usize,
}

struct InflightHydration {
    result: Mutex<Option<Result<Arc<Vec<u8>>, MountErrno>>>,
    notify: Notify,
}

type SharedHydrationCell = Arc<InflightHydration>;

struct LeaderInflightDropGuard<'a> {
    inflight: &'a Mutex<BTreeMap<String, SharedHydrationCell>>,
    sha256: String,
    cell: SharedHydrationCell,
    completed: bool,
}

impl Drop for LeaderInflightDropGuard<'_> {
    fn drop(&mut self) {
        {
            let mut guard = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(&self.sha256);
        }
        if !self.completed {
            self.cell.notify.notify_waiters();
        }
    }
}

pub struct SingleflightBlobCache {
    budget: Arc<MountBudgetTracker>,
    fetcher: Arc<dyn BlobFetcher>,
    cache_dir: Option<PathBuf>,
    entries: Mutex<BTreeMap<String, CachedBlobMeta>>,
    inflight: Mutex<BTreeMap<String, SharedHydrationCell>>,
    cached_bytes: AtomicU64,
    tick: AtomicU64,
}

impl SingleflightBlobCache {
    pub fn new(
        budget: Arc<MountBudgetTracker>,
        fetcher: Arc<dyn BlobFetcher>,
        cache_dir: Option<PathBuf>,
    ) -> Self {
        Self {
            budget,
            fetcher,
            cache_dir,
            entries: Mutex::new(BTreeMap::new()),
            inflight: Mutex::new(BTreeMap::new()),
            cached_bytes: AtomicU64::new(0),
            tick: AtomicU64::new(1),
        }
    }

    pub fn cached_bytes(&self) -> u64 {
        self.cached_bytes.load(Ordering::SeqCst)
    }

    pub fn put_clean_blob(&self, sha256: &str, raw: Vec<u8>) -> Result<Arc<Vec<u8>>, MountErrno> {
        let arc_bytes = Arc::new(raw);
        self.insert_into_lru(sha256, Arc::clone(&arc_bytes))?;
        if let Some(dir) = &self.cache_dir {
            let _ = std::fs::create_dir_all(dir);
            let _ = std::fs::write(dir.join(sha256), arc_bytes.as_slice());
        }
        Ok(arc_bytes)
    }

    pub fn get_if_cached(&self, sha256: &str) -> Option<Arc<Vec<u8>>> {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(meta) = guard.get_mut(sha256) {
            meta.last_access_tick = self.tick.fetch_add(1, Ordering::SeqCst);
            return Some(Arc::clone(&meta.bytes));
        }
        drop(guard);

        if let Some(dir) = &self.cache_dir {
            let disk_path = dir.join(sha256);
            if let Ok(bytes) = std::fs::read(&disk_path)
                && sha256_hex(&bytes) == sha256
                && let Ok(arc) = self.put_clean_blob(sha256, bytes)
            {
                return Some(arc);
            }
        }
        None
    }

    pub fn pin_blob(&self, sha256: &str) {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(meta) = guard.get_mut(sha256) {
            meta.pin_count += 1;
        }
    }

    pub fn unpin_blob(&self, sha256: &str) {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(meta) = guard.get_mut(sha256) {
            meta.pin_count = meta.pin_count.saturating_sub(1);
        }
    }

    /// Coalesces concurrent hydrations of `sha256` into a single `fetcher.fetch_blob` call.
    /// Cancellation-safe: if the leader task is cancelled, followers wake up and retry cleanly;
    /// transient errors are NOT permanently cached across subsequent attempts.
    pub async fn get_or_hydrate(&self, sha256: &str) -> Result<Arc<Vec<u8>>, MountErrno> {
        loop {
            if let Some(hit) = self.get_if_cached(sha256) {
                return Ok(hit);
            }

            let (cell, is_leader, notified) = {
                let mut guard = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(existing) = guard.get(sha256) {
                    let c = Arc::clone(existing);
                    drop(guard);
                    (Arc::clone(&c), false, Some(c))
                } else {
                    let created = Arc::new(InflightHydration {
                        result: Mutex::new(None),
                        notify: Notify::new(),
                    });
                    guard.insert(sha256.to_string(), Arc::clone(&created));
                    (created, true, None)
                }
            };

            if is_leader {
                let mut leader_guard = LeaderInflightDropGuard {
                    inflight: &self.inflight,
                    sha256: sha256.to_string(),
                    cell: Arc::clone(&cell),
                    completed: false,
                };

                let res = async {
                    let _permit = self.budget.acquire_inflight_fetch()?;
                    let downloaded = self.fetcher.fetch_blob(sha256).await?;
                    self.put_clean_blob(sha256, downloaded)
                }
                .await;

                {
                    let mut rguard = cell.result.lock().unwrap_or_else(|e| e.into_inner());
                    *rguard = Some(res.clone());
                }
                leader_guard.completed = true;
                drop(leader_guard);
                cell.notify.notify_waiters();
                return res;
            }

            if let Some(wait_cell) = notified {
                let fut = wait_cell.notify.notified();
                {
                    let rguard = wait_cell.result.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(done) = rguard.as_ref() {
                        return done.clone();
                    }
                }
                fut.await;
                let rguard = wait_cell.result.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(done) = rguard.as_ref() {
                    return done.clone();
                }
                // Leader dropped/cancelled without publishing a result -> loop and elect new leader!
            }
        }
    }

    pub fn in_ram_limit(&self) -> u64 {
        let cfg = self.budget.config();
        cfg.max_cache_bytes.min(cfg.max_ram_bytes)
    }

    fn insert_into_lru(&self, sha256: &str, bytes: Arc<Vec<u8>>) -> Result<(), MountErrno> {
        let len = bytes.len() as u64;
        let max_cache = self.in_ram_limit();
        if len > max_cache {
            return Err(MountErrno::Enospc);
        }

        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.get_mut(sha256) {
            existing.last_access_tick = self.tick.fetch_add(1, Ordering::SeqCst);
            return Ok(());
        }

        while self.cached_bytes.load(Ordering::SeqCst) + len > max_cache {
            // Evict the oldest unpinned clean entry
            let candidate = guard
                .iter()
                .filter(|(_, m)| m.pin_count == 0)
                .min_by_key(|(_, m)| m.last_access_tick)
                .map(|(k, m)| (k.clone(), m.bytes.len() as u64));

            let Some((victim_key, victim_len)) = candidate else {
                return Err(MountErrno::Enospc);
            };
            guard.remove(&victim_key);
            self.cached_bytes.fetch_sub(victim_len, Ordering::SeqCst);
            if let Some(dir) = &self.cache_dir {
                let _ = std::fs::remove_file(dir.join(&victim_key));
            }
        }

        let access_tick = self.tick.fetch_add(1, Ordering::SeqCst);
        guard.insert(
            sha256.to_string(),
            CachedBlobMeta {
                bytes,
                last_access_tick: access_tick,
                pin_count: 0,
            },
        );
        self.cached_bytes.fetch_add(len, Ordering::SeqCst);
        Ok(())
    }
}

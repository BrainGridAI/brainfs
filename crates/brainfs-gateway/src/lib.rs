pub mod sse;
pub mod token;

use std::collections::BTreeMap;
use std::sync::{Arc, RwLock};

use axum::Router;
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use brainfs_core::BrainFsError;
use brainfs_core::projection::{ProjectionEntry, ProjectionRegistry};
use brainfs_core::store::{
    BrainFsStore, CommitTurnInput, FileEntry, GatewayBlobLookup, ObjectStoreBackend, RawMutation,
};
use brainfs_core::vfs::{MODE_FILE_DEFAULT, MODE_SYMLINK, PathViolationContext, to_abs_path};
use bytes::Bytes;
use chrono::Utc;
use http_body_util::BodyExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tower::ServiceExt;

use crate::sse::{CommitBroadcaster, SseByteStream, SseStreamParams, build_sse_commit_stream};
pub use crate::token::{
    AccessTokenClaims, GatewayAuthError, MintTokenOptions, MintedSessionTokens, RefreshTokenClaims,
    RefreshedTokenResponse, extract_bearer_token, mint_session_tokens, refresh_access_token,
    verify_access_token_active, verify_access_token_stateless,
};

type SessionPutBlobMap = BTreeMap<(String, String, String), std::time::Instant>;

#[derive(Clone)]
struct GatewayCore {
    store: Arc<dyn BrainFsStore>,
    object_store: Option<Arc<dyn ObjectStoreBackend>>,
    signing_secret: Arc<Vec<u8>>,
    default_max_bytes: u64,
    broadcaster: CommitBroadcaster,
    projections_by_workspace: Arc<RwLock<BTreeMap<String, ProjectionRegistry>>>,
    global_projections: Arc<RwLock<ProjectionRegistry>>,
    session_put_blobs: Arc<RwLock<SessionPutBlobMap>>,
    test_clock_epoch_secs: Arc<RwLock<Option<i64>>>,
}

#[derive(Clone)]
pub struct GatewayService {
    core: GatewayCore,
    router: Router,
}

impl GatewayCore {
    fn record_session_put_blob(&self, workspace_id: &str, session_id: &str, sha256: &str) {
        let now = std::time::Instant::now();
        let mut guard = self
            .session_put_blobs
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if guard.len() > 4096 {
            let cutoff = std::time::Duration::from_secs(3600);
            guard.retain(|_, ts| now.duration_since(*ts) < cutoff);
        }
        guard.insert(
            (
                workspace_id.to_string(),
                session_id.to_string(),
                sha256.to_string(),
            ),
            now,
        );
    }

    fn was_put_by_session(&self, workspace_id: &str, session_id: &str, sha256: &str) -> bool {
        let guard = self
            .session_put_blobs
            .read()
            .unwrap_or_else(|e| e.into_inner());
        guard.contains_key(&(
            workspace_id.to_string(),
            session_id.to_string(),
            sha256.to_string(),
        ))
    }

    pub fn now_epoch_secs(&self) -> i64 {
        let guard = self
            .test_clock_epoch_secs
            .read()
            .unwrap_or_else(|e| e.into_inner());
        guard.unwrap_or_else(|| Utc::now().timestamp())
    }

    fn projections_for(&self, workspace_id: &str) -> ProjectionRegistry {
        let ws_guard = self
            .projections_by_workspace
            .read()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(reg) = ws_guard.get(workspace_id) {
            return reg.clone();
        }
        self.global_projections
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    async fn get_or_ensure_workspace(
        &self,
        workspace_id: &str,
    ) -> Result<brainfs_core::store::WorkspaceStat, BrainFsError> {
        if let Some(ws) = self.store.get_workspace(workspace_id).await? {
            return Ok(ws);
        }
        self.store
            .ensure_workspace(workspace_id, self.default_max_bytes)
            .await
    }

    async fn open_sse_stream_core(
        &self,
        headers: &HeaderMap,
        query_workspace_id: Option<&str>,
        last_event_id: Option<i64>,
    ) -> Result<SseByteStream, GatewayAuthError> {
        let bearer = extract_bearer_token(headers)?;
        let claims = verify_access_token_active(
            self.store.as_ref(),
            &self.signing_secret,
            &bearer,
            self.now_epoch_secs(),
            query_workspace_id,
        )
        .await?;
        let policy = claims.build_policy().map_err(|e| {
            GatewayAuthError::forbidden("invalid_policy", format!("invalid token policy: {e}"))
        })?;

        let header_last_id = headers
            .get("last-event-id")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<i64>().ok());
        let since = last_event_id.or(header_last_id).unwrap_or(0);

        let core_for_clock = self.clone();
        let now_fn = Arc::new(move || core_for_clock.now_epoch_secs());

        Ok(build_sse_commit_stream(
            &self.broadcaster,
            SseStreamParams {
                store: Arc::clone(&self.store),
                workspace_id: claims.workspace_id,
                session_id: claims.session_id,
                token_exp: claims.exp,
                now_fn,
                policy,
                since_commit_id: since,
            },
        ))
    }
}

impl GatewayService {
    pub fn new(
        store: Arc<dyn BrainFsStore>,
        object_store: Option<Arc<dyn ObjectStoreBackend>>,
        signing_secret: impl Into<Vec<u8>>,
        default_max_bytes: u64,
    ) -> Result<Self, BrainFsError> {
        let secret = signing_secret.into();
        if secret.len() < 16 {
            return Err(BrainFsError::InvalidArgument(
                "gateway signing secret must be at least 16 bytes".to_string(),
            ));
        }
        let core = GatewayCore {
            store,
            object_store,
            signing_secret: Arc::new(secret),
            default_max_bytes,
            broadcaster: CommitBroadcaster::new(),
            projections_by_workspace: Arc::new(RwLock::new(BTreeMap::new())),
            global_projections: Arc::new(RwLock::new(ProjectionRegistry::new())),
            session_put_blobs: Arc::new(RwLock::new(BTreeMap::new())),
            test_clock_epoch_secs: Arc::new(RwLock::new(None)),
        };
        let router = build_gateway_router(core.clone());
        Ok(Self { core, router })
    }

    pub fn store(&self) -> &Arc<dyn BrainFsStore> {
        &self.core.store
    }

    pub fn broadcaster(&self) -> &CommitBroadcaster {
        &self.core.broadcaster
    }

    pub fn set_test_clock_epoch_secs(&self, epoch_secs: Option<i64>) {
        let mut guard = self
            .core
            .test_clock_epoch_secs
            .write()
            .unwrap_or_else(|e| e.into_inner());
        *guard = epoch_secs;
    }

    pub fn now_epoch_secs(&self) -> i64 {
        self.core.now_epoch_secs()
    }

    pub fn set_workspace_projections(
        &self,
        workspace_id: impl Into<String>,
        registry: ProjectionRegistry,
    ) {
        let mut guard = self
            .core
            .projections_by_workspace
            .write()
            .unwrap_or_else(|e| e.into_inner());
        guard.insert(workspace_id.into(), registry);
    }

    pub fn set_global_projections(&self, registry: ProjectionRegistry) {
        let mut guard = self
            .core
            .global_projections
            .write()
            .unwrap_or_else(|e| e.into_inner());
        *guard = registry;
    }

    pub async fn mint_token(
        &self,
        mut opts: MintTokenOptions,
    ) -> Result<MintedSessionTokens, BrainFsError> {
        if opts.now_epoch_secs.is_none() {
            opts.now_epoch_secs = Some(self.now_epoch_secs());
        }
        mint_session_tokens(self.core.store.as_ref(), &self.core.signing_secret, opts).await
    }

    pub async fn revoke_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<bool, BrainFsError> {
        self.core
            .store
            .revoke_gateway_session(workspace_id, session_id)
            .await
    }

    pub fn router(&self) -> Router {
        self.router.clone()
    }

    /// Dispatches any non-streaming HTTP request in memory via `tower::ServiceExt::oneshot`.
    pub async fn dispatch_buffered(
        &self,
        method: &str,
        uri: &str,
        headers: Vec<(String, String)>,
        body: Bytes,
    ) -> Result<BufferedGatewayResponse, BrainFsError> {
        let mut builder = http::Request::builder().method(method).uri(uri);
        for (k, v) in headers {
            builder = builder.header(k, v);
        }
        let req = builder
            .body(Body::from(body))
            .map_err(|e| BrainFsError::InvalidArgument(format!("invalid HTTP request: {e}")))?;

        let resp = self
            .router
            .clone()
            .oneshot(req)
            .await
            .map_err(|e| BrainFsError::Storage(format!("gateway dispatch failed: {e}")))?;

        let status = resp.status().as_u16();
        let mut resp_headers = Vec::with_capacity(resp.headers().len());
        for (k, v) in resp.headers() {
            if let Ok(val) = v.to_str() {
                resp_headers.push((k.as_str().to_string(), val.to_string()));
            }
        }
        let collected = resp
            .into_body()
            .collect()
            .await
            .map_err(|e| BrainFsError::Storage(format!("collect gateway body failed: {e}")))?
            .to_bytes();

        Ok(BufferedGatewayResponse {
            status,
            headers: resp_headers,
            body: collected,
        })
    }

    /// Authenticates and opens an SSE commit stream for Web Fetch handlers (`createGatewayHandler`).
    pub async fn open_sse_stream(
        &self,
        headers: &HeaderMap,
        query_workspace_id: Option<&str>,
        last_event_id: Option<i64>,
    ) -> Result<SseByteStream, GatewayAuthError> {
        self.core
            .open_sse_stream_core(headers, query_workspace_id, last_event_id)
            .await
    }

    /// Binds an HTTP/1.1 Axum server on `bind_addr` (for `brainfs serve` and integration servers).
    pub async fn bind_tcp(
        &self,
        bind_addr: &str,
    ) -> Result<(std::net::SocketAddr, tokio::sync::oneshot::Sender<()>), BrainFsError> {
        let listener = tokio::net::TcpListener::bind(bind_addr)
            .await
            .map_err(|e| BrainFsError::Storage(format!("bind '{bind_addr}' failed: {e}")))?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| BrainFsError::Storage(format!("local_addr failed: {e}")))?;
        let router = self.router.clone();
        let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router)
                .with_graceful_shutdown(async move {
                    let _ = shutdown_rx.await;
                })
                .await;
        });
        Ok((local_addr, shutdown_tx))
    }
}

fn build_gateway_router(core: GatewayCore) -> Router {
    Router::new()
        .route("/healthz", get(handle_healthz))
        .route("/health", get(handle_healthz))
        .route("/api/health", get(handle_healthz))
        .route("/v1/token/refresh", post(handle_token_refresh))
        .route("/v1/tree", get(handle_get_tree))
        .route(
            "/v1/blobs/{sha256}",
            get(handle_get_blob).put(handle_put_blob),
        )
        .route("/v1/commits", post(handle_post_commits))
        .route("/v1/projections/invoke", post(handle_invoke_projection))
        .route("/v1/projections/read", get(handle_read_projection))
        .route("/v1/projections/write", put(handle_write_projection))
        .route("/v1/events", get(handle_get_events))
        .layer(axum::extract::DefaultBodyLimit::max(256 * 1024 * 1024))
        .with_state(core)
}

#[derive(Debug, Clone)]
pub struct BufferedGatewayResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Bytes,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RefreshRequestBody {
    refresh_token: String,
}

#[derive(Debug, Default, Deserialize)]
struct TreeQuery {
    workspace_id: Option<String>,
    since_commit: Option<i64>,
    prefix: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct BlobQuery {
    workspace_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct EventsQuery {
    workspace_id: Option<String>,
    #[serde(
        rename = "Last-Event-ID",
        alias = "last_event_id",
        alias = "lastEventId",
        alias = "since_commit",
        alias = "sinceCommit"
    )]
    last_event_id: Option<i64>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeSnapshotResponse {
    pub workspace_id: String,
    pub head_commit_id: i64,
    #[serde(default)]
    pub full_snapshot: bool,
    pub entries: Vec<FileEntry>,
    pub projections: Vec<ProjectionEntry>,
    #[serde(default)]
    pub deleted_paths: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayBlobUpload {
    #[serde(default)]
    pub sha256: Option<String>,
    pub content_base64: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayMutationRequest {
    pub op: String,
    pub path: String,
    #[serde(default)]
    pub from_path: Option<String>,
    #[serde(default)]
    pub copy_source: bool,
    #[serde(default)]
    pub check_expected: bool,
    #[serde(default)]
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub check_source_expected: bool,
    #[serde(default)]
    pub source_expected_sha256: Option<String>,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub byte_size: Option<u64>,
    #[serde(default)]
    pub mode: Option<i32>,
    #[serde(default)]
    pub symlink_target: Option<String>,
    #[serde(default)]
    pub content_base64: Option<String>,
    #[serde(default)]
    pub content_utf8: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayCommitRequest {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub checkpoint_seq: i32,
    #[serde(default)]
    pub is_checkpoint: bool,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub blobs: Vec<GatewayBlobUpload>,
    pub mutations: Vec<GatewayMutationRequest>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InvokeProjectionBody {
    path: String,
    #[serde(default)]
    arguments: Value,
}

#[derive(Debug, Deserialize)]
struct ReadProjectionQuery {
    path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WriteProjectionBody {
    path: String,
    content_base64: String,
}

async fn handle_healthz() -> Response {
    json_response(
        StatusCode::OK,
        &json!({ "ok": true, "service": "brainfs-gateway" }),
    )
}

fn matches_prefix_rel(path: &str, prefix_rel: Option<&str>) -> bool {
    match prefix_rel {
        Some(pfx) if !pfx.is_empty() => {
            let exact = pfx.trim_end_matches('/');
            path == exact
                || path
                    .strip_prefix(exact)
                    .is_some_and(|rest| rest.starts_with('/'))
        }
        _ => true,
    }
}

fn preparse_bounded_range(raw: &str) -> Option<(u64, u64)> {
    let spec = raw.trim().strip_prefix("bytes=")?;
    let (start_s, end_s) = spec.split_once('-')?;
    let start_trim = start_s.trim();
    let end_trim = end_s.trim();
    if start_trim.is_empty() || end_trim.is_empty() {
        return None;
    }
    let start: u64 = start_trim.parse().ok()?;
    let end: u64 = end_trim.parse().ok()?;
    if end < start || end.saturating_sub(start) > 16 * 1024 * 1024 {
        return None;
    }
    Some((start, end))
}

async fn handle_token_refresh(
    State(svc): State<GatewayCore>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let refresh_token = if !body.is_empty() {
        match serde_json::from_slice::<RefreshRequestBody>(&body) {
            Ok(parsed) => parsed.refresh_token,
            Err(e) => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_argument",
                    &format!("invalid refresh request JSON: {e}"),
                );
            }
        }
    } else {
        match extract_bearer_token(&headers) {
            Ok(tok) => tok,
            Err(err) => return auth_error_response(err),
        }
    };

    match refresh_access_token(
        svc.store.as_ref(),
        &svc.signing_secret,
        &refresh_token,
        svc.now_epoch_secs(),
    )
    .await
    {
        Ok(res) => json_response(StatusCode::OK, &res),
        Err(err) => auth_error_response(err),
    }
}

async fn handle_get_tree(
    State(svc): State<GatewayCore>,
    headers: HeaderMap,
    Query(query): Query<TreeQuery>,
) -> Response {
    let bearer = match extract_bearer_token(&headers) {
        Ok(t) => t,
        Err(err) => return auth_error_response(err),
    };
    let claims = match verify_access_token_active(
        svc.store.as_ref(),
        &svc.signing_secret,
        &bearer,
        svc.now_epoch_secs(),
        query.workspace_id.as_deref(),
    )
    .await
    {
        Ok(c) => c,
        Err(err) => return auth_error_response(err),
    };

    let policy = match claims.build_policy() {
        Ok(p) => p,
        Err(err) => return brainfs_error_response(err),
    };

    let prefix_rel = match &query.prefix {
        Some(raw) if !raw.is_empty() => match policy.check_read_dir(raw) {
            Ok(rel) => Some(rel),
            Err(err) => return brainfs_error_response(err),
        },
        _ => None,
    };

    let ws_stat = match svc.get_or_ensure_workspace(&claims.workspace_id).await {
        Ok(s) => s,
        Err(err) => return brainfs_error_response(err),
    };

    let mut full_snapshot = query
        .since_commit
        .is_none_or(|since| since <= 0 || since <= ws_stat.pruned_through_commit_id);

    let mut entries = Vec::new();
    let mut deleted_paths = Vec::new();

    if let Some(since) = query.since_commit
        && !full_snapshot
        && since < ws_stat.head_commit_id
    {
        let mut candidate_paths = std::collections::BTreeSet::new();
        let mut removed_candidates = std::collections::BTreeSet::new();
        let mut cursor = since;
        loop {
            let events = match svc
                .store
                .commits_since(&claims.workspace_id, cursor, 1024)
                .await
            {
                Ok(ev) => ev,
                Err(err) => return brainfs_error_response(err),
            };
            if events.is_empty() {
                break;
            }
            let batch_len = events.len();
            for ev in events {
                if ev.commit_id > cursor {
                    cursor = ev.commit_id;
                }
                for ch in ev.changes {
                    if ch.op == "delete" {
                        removed_candidates.insert(ch.path.clone());
                    } else if ch.op == "rename"
                        && let Some(prev) = ch.previous_path
                    {
                        candidate_paths.insert(prev.clone());
                        removed_candidates.insert(prev);
                    }
                    candidate_paths.insert(ch.path);
                }
            }
            if batch_len < 1024 {
                break;
            }
        }

        // Re-check pruned watermark AFTER reading commits_since so a concurrent GC prune
        // during incremental replay upgrades cleanly to a full snapshot instead of losing deletes.
        // The reported head stays the one read before the walk: a later head can name a commit
        // the walk did not see, and a client that moves to it never fetches that commit.
        if let Ok(Some(ws_after)) = svc.store.get_workspace(&claims.workspace_id).await
            && since <= ws_after.pruned_through_commit_id
        {
            full_snapshot = true;
        }

        if !full_snapshot && !candidate_paths.is_empty() {
            let cand_vec: Vec<String> = candidate_paths.into_iter().collect();
            let live_batch = match svc
                .store
                .get_files_batch(&claims.workspace_id, &cand_vec)
                .await
            {
                Ok(list) => list,
                Err(err) => return brainfs_error_response(err),
            };
            let live_map: BTreeMap<String, FileEntry> = live_batch.into_iter().collect();

            for p in removed_candidates {
                if !live_map.contains_key(&p)
                    && matches_prefix_rel(&p, prefix_rel.as_deref())
                    && (!policy.is_read_restricted() || policy.check_read(&to_abs_path(&p)).is_ok())
                {
                    deleted_paths.push(p);
                }
            }

            for (_, e) in live_map {
                if e.commit_id > since
                    && matches_prefix_rel(&e.path, prefix_rel.as_deref())
                    && (!policy.is_read_restricted()
                        || policy.check_read(&to_abs_path(&e.path)).is_ok())
                {
                    entries.push(e);
                }
            }
        }
    }

    if full_snapshot {
        entries = match svc
            .store
            .list_files(&claims.workspace_id, prefix_rel.as_deref())
            .await
        {
            Ok(list) => list,
            Err(err) => return brainfs_error_response(err),
        };
        if policy.is_read_restricted() {
            entries.retain(|e| policy.check_read(&to_abs_path(&e.path)).is_ok());
        }
    }

    let proj_registry = svc.projections_for(&claims.workspace_id);
    let mut projections = if proj_registry.is_empty() {
        Vec::new()
    } else {
        proj_registry.list_all().await.unwrap_or_default()
    };
    if policy.is_read_restricted() {
        projections.retain(|p| policy.check_read(&p.path).is_ok());
    }

    let payload = TreeSnapshotResponse {
        workspace_id: claims.workspace_id,
        head_commit_id: ws_stat.head_commit_id,
        full_snapshot,
        entries,
        projections,
        deleted_paths,
    };
    json_response(StatusCode::OK, &payload)
}

async fn handle_put_blob(
    State(svc): State<GatewayCore>,
    headers: HeaderMap,
    Path(sha256): Path<String>,
    Query(query): Query<BlobQuery>,
    body: Bytes,
) -> Response {
    let bearer = match extract_bearer_token(&headers) {
        Ok(t) => t,
        Err(err) => return auth_error_response(err),
    };
    let claims = match verify_access_token_active(
        svc.store.as_ref(),
        &svc.signing_secret,
        &bearer,
        svc.now_epoch_secs(),
        query.workspace_id.as_deref(),
    )
    .await
    {
        Ok(c) => c,
        Err(err) => return auth_error_response(err),
    };
    let has_writable_rule = claims
        .write_rules
        .as_ref()
        .is_none_or(|r| !r.allow.is_empty() && !r.deny.iter().any(|d| d == "/**" || d == "**"));
    if !has_writable_rule {
        return error_response(
            StatusCode::FORBIDDEN,
            "write_denied",
            "token has no write permissions to stage blobs",
        );
    }
    if u64::try_from(body.len()).unwrap_or(u64::MAX) > svc.default_max_bytes {
        return error_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "quota_exceeded",
            "blob exceeds workspace max_bytes quota",
        );
    }
    let actual_sha = hex::encode(<sha2::Sha256 as sha2::Digest>::digest(&body));
    if !actual_sha.eq_ignore_ascii_case(sha256.trim()) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_argument",
            &format!(
                "blob sha256 mismatch: expected '{}', computed '{actual_sha}'",
                sha256
            ),
        );
    }
    let is_read_restricted = brainfs_core::vfs::AccessPolicy::new(claims.read_roots.clone(), None)
        .map(|p| p.is_read_restricted())
        .unwrap_or(true);
    match svc
        .store
        .stage_blob(&claims.workspace_id, &body, svc.object_store.as_deref())
        .await
    {
        Ok(mut info) => {
            svc.record_session_put_blob(&claims.workspace_id, &claims.session_id, &info.sha256);
            if is_read_restricted {
                info.ref_count = 0;
            }
            json_response(StatusCode::OK, &info)
        }
        Err(err) => brainfs_error_response(err),
    }
}

async fn handle_get_blob(
    State(svc): State<GatewayCore>,
    headers: HeaderMap,
    Path(sha256): Path<String>,
    Query(query): Query<BlobQuery>,
) -> Response {
    let bearer = match extract_bearer_token(&headers) {
        Ok(t) => t,
        Err(err) => return auth_error_response(err),
    };
    let now_epoch = svc.now_epoch_secs();
    let claims = match verify_access_token_stateless(
        &svc.signing_secret,
        &bearer,
        now_epoch,
        query.workspace_id.as_deref(),
    ) {
        Ok(c) => c,
        Err(err) => return auth_error_response(err),
    };

    let valid_sha = sha256.len() == 64 && sha256.chars().all(|c| c.is_ascii_hexdigit());
    let policy = match claims.build_policy() {
        Ok(p) => p,
        Err(err) => return brainfs_error_response(err),
    };

    let range_header = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    // 1-RTT combined session-verification + blob-read fast path when token has unrestricted
    // read roots, valid 64-hex digest, and either full GET or bounded `bytes=start-end` Range.
    if valid_sha && !policy.is_read_restricted() {
        let fast_range = match range_header.as_deref() {
            None => Some(None),
            Some(raw) => preparse_bounded_range(raw).map(Some),
        };
        if let Some(opt_range) = fast_range {
            match svc
                .store
                .read_gateway_blob(
                    &claims.workspace_id,
                    &claims.session_id,
                    now_epoch,
                    &sha256,
                    opt_range,
                    svc.object_store.as_deref(),
                )
                .await
            {
                Ok(GatewayBlobLookup::SessionMissing) => {
                    return auth_error_response(GatewayAuthError::unauthorized(
                        "invalid_token",
                        "gateway session does not exist",
                    ));
                }
                Ok(GatewayBlobLookup::SessionRevoked) => {
                    return auth_error_response(GatewayAuthError::unauthorized(
                        "session_revoked",
                        "gateway session has been revoked",
                    ));
                }
                Ok(GatewayBlobLookup::SessionExpired) => {
                    return auth_error_response(GatewayAuthError::unauthorized(
                        "session_max_exceeded",
                        "gateway session exceeded max_session_secs",
                    ));
                }
                Ok(GatewayBlobLookup::BlobNotFound) => {
                    return error_response(
                        StatusCode::NOT_FOUND,
                        "not_found",
                        &format!("blob '{sha256}' not found"),
                    );
                }
                Ok(GatewayBlobLookup::Found { total_size, bytes }) => {
                    if let Some(ref raw_range) = range_header {
                        let (start, end) = match parse_http_byte_range(raw_range, total_size) {
                            Ok(r) => r,
                            Err(msg) => {
                                return error_response(
                                    StatusCode::RANGE_NOT_SATISFIABLE,
                                    "invalid_range",
                                    &msg,
                                );
                            }
                        };
                        return Response::builder()
                            .status(StatusCode::PARTIAL_CONTENT)
                            .header(header::CONTENT_TYPE, "application/octet-stream")
                            .header(header::ACCEPT_RANGES, "bytes")
                            .header(header::ETAG, format!("\"{sha256}\""))
                            .header(
                                header::CONTENT_RANGE,
                                format!("bytes {start}-{end}/{total_size}"),
                            )
                            .body(Body::from(bytes))
                            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
                    }
                    return Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, "application/octet-stream")
                        .header(header::ACCEPT_RANGES, "bytes")
                        .header(header::ETAG, format!("\"{sha256}\""))
                        .body(Body::from(bytes))
                        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
                }
                Err(err) => return brainfs_error_response(err),
            }
        }
    }

    if let Err(err) = verify_access_token_active(
        svc.store.as_ref(),
        &svc.signing_secret,
        &bearer,
        now_epoch,
        query.workspace_id.as_deref(),
    )
    .await
    {
        return auth_error_response(err);
    }

    if !valid_sha {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_argument",
            "blob sha256 must be a 64-character hex digest",
        );
    }

    // When read_roots is restricted, query only paths referencing this sha256 via indexed
    // lookup (`idx_fs_files_sha256_ws`) rather than scanning the entire workspace file table.
    if policy.is_read_restricted() {
        let paths = match svc
            .store
            .list_paths_for_blob(&claims.workspace_id, &sha256)
            .await
        {
            Ok(p) => p,
            Err(err) => return brainfs_error_response(err),
        };
        // No path of this workspace names the digest. When the workspace cannot read the blob
        // at all (absent, or held or pinned only by another workspace), answer 404 as for an
        // absent digest, so nothing is revealed (BFS-15 R9). A blob the workspace holds only
        // staged or in history keeps the 403 below.
        if paths.is_empty() {
            match svc.store.inspect_blob(&claims.workspace_id, &sha256).await {
                Ok(Some(_)) => {}
                Ok(None) => {
                    return error_response(
                        StatusCode::NOT_FOUND,
                        "not_found",
                        &format!("blob '{sha256}' not found"),
                    );
                }
                Err(err) => return brainfs_error_response(err),
            }
        }
        let allowed = paths
            .iter()
            .any(|p| policy.check_read(&to_abs_path(p)).is_ok());
        if !allowed {
            return error_response(
                StatusCode::FORBIDDEN,
                "outside_read_roots",
                "blob is not accessible under token read_roots",
            );
        }
    }

    // Fallback for open-ended (`bytes=N-`) or malformed Range headers: authorize first via
    // `inspect_blob` so cross-tenant digests always return 404 before Range validation.
    let blob_info = match svc.store.inspect_blob(&claims.workspace_id, &sha256).await {
        Ok(Some(info)) => info,
        Ok(None) => {
            return error_response(
                StatusCode::NOT_FOUND,
                "not_found",
                &format!("blob '{sha256}' not found"),
            );
        }
        Err(err) => return brainfs_error_response(err),
    };

    let parsed_range = if let Some(raw_range) = &range_header {
        match parse_http_byte_range(raw_range, blob_info.byte_size) {
            Ok(r) => Some(r),
            Err(msg) => {
                return error_response(StatusCode::RANGE_NOT_SATISFIABLE, "invalid_range", &msg);
            }
        }
    } else {
        None
    };

    let bytes = match svc
        .store
        .read_blob_authorized(
            &claims.workspace_id,
            &sha256,
            parsed_range,
            svc.object_store.as_deref(),
        )
        .await
    {
        Ok(b) => b,
        Err(err) => return brainfs_error_response(err),
    };

    let mut resp_builder = Response::builder()
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::ETAG, format!("\"{sha256}\""));

    if let Some((start, end)) = parsed_range {
        resp_builder = resp_builder.status(StatusCode::PARTIAL_CONTENT).header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{}", blob_info.byte_size),
        );
    } else {
        resp_builder = resp_builder.status(StatusCode::OK);
    }

    resp_builder
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn handle_post_commits(
    State(svc): State<GatewayCore>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let bearer = match extract_bearer_token(&headers) {
        Ok(t) => t,
        Err(err) => return auth_error_response(err),
    };
    let req: GatewayCommitRequest = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(e) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_argument",
                &format!("invalid commit JSON payload: {e}"),
            );
        }
    };

    let claims = match verify_access_token_active(
        svc.store.as_ref(),
        &svc.signing_secret,
        &bearer,
        svc.now_epoch_secs(),
        req.workspace_id.as_deref(),
    )
    .await
    {
        Ok(c) => c,
        Err(err) => return auth_error_response(err),
    };

    let policy = match claims.build_policy() {
        Ok(p) => p,
        Err(err) => return brainfs_error_response(err),
    };

    let ws_stat = match svc.get_or_ensure_workspace(&claims.workspace_id).await {
        Ok(s) => s,
        Err(err) => return brainfs_error_response(err),
    };

    // Pre-validate every mutation path against write_rules / read_roots / symlinks BEFORE
    // decoding or staging any blobs so denied or read-only sessions cannot pollute storage.
    if !req.blobs.is_empty() && req.mutations.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_argument",
            "blobs upload requires at least one mutation",
        );
    }

    // Batch-fetch any rename/copy source metadata in a single query when `from_path` is used.
    let mut from_rels_to_fetch = Vec::new();
    for m in &req.mutations {
        if let Some(ref fp) = m.from_path
            && let Ok(rel_from) = policy.check_read(fp)
        {
            from_rels_to_fetch.push(rel_from);
        }
    }
    let from_entries_map: BTreeMap<String, FileEntry> = if from_rels_to_fetch.is_empty() {
        BTreeMap::new()
    } else {
        from_rels_to_fetch.sort();
        from_rels_to_fetch.dedup();
        match svc
            .store
            .get_files_batch(&claims.workspace_id, &from_rels_to_fetch)
            .await
        {
            Ok(map) => map,
            Err(err) => return brainfs_error_response(err),
        }
    };

    let mut validated_paths = Vec::with_capacity(req.mutations.len());
    let mut seen_target_paths = std::collections::BTreeSet::new();
    for m in &req.mutations {
        if m.op != "write" && m.op != "rename" && m.op != "delete" {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_argument",
                &format!("unsupported mutation op '{}'", m.op),
            );
        }
        let rel_path = match policy.check_write(&m.path) {
            Ok(p) => p,
            Err(err) => return brainfs_error_response(err),
        };
        if !seen_target_paths.insert(rel_path.clone()) {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_argument",
                &format!("duplicate mutation target path '{rel_path}' in single commit"),
            );
        }
        if policy.is_read_restricted()
            && let Err(err) = policy.check_read(&to_abs_path(&rel_path))
        {
            return brainfs_error_response(err);
        }
        let norm_from = match m.from_path {
            Some(ref fp) => {
                // Both copy and non-copy rename read `from_path` into `path`, so `check_read`
                // is ALWAYS required; non-copy rename also removes `from_path` (`check_write`).
                let rel_from = match policy.check_read(fp) {
                    Ok(p) => p,
                    Err(err) => return brainfs_error_response(err),
                };
                if !m.copy_source
                    && let Err(err) = policy.check_write(fp)
                {
                    return brainfs_error_response(err);
                }
                if let Some(src_entry) = from_entries_map.get(&rel_from)
                    && let Some(ref src_sym) = src_entry.symlink_target
                {
                    // Validate symlink target at source (for read_roots) AND at destination `rel_path`
                    // so moving a relative symlink shallower (`a/l -> ../x` moved to `l`) cannot escape.
                    match brainfs_core::vfs::resolve_symlink_rel(
                        &rel_from,
                        src_sym,
                        PathViolationContext::Read,
                    ) {
                        Ok(src_target_rel) => {
                            if policy.is_read_restricted()
                                && let Err(err) = policy.check_read(&to_abs_path(&src_target_rel))
                            {
                                return brainfs_error_response(err);
                            }
                        }
                        Err(err) => return brainfs_error_response(err),
                    }
                    if m.symlink_target.is_none() {
                        match brainfs_core::vfs::resolve_symlink_rel(
                            &rel_path,
                            src_sym,
                            PathViolationContext::Read,
                        ) {
                            Ok(dst_target_rel) => {
                                if let Err(err) = policy.check_read(&to_abs_path(&dst_target_rel)) {
                                    return brainfs_error_response(err);
                                }
                            }
                            Err(err) => return brainfs_error_response(err),
                        }
                    }
                }
                Some(rel_from)
            }
            None => None,
        };
        if let Some(ref sym_target) = m.symlink_target {
            if sym_target.starts_with('/') {
                return brainfs_error_response(BrainFsError::OutsideReadRoots {
                    path: sym_target.clone(),
                });
            }
            let target_rel = match brainfs_core::vfs::resolve_symlink_rel(
                &rel_path,
                sym_target,
                PathViolationContext::Read,
            ) {
                Ok(r) => r,
                Err(err) => return brainfs_error_response(err),
            };
            if let Err(err) = policy.check_read(&to_abs_path(&target_rel)) {
                return brainfs_error_response(err);
            }
        }
        validated_paths.push((rel_path, norm_from));
    }

    // Decode & quota-check explicit deduplicated blobs in memory before batch staging
    let mut staged_in_req: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    for upload in &req.blobs {
        let raw_bytes = match BASE64_STD.decode(&upload.content_base64) {
            Ok(b) => b,
            Err(e) => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_argument",
                    &format!("invalid base64 blob payload: {e}"),
                );
            }
        };
        if raw_bytes.len() as u64 > ws_stat.max_bytes {
            return brainfs_error_response(BrainFsError::QuotaExceeded {
                max_bytes: ws_stat.max_bytes,
            });
        }
        let actual_sha = brainfs_core::vfs::sha256_hex(&raw_bytes);
        if let Some(expected_sha) = &upload.sha256
            && &actual_sha != expected_sha
        {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_argument",
                &format!(
                    "uploaded blob sha256 mismatch: expected {expected_sha}, got {actual_sha}"
                ),
            );
        }
        staged_in_req.insert(actual_sha, raw_bytes);
    }

    let readable_shas = if policy.is_read_restricted() {
        let files = svc
            .store
            .list_files(&claims.workspace_id, None)
            .await
            .unwrap_or_default();
        Some(
            files
                .into_iter()
                .filter(|f| policy.check_read(&to_abs_path(&f.path)).is_ok())
                .map(|f| f.sha256)
                .collect::<std::collections::BTreeSet<String>>(),
        )
    } else {
        None
    };

    let mut raw_mutations = Vec::with_capacity(req.mutations.len());
    for (m, (rel_path, norm_from)) in req.mutations.into_iter().zip(validated_paths) {
        let mut sha256 = m.sha256;
        let mut byte_size = m.byte_size;

        if m.op == "write" {
            let inline_bytes = if let Some(b64) = &m.content_base64 {
                match BASE64_STD.decode(b64) {
                    Ok(b) => Some(b),
                    Err(e) => {
                        return error_response(
                            StatusCode::BAD_REQUEST,
                            "invalid_argument",
                            &format!("invalid contentBase64 on '{}': {e}", m.path),
                        );
                    }
                }
            } else {
                m.content_utf8.as_ref().map(|s| s.as_bytes().to_vec())
            };

            if let Some(bytes) = inline_bytes {
                let actual_len = bytes.len() as u64;
                if actual_len > ws_stat.max_bytes {
                    return brainfs_error_response(BrainFsError::QuotaExceeded {
                        max_bytes: ws_stat.max_bytes,
                    });
                }
                let actual_sha = brainfs_core::vfs::sha256_hex(&bytes);
                if let Some(ref exp) = sha256
                    && exp != &actual_sha
                {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        "invalid_argument",
                        &format!(
                            "mutation sha256 mismatch on '{}': expected {exp}, got {actual_sha}",
                            m.path
                        ),
                    );
                }
                if let Some(client_sz) = byte_size
                    && client_sz != actual_len
                {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        "invalid_argument",
                        &format!(
                            "mutation byteSize mismatch on '{}': got {client_sz}, actual {actual_len}",
                            m.path
                        ),
                    );
                }
                staged_in_req.insert(actual_sha.clone(), bytes);
                sha256 = Some(actual_sha);
                byte_size = Some(actual_len);
            } else if let Some(ref existing_sha) = sha256 {
                if let Some(staged_bytes) = staged_in_req.get(existing_sha) {
                    let actual_len = staged_bytes.len() as u64;
                    if let Some(client_sz) = byte_size
                        && client_sz != actual_len
                    {
                        return error_response(
                            StatusCode::BAD_REQUEST,
                            "invalid_argument",
                            &format!(
                                "mutation byteSize mismatch on '{}': got {client_sz}, actual {actual_len}",
                                m.path
                            ),
                        );
                    }
                    byte_size = Some(actual_len);
                } else {
                    if let Some(ref allowed) = readable_shas
                        && !allowed.contains(existing_sha)
                        && !svc.was_put_by_session(
                            &claims.workspace_id,
                            &claims.session_id,
                            existing_sha,
                        )
                    {
                        return error_response(
                            StatusCode::NOT_FOUND,
                            "not_found",
                            &format!(
                                "referenced blob '{existing_sha}' is not readable under session readRoots"
                            ),
                        );
                    }
                    match svc
                        .store
                        .inspect_blob(&claims.workspace_id, existing_sha)
                        .await
                    {
                        Ok(Some(info)) => {
                            if let Some(client_sz) = byte_size
                                && client_sz != info.byte_size
                            {
                                return error_response(
                                    StatusCode::BAD_REQUEST,
                                    "invalid_argument",
                                    &format!(
                                        "mutation byteSize mismatch on '{}': got {client_sz}, actual {}",
                                        m.path, info.byte_size
                                    ),
                                );
                            }
                            byte_size = Some(info.byte_size);
                        }
                        Ok(None) => {
                            return error_response(
                                StatusCode::NOT_FOUND,
                                "not_found",
                                &format!(
                                    "referenced blob '{existing_sha}' has not been staged in this workspace"
                                ),
                            );
                        }
                        Err(err) => return brainfs_error_response(err),
                    }
                }
            } else {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_argument",
                    &format!(
                        "write mutation for '{}' requires sha256, contentBase64, or contentUtf8",
                        m.path
                    ),
                );
            }
        } else if m.op == "rename"
            && let Some(ref existing_sha) = sha256
            && let Some(ref allowed) = readable_shas
            && !staged_in_req.contains_key(existing_sha)
            && !allowed.contains(existing_sha)
            && !svc.was_put_by_session(&claims.workspace_id, &claims.session_id, existing_sha)
        {
            return error_response(
                StatusCode::NOT_FOUND,
                "not_found",
                &format!(
                    "referenced blob '{existing_sha}' is not readable under session readRoots"
                ),
            );
        }

        let resolved_mode = if m.op == "rename" {
            m.mode
        } else {
            let default_mode = if m.symlink_target.is_some() {
                MODE_SYMLINK
            } else {
                MODE_FILE_DEFAULT
            };
            Some(m.mode.unwrap_or(default_mode))
        };

        raw_mutations.push(RawMutation {
            op: m.op,
            path: rel_path,
            from_path: norm_from,
            copy_source: m.copy_source,
            check_expected: m.check_expected,
            expected_sha256: m.expected_sha256,
            check_source_expected: m.check_source_expected,
            source_expected_sha256: m.source_expected_sha256,
            sha256,
            byte_size,
            mode: resolved_mode,
            symlink_target: m.symlink_target,
        });
    }

    if req.checkpoint_seq < 0 {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_argument",
            "checkpointSeq must be >= 0",
        );
    }

    let turn_id = req
        .turn_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("gw-{}", uuid::Uuid::new_v4()));

    let referenced_shas: std::collections::BTreeSet<&str> = raw_mutations
        .iter()
        .filter_map(|m| m.sha256.as_deref())
        .collect();
    let can_single_rpc = !staged_in_req.is_empty()
        && staged_in_req.iter().all(|(sha, b)| {
            b.len() <= brainfs_core::K1_INLINE_BLOB_THRESHOLD
                && referenced_shas.contains(sha.as_str())
        });

    let commit_input = CommitTurnInput {
        workspace_id: claims.workspace_id.clone(),
        session_id: claims.session_id,
        turn_id,
        checkpoint_seq: req.checkpoint_seq,
        is_checkpoint: req.is_checkpoint,
        message: req.message,
        default_max_bytes: svc.default_max_bytes,
        mutations: raw_mutations,
        base_commit_id: None,
    };

    let commit_res = if staged_in_req.is_empty() {
        svc.store.commit_turn(commit_input).await
    } else if can_single_rpc {
        let inline_pairs: Vec<(String, Vec<u8>)> = staged_in_req.into_iter().collect();
        svc.store
            .stage_and_commit_turn(commit_input, inline_pairs)
            .await
    } else {
        let uploads: Vec<(String, Vec<u8>)> = staged_in_req.into_iter().collect();
        if let Err(err) = svc
            .store
            .stage_blobs_batch(&claims.workspace_id, &uploads, svc.object_store.as_deref())
            .await
        {
            return brainfs_error_response(err);
        }
        svc.store.commit_turn(commit_input).await
    };

    match commit_res {
        Ok(outcome) => {
            svc.broadcaster
                .notify_commit(claims.workspace_id, outcome.commit_id);
            json_response(StatusCode::OK, &outcome)
        }
        Err(err) => brainfs_error_response(err),
    }
}

async fn handle_invoke_projection(
    State(svc): State<GatewayCore>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let bearer = match extract_bearer_token(&headers) {
        Ok(t) => t,
        Err(err) => return auth_error_response(err),
    };
    let claims = match verify_access_token_active(
        svc.store.as_ref(),
        &svc.signing_secret,
        &bearer,
        svc.now_epoch_secs(),
        None,
    )
    .await
    {
        Ok(c) => c,
        Err(err) => return auth_error_response(err),
    };

    let req: InvokeProjectionBody = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(e) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_argument",
                &format!("invalid projection invoke JSON: {e}"),
            );
        }
    };

    let policy = match claims.build_policy() {
        Ok(p) => p,
        Err(err) => return brainfs_error_response(err),
    };
    let rel = match policy.check_read(&req.path) {
        Ok(r) => r,
        Err(err) => return brainfs_error_response(err),
    };
    if let Err(err) = policy.check_write(&req.path) {
        return brainfs_error_response(err);
    }
    let abs = to_abs_path(&rel);

    let registry = svc.projections_for(&claims.workspace_id);
    let Some((provider, sub_path)) = registry.resolve(&abs) else {
        return error_response(
            StatusCode::NOT_FOUND,
            "not_found",
            &format!("no projection registered at '{abs}'"),
        );
    };

    match provider.invoke(&sub_path, req.arguments).await {
        Ok(outcome) => json_response(StatusCode::OK, &outcome),
        Err(err) => brainfs_error_response(err),
    }
}

async fn handle_read_projection(
    State(svc): State<GatewayCore>,
    headers: HeaderMap,
    Query(query): Query<ReadProjectionQuery>,
) -> Response {
    let bearer = match extract_bearer_token(&headers) {
        Ok(t) => t,
        Err(err) => return auth_error_response(err),
    };
    let claims = match verify_access_token_active(
        svc.store.as_ref(),
        &svc.signing_secret,
        &bearer,
        svc.now_epoch_secs(),
        None,
    )
    .await
    {
        Ok(c) => c,
        Err(err) => return auth_error_response(err),
    };
    let policy = match claims.build_policy() {
        Ok(p) => p,
        Err(err) => return brainfs_error_response(err),
    };
    let rel = match policy.check_read(&query.path) {
        Ok(r) => r,
        Err(err) => return brainfs_error_response(err),
    };
    let abs = to_abs_path(&rel);
    let registry = svc.projections_for(&claims.workspace_id);
    let Some((provider, sub_path)) = registry.resolve(&abs) else {
        return error_response(
            StatusCode::NOT_FOUND,
            "not_found",
            &format!("no projection registered at '{abs}'"),
        );
    };
    match provider.read(&sub_path).await {
        Ok(Some(bytes)) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .body(Body::from(bytes))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "not_found", &abs),
        Err(err) => brainfs_error_response(err),
    }
}

async fn handle_write_projection(
    State(svc): State<GatewayCore>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let bearer = match extract_bearer_token(&headers) {
        Ok(t) => t,
        Err(err) => return auth_error_response(err),
    };
    let claims = match verify_access_token_active(
        svc.store.as_ref(),
        &svc.signing_secret,
        &bearer,
        svc.now_epoch_secs(),
        None,
    )
    .await
    {
        Ok(c) => c,
        Err(err) => return auth_error_response(err),
    };
    let req: WriteProjectionBody = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(e) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_argument",
                &format!("invalid projection write JSON: {e}"),
            );
        }
    };
    let policy = match claims.build_policy() {
        Ok(p) => p,
        Err(err) => return brainfs_error_response(err),
    };
    if let Err(err) = policy.check_read(&req.path) {
        return brainfs_error_response(err);
    }
    let rel = match policy.check_write(&req.path) {
        Ok(r) => r,
        Err(err) => return brainfs_error_response(err),
    };
    let abs = to_abs_path(&rel);
    let bytes = match BASE64_STD.decode(&req.content_base64) {
        Ok(b) => b,
        Err(e) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_argument",
                &format!("invalid contentBase64: {e}"),
            );
        }
    };
    let registry = svc.projections_for(&claims.workspace_id);
    let Some((provider, sub_path)) = registry.resolve(&abs) else {
        return error_response(
            StatusCode::NOT_FOUND,
            "not_found",
            &format!("no projection registered at '{abs}'"),
        );
    };
    match provider.write(&sub_path, &bytes).await {
        Ok(()) => json_response(StatusCode::OK, &json!({ "ok": true })),
        Err(err) => brainfs_error_response(err),
    }
}

async fn handle_get_events(
    State(svc): State<GatewayCore>,
    headers: HeaderMap,
    Query(query): Query<EventsQuery>,
) -> Response {
    let stream = match svc
        .open_sse_stream_core(&headers, query.workspace_id.as_deref(), query.last_event_id)
        .await
    {
        Ok(s) => s,
        Err(err) => return auth_error_response(err),
    };

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::CONNECTION, "keep-alive")
        .header(
            header::HeaderName::from_static("x-accel-buffering"),
            HeaderValue::from_static("no"),
        )
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn parse_http_byte_range(raw: &str, total_size: u64) -> Result<(u64, u64), String> {
    let Some(spec) = raw.trim().strip_prefix("bytes=") else {
        return Err("Range header must start with 'bytes='".to_string());
    };
    if total_size == 0 {
        return Err("cannot satisfy byte range on empty 0-byte blob".to_string());
    }
    let Some((start_s, end_s)) = spec.split_once('-') else {
        return Err("invalid Range header syntax".to_string());
    };
    let start: u64 = start_s
        .trim()
        .parse()
        .map_err(|_| "invalid range start offset".to_string())?;
    if start >= total_size {
        return Err(format!("range start {start} >= blob size {total_size}"));
    }
    let end: u64 = if end_s.trim().is_empty() {
        total_size - 1
    } else {
        end_s
            .trim()
            .parse::<u64>()
            .map_err(|_| "invalid range end offset".to_string())?
            .min(total_size - 1)
    };
    if end < start {
        return Err(format!("range end {end} < range start {start}"));
    }
    Ok((start, end))
}

fn json_response<T: Serialize>(status: StatusCode, payload: &T) -> Response {
    let bytes = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn auth_error_response(err: GatewayAuthError) -> Response {
    error_response(err.status, err.code, &err.message)
}

fn error_response(status: StatusCode, code: &str, message: &str) -> Response {
    json_response(
        status,
        &json!({
            "error": {
                "code": code,
                "message": message,
            }
        }),
    )
}

fn brainfs_error_response(err: BrainFsError) -> Response {
    match &err {
        BrainFsError::CasConflict {
            path,
            expected,
            actual,
        } => json_response(
            StatusCode::CONFLICT,
            &json!({
                "error": {
                    "code": "cas_conflict",
                    "path": path,
                    "expectedSha256": expected,
                    "actualSha256": actual,
                    "message": err.to_string(),
                }
            }),
        ),
        BrainFsError::PathClaimed {
            path,
            session_id,
            pattern,
        } => json_response(
            StatusCode::LOCKED,
            &json!({
                "error": {
                    "code": "path_claimed",
                    "path": path,
                    "sessionId": session_id,
                    "pattern": pattern,
                    "message": err.to_string(),
                }
            }),
        ),
        BrainFsError::QuotaExceeded { max_bytes } => json_response(
            StatusCode::UNPROCESSABLE_ENTITY,
            &json!({
                "error": {
                    "code": "quota_exceeded",
                    "maxBytes": max_bytes,
                    "message": err.to_string(),
                }
            }),
        ),
        BrainFsError::OutsideReadRoots { path } => json_response(
            StatusCode::FORBIDDEN,
            &json!({
                "error": {
                    "code": "outside_read_roots",
                    "path": path,
                    "message": err.to_string(),
                }
            }),
        ),
        BrainFsError::OutsideWriteRule { path } => json_response(
            StatusCode::FORBIDDEN,
            &json!({
                "error": {
                    "code": "outside_write_rule",
                    "path": path,
                    "message": err.to_string(),
                }
            }),
        ),
        BrainFsError::WorkspaceMismatch { expected, actual } => json_response(
            StatusCode::FORBIDDEN,
            &json!({
                "error": {
                    "code": "workspace_mismatch",
                    "expected": expected,
                    "actual": actual,
                    "message": err.to_string(),
                }
            }),
        ),
        BrainFsError::ProjectionReadOnly { path } => json_response(
            StatusCode::FORBIDDEN,
            &json!({
                "error": {
                    "code": "projection_read_only",
                    "path": path,
                    "message": err.to_string(),
                }
            }),
        ),
        BrainFsError::NotFound { path } => json_response(
            StatusCode::NOT_FOUND,
            &json!({
                "error": {
                    "code": "not_found",
                    "path": path,
                    "message": err.to_string(),
                }
            }),
        ),
        // Only the pin methods return BlobNotFound, and the gateway has no pin route (BFS-15
        // R10). Should it ever surface here, it keeps the gateway's existing not_found body, so
        // the gateway gains no new error shape.
        BrainFsError::BlobNotFound { .. } => {
            error_response(StatusCode::NOT_FOUND, "not_found", &err.to_string())
        }
        BrainFsError::InvalidArgument(_) => error_response(
            StatusCode::BAD_REQUEST,
            "invalid_argument",
            &err.to_string(),
        ),
        BrainFsError::Storage(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "storage_error",
            &err.to_string(),
        ),
    }
}

#[cfg(test)]
mod error_body_tests {
    use super::*;

    #[tokio::test]
    async fn blob_not_found_keeps_the_gateway_not_found_body() {
        let res = brainfs_error_response(BrainFsError::BlobNotFound {
            sha256s: vec!["a".repeat(64)],
        });
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .expect("body");
        let body: serde_json::Value = serde_json::from_slice(&bytes).expect("json");
        assert_eq!(body["error"]["code"], "not_found");
        assert!(body["error"].get("sha256s").is_none());
    }
}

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
    BrainFsStore, CommitTurnInput, FileEntry, ObjectStoreBackend, RawMutation,
};
use brainfs_core::vfs::{MODE_FILE_DEFAULT, PathViolationContext, to_abs_path};
use bytes::Bytes;
use chrono::Utc;
use http_body_util::BodyExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tower::ServiceExt;

use crate::sse::{CommitBroadcaster, SseByteStream, build_sse_commit_stream};
pub use crate::token::{
    AccessTokenClaims, GatewayAuthError, MintTokenOptions, MintedSessionTokens, RefreshTokenClaims,
    RefreshedTokenResponse, extract_bearer_token, mint_session_tokens, refresh_access_token,
    verify_access_token_active,
};

#[derive(Clone)]
pub struct GatewayService {
    store: Arc<dyn BrainFsStore>,
    object_store: Option<Arc<dyn ObjectStoreBackend>>,
    signing_secret: Arc<Vec<u8>>,
    default_max_bytes: u64,
    broadcaster: CommitBroadcaster,
    projections_by_workspace: Arc<RwLock<BTreeMap<String, ProjectionRegistry>>>,
    global_projections: Arc<RwLock<ProjectionRegistry>>,
    test_clock_epoch_secs: Arc<RwLock<Option<i64>>>,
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
        Ok(Self {
            store,
            object_store,
            signing_secret: Arc::new(secret),
            default_max_bytes,
            broadcaster: CommitBroadcaster::new(),
            projections_by_workspace: Arc::new(RwLock::new(BTreeMap::new())),
            global_projections: Arc::new(RwLock::new(ProjectionRegistry::new())),
            test_clock_epoch_secs: Arc::new(RwLock::new(None)),
        })
    }

    pub fn store(&self) -> &Arc<dyn BrainFsStore> {
        &self.store
    }

    pub fn broadcaster(&self) -> &CommitBroadcaster {
        &self.broadcaster
    }

    pub fn set_test_clock_epoch_secs(&self, epoch_secs: Option<i64>) {
        let mut guard = self
            .test_clock_epoch_secs
            .write()
            .unwrap_or_else(|e| e.into_inner());
        *guard = epoch_secs;
    }

    pub fn now_epoch_secs(&self) -> i64 {
        let guard = self
            .test_clock_epoch_secs
            .read()
            .unwrap_or_else(|e| e.into_inner());
        guard.unwrap_or_else(|| Utc::now().timestamp())
    }

    pub fn set_workspace_projections(
        &self,
        workspace_id: impl Into<String>,
        registry: ProjectionRegistry,
    ) {
        let mut guard = self
            .projections_by_workspace
            .write()
            .unwrap_or_else(|e| e.into_inner());
        guard.insert(workspace_id.into(), registry);
    }

    pub fn set_global_projections(&self, registry: ProjectionRegistry) {
        let mut guard = self
            .global_projections
            .write()
            .unwrap_or_else(|e| e.into_inner());
        *guard = registry;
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

    pub async fn mint_token(
        &self,
        mut opts: MintTokenOptions,
    ) -> Result<MintedSessionTokens, BrainFsError> {
        if opts.now_epoch_secs.is_none() {
            opts.now_epoch_secs = Some(self.now_epoch_secs());
        }
        mint_session_tokens(self.store.as_ref(), &self.signing_secret, opts).await
    }

    pub async fn revoke_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<bool, BrainFsError> {
        self.store
            .revoke_gateway_session(workspace_id, session_id)
            .await
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/healthz", get(handle_healthz))
            .route("/health", get(handle_healthz))
            .route("/api/health", get(handle_healthz))
            .route("/v1/token/refresh", post(handle_token_refresh))
            .route("/v1/tree", get(handle_get_tree))
            .route("/v1/blobs/{sha256}", get(handle_get_blob))
            .route("/v1/commits", post(handle_post_commits))
            .route("/v1/projections/invoke", post(handle_invoke_projection))
            .route("/v1/projections/read", get(handle_read_projection))
            .route("/v1/projections/write", put(handle_write_projection))
            .route("/v1/events", get(handle_get_events))
            .with_state(self.clone())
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
            .router()
            .oneshot(req)
            .await
            .map_err(|e| BrainFsError::Storage(format!("gateway dispatch failed: {e}")))?;

        let status = resp.status().as_u16();
        let mut resp_headers = Vec::new();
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

        Ok(build_sse_commit_stream(
            Arc::clone(&self.store),
            &self.broadcaster,
            claims.workspace_id,
            policy,
            since,
        ))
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
        let router = self.router();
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
        alias = "lastEventId"
    )]
    last_event_id: Option<i64>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeSnapshotResponse {
    pub workspace_id: String,
    pub head_commit_id: i64,
    pub entries: Vec<FileEntry>,
    pub projections: Vec<ProjectionEntry>,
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

async fn handle_token_refresh(
    State(svc): State<GatewayService>,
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
    State(svc): State<GatewayService>,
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

    let ws_stat = match svc
        .store
        .ensure_workspace(&claims.workspace_id, svc.default_max_bytes)
        .await
    {
        Ok(s) => s,
        Err(err) => return brainfs_error_response(err),
    };

    let mut entries = match svc
        .store
        .list_files(&claims.workspace_id, prefix_rel.as_deref())
        .await
    {
        Ok(list) => list,
        Err(err) => return brainfs_error_response(err),
    };

    if let Some(since) = query.since_commit {
        entries.retain(|e| e.commit_id > since);
    }
    if !policy.read_roots().is_empty() {
        entries.retain(|e| policy.check_read(&to_abs_path(&e.path)).is_ok());
    }

    let proj_registry = svc.projections_for(&claims.workspace_id);
    let mut projections = proj_registry.list_all().await.unwrap_or_default();
    if !policy.read_roots().is_empty() {
        projections.retain(|p| policy.check_read(&p.path).is_ok());
    }

    let payload = TreeSnapshotResponse {
        workspace_id: claims.workspace_id,
        head_commit_id: ws_stat.head_commit_id,
        entries,
        projections,
    };
    json_response(StatusCode::OK, &payload)
}

async fn handle_get_blob(
    State(svc): State<GatewayService>,
    headers: HeaderMap,
    Path(sha256): Path<String>,
    Query(query): Query<BlobQuery>,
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

    if sha256.len() != 64 || !sha256.chars().all(|c| c.is_ascii_hexdigit()) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_argument",
            "blob sha256 must be a 64-character hex digest",
        );
    }

    let policy = match claims.build_policy() {
        Ok(p) => p,
        Err(err) => return brainfs_error_response(err),
    };

    // When read_roots is restricted, ensure at least one visible file in this workspace
    // under read_roots references this sha256.
    if !policy.read_roots().is_empty() {
        let files = match svc.store.list_files(&claims.workspace_id, None).await {
            Ok(f) => f,
            Err(err) => return brainfs_error_response(err),
        };
        let allowed = files
            .iter()
            .any(|f| f.sha256 == sha256 && policy.check_read(&to_abs_path(&f.path)).is_ok());
        if !allowed {
            return error_response(
                StatusCode::FORBIDDEN,
                "outside_read_roots",
                "blob is not accessible under token read_roots",
            );
        }
    }

    let blob_info = match svc.store.inspect_blob(&sha256).await {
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

    let range_header = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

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
    State(svc): State<GatewayService>,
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

    // Stage any explicit deduplicated blobs first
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
        let staged = match svc
            .store
            .stage_blob(&raw_bytes, svc.object_store.as_deref())
            .await
        {
            Ok(info) => info,
            Err(err) => return brainfs_error_response(err),
        };
        if let Some(expected_sha) = &upload.sha256
            && &staged.sha256 != expected_sha
        {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_argument",
                &format!(
                    "uploaded blob sha256 mismatch: expected {expected_sha}, got {}",
                    staged.sha256
                ),
            );
        }
    }

    let mut raw_mutations = Vec::with_capacity(req.mutations.len());
    for m in req.mutations {
        let rel_path = match policy.check_write(&m.path) {
            Ok(p) => p,
            Err(err) => return brainfs_error_response(err),
        };
        if !policy.read_roots().is_empty()
            && let Err(err) = policy.check_read(&to_abs_path(&rel_path))
        {
            return brainfs_error_response(err);
        }

        let norm_from = match m.from_path {
            Some(ref fp) => {
                let rel_from = if m.copy_source {
                    match policy.check_read(fp) {
                        Ok(p) => p,
                        Err(err) => return brainfs_error_response(err),
                    }
                } else {
                    match policy.check_write(fp) {
                        Ok(p) => p,
                        Err(err) => return brainfs_error_response(err),
                    }
                };
                Some(rel_from)
            }
            None => None,
        };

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
                let staged = match svc
                    .store
                    .stage_blob(&bytes, svc.object_store.as_deref())
                    .await
                {
                    Ok(info) => info,
                    Err(err) => return brainfs_error_response(err),
                };
                if let Some(ref exp) = sha256
                    && exp != &staged.sha256
                {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        "invalid_argument",
                        &format!(
                            "mutation sha256 mismatch on '{}': expected {exp}, got {}",
                            m.path, staged.sha256
                        ),
                    );
                }
                sha256 = Some(staged.sha256);
                byte_size = Some(staged.byte_size);
            } else if let Some(ref existing_sha) = sha256 {
                if byte_size.is_none() {
                    match svc.store.inspect_blob(existing_sha).await {
                        Ok(Some(info)) => byte_size = Some(info.byte_size),
                        Ok(None) => {
                            return error_response(
                                StatusCode::BAD_REQUEST,
                                "not_found",
                                &format!("referenced blob '{existing_sha}' has not been staged"),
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
        }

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

        raw_mutations.push(RawMutation {
            op: m.op,
            path: rel_path,
            from_path: norm_from,
            copy_source: m.copy_source,
            check_expected: m.check_expected,
            expected_sha256: m.expected_sha256,
            sha256,
            byte_size,
            mode: Some(m.mode.unwrap_or(MODE_FILE_DEFAULT)),
            symlink_target: m.symlink_target,
        });
    }

    let turn_id = req
        .turn_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("gw-{}", uuid::Uuid::new_v4()));

    let commit_input = CommitTurnInput {
        workspace_id: claims.workspace_id.clone(),
        session_id: claims.session_id,
        turn_id,
        checkpoint_seq: req.checkpoint_seq,
        is_checkpoint: req.is_checkpoint,
        message: req.message,
        default_max_bytes: svc.default_max_bytes,
        mutations: raw_mutations,
    };

    match svc.store.commit_turn(commit_input).await {
        Ok(outcome) => {
            svc.broadcaster
                .notify_commit(claims.workspace_id, outcome.commit_id);
            json_response(StatusCode::OK, &outcome)
        }
        Err(err) => brainfs_error_response(err),
    }
}

async fn handle_invoke_projection(
    State(svc): State<GatewayService>,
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
    State(svc): State<GatewayService>,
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
    State(svc): State<GatewayService>,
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
    State(svc): State<GatewayService>,
    headers: HeaderMap,
    Query(query): Query<EventsQuery>,
) -> Response {
    let stream = match svc
        .open_sse_stream(&headers, query.workspace_id.as_deref(), query.last_event_id)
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

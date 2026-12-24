use std::collections::BTreeMap;
use std::sync::Arc;

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use brainfs_core::claims::{PathClaim, normalize_claim_pattern};
use brainfs_core::history::{CommitChange, CommitEvent, CommitSummary, FileRevision};
use brainfs_core::pins::{
    PinResult, PinnedBlob, UNPIN_SCOPE_BATCH, blob_not_found, envelope_before, envelope_count,
    parse_pin_result, parse_pinned_list, validate_batch, validate_digest, validate_list_args,
    validate_scope,
};
use brainfs_core::projection::{
    ExecutableToolProjection, InMemoryMapProjection, ProjectionEntry, ProjectionInvokeOutcome,
    ProjectionProvider,
};
use brainfs_core::retry_on_rls_switch;
use brainfs_core::search::{
    ChunkInput, SearchHit, SearchScope, format_pgvector_literal, normalize_embedding_1536, rrf_fuse,
};
use brainfs_core::store::{
    BlobInfo, BrainFsStore, CommitTurnInput, CommitTurnOutcome, FileEntry, GatewaySessionRecord,
    GcResult, LocalDirObjectStore, MemoryObjectStore, MigrateOptions, ObjectStoreBackend,
    PostgresStore, WorkspaceStat, build_migration_script, parse_commit_rpc_result,
    read_pinned_bytes,
};
use brainfs_core::turn::{BrainFsTurn, WriteFileOptions};
use brainfs_core::vfs::{WriteRules, sha256_hex};
use brainfs_core::{
    BrainFsError, BrainFsHandle, DEFAULT_WORKSPACE_MAX_BYTES, K1_INLINE_BLOB_THRESHOLD,
};
use chrono::{DateTime, Utc};
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::oneshot;
use uuid::Uuid;

/// `withRls: true` without `migrate: true` asks for row-level security that a migration
/// must already have enabled; opening without it would silently run unprotected.
fn rls_not_enabled_error() -> BrainFsError {
    BrainFsError::InvalidArgument(
        "withRls is set but row-level security is not enabled on this database: \
         run brainfs migrate --with-rls, or open with migrate: true"
            .to_string(),
    )
}

fn to_napi_err(err: BrainFsError) -> Error {
    let mut payload = json!({
        "code": err.code(),
        "message": err.to_string(),
    });
    if let BrainFsError::BlobNotFound { sha256s } = &err {
        payload["sha256s"] = json!(sha256s);
    }
    Error::new(Status::GenericFailure, format!("BRAINFS_ERR:{payload}"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsOpenConfig {
    workspace_id: String,
    database_url: Option<String>,
    object_store_dir: Option<String>,
    max_bytes: Option<u64>,
    read_roots: Option<Vec<String>>,
    write_rules: Option<WriteRules>,
    #[serde(default)]
    migrate: bool,
    #[serde(default)]
    with_search: bool,
    #[serde(default)]
    with_rls: bool,
    #[serde(default)]
    map_projections: Vec<JsMapProjectionSpec>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsMapProjectionSpec {
    prefix: String,
    #[serde(default = "default_true")]
    writable: bool,
    #[serde(default)]
    files_b64: BTreeMap<String, String>,
}

fn default_true() -> bool {
    true
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsRpcReply {
    ok: bool,
    data: Option<Value>,
    error: Option<String>,
}

type BridgeCallback = ThreadsafeFunction<String, ErrorStrategy::Fatal>;

async fn call_js_bridge(
    cb: &BridgeCallback,
    req: Value,
) -> std::result::Result<Value, BrainFsError> {
    let rt_handle = tokio::runtime::Handle::current();
    let (tx, rx) = oneshot::channel::<std::result::Result<String, String>>();
    let tx_mutex = std::sync::Mutex::new(Some(tx));
    let payload = serde_json::to_string(&req)
        .map_err(|e| BrainFsError::Storage(format!("serialize bridge req: {e}")))?;

    cb.call_with_return_value(
        payload,
        ThreadsafeFunctionCallMode::NonBlocking,
        move |ret: Promise<String>| {
            if let Some(sender) = tx_mutex.lock().unwrap_or_else(|e| e.into_inner()).take() {
                rt_handle.spawn(async move {
                    match ret.await {
                        Ok(s) => {
                            let _ = sender.send(Ok(s));
                        }
                        Err(err) => {
                            let _ = sender.send(Err(err.to_string()));
                        }
                    }
                });
            }
            Ok(())
        },
    );

    let raw = rx
        .await
        .map_err(|_| BrainFsError::Storage("JS bridge channel dropped".to_string()))?
        .map_err(BrainFsError::Storage)?;

    let parsed: JsRpcReply = serde_json::from_str(&raw)
        .map_err(|e| BrainFsError::Storage(format!("invalid JS bridge reply: {e}")))?;
    if parsed.ok {
        Ok(parsed.data.unwrap_or(Value::Null))
    } else {
        Err(BrainFsError::Storage(
            parsed
                .error
                .unwrap_or_else(|| "JS callback error".to_string()),
        ))
    }
}

struct JsObjectStoreBridge {
    cb: Arc<BridgeCallback>,
}

#[async_trait]
impl ObjectStoreBackend for JsObjectStoreBridge {
    async fn put(&self, key: &str, bytes: &[u8]) -> std::result::Result<(), BrainFsError> {
        let _ = call_js_bridge(
            &self.cb,
            json!({
                "op": "put",
                "key": key,
                "bytesB64": B64.encode(bytes),
            }),
        )
        .await?;
        Ok(())
    }

    async fn get(
        &self,
        key: &str,
        range: Option<(u64, u64)>,
    ) -> std::result::Result<Option<Vec<u8>>, BrainFsError> {
        let res = call_js_bridge(
            &self.cb,
            json!({
                "op": "get",
                "key": key,
                "range": range.map(|(s, e)| json!([s, e])),
            }),
        )
        .await?;
        let Some(b64) = res.as_str() else {
            return Ok(None);
        };
        let decoded = B64
            .decode(b64)
            .map_err(|e| BrainFsError::Storage(format!("decode JS objectStore bytes: {e}")))?;
        if let Some((start, end_inc)) = range {
            if decoded.is_empty() || start as usize >= decoded.len() {
                return Ok(Some(Vec::new()));
            }
            let s = start as usize;
            let e = (end_inc as usize).min(decoded.len() - 1);
            return Ok(Some(decoded[s..=e].to_vec()));
        }
        Ok(Some(decoded))
    }

    async fn delete(&self, key: &str) -> std::result::Result<(), BrainFsError> {
        let _ = call_js_bridge(
            &self.cb,
            json!({
                "op": "delete",
                "key": key,
            }),
        )
        .await?;
        Ok(())
    }
}

struct JsProjectionBridge {
    prefix: String,
    writable: bool,
    cb: Arc<BridgeCallback>,
}

#[async_trait]
impl ProjectionProvider for JsProjectionBridge {
    fn prefix(&self) -> &str {
        &self.prefix
    }

    async fn list(&self) -> std::result::Result<Vec<ProjectionEntry>, BrainFsError> {
        let res = call_js_bridge(
            &self.cb,
            json!({
                "op": "list",
                "prefix": self.prefix,
            }),
        )
        .await?;
        serde_json::from_value(res)
            .map_err(|e| BrainFsError::Storage(format!("parse JS projection list: {e}")))
    }

    async fn read(&self, sub_path: &str) -> std::result::Result<Option<Vec<u8>>, BrainFsError> {
        let res = call_js_bridge(
            &self.cb,
            json!({
                "op": "read",
                "prefix": self.prefix,
                "subPath": sub_path,
            }),
        )
        .await?;
        let Some(b64) = res.as_str() else {
            return Ok(None);
        };
        let bytes = B64
            .decode(b64)
            .map_err(|e| BrainFsError::Storage(format!("decode JS projection read: {e}")))?;
        Ok(Some(bytes))
    }

    async fn write(&self, sub_path: &str, bytes: &[u8]) -> std::result::Result<(), BrainFsError> {
        if !self.writable {
            return Err(BrainFsError::ProjectionReadOnly {
                path: format!("{}/{}", self.prefix.trim_end_matches('/'), sub_path),
            });
        }
        let _ = call_js_bridge(
            &self.cb,
            json!({
                "op": "write",
                "prefix": self.prefix,
                "subPath": sub_path,
                "bytesB64": B64.encode(bytes),
            }),
        )
        .await?;
        Ok(())
    }

    async fn invoke(
        &self,
        sub_path: &str,
        args: Value,
    ) -> std::result::Result<ProjectionInvokeOutcome, BrainFsError> {
        let res = call_js_bridge(
            &self.cb,
            json!({
                "op": "invoke",
                "prefix": self.prefix,
                "subPath": sub_path,
                "args": args,
            }),
        )
        .await?;
        serde_json::from_value(res)
            .map_err(|e| BrainFsError::Storage(format!("parse JS projection invoke: {e}")))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsProjectionSpec {
    kind: String,
    prefix: String,
    #[serde(default = "default_true")]
    writable: bool,
    #[serde(default)]
    description: String,
    #[serde(default)]
    input_schema: Value,
}

/// Cached row-level security mode of a dbAdapter store: not read yet, off, or on.
const RLS_UNKNOWN: u8 = 0;
const RLS_OFF: u8 = 1;
const RLS_ON: u8 = 2;

struct JsDbAdapterStore {
    cb: Arc<BridgeCallback>,
    /// The row-level security mode, read once (on first use or by `migrate`) and cached.
    /// RLS off runs inline workspace-scoped SQL; RLS on runs the `app_*` RPCs.
    rls_mode: std::sync::atomic::AtomicU8,
}

impl JsDbAdapterStore {
    /// RLS off: dev's statements, one per call, so an adapter that wraps a statement in a CTE
    /// still runs them. The digest comes from the bytes, and the reference count counts each
    /// (commit, path) change once, as app_stage_inline_blob does.
    async fn stage_blob_inline_sql(
        &self,
        workspace_id: &str,
        bytes: &[u8],
        object_store: Option<&dyn ObjectStoreBackend>,
        digest: String,
        byte_size: u64,
    ) -> std::result::Result<BlobInfo, BrainFsError> {
        self.execute(
            "INSERT INTO fs_workspaces (workspace_id) SELECT $1::text WHERE _brainfs_inline_mode() AND NOT EXISTS (SELECT 1 FROM fs_workspaces WHERE workspace_id = $1::text) ON CONFLICT (workspace_id) DO NOTHING",
            vec![json!(workspace_id)],
        )
        .await?;
        let ws_refs_rows = self
            .query_rows(
                "SELECT (
                   (SELECT count(*) FROM fs_files f WHERE f.workspace_id = $1 AND f.sha256 = $2)
                   + (
                     SELECT count(*) FROM (
                       SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.sha256 IS NOT NULL AND cc.sha256 = $2
                       UNION
                       SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = $2
                     ) u
                   )
                 ) AS ws_refs
                 WHERE _brainfs_inline_mode()",
                vec![json!(workspace_id), json!(digest)],
            )
            .await?;
        let ws_refs = ws_refs_rows.first().map_or(0, |r| row_i64(r, "ws_refs"));

        let info = if bytes.len() <= K1_INLINE_BLOB_THRESHOLD {
            self.execute(
                "INSERT INTO fs_blobs (sha256, byte_size, content, storage_key, ref_count, pending_until, gc_locked_until)
                 SELECT $1::text, $2::bigint, $3::bytea, NULL::text, 0, now() + interval '15 minutes', NULL::timestamptz
                 WHERE _brainfs_inline_mode()
                 ON CONFLICT (sha256) DO UPDATE
                 SET content = EXCLUDED.content,
                     gc_locked_until = NULL,
                     pending_until = GREATEST(
                       COALESCE(fs_blobs.pending_until, '-infinity'::timestamptz),
                       now() + interval '15 minutes'
                     )",
                vec![
                    json!(digest),
                    json!(byte_size.to_string()),
                    json!({ "__brainfsB64": B64.encode(bytes) }),
                ],
            )
            .await?;
            BlobInfo {
                sha256: digest.clone(),
                byte_size,
                inline_bytes: bytes.len(),
                storage_key: None,
                ref_count: ws_refs,
            }
        } else {
            let Some(store) = object_store else {
                return Err(BrainFsError::Storage(format!(
                    "blob '{digest}' ({byte_size} bytes) exceeds inline threshold {} and no objectStore is configured",
                    K1_INLINE_BLOB_THRESHOLD
                )));
            };
            let rows = self
                .query_rows(
                    "INSERT INTO fs_blobs (sha256, byte_size, content, storage_key, ref_count, pending_until, gc_locked_until)
                     SELECT $1::text, $2::bigint, NULL::bytea, $3::text, 0, now() + interval '15 minutes', NULL::timestamptz
                     WHERE _brainfs_inline_mode()
                     ON CONFLICT (sha256) DO UPDATE
                     SET pending_until = GREATEST(
                       COALESCE(fs_blobs.pending_until, '-infinity'::timestamptz),
                       now() + interval '15 minutes'
                     )
                     RETURNING storage_key, (gc_locked_until IS NOT NULL) AS is_gc_locked",
                    vec![json!(digest), json!(byte_size.to_string()), json!(digest)],
                )
                .await?;
            let existing_key = rows.first().and_then(|r| row_opt_str(r, "storage_key"));
            let is_gc_locked = rows
                .first()
                .and_then(|r| r.get("is_gc_locked"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let final_key = if is_gc_locked {
                let fresh_key = format!("{digest}-{}", uuid::Uuid::new_v4().simple());
                store.put(&fresh_key, bytes).await?;
                self.execute(
                    "INSERT INTO fs_blobs (sha256, byte_size, content, storage_key, ref_count, pending_until, gc_locked_until)
                     SELECT $1::text, $2::bigint, NULL::bytea, $3::text, 0, now() + interval '15 minutes', NULL::timestamptz
                     WHERE _brainfs_inline_mode()
                     ON CONFLICT (sha256) DO UPDATE
                     SET storage_key = $3::text,
                         gc_locked_until = NULL,
                         pending_until = now() + interval '15 minutes'",
                    vec![json!(digest), json!(byte_size.to_string()), json!(fresh_key)],
                )
                .await?;
                fresh_key
            } else {
                let key = existing_key.unwrap_or_else(|| digest.clone());
                store.put(&key, bytes).await?;
                key
            };
            BlobInfo {
                sha256: digest.clone(),
                byte_size,
                inline_bytes: 0,
                storage_key: Some(final_key),
                ref_count: ws_refs,
            }
        };

        self.execute(
            "INSERT INTO fs_workspace_blobs (workspace_id, sha256, staged_at, pending_until)
             SELECT $1::text, $2::text, now(), now() + interval '15 minutes'
             WHERE _brainfs_inline_mode()
             ON CONFLICT (workspace_id, sha256) DO UPDATE
             SET staged_at = now(),
                 pending_until = now() + interval '15 minutes'",
            vec![json!(workspace_id), json!(digest)],
        )
        .await?;
        Ok(info)
    }

    fn new(cb: BridgeCallback) -> Self {
        Self {
            cb: Arc::new(cb),
            rls_mode: std::sync::atomic::AtomicU8::new(RLS_UNKNOWN),
        }
    }

    /// Reads whether row-level security is enabled and caches the answer. Fails closed
    /// (SQLSTATE 42501) when the ledger and the tenant tables disagree; a failure is not
    /// cached. A database without this release's guard function has no RLS.
    async fn read_rls_state(&self) -> std::result::Result<bool, BrainFsError> {
        let guard = self
            .query_rows(
                "SELECT to_regprocedure('_brainfs_assert_rls_consistent()') IS NOT NULL AS present",
                vec![],
            )
            .await?;
        let present = guard
            .first()
            .and_then(|r| r.get("present"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let on = if present {
            let rows = self
                .query_rows("SELECT _brainfs_assert_rls_consistent() AS rls", vec![])
                .await?;
            rows.first()
                .and_then(|r| r.get("rls"))
                .and_then(Value::as_bool)
                .unwrap_or(false)
        } else {
            false
        };
        self.rls_mode.store(
            if on { RLS_ON } else { RLS_OFF },
            std::sync::atomic::Ordering::Release,
        );
        Ok(on)
    }

    /// Whether this store runs the `app_*` RPCs (RLS on) or inline SQL (RLS off), read once.
    async fn rls(&self) -> std::result::Result<bool, BrainFsError> {
        match self.rls_mode.load(std::sync::atomic::Ordering::Acquire) {
            RLS_ON => Ok(true),
            RLS_OFF => Ok(false),
            _ => self.read_rls_state().await,
        }
    }

    async fn query_rows(
        &self,
        sql: &str,
        params: Vec<Value>,
    ) -> std::result::Result<Vec<Value>, BrainFsError> {
        let res = call_js_bridge(
            &self.cb,
            json!({
                "sql": sql,
                "params": params,
            }),
        )
        .await?;
        res.as_array().cloned().ok_or_else(|| {
            BrainFsError::Storage("dbAdapter.query did not return rows array".to_string())
        })
    }

    async fn execute(
        &self,
        sql: &str,
        params: Vec<Value>,
    ) -> std::result::Result<u64, BrainFsError> {
        let rows = self.query_rows(sql, params).await?;
        Ok(rows.len() as u64)
    }

    /// Runs one pin SQL function (`SELECT f(...) AS res`) and returns its envelope. A driver
    /// may return `jsonb` parsed or as text.
    async fn pin_rpc(
        &self,
        sql: &str,
        params: Vec<Value>,
    ) -> std::result::Result<Value, BrainFsError> {
        let rows = self.query_rows(sql, params).await?;
        match rows.first().and_then(|r| r.get("res")) {
            Some(Value::String(s)) => serde_json::from_str::<Value>(s)
                .map_err(|e| BrainFsError::Storage(format!("parse pin call json: {e}"))),
            Some(v) => Ok(v.clone()),
            None => Err(BrainFsError::Storage(
                "pin call returned no row".to_string(),
            )),
        }
    }
}

fn row_str(row: &Value, col: &str) -> String {
    row.get(col)
        .and_then(|v| match v {
            Value::String(s) => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        })
        .unwrap_or_default()
}

fn row_opt_str(row: &Value, col: &str) -> Option<String> {
    row.get(col).and_then(|v| match v {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        other => Some(other.to_string()),
    })
}

fn row_i64(row: &Value, col: &str) -> i64 {
    row.get(col)
        .and_then(|v| match v {
            Value::Number(n) => n.as_i64(),
            Value::String(s) => s.parse::<i64>().ok(),
            _ => None,
        })
        .unwrap_or(0)
}

/// A non-negative integer column; any other value is a storage error, never a default.
fn row_u64_checked(row: &Value, col: &str) -> std::result::Result<u64, BrainFsError> {
    let value = row.get(col);
    value
        .and_then(|v| match v {
            Value::Number(n) => n.as_u64(),
            Value::String(s) => s.parse::<u64>().ok(),
            _ => None,
        })
        .ok_or_else(|| {
            BrainFsError::Storage(format!(
                "column '{col}' holds {} where a non-negative integer was expected",
                value.map_or_else(|| "nothing".to_string(), Value::to_string)
            ))
        })
}

fn row_u64(row: &Value, col: &str) -> u64 {
    row.get(col)
        .and_then(|v| match v {
            Value::Number(n) => n.as_u64().or_else(|| n.as_i64().map(|x| x.max(0) as u64)),
            Value::String(s) => s.parse::<u64>().ok(),
            _ => None,
        })
        .unwrap_or(0)
}

fn row_i32(row: &Value, col: &str) -> i32 {
    row_i64(row, col) as i32
}

fn row_dt(row: &Value, col: &str) -> DateTime<Utc> {
    row.get(col)
        .and_then(Value::as_str)
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.with_timezone(&Utc))
        .unwrap_or_else(Utc::now)
}

fn row_opt_dt(row: &Value, col: &str) -> Option<DateTime<Utc>> {
    row.get(col)
        .and_then(Value::as_str)
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.with_timezone(&Utc))
}

/// A digest batch as one `jsonb` text parameter (the adapter has no array type).
fn shas_param(sorted: &[String]) -> Value {
    json!(serde_json::to_string(sorted).unwrap_or_else(|_| "[]".to_string()))
}

fn row_opt_bytes(row: &Value, col: &str) -> std::result::Result<Option<Vec<u8>>, BrainFsError> {
    let Some(v) = row.get(col) else {
        return Ok(None);
    };
    if v.is_null() {
        return Ok(None);
    }
    if let Some(b64) = v.get("__brainfsB64").and_then(Value::as_str) {
        let b = B64
            .decode(b64)
            .map_err(|e| BrainFsError::Storage(format!("decode bytea column '{col}': {e}")))?;
        return Ok(Some(b));
    }
    if let Some(s) = v.as_str()
        && let Some(hex_s) = s.strip_prefix("\\x")
    {
        if !hex_s.len().is_multiple_of(2) {
            return Err(BrainFsError::Storage(format!(
                "decode hex bytea '{col}': odd hex length"
            )));
        }
        let mut out = Vec::with_capacity(hex_s.len() / 2);
        for i in (0..hex_s.len()).step_by(2) {
            let b = u8::from_str_radix(&hex_s[i..i + 2], 16)
                .map_err(|e| BrainFsError::Storage(format!("decode hex bytea '{col}': {e}")))?;
            out.push(b);
        }
        return Ok(Some(out));
    }
    Ok(None)
}

fn slice_byte_range(bytes: &[u8], range: Option<(u64, u64)>) -> Vec<u8> {
    let Some((start, end_inc)) = range else {
        return bytes.to_vec();
    };
    if bytes.is_empty() || start as usize >= bytes.len() {
        return Vec::new();
    }
    let s = start as usize;
    let e = (end_inc as usize).min(bytes.len() - 1);
    if e < s {
        return Vec::new();
    }
    bytes[s..=e].to_vec()
}

#[async_trait]
impl BrainFsStore for JsDbAdapterStore {
    async fn migrate(&self, with_search: bool) -> std::result::Result<(), BrainFsError> {
        self.migrate_with_options(MigrateOptions {
            with_search,
            with_rls: false,
        })
        .await
    }

    async fn migrate_with_options(
        &self,
        opts: MigrateOptions,
    ) -> std::result::Result<(), BrainFsError> {
        // One DO statement: atomic on a single pooled connection, even through dbAdapter.query.
        self.execute(&build_migration_script(opts), Vec::new())
            .await?;
        // A migrate can turn RLS on: refresh the cached mode.
        self.read_rls_state().await?;
        Ok(())
    }

    async fn ensure_workspace(
        &self,
        workspace_id: &str,
        max_bytes: u64,
    ) -> std::result::Result<WorkspaceStat, BrainFsError> {
        retry_on_rls_switch!(
            self.ensure_workspace_once(workspace_id, max_bytes),
            self.read_rls_state()
        )
    }

    async fn get_workspace(
        &self,
        workspace_id: &str,
    ) -> std::result::Result<Option<WorkspaceStat>, BrainFsError> {
        retry_on_rls_switch!(self.get_workspace_once(workspace_id), self.read_rls_state())
    }

    async fn stage_blob(
        &self,
        workspace_id: &str,
        bytes: &[u8],
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> std::result::Result<BlobInfo, BrainFsError> {
        retry_on_rls_switch!(
            self.stage_blob_once(workspace_id, bytes, object_store),
            self.read_rls_state()
        )
    }

    async fn inspect_blob(
        &self,
        workspace_id: &str,
        sha256: &str,
    ) -> std::result::Result<Option<BlobInfo>, BrainFsError> {
        retry_on_rls_switch!(
            self.inspect_blob_once(workspace_id, sha256),
            self.read_rls_state()
        )
    }

    async fn max_checkpoint_seq(
        &self,
        workspace_id: &str,
        session_id: &str,
        turn_id: &str,
    ) -> std::result::Result<i32, BrainFsError> {
        retry_on_rls_switch!(
            self.max_checkpoint_seq_once(workspace_id, session_id, turn_id),
            self.read_rls_state()
        )
    }

    async fn read_blob_authorized(
        &self,
        workspace_id: &str,
        sha256: &str,
        range: Option<(u64, u64)>,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> std::result::Result<Vec<u8>, BrainFsError> {
        retry_on_rls_switch!(
            self.read_blob_authorized_once(workspace_id, sha256, range, object_store),
            self.read_rls_state()
        )
    }

    async fn get_file(
        &self,
        workspace_id: &str,
        rel_path: &str,
    ) -> std::result::Result<Option<FileEntry>, BrainFsError> {
        retry_on_rls_switch!(
            self.get_file_once(workspace_id, rel_path),
            self.read_rls_state()
        )
    }

    async fn list_files(
        &self,
        workspace_id: &str,
        rel_prefix: Option<&str>,
    ) -> std::result::Result<Vec<FileEntry>, BrainFsError> {
        retry_on_rls_switch!(
            self.list_files_once(workspace_id, rel_prefix),
            self.read_rls_state()
        )
    }

    async fn commit_turn(
        &self,
        input: CommitTurnInput,
    ) -> std::result::Result<CommitTurnOutcome, BrainFsError> {
        let mutations_str = serde_json::to_string(&input.mutations)
            .map_err(|e| BrainFsError::Storage(format!("serialize mutations failed: {e}")))?;
        let base_cid_val = match input.base_commit_id {
            Some(cid) => json!(cid.to_string()),
            None => Value::Null,
        };
        let rows = self
            .query_rows(
                "SELECT app_commit_fs_turn($1, $2, $3, $4::int4, $5::bool, $6, $7::bigint, $8::jsonb, $9::bigint) AS res",
                vec![
                    json!(input.workspace_id),
                    json!(input.session_id),
                    json!(input.turn_id),
                    json!(input.checkpoint_seq),
                    json!(input.is_checkpoint),
                    json!(input.message),
                    json!(input.default_max_bytes.to_string()),
                    json!(mutations_str),
                    base_cid_val,
                ],
            )
            .await?;
        let r = rows
            .first()
            .ok_or_else(|| BrainFsError::Storage("app_commit_fs_turn returned 0 rows".into()))?;
        let res_val = match r.get("res") {
            Some(Value::String(s)) => serde_json::from_str::<Value>(s)
                .map_err(|e| BrainFsError::Storage(format!("parse commit json: {e}")))?,
            Some(v) => v.clone(),
            None => Value::Null,
        };
        parse_commit_rpc_result(res_val)
    }

    async fn pin_blobs(
        &self,
        workspace_id: &str,
        scope_id: &str,
        sha256s: &[String],
    ) -> std::result::Result<PinResult, BrainFsError> {
        validate_scope(scope_id)?;
        let sorted = validate_batch(sha256s)?;
        if sorted.is_empty() {
            return Ok(PinResult::default());
        }
        let res = self
            .pin_rpc(
                "SELECT app_pin_blobs($1, $2, ARRAY(SELECT jsonb_array_elements_text($3::jsonb))) AS res",
                vec![json!(workspace_id), json!(scope_id), shas_param(&sorted)],
            )
            .await?;
        parse_pin_result(&res)
    }

    async fn unpin_blobs(
        &self,
        scope_id: &str,
        sha256s: &[String],
    ) -> std::result::Result<u64, BrainFsError> {
        validate_scope(scope_id)?;
        let sorted = validate_batch(sha256s)?;
        if sorted.is_empty() {
            return Ok(0);
        }
        let res = self
            .pin_rpc(
                "SELECT app_unpin_blobs($1, ARRAY(SELECT jsonb_array_elements_text($2::jsonb))) AS res",
                vec![json!(scope_id), shas_param(&sorted)],
            )
            .await?;
        envelope_count(&res, "unpinned")
    }

    async fn unpin_scope(&self, scope_id: &str) -> std::result::Result<u64, BrainFsError> {
        validate_scope(scope_id)?;
        // The first call fixes the cutoff; later calls pass it back, so the loop removes only
        // the pins the scope held when it started and ends (R5).
        let mut total = 0u64;
        let mut before: Option<String> = None;
        loop {
            let res = self
                .pin_rpc(
                    "SELECT app_unpin_scope($1, $2::int4, $3::text) AS res",
                    vec![
                        json!(scope_id),
                        json!(UNPIN_SCOPE_BATCH.to_string()),
                        json!(before),
                    ],
                )
                .await?;
            let removed = envelope_count(&res, "unpinned")?;
            total += removed;
            // A call removes every pin of its page under the scope lock, so a short page means
            // no pin at or before the cutoff is left.
            if removed < UNPIN_SCOPE_BATCH as u64 {
                return Ok(total);
            }
            before = Some(envelope_before(&res)?);
        }
    }

    async fn list_pinned_blobs(
        &self,
        scope_id: &str,
        after: Option<&str>,
        limit: Option<u32>,
    ) -> std::result::Result<Vec<PinnedBlob>, BrainFsError> {
        validate_scope(scope_id)?;
        let limit = validate_list_args(after, limit)?;
        let res = self
            .pin_rpc(
                "SELECT app_list_pinned_blobs($1, $2, $3::int4) AS res",
                vec![json!(scope_id), json!(after), json!(limit.to_string())],
            )
            .await?;
        parse_pinned_list(&res)
    }

    async fn stage_pinned_blobs(
        &self,
        workspace_id: &str,
        scope_id: &str,
        sha256s: &[String],
    ) -> std::result::Result<u64, BrainFsError> {
        validate_scope(scope_id)?;
        let sorted = validate_batch(sha256s)?;
        if sorted.is_empty() {
            return Ok(0);
        }
        let res = self
            .pin_rpc(
                "SELECT app_stage_pinned_blobs($1, $2, ARRAY(SELECT jsonb_array_elements_text($3::jsonb))) AS res",
                vec![json!(workspace_id), json!(scope_id), shas_param(&sorted)],
            )
            .await?;
        envelope_count(&res, "staged")
    }

    async fn read_pinned_blob(
        &self,
        scope_id: &str,
        sha256: &str,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> std::result::Result<Vec<u8>, BrainFsError> {
        retry_on_rls_switch!(
            self.read_pinned_blob_once(scope_id, sha256, object_store),
            self.read_rls_state()
        )
    }

    async fn gc_blobs(
        &self,
        workspace_id: &str,
        retain_commits: usize,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> std::result::Result<GcResult, BrainFsError> {
        let rows = self
            .query_rows(
                "SELECT to_json(app_gc_prune_and_collect($1, $2::bigint)) AS candidates",
                vec![json!(workspace_id), json!(retain_commits.to_string())],
            )
            .await?;
        let candidates: Vec<String> = match rows.first().and_then(|r| r.get("candidates")) {
            Some(Value::Array(items)) => items
                .iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect(),
            Some(Value::String(raw)) => serde_json::from_str(raw)
                .map_err(|e| BrainFsError::Storage(format!("parse gc candidates: {e}")))?,
            _ => Vec::new(),
        };
        let allow_external = object_store.is_some();
        let mut deleted_blobs = Vec::new();
        for sha in candidates {
            let claimed = self
                .query_rows(
                    "SELECT storage_key FROM app_gc_claim_blob($1, $2, $3::bool)",
                    vec![json!(workspace_id), json!(sha), json!(allow_external)],
                )
                .await?;
            let Some(row) = claimed.first() else {
                continue;
            };
            let claimed_key = row_opt_str(row, "storage_key");
            if let Some(ref key) = claimed_key
                && let Some(store) = object_store
                && let Err(err) = store.delete(key).await
            {
                let _ = self
                    .query_rows(
                        "SELECT app_gc_finish_blob($1, $2, $3, false) AS deleted",
                        vec![json!(workspace_id), json!(sha), json!(claimed_key)],
                    )
                    .await;
                return Err(err);
            }
            let done = self
                .query_rows(
                    "SELECT app_gc_finish_blob($1, $2, $3, true) AS deleted",
                    vec![json!(workspace_id), json!(sha), json!(claimed_key)],
                )
                .await?;
            if done
                .first()
                .and_then(|r| r.get("deleted"))
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                deleted_blobs.push(sha);
            }
        }
        Ok(GcResult { deleted_blobs })
    }

    async fn acquire_claims(
        &self,
        workspace_id: &str,
        session_id: &str,
        patterns: &[String],
        ttl_secs: u64,
    ) -> std::result::Result<Vec<PathClaim>, BrainFsError> {
        let norm_patterns: Vec<String> = patterns
            .iter()
            .map(|p| normalize_claim_pattern(p))
            .collect::<std::result::Result<_, _>>()?;
        let pat_json = serde_json::to_string(&norm_patterns).unwrap_or_else(|_| "[]".to_string());
        let rows = self
            .query_rows(
                "SELECT app_acquire_fs_claims($1, $2, $3::jsonb, $4::bigint) AS res",
                vec![
                    json!(workspace_id),
                    json!(session_id),
                    json!(pat_json),
                    json!(ttl_secs.max(1).to_string()),
                ],
            )
            .await?;
        let r = rows
            .first()
            .ok_or_else(|| BrainFsError::Storage("app_acquire_fs_claims returned 0 rows".into()))?;
        let res_val = match r.get("res") {
            Some(Value::String(s)) => serde_json::from_str::<Value>(s)
                .map_err(|e| BrainFsError::Storage(format!("parse claims json: {e}")))?,
            Some(v) => v.clone(),
            None => Value::Null,
        };
        if !res_val.get("ok").and_then(Value::as_bool).unwrap_or(false) {
            return Err(BrainFsError::PathClaimed {
                path: res_val
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                session_id: res_val
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                pattern: res_val
                    .get("pattern")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            });
        }
        let arr = res_val
            .get("claims")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut created = Vec::with_capacity(arr.len());
        for item in &arr {
            let cid = Uuid::parse_str(&row_str(item, "claimId")).unwrap_or_else(|_| Uuid::new_v4());
            created.push(PathClaim {
                claim_id: cid,
                workspace_id: row_str(item, "workspaceId"),
                session_id: row_str(item, "sessionId"),
                pattern: row_str(item, "pattern"),
                expires_at: row_dt(item, "expiresAt"),
                created_at: row_dt(item, "createdAt"),
            });
        }
        Ok(created)
    }

    async fn release_claim(
        &self,
        workspace_id: &str,
        claim_id: Uuid,
        session_id: Option<&str>,
    ) -> std::result::Result<bool, BrainFsError> {
        retry_on_rls_switch!(
            self.release_claim_once(workspace_id, claim_id, session_id),
            self.read_rls_state()
        )
    }

    async fn list_active_claims(
        &self,
        workspace_id: &str,
    ) -> std::result::Result<Vec<PathClaim>, BrainFsError> {
        retry_on_rls_switch!(
            self.list_active_claims_once(workspace_id),
            self.read_rls_state()
        )
    }

    async fn list_commits(
        &self,
        workspace_id: &str,
        limit: usize,
    ) -> std::result::Result<Vec<CommitSummary>, BrainFsError> {
        retry_on_rls_switch!(
            self.list_commits_once(workspace_id, limit),
            self.read_rls_state()
        )
    }

    async fn file_history(
        &self,
        workspace_id: &str,
        rel_path: &str,
        limit: usize,
    ) -> std::result::Result<Vec<FileRevision>, BrainFsError> {
        retry_on_rls_switch!(
            self.file_history_once(workspace_id, rel_path, limit),
            self.read_rls_state()
        )
    }

    async fn commit_changes(
        &self,
        workspace_id: &str,
        commit_id: i64,
    ) -> std::result::Result<Vec<CommitChange>, BrainFsError> {
        retry_on_rls_switch!(
            self.commit_changes_once(workspace_id, commit_id),
            self.read_rls_state()
        )
    }

    async fn commits_since(
        &self,
        workspace_id: &str,
        since_commit_id: i64,
        limit: usize,
    ) -> std::result::Result<Vec<CommitEvent>, BrainFsError> {
        retry_on_rls_switch!(
            self.commits_since_once(workspace_id, since_commit_id, limit),
            self.read_rls_state()
        )
    }

    async fn upsert_gateway_session(
        &self,
        workspace_id: &str,
        session_id: &str,
        max_expires_at: DateTime<Utc>,
    ) -> std::result::Result<GatewaySessionRecord, BrainFsError> {
        retry_on_rls_switch!(
            self.upsert_gateway_session_once(workspace_id, session_id, max_expires_at),
            self.read_rls_state()
        )
    }

    async fn get_gateway_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> std::result::Result<Option<GatewaySessionRecord>, BrainFsError> {
        retry_on_rls_switch!(
            self.get_gateway_session_once(workspace_id, session_id),
            self.read_rls_state()
        )
    }

    async fn revoke_gateway_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> std::result::Result<bool, BrainFsError> {
        retry_on_rls_switch!(
            self.revoke_gateway_session_once(workspace_id, session_id),
            self.read_rls_state()
        )
    }

    async fn index_file_chunks(
        &self,
        workspace_id: &str,
        rel_path: &str,
        sha256: &str,
        chunks: &[ChunkInput],
    ) -> std::result::Result<(), BrainFsError> {
        let mut payload = Vec::with_capacity(chunks.len());
        for ch in chunks {
            let emb_lit = match &ch.embedding {
                Some(raw_emb) => {
                    let norm = normalize_embedding_1536(raw_emb)?;
                    Some(format_pgvector_literal(&norm))
                }
                None => None,
            };
            payload.push(json!({
                "chunkIndex": ch.chunk_index,
                "content": ch.content,
                "embedding": emb_lit,
            }));
        }
        let payload_json = serde_json::to_string(&payload).unwrap_or_else(|_| "[]".to_string());
        let _ = self
            .execute(
                "SELECT app_index_file_chunks(
                   $1, $2, $3,
                   ARRAY(SELECT (e.value->>'chunkIndex')::int4 FROM jsonb_array_elements($4::jsonb) WITH ORDINALITY e(value, ord) ORDER BY e.ord),
                   ARRAY(SELECT e.value->>'content' FROM jsonb_array_elements($4::jsonb) WITH ORDINALITY e(value, ord) ORDER BY e.ord),
                   ARRAY(SELECT e.value->>'embedding' FROM jsonb_array_elements($4::jsonb) WITH ORDINALITY e(value, ord) ORDER BY e.ord)
                 )",
                vec![
                    json!(workspace_id),
                    json!(rel_path),
                    json!(sha256),
                    json!(payload_json),
                ],
            )
            .await?;
        Ok(())
    }

    async fn search_hybrid(
        &self,
        workspace_id: &str,
        query: &str,
        embedding: Option<&[f32]>,
        limit: usize,
        scope: &SearchScope,
    ) -> std::result::Result<Vec<SearchHit>, BrainFsError> {
        retry_on_rls_switch!(
            self.search_hybrid_once(workspace_id, query, embedding, limit, scope),
            self.read_rls_state()
        )
    }
}

/// The RLS-off/RLS-on bodies of the store methods; each trait method retries once on the
/// RPC path when a stale inline statement meets row-level security.
impl JsDbAdapterStore {
    async fn ensure_workspace_once(
        &self,
        workspace_id: &str,
        max_bytes: u64,
    ) -> std::result::Result<WorkspaceStat, BrainFsError> {
        let sql = if self.rls().await? {
            "SELECT workspace_id, max_bytes, used_bytes, head_commit_id, pruned_through_commit_id, to_json(updated_at)#>>'{}' AS updated_at
             FROM app_ensure_workspace($1, $2::bigint)"
        } else {
            "INSERT INTO fs_workspaces (workspace_id, max_bytes)
             SELECT $1::text, $2::bigint WHERE _brainfs_inline_mode()
             ON CONFLICT (workspace_id) DO UPDATE SET max_bytes = fs_workspaces.max_bytes
             RETURNING workspace_id, max_bytes, used_bytes, head_commit_id, pruned_through_commit_id, to_json(updated_at)#>>'{}' AS updated_at"
        };
        let rows = self
            .query_rows(sql, vec![json!(workspace_id), json!(max_bytes.to_string())])
            .await?;
        let r = rows
            .first()
            .ok_or_else(|| BrainFsError::Storage("ensure_workspace returned 0 rows".into()))?;
        Ok(WorkspaceStat {
            workspace_id: row_str(r, "workspace_id"),
            max_bytes: row_u64(r, "max_bytes"),
            used_bytes: row_u64(r, "used_bytes"),
            head_commit_id: row_i64(r, "head_commit_id"),
            pruned_through_commit_id: row_i64(r, "pruned_through_commit_id"),
            updated_at: row_dt(r, "updated_at"),
        })
    }

    async fn get_workspace_once(
        &self,
        workspace_id: &str,
    ) -> std::result::Result<Option<WorkspaceStat>, BrainFsError> {
        let sql = if self.rls().await? {
            "SELECT workspace_id, max_bytes, used_bytes, head_commit_id, pruned_through_commit_id, to_json(updated_at)#>>'{}' AS updated_at
             FROM app_get_workspace($1)"
        } else {
            "SELECT workspace_id, max_bytes, used_bytes, head_commit_id, pruned_through_commit_id, to_json(updated_at)#>>'{}' AS updated_at
             FROM fs_workspaces WHERE _brainfs_inline_mode() AND workspace_id = $1"
        };
        let rows = self.query_rows(sql, vec![json!(workspace_id)]).await?;
        Ok(rows.first().map(|r| WorkspaceStat {
            workspace_id: row_str(r, "workspace_id"),
            max_bytes: row_u64(r, "max_bytes"),
            used_bytes: row_u64(r, "used_bytes"),
            head_commit_id: row_i64(r, "head_commit_id"),
            pruned_through_commit_id: row_i64(r, "pruned_through_commit_id"),
            updated_at: row_dt(r, "updated_at"),
        }))
    }

    async fn stage_blob_once(
        &self,
        workspace_id: &str,
        bytes: &[u8],
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> std::result::Result<BlobInfo, BrainFsError> {
        let digest = sha256_hex(bytes);
        let byte_size = bytes.len() as u64;
        if !self.rls().await? {
            return self
                .stage_blob_inline_sql(workspace_id, bytes, object_store, digest, byte_size)
                .await;
        }
        if bytes.len() <= K1_INLINE_BLOB_THRESHOLD {
            let rows = self
                .query_rows(
                    "SELECT app_stage_inline_blob($1, $2, $3) AS ws_refs",
                    vec![
                        json!(workspace_id),
                        json!(digest),
                        json!({ "__brainfsB64": B64.encode(bytes) }),
                    ],
                )
                .await?;
            return Ok(BlobInfo {
                sha256: digest,
                byte_size,
                inline_bytes: bytes.len(),
                storage_key: None,
                ref_count: rows.first().map_or(0, |r| row_i64(r, "ws_refs")),
            });
        }
        let Some(store) = object_store else {
            return Err(BrainFsError::Storage(format!(
                "blob '{digest}' ({byte_size} bytes) exceeds inline threshold {} and no objectStore is configured",
                K1_INLINE_BLOB_THRESHOLD
            )));
        };
        let rows = self
            .query_rows(
                "SELECT target_storage_key, is_gc_locked, ws_refs
                 FROM app_stage_object_blob_prep($1, $2, $3::bigint, $4)",
                vec![
                    json!(workspace_id),
                    json!(digest),
                    json!(byte_size.to_string()),
                    json!(digest),
                ],
            )
            .await?;
        let r = rows.first().ok_or_else(|| {
            BrainFsError::Storage("app_stage_object_blob_prep returned 0 rows".into())
        })?;
        let existing_key = row_opt_str(r, "target_storage_key");
        let is_gc_locked = r
            .get("is_gc_locked")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let ws_refs = row_i64(r, "ws_refs");
        let final_key = if is_gc_locked {
            let fresh_key = format!("{digest}-{}", uuid::Uuid::new_v4().simple());
            store.put(&fresh_key, bytes).await?;
            self.execute(
                "SELECT app_rotate_gc_locked_blob($1, $2, $3::bigint, $4)",
                vec![
                    json!(workspace_id),
                    json!(digest),
                    json!(byte_size.to_string()),
                    json!(fresh_key),
                ],
            )
            .await?;
            fresh_key
        } else {
            let key = existing_key.unwrap_or_else(|| digest.clone());
            store.put(&key, bytes).await?;
            key
        };
        self.execute(
            "SELECT app_authorize_workspace_blob($1, $2)",
            vec![json!(workspace_id), json!(digest)],
        )
        .await?;
        Ok(BlobInfo {
            sha256: digest,
            byte_size,
            inline_bytes: 0,
            storage_key: Some(final_key),
            ref_count: ws_refs,
        })
    }

    async fn inspect_blob_once(
        &self,
        workspace_id: &str,
        sha256: &str,
    ) -> std::result::Result<Option<BlobInfo>, BrainFsError> {
        let sql = if self.rls().await? {
            "SELECT sha256, byte_size, inline_bytes, storage_key, ws_refs AS ref_count
             FROM app_inspect_blob($1, $2)"
        } else {
            "SELECT b.sha256,
                    b.byte_size,
                    COALESCE(octet_length(b.content), 0) AS inline_bytes,
                    b.storage_key,
                    (
                      (SELECT count(*) FROM fs_files f WHERE f.workspace_id = $1 AND f.sha256 = $2)
                      + (
                        SELECT count(*) FROM (
                          SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.sha256 IS NOT NULL AND cc.sha256 = $2
                          UNION
                          SELECT cc.commit_id, cc.path FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = $2
                        ) u
                      )
                    ) AS ref_count
             FROM fs_blobs b
             WHERE _brainfs_inline_mode()
               AND b.sha256 = $2
               AND b.gc_locked_until IS NULL
               AND (
                 EXISTS (SELECT 1 FROM fs_workspace_blobs wb WHERE wb.workspace_id = $1 AND wb.sha256 = $2)
                 OR EXISTS (SELECT 1 FROM fs_files f WHERE f.workspace_id = $1 AND f.sha256 = $2)
                 OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.sha256 IS NOT NULL AND cc.sha256 = $2)
                 OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = $2)
               )"
        };
        let rows = self
            .query_rows(sql, vec![json!(workspace_id), json!(sha256)])
            .await?;
        Ok(rows.first().map(|r| BlobInfo {
            sha256: row_str(r, "sha256"),
            byte_size: row_u64(r, "byte_size"),
            inline_bytes: row_u64(r, "inline_bytes") as usize,
            storage_key: row_opt_str(r, "storage_key"),
            ref_count: row_i64(r, "ref_count"),
        }))
    }

    async fn max_checkpoint_seq_once(
        &self,
        workspace_id: &str,
        session_id: &str,
        turn_id: &str,
    ) -> std::result::Result<i32, BrainFsError> {
        let sql = if self.rls().await? {
            "SELECT app_max_checkpoint_seq($1, $2, $3) AS max_seq"
        } else {
            "SELECT COALESCE(MAX(checkpoint_seq), 0) AS max_seq
             FROM fs_commits
             WHERE _brainfs_inline_mode() AND workspace_id = $1 AND session_id = $2 AND turn_id = $3"
        };
        let rows = self
            .query_rows(
                sql,
                vec![json!(workspace_id), json!(session_id), json!(turn_id)],
            )
            .await?;
        Ok(rows.first().map_or(0, |r| row_i32(r, "max_seq")))
    }

    async fn read_blob_authorized_once(
        &self,
        workspace_id: &str,
        sha256: &str,
        range: Option<(u64, u64)>,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> std::result::Result<Vec<u8>, BrainFsError> {
        let sql = if self.rls().await? {
            "SELECT byte_size, content, storage_key
             FROM app_read_blob_slice($1, $2, NULL::int4, NULL::int4)"
        } else {
            "SELECT b.byte_size, b.content, b.storage_key
             FROM fs_blobs b
             WHERE _brainfs_inline_mode()
               AND b.sha256 = $2
               AND b.gc_locked_until IS NULL
               AND (
                 EXISTS (SELECT 1 FROM fs_files f WHERE f.workspace_id = $1 AND f.sha256 = $2)
                 OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.sha256 IS NOT NULL AND cc.sha256 = $2)
                 OR EXISTS (SELECT 1 FROM fs_commit_changes cc WHERE cc.workspace_id = $1 AND cc.previous_sha256 IS NOT NULL AND cc.previous_sha256 = $2)
               )"
        };
        let rows = self
            .query_rows(sql, vec![json!(workspace_id), json!(sha256)])
            .await?;
        let Some(r) = rows.first() else {
            return Err(BrainFsError::NotFound {
                path: format!("blob:{sha256}"),
            });
        };
        if let Some(inline) = row_opt_bytes(r, "content")? {
            if range.is_none() && sha256_hex(&inline) != sha256 {
                return Err(BrainFsError::Storage(format!(
                    "integrity mismatch reading inline blob '{sha256}'"
                )));
            }
            return Ok(slice_byte_range(&inline, range));
        }
        let Some(key) = row_opt_str(r, "storage_key") else {
            return Err(BrainFsError::Storage(format!(
                "blob '{sha256}' has neither inline content nor storage_key"
            )));
        };
        let Some(store) = object_store else {
            return Err(BrainFsError::Storage(format!(
                "blob '{sha256}' requires objectStore to hydrate key '{key}'"
            )));
        };
        let Some(data) = store.get(&key, range).await? else {
            return Err(BrainFsError::NotFound {
                path: format!("blob:{sha256}"),
            });
        };
        if range.is_none() && sha256_hex(&data) != sha256 {
            return Err(BrainFsError::Storage(format!(
                "integrity mismatch reading object-store blob '{sha256}'"
            )));
        }
        Ok(data)
    }

    async fn get_file_once(
        &self,
        workspace_id: &str,
        rel_path: &str,
    ) -> std::result::Result<Option<FileEntry>, BrainFsError> {
        let sql = if self.rls().await? {
            "SELECT workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, to_json(updated_at)#>>'{}' AS updated_at
             FROM app_get_files_batch($1, ARRAY[$2::text])"
        } else {
            "SELECT workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id, to_json(updated_at)#>>'{}' AS updated_at
             FROM fs_files WHERE _brainfs_inline_mode() AND workspace_id = $1 AND path = $2"
        };
        let rows = self
            .query_rows(sql, vec![json!(workspace_id), json!(rel_path)])
            .await?;
        Ok(rows.first().map(|r| FileEntry {
            workspace_id: row_str(r, "workspace_id"),
            path: row_str(r, "path"),
            sha256: row_str(r, "sha256"),
            byte_size: row_u64(r, "byte_size"),
            mode: row_i32(r, "mode"),
            symlink_target: row_opt_str(r, "symlink_target"),
            commit_id: row_i64(r, "commit_id"),
            updated_at: row_dt(r, "updated_at"),
        }))
    }

    async fn list_files_once(
        &self,
        workspace_id: &str,
        rel_prefix: Option<&str>,
    ) -> std::result::Result<Vec<FileEntry>, BrainFsError> {
        let rls = self.rls().await?;
        let rows = match rel_prefix {
            Some(prefix) if !prefix.is_empty() => {
                let exact = prefix.trim_end_matches('/').to_string();
                let sql = if rls {
                    "SELECT $1::text AS workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id,
                            to_json(updated_at)#>>'{}' AS updated_at
                     FROM app_list_files($1, $2, $3, $4)"
                } else {
                    "(SELECT workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id,
                             to_json(updated_at)#>>'{}' AS updated_at
                      FROM fs_files
                      WHERE _brainfs_inline_mode() AND workspace_id = $1 AND path = $2)
                     UNION ALL
                     (SELECT workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id,
                             to_json(updated_at)#>>'{}' AS updated_at
                      FROM fs_files
                      WHERE _brainfs_inline_mode() AND workspace_id = $1 AND path ~>=~ $3 AND path ~<~ $4
                      ORDER BY path USING ~<~)"
                };
                self.query_rows(
                    sql,
                    vec![
                        json!(workspace_id),
                        json!(exact),
                        json!(format!("{exact}/")),
                        json!(format!("{exact}0")),
                    ],
                )
                .await?
            }
            _ => {
                let sql = if rls {
                    "SELECT $1::text AS workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id,
                            to_json(updated_at)#>>'{}' AS updated_at
                     FROM app_list_files($1, NULL, NULL, NULL)"
                } else {
                    "SELECT workspace_id, path, sha256, byte_size, mode, symlink_target, commit_id,
                            to_json(updated_at)#>>'{}' AS updated_at
                     FROM fs_files
                     WHERE _brainfs_inline_mode() AND workspace_id = $1
                     ORDER BY path USING ~<~"
                };
                self.query_rows(sql, vec![json!(workspace_id)]).await?
            }
        };
        Ok(rows
            .iter()
            .map(|r| FileEntry {
                workspace_id: row_str(r, "workspace_id"),
                path: row_str(r, "path"),
                sha256: row_str(r, "sha256"),
                byte_size: row_u64(r, "byte_size"),
                mode: row_i32(r, "mode"),
                symlink_target: row_opt_str(r, "symlink_target"),
                commit_id: row_i64(r, "commit_id"),
                updated_at: row_dt(r, "updated_at"),
            })
            .collect())
    }

    async fn read_pinned_blob_once(
        &self,
        scope_id: &str,
        sha256: &str,
        object_store: Option<&dyn ObjectStoreBackend>,
    ) -> std::result::Result<Vec<u8>, BrainFsError> {
        validate_scope(scope_id)?;
        validate_digest(sha256)?;
        let sql = if self.rls().await? {
            "SELECT byte_size, content, storage_key FROM app_read_pinned_blob($1, $2)"
        } else {
            "SELECT b.byte_size, b.content, b.storage_key
             FROM fs_blobs b
             JOIN fs_blob_pins p ON p.sha256 = b.sha256
             WHERE _brainfs_inline_mode() AND p.scope_id = $1 AND b.sha256 = $2 AND b.gc_locked_until IS NULL"
        };
        let rows = self
            .query_rows(sql, vec![json!(scope_id), json!(sha256)])
            .await?;
        let Some(r) = rows.first() else {
            return Err(blob_not_found(vec![sha256.to_string()]));
        };
        read_pinned_bytes(
            sha256,
            row_u64_checked(r, "byte_size")?,
            row_opt_bytes(r, "content")?,
            row_opt_str(r, "storage_key"),
            object_store,
        )
        .await
    }

    async fn release_claim_once(
        &self,
        workspace_id: &str,
        claim_id: Uuid,
        session_id: Option<&str>,
    ) -> std::result::Result<bool, BrainFsError> {
        let rls = self.rls().await?;
        // RLS off: dev's DELETE ... RETURNING, a plain statement that an adapter may wrap.
        let sql = if rls {
            "SELECT app_release_claim($1, $2::uuid, $3) AS released"
        } else {
            "DELETE FROM fs_path_claims
             WHERE _brainfs_inline_mode() AND workspace_id = $1 AND claim_id = $2::uuid
               AND ($3::text IS NULL OR session_id = $3::text)
             RETURNING claim_id::text AS claim_id"
        };
        let rows = self
            .query_rows(
                sql,
                vec![
                    json!(workspace_id),
                    json!(claim_id.to_string()),
                    json!(session_id),
                ],
            )
            .await?;
        if rls {
            Ok(rows.first().is_some_and(|r| row_i64(r, "released") > 0))
        } else {
            Ok(!rows.is_empty())
        }
    }

    async fn list_active_claims_once(
        &self,
        workspace_id: &str,
    ) -> std::result::Result<Vec<PathClaim>, BrainFsError> {
        let sql = if self.rls().await? {
            "SELECT claim_id::text AS claim_id, workspace_id, session_id, pattern,
                    to_json(expires_at)#>>'{}' AS expires_at,
                    to_json(created_at)#>>'{}' AS created_at
             FROM app_list_active_claims($1)"
        } else {
            "SELECT claim_id::text AS claim_id, workspace_id, session_id, pattern,
                    to_json(expires_at)#>>'{}' AS expires_at,
                    to_json(created_at)#>>'{}' AS created_at
             FROM fs_path_claims
             WHERE _brainfs_inline_mode() AND workspace_id = $1 AND expires_at > now()
             ORDER BY created_at ASC"
        };
        let rows = self.query_rows(sql, vec![json!(workspace_id)]).await?;
        Ok(rows
            .iter()
            .map(|r| PathClaim {
                claim_id: Uuid::parse_str(&row_str(r, "claim_id"))
                    .unwrap_or_else(|_| Uuid::new_v4()),
                workspace_id: row_str(r, "workspace_id"),
                session_id: row_str(r, "session_id"),
                pattern: row_str(r, "pattern"),
                expires_at: row_dt(r, "expires_at"),
                created_at: row_dt(r, "created_at"),
            })
            .collect())
    }

    async fn list_commits_once(
        &self,
        workspace_id: &str,
        limit: usize,
    ) -> std::result::Result<Vec<CommitSummary>, BrainFsError> {
        let sql = if self.rls().await? {
            "SELECT commit_id, workspace_id, parent_commit_id, session_id, turn_id,
                    checkpoint_seq, is_checkpoint, superseded_by, message,
                    to_json(created_at)#>>'{}' AS created_at
             FROM app_list_commits($1, $2::bigint)"
        } else {
            "SELECT commit_id, workspace_id, parent_commit_id, session_id, turn_id,
                    checkpoint_seq, is_checkpoint, superseded_by, message,
                    to_json(created_at)#>>'{}' AS created_at
             FROM fs_commits
             WHERE _brainfs_inline_mode() AND workspace_id = $1 AND superseded_by IS NULL
             ORDER BY commit_id DESC LIMIT $2::bigint"
        };
        let rows = self
            .query_rows(
                sql,
                vec![json!(workspace_id), json!(limit.max(1).to_string())],
            )
            .await?;
        Ok(rows
            .iter()
            .map(|r| CommitSummary {
                commit_id: row_i64(r, "commit_id"),
                workspace_id: row_str(r, "workspace_id"),
                parent_commit_id: row_i64(r, "parent_commit_id"),
                session_id: row_str(r, "session_id"),
                turn_id: row_str(r, "turn_id"),
                checkpoint_seq: row_i32(r, "checkpoint_seq"),
                is_checkpoint: r
                    .get("is_checkpoint")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                superseded_by: r.get("superseded_by").and_then(|v| {
                    if v.is_null() {
                        None
                    } else {
                        Some(row_i64(r, "superseded_by"))
                    }
                }),
                message: row_str(r, "message"),
                created_at: row_dt(r, "created_at"),
            })
            .collect())
    }

    async fn file_history_once(
        &self,
        workspace_id: &str,
        rel_path: &str,
        limit: usize,
    ) -> std::result::Result<Vec<FileRevision>, BrainFsError> {
        // The inline join matches on (workspace_id, commit_id), as the RPC does.
        let sql = if self.rls().await? {
            "SELECT commit_id, path, previous_path, op, sha256, byte_size, mode, message,
                    to_json(created_at)#>>'{}' AS created_at
             FROM app_file_history_page($1, $2, $3::bigint, $4::bigint)"
        } else {
            "SELECT cc.commit_id, cc.path, cc.previous_path, cc.op, cc.sha256,
                    cc.byte_size, cc.mode, c.message, to_json(c.created_at)#>>'{}' AS created_at
             FROM fs_commit_changes cc
             JOIN fs_commits c ON c.workspace_id = cc.workspace_id AND c.commit_id = cc.commit_id
             WHERE _brainfs_inline_mode() AND cc.workspace_id = $1 AND cc.path = $2
               AND cc.commit_id < $3::bigint
               AND (
                 c.superseded_by IS NULL
                 OR NOT EXISTS (
                   SELECT 1 FROM fs_commit_changes cc2
                   WHERE cc2.workspace_id = cc.workspace_id
                     AND cc2.commit_id = c.superseded_by
                     AND cc2.path = cc.path
                 )
               )
             ORDER BY cc.commit_id DESC LIMIT $4::bigint"
        };
        let mut current = rel_path.to_string();
        let mut before_commit = i64::MAX;
        let mut out = Vec::new();
        while out.len() < limit.max(1) {
            let rem = (limit.max(1) - out.len()) as i64;
            let rows = self
                .query_rows(
                    sql,
                    vec![
                        json!(workspace_id),
                        json!(current),
                        json!(before_commit.to_string()),
                        json!(rem.to_string()),
                    ],
                )
                .await?;
            if rows.is_empty() {
                break;
            }
            let mut next_hop = None;
            for r in &rows {
                let rev = FileRevision {
                    commit_id: row_i64(r, "commit_id"),
                    path: row_str(r, "path"),
                    previous_path: row_opt_str(r, "previous_path"),
                    op: row_str(r, "op"),
                    sha256: row_opt_str(r, "sha256"),
                    byte_size: row_u64(r, "byte_size"),
                    mode: row_i32(r, "mode"),
                    message: row_str(r, "message"),
                    created_at: row_dt(r, "created_at"),
                };
                let cid = rev.commit_id;
                let prev_opt = rev.previous_path.clone();
                out.push(rev);
                if out.len() >= limit.max(1) {
                    break;
                }
                if let Some(prev) = prev_opt
                    && prev != current
                {
                    next_hop = Some((prev, cid));
                    break;
                }
            }
            if let Some((prev, cid)) = next_hop {
                current = prev;
                before_commit = cid;
            } else {
                break;
            }
        }
        Ok(out)
    }

    async fn commit_changes_once(
        &self,
        workspace_id: &str,
        commit_id: i64,
    ) -> std::result::Result<Vec<CommitChange>, BrainFsError> {
        let sql = if self.rls().await? {
            "SELECT commit_id, workspace_id, path, previous_path, op, sha256,
                    previous_sha256, mode, symlink_target, byte_size
             FROM app_commit_changes($1, $2::bigint)"
        } else {
            "SELECT commit_id, workspace_id, path, previous_path, op, sha256,
                    previous_sha256, mode, symlink_target, byte_size
             FROM fs_commit_changes
             WHERE _brainfs_inline_mode() AND workspace_id = $1 AND commit_id = $2::bigint
             ORDER BY path ASC"
        };
        let rows = self
            .query_rows(sql, vec![json!(workspace_id), json!(commit_id.to_string())])
            .await?;
        Ok(rows
            .iter()
            .map(|r| CommitChange {
                commit_id: row_i64(r, "commit_id"),
                workspace_id: row_str(r, "workspace_id"),
                path: row_str(r, "path"),
                previous_path: row_opt_str(r, "previous_path"),
                op: row_str(r, "op"),
                sha256: row_opt_str(r, "sha256"),
                previous_sha256: row_opt_str(r, "previous_sha256"),
                mode: row_i32(r, "mode"),
                symlink_target: row_opt_str(r, "symlink_target"),
                byte_size: row_u64(r, "byte_size"),
            })
            .collect())
    }

    async fn commits_since_once(
        &self,
        workspace_id: &str,
        since_commit_id: i64,
        limit: usize,
    ) -> std::result::Result<Vec<CommitEvent>, BrainFsError> {
        let sql = if self.rls().await? {
            "SELECT commit_id, workspace_id, session_id, turn_id, message,
                    to_json(created_at)#>>'{}' AS created_at,
                    path, previous_path, op, sha256, previous_sha256, mode, symlink_target, byte_size
             FROM app_commits_since($1, $2::bigint, $3::bigint)"
        } else {
            "WITH target_commits AS (
               SELECT c.commit_id, c.workspace_id, c.session_id, c.turn_id, c.message, c.created_at
               FROM fs_commits c
               WHERE c.workspace_id = $1
                 AND c.commit_id > $2::bigint
                 AND EXISTS (
                   SELECT 1 FROM fs_commit_changes ch
                   WHERE ch.workspace_id = c.workspace_id
                     AND ch.commit_id = c.commit_id
                     AND NOT ch.is_coalesced
                 )
               ORDER BY c.commit_id ASC
               LIMIT $3::bigint
             )
             SELECT tc.commit_id, tc.workspace_id, tc.session_id, tc.turn_id, tc.message,
                    to_json(tc.created_at)#>>'{}' AS created_at,
                    ch.path,
                    CASE WHEN ch.physical_op IS NOT NULL THEN NULL ELSE ch.previous_path END AS previous_path,
                    COALESCE(ch.physical_op, ch.op) AS op,
                    ch.sha256, ch.previous_sha256, ch.mode, ch.symlink_target, ch.byte_size
             FROM target_commits tc
             JOIN fs_commit_changes ch
               ON ch.workspace_id = tc.workspace_id
              AND ch.commit_id = tc.commit_id
              AND NOT ch.is_coalesced
             WHERE _brainfs_inline_mode()
             ORDER BY tc.commit_id ASC, ch.path ASC"
        };
        let rows = self
            .query_rows(
                sql,
                vec![
                    json!(workspace_id),
                    json!(since_commit_id.to_string()),
                    json!(limit.max(1).to_string()),
                ],
            )
            .await?;
        let mut out: Vec<CommitEvent> = Vec::new();
        for r in &rows {
            let cid = row_i64(r, "commit_id");
            let change = CommitChange {
                commit_id: cid,
                workspace_id: row_str(r, "workspace_id"),
                path: row_str(r, "path"),
                previous_path: row_opt_str(r, "previous_path"),
                op: row_str(r, "op"),
                sha256: row_opt_str(r, "sha256"),
                previous_sha256: row_opt_str(r, "previous_sha256"),
                mode: row_i32(r, "mode"),
                symlink_target: row_opt_str(r, "symlink_target"),
                byte_size: row_u64(r, "byte_size"),
            };
            match out.last_mut() {
                Some(ev) if ev.commit_id == cid => ev.changes.push(change),
                _ => out.push(CommitEvent {
                    commit_id: cid,
                    workspace_id: row_str(r, "workspace_id"),
                    session_id: row_str(r, "session_id"),
                    turn_id: row_str(r, "turn_id"),
                    message: row_str(r, "message"),
                    created_at: row_dt(r, "created_at"),
                    changes: vec![change],
                }),
            }
        }
        Ok(out)
    }

    async fn upsert_gateway_session_once(
        &self,
        workspace_id: &str,
        session_id: &str,
        max_expires_at: DateTime<Utc>,
    ) -> std::result::Result<GatewaySessionRecord, BrainFsError> {
        let rls = self.rls().await?;
        if !rls {
            self.execute(
                "INSERT INTO fs_workspaces (workspace_id) SELECT $1::text WHERE _brainfs_inline_mode() AND NOT EXISTS (SELECT 1 FROM fs_workspaces WHERE workspace_id = $1::text) ON CONFLICT (workspace_id) DO NOTHING",
                vec![json!(workspace_id)],
            )
            .await?;
        }
        // RLS off: dev's upsert, with the RPC's rule that a revoked session keeps its expiry.
        let sql = if rls {
            "SELECT workspace_id, session_id,
                    to_json(max_expires_at)#>>'{}' AS max_expires_at,
                    to_json(revoked_at)#>>'{}' AS revoked_at,
                    to_json(created_at)#>>'{}' AS created_at
             FROM app_upsert_gateway_session($1, $2, $3::timestamptz)"
        } else {
            "INSERT INTO fs_gateway_sessions (workspace_id, session_id, max_expires_at)
             SELECT $1::text, $2::text, $3::timestamptz
             WHERE _brainfs_inline_mode()
             ON CONFLICT (workspace_id, session_id) DO UPDATE
             SET max_expires_at = CASE
                   WHEN fs_gateway_sessions.revoked_at IS NULL THEN EXCLUDED.max_expires_at
                   ELSE fs_gateway_sessions.max_expires_at
                 END,
                 revoked_at = fs_gateway_sessions.revoked_at
             RETURNING workspace_id, session_id,
                       to_json(max_expires_at)#>>'{}' AS max_expires_at,
                       to_json(revoked_at)#>>'{}' AS revoked_at,
                       to_json(created_at)#>>'{}' AS created_at"
        };
        let rows = self
            .query_rows(
                sql,
                vec![
                    json!(workspace_id),
                    json!(session_id),
                    json!(max_expires_at.to_rfc3339()),
                ],
            )
            .await?;
        let r = rows.first().ok_or_else(|| {
            BrainFsError::Storage("upsert_gateway_session returned 0 rows".into())
        })?;
        let rev = row_opt_dt(r, "revoked_at");
        if rev.is_some() {
            return Err(BrainFsError::InvalidArgument(format!(
                "gateway session '{session_id}' has been revoked and cannot be re-minted"
            )));
        }
        Ok(GatewaySessionRecord {
            workspace_id: row_str(r, "workspace_id"),
            session_id: row_str(r, "session_id"),
            max_expires_at: row_dt(r, "max_expires_at"),
            revoked_at: rev,
            created_at: row_dt(r, "created_at"),
        })
    }

    async fn get_gateway_session_once(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> std::result::Result<Option<GatewaySessionRecord>, BrainFsError> {
        let sql = if self.rls().await? {
            "SELECT workspace_id, session_id,
                    to_json(max_expires_at)#>>'{}' AS max_expires_at,
                    to_json(revoked_at)#>>'{}' AS revoked_at,
                    to_json(created_at)#>>'{}' AS created_at
             FROM app_get_gateway_session($1, $2)"
        } else {
            "SELECT workspace_id, session_id,
                    to_json(max_expires_at)#>>'{}' AS max_expires_at,
                    to_json(revoked_at)#>>'{}' AS revoked_at,
                    to_json(created_at)#>>'{}' AS created_at
             FROM fs_gateway_sessions
             WHERE _brainfs_inline_mode() AND workspace_id = $1 AND session_id = $2"
        };
        let rows = self
            .query_rows(sql, vec![json!(workspace_id), json!(session_id)])
            .await?;
        Ok(rows.first().map(|r| GatewaySessionRecord {
            workspace_id: row_str(r, "workspace_id"),
            session_id: row_str(r, "session_id"),
            max_expires_at: row_dt(r, "max_expires_at"),
            revoked_at: row_opt_dt(r, "revoked_at"),
            created_at: row_dt(r, "created_at"),
        }))
    }

    async fn revoke_gateway_session_once(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> std::result::Result<bool, BrainFsError> {
        let rls = self.rls().await?;
        // RLS off: dev's UPDATE ... RETURNING, a plain statement that an adapter may wrap.
        let sql = if rls {
            "SELECT app_revoke_gateway_session($1, $2) AS revoked"
        } else {
            "UPDATE fs_gateway_sessions
             SET revoked_at = COALESCE(revoked_at, now())
             WHERE _brainfs_inline_mode() AND workspace_id = $1 AND session_id = $2
             RETURNING session_id"
        };
        let rows = self
            .query_rows(sql, vec![json!(workspace_id), json!(session_id)])
            .await?;
        if rls {
            Ok(rows.first().is_some_and(|r| row_i64(r, "revoked") > 0))
        } else {
            Ok(!rows.is_empty())
        }
    }

    async fn search_hybrid_once(
        &self,
        workspace_id: &str,
        query: &str,
        embedding: Option<&[f32]>,
        limit: usize,
        scope: &SearchScope,
    ) -> std::result::Result<Vec<SearchHit>, BrainFsError> {
        let candidate_cap = (limit.max(1) * 4).max(20);
        let canonical_roots = scope.canonical_prefixes();
        let rls = self.rls().await?;
        let fts_candidates: Vec<(String, i32, String, String)> = if query.trim().is_empty() {
            Vec::new()
        } else {
            let rows = match canonical_roots.as_deref() {
                None => {
                    let sql = if rls {
                        "SELECT path, chunk_index, sha256, content
                         FROM app_search_fts($1, $2, $3::bigint, NULL::text[])"
                    } else {
                        "SELECT c.path, c.chunk_index, c.sha256, c.content
                         FROM fs_chunks c
                         INNER JOIN fs_files f
                           ON f.workspace_id = c.workspace_id
                          AND f.path = c.path
                          AND f.sha256 = c.sha256
                          AND f.symlink_target IS NULL
                         WHERE _brainfs_inline_mode()
                           AND c.workspace_id = $1
                           AND c.tsv @@ websearch_to_tsquery('english', $2)
                         ORDER BY ts_rank_cd(c.tsv, websearch_to_tsquery('english', $2)) DESC, c.path ASC, c.chunk_index ASC
                         LIMIT $3::bigint"
                    };
                    self.query_rows(
                        sql,
                        vec![
                            json!(workspace_id),
                            json!(query),
                            json!(candidate_cap.to_string()),
                        ],
                    )
                    .await?
                }
                Some(roots) => {
                    let roots_json = serde_json::to_string(roots).map_err(|e| {
                        BrainFsError::Storage(format!("serialize search roots failed: {e}"))
                    })?;
                    let sql = if rls {
                        "SELECT path, chunk_index, sha256, content
                         FROM app_search_fts($1, $2, $3::bigint, ARRAY(SELECT jsonb_array_elements_text($4::jsonb)))"
                    } else {
                        "SELECT c.path, c.chunk_index, c.sha256, c.content
                         FROM jsonb_array_elements_text($4::jsonb) AS r(root)
                         INNER JOIN fs_files f
                           ON f.workspace_id = $1
                          AND f.symlink_target IS NULL
                          AND (
                            f.path = r.root
                            OR (f.path ~>=~ (r.root || '/') AND f.path ~<~ (r.root || '0'))
                          )
                         INNER JOIN fs_chunks c
                           ON c.workspace_id = f.workspace_id
                          AND c.path = f.path
                          AND c.sha256 = f.sha256
                         WHERE _brainfs_inline_mode()
                           AND c.tsv @@ websearch_to_tsquery('english', $2)
                         ORDER BY ts_rank_cd(c.tsv, websearch_to_tsquery('english', $2)) DESC, c.path ASC, c.chunk_index ASC
                         LIMIT $3::bigint"
                    };
                    self.query_rows(
                        sql,
                        vec![
                            json!(workspace_id),
                            json!(query),
                            json!(candidate_cap.to_string()),
                            json!(roots_json),
                        ],
                    )
                    .await?
                }
            };
            rows.iter()
                .map(|r| {
                    (
                        row_str(r, "path"),
                        row_i32(r, "chunk_index"),
                        row_str(r, "sha256"),
                        row_str(r, "content"),
                    )
                })
                .collect()
        };

        let vec_candidates: Vec<(String, i32, String, String)> = if let Some(raw_emb) = embedding {
            let norm = normalize_embedding_1536(raw_emb)?;
            let lit = format_pgvector_literal(&norm);
            let rows = match canonical_roots.as_deref() {
                None => {
                    let sql = if rls {
                        "SELECT path, chunk_index, sha256, content
                         FROM app_search_vec($1, $2, $3::bigint, NULL::text[])"
                    } else {
                        "SELECT c.path, c.chunk_index, c.sha256, c.content
                         FROM fs_chunks c
                         INNER JOIN fs_files f
                           ON f.workspace_id = c.workspace_id
                          AND f.path = c.path
                          AND f.sha256 = c.sha256
                          AND f.symlink_target IS NULL
                         WHERE _brainfs_inline_mode()
                           AND c.workspace_id = $1
                           AND c.embedding IS NOT NULL
                         ORDER BY c.embedding <=> $2::text::vector ASC, c.path ASC, c.chunk_index ASC
                         LIMIT $3::bigint"
                    };
                    self.query_rows(
                        sql,
                        vec![
                            json!(workspace_id),
                            json!(lit),
                            json!(candidate_cap.to_string()),
                        ],
                    )
                    .await?
                }
                Some(roots) => {
                    let roots_json = serde_json::to_string(roots).map_err(|e| {
                        BrainFsError::Storage(format!("serialize search roots failed: {e}"))
                    })?;
                    let sql = if rls {
                        "SELECT path, chunk_index, sha256, content
                         FROM app_search_vec($1, $2, $3::bigint, ARRAY(SELECT jsonb_array_elements_text($4::jsonb)))"
                    } else {
                        "SELECT c.path, c.chunk_index, c.sha256, c.content
                         FROM jsonb_array_elements_text($4::jsonb) AS r(root)
                         INNER JOIN fs_files f
                           ON f.workspace_id = $1
                          AND f.symlink_target IS NULL
                          AND (
                            f.path = r.root
                            OR (f.path ~>=~ (r.root || '/') AND f.path ~<~ (r.root || '0'))
                          )
                         INNER JOIN fs_chunks c
                           ON c.workspace_id = f.workspace_id
                          AND c.path = f.path
                          AND c.sha256 = f.sha256
                         WHERE _brainfs_inline_mode()
                           AND c.embedding IS NOT NULL
                         ORDER BY (c.embedding <=> $2::text::vector) + 0 ASC, c.path ASC, c.chunk_index ASC
                         LIMIT $3::bigint"
                    };
                    self.query_rows(
                        sql,
                        vec![
                            json!(workspace_id),
                            json!(lit),
                            json!(candidate_cap.to_string()),
                            json!(roots_json),
                        ],
                    )
                    .await?
                }
            };
            rows.iter()
                .map(|r| {
                    (
                        row_str(r, "path"),
                        row_i32(r, "chunk_index"),
                        row_str(r, "sha256"),
                        row_str(r, "content"),
                    )
                })
                .collect()
        } else {
            Vec::new()
        };

        Ok(rrf_fuse(fts_candidates, vec_candidates, limit))
    }
}

#[napi]
pub struct NativeBrainFs {
    handle: BrainFsHandle,
}

#[napi]
pub struct NativeBrainFsTurn {
    turn: BrainFsTurn,
}

#[napi]
impl NativeBrainFs {
    #[napi(factory)]
    pub async fn open(
        config_json: String,
        object_store_cb: Option<ThreadsafeFunction<String, ErrorStrategy::Fatal>>,
        projections_json: Option<String>,
        projection_cb: Option<ThreadsafeFunction<String, ErrorStrategy::Fatal>>,
        db_query_cb: Option<ThreadsafeFunction<String, ErrorStrategy::Fatal>>,
    ) -> Result<Self> {
        let cfg: JsOpenConfig = serde_json::from_str(&config_json)
            .map_err(|e| Error::new(Status::InvalidArg, format!("invalid BrainFsOptions: {e}")))?;

        let mut builder = BrainFsHandle::builder(&cfg.workspace_id)
            .max_bytes(cfg.max_bytes.unwrap_or(DEFAULT_WORKSPACE_MAX_BYTES));

        let has_postgres_backend = cfg.database_url.is_some() || db_query_cb.is_some();
        if cfg.with_rls && !has_postgres_backend {
            return Err(to_napi_err(BrainFsError::InvalidArgument(
                "withRls needs a Postgres backend: pass databaseUrl or dbAdapter".to_string(),
            )));
        }

        if let Some(url) = &cfg.database_url {
            let pg = PostgresStore::connect(url).map_err(to_napi_err)?;
            if cfg.migrate {
                pg.migrate_with_options(MigrateOptions {
                    with_search: cfg.with_search,
                    with_rls: cfg.with_rls,
                })
                .await
                .map_err(to_napi_err)?;
            } else if cfg.with_rls && !pg.is_rls_enabled().await.map_err(to_napi_err)? {
                return Err(to_napi_err(rls_not_enabled_error()));
            }
            let store_arc: Arc<dyn BrainFsStore> = Arc::new(pg);
            builder = builder.store(store_arc);
        } else if let Some(qcb) = db_query_cb {
            let adapter_store = JsDbAdapterStore::new(qcb);
            if cfg.migrate {
                adapter_store
                    .migrate_with_options(MigrateOptions {
                        with_search: cfg.with_search,
                        with_rls: cfg.with_rls,
                    })
                    .await
                    .map_err(to_napi_err)?;
            } else if cfg.with_rls && !adapter_store.read_rls_state().await.map_err(to_napi_err)? {
                return Err(to_napi_err(rls_not_enabled_error()));
            }
            let store_arc: Arc<dyn BrainFsStore> = Arc::new(adapter_store);
            builder = builder.store(store_arc);
        }

        if let Some(cb) = object_store_cb {
            builder = builder.object_store(Arc::new(JsObjectStoreBridge { cb: Arc::new(cb) }));
        } else if let Some(dir) = cfg.object_store_dir {
            builder = builder.object_store(Arc::new(LocalDirObjectStore::new(dir)));
        } else if !has_postgres_backend {
            // Only attach an ephemeral MemoryObjectStore in standalone in-memory mode;
            // Postgres-backed handles require an explicit objectStore or objectStoreDir for > 256 KiB blobs.
            builder = builder.object_store(Arc::new(MemoryObjectStore::new()));
        }

        if let Some(roots) = cfg.read_roots {
            builder = builder.read_roots(roots);
        }
        if let Some(rules) = cfg.write_rules {
            builder = builder.write_rules(rules);
        }

        for mp in cfg.map_projections {
            let mut decoded_map = BTreeMap::new();
            for (k, v_b64) in mp.files_b64 {
                let bytes = B64.decode(v_b64).map_err(|e| {
                    Error::new(
                        Status::InvalidArg,
                        format!("invalid base64 in map projection: {e}"),
                    )
                })?;
                decoded_map.insert(k, bytes);
            }
            builder = builder.projection(Arc::new(InMemoryMapProjection::new(
                mp.prefix,
                mp.writable,
                decoded_map,
            )));
        }

        if let (Some(specs_raw), Some(pcb)) = (projections_json, projection_cb) {
            let specs: Vec<JsProjectionSpec> = serde_json::from_str(&specs_raw).map_err(|e| {
                Error::new(
                    Status::InvalidArg,
                    format!("invalid projections specification: {e}"),
                )
            })?;
            let shared_cb = Arc::new(pcb);
            for spec in specs {
                if spec.kind == "tool" {
                    let cb_clone = Arc::clone(&shared_cb);
                    let tool_prefix = spec.prefix.clone();
                    let proj = ExecutableToolProjection::new(
                        spec.prefix,
                        spec.description,
                        spec.input_schema,
                        Arc::new(move |args: Value| {
                            let cb_inner = Arc::clone(&cb_clone);
                            let pfx = tool_prefix.clone();
                            Box::pin(async move {
                                let res = call_js_bridge(
                                    &cb_inner,
                                    json!({
                                        "op": "invoke",
                                        "prefix": pfx,
                                        "subPath": "",
                                        "args": args,
                                    }),
                                )
                                .await?;
                                serde_json::from_value(res).map_err(|e| {
                                    BrainFsError::Storage(format!(
                                        "invalid tool invoke outcome: {e}"
                                    ))
                                })
                            })
                        }),
                    );
                    builder = builder.projection(Arc::new(proj));
                } else {
                    builder = builder.projection(Arc::new(JsProjectionBridge {
                        prefix: spec.prefix,
                        writable: spec.writable,
                        cb: Arc::clone(&shared_cb),
                    }));
                }
            }
        }

        let handle = builder.build().await.map_err(to_napi_err)?;
        Ok(Self { handle })
    }

    #[napi]
    pub fn begin_turn(&self, session_id: String, turn_id: String) -> NativeBrainFsTurn {
        NativeBrainFsTurn {
            turn: self.handle.begin_turn(session_id, turn_id),
        }
    }

    #[napi]
    pub async fn workspace_stat(&self) -> Result<String> {
        let stat = self.handle.workspace_stat().await.map_err(to_napi_err)?;
        serde_json::to_string(&stat).map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
    }

    #[napi]
    pub async fn stat_file(&self, path: String) -> Result<Option<String>> {
        let entry = self.handle.stat_file(&path).await.map_err(to_napi_err)?;
        entry
            .map(|e| {
                serde_json::to_string(&e)
                    .map_err(|err| Error::new(Status::GenericFailure, err.to_string()))
            })
            .transpose()
    }

    #[napi]
    pub async fn inspect_blob(&self, sha256: String) -> Result<Option<String>> {
        let info = self
            .handle
            .inspect_blob(&sha256)
            .await
            .map_err(to_napi_err)?;
        info.map(|b| {
            serde_json::to_string(&b)
                .map_err(|err| Error::new(Status::GenericFailure, err.to_string()))
        })
        .transpose()
    }

    #[napi]
    pub async fn read_file(&self, path: String) -> Result<Buffer> {
        let bytes = self.handle.read_file(&path).await.map_err(to_napi_err)?;
        Ok(Buffer::from(bytes))
    }

    #[napi]
    pub async fn read_files(&self, paths: Vec<String>) -> Result<Vec<Buffer>> {
        let list = self.handle.read_files(&paths).await.map_err(to_napi_err)?;
        Ok(list.into_iter().map(Buffer::from).collect())
    }

    #[napi]
    #[allow(clippy::too_many_arguments)]
    pub async fn write_projection_or_turn(
        &self,
        session_id: String,
        turn_id: String,
        path: String,
        content: Buffer,
        mode: Option<i32>,
        symlink_target: Option<String>,
        message: String,
    ) -> Result<Option<String>> {
        let opts = WriteFileOptions {
            mode,
            symlink_target,
            expected_sha256: None,
        };
        let out = self
            .handle
            .write_projection_or_turn(
                &session_id,
                &turn_id,
                &path,
                content.to_vec(),
                opts,
                &message,
            )
            .await
            .map_err(to_napi_err)?;
        out.map(|o| {
            serde_json::to_string(&o).map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
        })
        .transpose()
    }

    #[napi]
    pub async fn list_files(&self, prefix: Option<String>) -> Result<String> {
        let files = self
            .handle
            .list_files(prefix.as_deref())
            .await
            .map_err(to_napi_err)?;
        serde_json::to_string(&files).map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
    }

    #[napi]
    pub async fn claim_paths(
        &self,
        session_id: String,
        patterns: Vec<String>,
        ttl_secs: u32,
    ) -> Result<String> {
        let claims = self
            .handle
            .claim_paths(&session_id, &patterns, u64::from(ttl_secs))
            .await
            .map_err(to_napi_err)?;
        serde_json::to_string(&claims)
            .map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
    }

    #[napi]
    pub async fn release_claim(
        &self,
        claim_id: String,
        session_id: Option<String>,
    ) -> Result<bool> {
        let id = Uuid::parse_str(&claim_id)
            .map_err(|e| Error::new(Status::InvalidArg, format!("invalid claim UUID: {e}")))?;
        self.handle
            .release_claim_for_session(id, session_id.as_deref())
            .await
            .map_err(to_napi_err)
    }

    #[napi]
    pub async fn gc_blobs(&self, retain_commits: u32) -> Result<String> {
        let res = self
            .handle
            .gc_blobs(retain_commits as usize)
            .await
            .map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
    }

    #[napi]
    pub async fn pin_blobs(&self, scope_id: String, sha256s: Vec<String>) -> Result<String> {
        let res = self
            .handle
            .pin_blobs(&scope_id, &sha256s)
            .await
            .map_err(to_napi_err)?;
        serde_json::to_string(&res).map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
    }

    #[napi]
    pub async fn unpin_blobs(&self, scope_id: String, sha256s: Vec<String>) -> Result<String> {
        let unpinned = self
            .handle
            .unpin_blobs(&scope_id, &sha256s)
            .await
            .map_err(to_napi_err)?;
        Ok(json!({ "unpinned": unpinned }).to_string())
    }

    #[napi]
    pub async fn unpin_scope(&self, scope_id: String) -> Result<String> {
        let unpinned = self
            .handle
            .unpin_scope(&scope_id)
            .await
            .map_err(to_napi_err)?;
        Ok(json!({ "unpinned": unpinned }).to_string())
    }

    /// `limit` arrives already checked by the TypeScript wrapper; a non-integer here is
    /// refused rather than truncated.
    #[napi]
    pub async fn list_pinned_blobs(
        &self,
        scope_id: String,
        after: Option<String>,
        limit: Option<f64>,
    ) -> Result<String> {
        let limit = match limit {
            None => None,
            Some(l) if l.fract() == 0.0 && (1.0..=10_000.0).contains(&l) => Some(l as u32),
            Some(_) => {
                return Err(to_napi_err(BrainFsError::InvalidArgument(
                    "limit must be an integer from 1 to 10000".to_string(),
                )));
            }
        };
        let pins = self
            .handle
            .list_pinned_blobs(&scope_id, after.as_deref(), limit)
            .await
            .map_err(to_napi_err)?;
        serde_json::to_string(&pins).map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
    }

    #[napi]
    pub async fn stage_pinned_blobs(
        &self,
        scope_id: String,
        sha256s: Vec<String>,
    ) -> Result<String> {
        let staged = self
            .handle
            .stage_pinned_blobs(&scope_id, &sha256s)
            .await
            .map_err(to_napi_err)?;
        Ok(json!({ "staged": staged }).to_string())
    }

    /// Returns the whole blob in one `Buffer`, verified against its size and sha256.
    #[napi]
    pub async fn read_pinned_blob(&self, scope_id: String, sha256: String) -> Result<Buffer> {
        let bytes = self
            .handle
            .read_pinned_blob(&scope_id, &sha256)
            .await
            .map_err(to_napi_err)?;
        Ok(Buffer::from(bytes))
    }

    #[napi]
    pub async fn file_history(&self, path: String, limit: u32) -> Result<String> {
        let revs = self
            .handle
            .file_history(&path, limit as usize)
            .await
            .map_err(to_napi_err)?;
        serde_json::to_string(&revs).map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
    }

    #[napi]
    pub async fn restore_file(
        &self,
        session_id: String,
        turn_id: String,
        path: String,
        commit_id: i64,
    ) -> Result<String> {
        let out = self
            .handle
            .restore_file(&session_id, &turn_id, &path, commit_id)
            .await
            .map_err(to_napi_err)?;
        serde_json::to_string(&out).map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
    }

    #[napi]
    pub async fn index_file(&self, path: String, embedding: Option<Vec<f64>>) -> Result<()> {
        let emb_f32 = embedding.map(|v| v.into_iter().map(|x| x as f32).collect());
        self.handle
            .index_file(&path, emb_f32)
            .await
            .map_err(to_napi_err)
    }

    #[napi]
    pub async fn search(
        &self,
        query: String,
        embedding: Option<Vec<f64>>,
        limit: u32,
    ) -> Result<String> {
        let emb_f32: Option<Vec<f32>> =
            embedding.map(|v| v.into_iter().map(|x| x as f32).collect());
        let hits = self
            .handle
            .search(&query, emb_f32.as_deref(), limit as usize)
            .await
            .map_err(to_napi_err)?;
        serde_json::to_string(&hits).map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
    }
}

#[napi]
impl NativeBrainFsTurn {
    #[napi]
    pub async fn read_file(&self, path: String) -> Result<Buffer> {
        let bytes = self.turn.read_file(&path).await.map_err(to_napi_err)?;
        Ok(Buffer::from(bytes))
    }

    #[napi]
    pub async fn read_files(&self, paths: Vec<String>) -> Result<Vec<Buffer>> {
        let list = self.turn.read_files(&paths).await.map_err(to_napi_err)?;
        Ok(list.into_iter().map(Buffer::from).collect())
    }

    #[napi]
    pub async fn read_lines(&self, path: String, start_line: u32, end_line: u32) -> Result<String> {
        self.turn
            .read_lines(&path, start_line as usize, end_line as usize)
            .await
            .map_err(to_napi_err)
    }

    #[napi]
    pub async fn write_files(
        &self,
        paths: Vec<String>,
        contents: Vec<Buffer>,
        modes: Option<Vec<Option<i32>>>,
        symlink_targets: Option<Vec<Option<String>>>,
        check_expecteds: Option<Vec<bool>>,
        expected_sha256s: Option<Vec<Option<String>>>,
    ) -> Result<()> {
        let len = paths.len();
        if contents.len() != len {
            return Err(to_napi_err(BrainFsError::InvalidArgument(format!(
                "write_files length mismatch: {} paths vs {} contents",
                len,
                contents.len()
            ))));
        }
        if let Some(ref m) = modes
            && m.len() != len
        {
            return Err(to_napi_err(BrainFsError::InvalidArgument(
                "write_files modes length mismatch".to_string(),
            )));
        }
        if let Some(ref s) = symlink_targets
            && s.len() != len
        {
            return Err(to_napi_err(BrainFsError::InvalidArgument(
                "write_files symlink_targets length mismatch".to_string(),
            )));
        }
        if let Some(ref c) = check_expecteds
            && c.len() != len
        {
            return Err(to_napi_err(BrainFsError::InvalidArgument(
                "write_files check_expecteds length mismatch".to_string(),
            )));
        }
        if let Some(ref e) = expected_sha256s
            && e.len() != len
        {
            return Err(to_napi_err(BrainFsError::InvalidArgument(
                "write_files expected_sha256s length mismatch".to_string(),
            )));
        }

        let mut items = Vec::with_capacity(len);
        for i in 0..len {
            let mode = modes.as_ref().and_then(|v| v[i]);
            let symlink_target = symlink_targets.as_ref().and_then(|v| v[i].clone());
            let check_exp = check_expecteds.as_ref().is_some_and(|v| v[i]);
            let exp_val = expected_sha256s.as_ref().and_then(|v| v[i].clone());
            items.push(brainfs_core::turn::WriteBatchItem {
                path: paths[i].clone(),
                bytes: contents[i].to_vec(),
                opts: WriteFileOptions {
                    mode,
                    symlink_target,
                    expected_sha256: if check_exp { Some(exp_val) } else { None },
                },
            });
        }

        self.turn.write_files(items).await.map_err(to_napi_err)
    }

    #[napi]
    pub fn try_write_file_sync(
        &self,
        path: String,
        content: Buffer,
        mode: Option<i32>,
        symlink_target: Option<String>,
        check_expected: bool,
        expected_sha256: Option<String>,
    ) -> Result<bool> {
        let opts = WriteFileOptions {
            mode,
            symlink_target,
            expected_sha256: if check_expected {
                Some(expected_sha256)
            } else {
                None
            },
        };
        self.turn
            .try_write_file_sync(&path, content.to_vec(), opts)
            .map_err(to_napi_err)
    }

    #[napi]
    pub async fn write_file(
        &self,
        path: String,
        content: Buffer,
        mode: Option<i32>,
        symlink_target: Option<String>,
        check_expected: bool,
        expected_sha256: Option<String>,
    ) -> Result<()> {
        let opts = WriteFileOptions {
            mode,
            symlink_target,
            expected_sha256: if check_expected {
                Some(expected_sha256)
            } else {
                None
            },
        };
        self.turn
            .write_file(&path, content.to_vec(), opts)
            .await
            .map_err(to_napi_err)
    }

    #[napi]
    pub async fn edit_file(
        &self,
        path: String,
        old_text: String,
        new_text: String,
    ) -> Result<String> {
        self.turn
            .edit_file(&path, &old_text, &new_text)
            .await
            .map_err(to_napi_err)
    }

    #[napi]
    pub async fn delete_file(
        &self,
        path: String,
        check_expected: bool,
        expected_sha256: Option<String>,
    ) -> Result<()> {
        let exp = if check_expected {
            Some(expected_sha256)
        } else {
            None
        };
        self.turn.delete_file(&path, exp).await.map_err(to_napi_err)
    }

    #[napi]
    pub async fn rename_file(
        &self,
        from_path: String,
        to_path: String,
        copy_source: bool,
        check_expected: bool,
        expected_target_sha256: Option<String>,
    ) -> Result<()> {
        let exp = if check_expected {
            Some(expected_target_sha256)
        } else {
            None
        };
        self.turn
            .rename_file(&from_path, &to_path, copy_source, exp)
            .await
            .map_err(to_napi_err)
    }

    #[napi]
    pub async fn list_files(&self, prefix: Option<String>) -> Result<String> {
        let files = self
            .turn
            .list_files(prefix.as_deref())
            .await
            .map_err(to_napi_err)?;
        serde_json::to_string(&files).map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
    }

    #[napi]
    pub async fn checkpoint(&self, force: bool) -> Result<Option<String>> {
        let out = self
            .turn
            .checkpoint_if_due(force)
            .await
            .map_err(to_napi_err)?;
        out.map(|o| {
            serde_json::to_string(&o).map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
        })
        .transpose()
    }

    #[napi]
    pub async fn commit(&self, message: String) -> Result<String> {
        let out = self.turn.commit(message).await.map_err(to_napi_err)?;
        serde_json::to_string(&out).map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
    }

    #[napi]
    pub async fn exec_shell(&self, command: String, limits_json: Option<String>) -> Result<String> {
        let limits = match limits_json {
            Some(raw) if !raw.trim().is_empty() => {
                serde_json::from_str::<brainfs_shell::ShellLimits>(&raw).map_err(|e| {
                    Error::new(Status::InvalidArg, format!("invalid ShellLimits: {e}"))
                })?
            }
            _ => brainfs_shell::ShellLimits::default(),
        };
        let shell = brainfs_shell::VirtualShell::new(Arc::new(self.turn.clone()), limits);
        let out = shell.exec(&command).await;
        serde_json::to_string(&out).map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
    }
}

#[napi(object)]
pub struct JsBufferedGatewayResponse {
    pub status: u16,
    pub headers_json: String,
    pub body: Buffer,
}

#[napi]
pub struct NativeSseSubscription {
    stream: Arc<tokio::sync::Mutex<Option<brainfs_gateway::sse::SseByteStream>>>,
    cancel_notify: Arc<tokio::sync::Notify>,
    closed: Arc<std::sync::atomic::AtomicBool>,
}

#[napi]
impl NativeSseSubscription {
    #[napi]
    pub async fn next_chunk(&self) -> Result<Option<Buffer>> {
        use futures_util::StreamExt;
        use std::sync::atomic::Ordering;

        if self.closed.load(Ordering::SeqCst) {
            return Ok(None);
        }

        let notified = self.cancel_notify.notified();
        tokio::pin!(notified);

        let mut guard = tokio::select! {
            _ = &mut notified => return Ok(None),
            g = self.stream.lock() => g,
        };

        if self.closed.load(Ordering::SeqCst) {
            *guard = None;
            return Ok(None);
        }

        let Some(stream) = guard.as_mut() else {
            return Ok(None);
        };

        tokio::select! {
            _ = &mut notified => {
                *guard = None;
                Ok(None)
            }
            item = stream.next() => {
                match item {
                    Some(Ok(bytes)) => Ok(Some(Buffer::from(bytes.to_vec()))),
                    None => {
                        *guard = None;
                        Ok(None)
                    }
                }
            }
        }
    }

    #[napi]
    pub fn close(&self) {
        self.closed.store(true, std::sync::atomic::Ordering::SeqCst);
        self.cancel_notify.notify_waiters();
    }
}

#[napi]
pub struct NativeGatewayServer {
    addr: std::net::SocketAddr,
    shutdown: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
}

#[napi]
impl NativeGatewayServer {
    #[napi(getter)]
    pub fn port(&self) -> u32 {
        self.addr.port() as u32
    }

    #[napi(getter)]
    pub fn url(&self) -> String {
        format!("http://{}", self.addr)
    }

    #[napi]
    pub fn close(&self) {
        if let Ok(mut guard) = self.shutdown.lock()
            && let Some(tx) = guard.take()
        {
            let _ = tx.send(());
        }
    }
}

#[napi]
pub struct NativeGateway {
    svc: brainfs_gateway::GatewayService,
}

#[napi]
impl NativeGateway {
    #[napi(factory)]
    pub fn from_brain_fs(fs: &NativeBrainFs, signing_secret: Buffer) -> Result<Self> {
        let svc = brainfs_gateway::GatewayService::new(
            fs.handle.store_arc(),
            fs.handle.object_store_arc(),
            signing_secret.to_vec(),
            fs.handle.max_bytes(),
        )
        .map_err(to_napi_err)?;
        svc.set_workspace_projections(
            fs.handle.workspace_id().to_string(),
            fs.handle.projections().clone(),
        );
        Ok(Self { svc })
    }

    #[napi(factory)]
    pub fn open_postgres(
        database_url: String,
        signing_secret: Buffer,
        object_store_dir: Option<String>,
        max_bytes: Option<i64>,
    ) -> Result<Self> {
        let pg = PostgresStore::connect(&database_url).map_err(to_napi_err)?;
        let store: Arc<dyn BrainFsStore> = Arc::new(pg);
        let obj_store: Option<Arc<dyn ObjectStoreBackend>> = object_store_dir
            .map(|dir| Arc::new(LocalDirObjectStore::new(dir)) as Arc<dyn ObjectStoreBackend>);
        let max_b = max_bytes
            .and_then(|v| u64::try_from(v).ok())
            .unwrap_or(DEFAULT_WORKSPACE_MAX_BYTES);
        let svc =
            brainfs_gateway::GatewayService::new(store, obj_store, signing_secret.to_vec(), max_b)
                .map_err(to_napi_err)?;
        Ok(Self { svc })
    }

    #[napi]
    pub fn register_workspace(&self, fs: &NativeBrainFs) {
        self.svc.set_workspace_projections(
            fs.handle.workspace_id().to_string(),
            fs.handle.projections().clone(),
        );
    }

    #[napi]
    pub fn set_test_clock(&self, epoch_secs: Option<i64>) {
        self.svc.set_test_clock_epoch_secs(epoch_secs);
    }

    #[napi]
    pub async fn mint_token(&self, opts_json: String) -> Result<String> {
        let opts: brainfs_gateway::MintTokenOptions =
            serde_json::from_str(&opts_json).map_err(|e| {
                Error::new(Status::InvalidArg, format!("invalid MintTokenOptions: {e}"))
            })?;
        let minted = self.svc.mint_token(opts).await.map_err(to_napi_err)?;
        serde_json::to_string(&minted)
            .map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
    }

    #[napi]
    pub async fn revoke_session(&self, workspace_id: String, session_id: String) -> Result<bool> {
        self.svc
            .revoke_session(&workspace_id, &session_id)
            .await
            .map_err(to_napi_err)
    }

    #[napi]
    pub async fn dispatch_http(
        &self,
        method: String,
        uri: String,
        headers_json: String,
        body: Buffer,
    ) -> Result<JsBufferedGatewayResponse> {
        let headers: Vec<(String, String)> = serde_json::from_str(&headers_json)
            .map_err(|e| Error::new(Status::InvalidArg, format!("invalid headers JSON: {e}")))?;
        let res = self
            .svc
            .dispatch_buffered(&method, &uri, headers, bytes::Bytes::from(body.to_vec()))
            .await
            .map_err(to_napi_err)?;
        let resp_headers_json = serde_json::to_string(&res.headers)
            .map_err(|e| Error::new(Status::GenericFailure, e.to_string()))?;
        Ok(JsBufferedGatewayResponse {
            status: res.status,
            headers_json: resp_headers_json,
            body: Buffer::from(res.body.to_vec()),
        })
    }

    #[napi]
    pub async fn open_sse(
        &self,
        headers_json: String,
        query_workspace_id: Option<String>,
        last_event_id: Option<i64>,
    ) -> Result<EitherSseResult> {
        let pairs: Vec<(String, String)> = serde_json::from_str(&headers_json)
            .map_err(|e| Error::new(Status::InvalidArg, format!("invalid headers JSON: {e}")))?;
        let mut hmap = http::HeaderMap::new();
        for (k, v) in pairs {
            if let (Ok(name), Ok(val)) = (
                http::header::HeaderName::from_bytes(k.as_bytes()),
                http::header::HeaderValue::from_str(&v),
            ) {
                hmap.insert(name, val);
            }
        }

        match self
            .svc
            .open_sse_stream(&hmap, query_workspace_id.as_deref(), last_event_id)
            .await
        {
            Ok(stream) => Ok(EitherSseResult {
                status: 200,
                error_json: None,
                subscription: Some(NativeSseSubscription {
                    stream: Arc::new(tokio::sync::Mutex::new(Some(stream))),
                    cancel_notify: Arc::new(tokio::sync::Notify::new()),
                    closed: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                }),
            }),
            Err(err) => {
                let err_body = json!({
                    "error": {
                        "code": err.code,
                        "message": err.message,
                    }
                });
                Ok(EitherSseResult {
                    status: err.status.as_u16(),
                    error_json: Some(err_body.to_string()),
                    subscription: None,
                })
            }
        }
    }

    #[napi]
    pub async fn listen_tcp(&self, bind_addr: String) -> Result<NativeGatewayServer> {
        let (addr, shutdown_tx) = self.svc.bind_tcp(&bind_addr).await.map_err(to_napi_err)?;
        Ok(NativeGatewayServer {
            addr,
            shutdown: std::sync::Mutex::new(Some(shutdown_tx)),
        })
    }
}

#[napi]
pub struct EitherSseResult {
    pub status: u16,
    pub error_json: Option<String>,
    subscription: Option<NativeSseSubscription>,
}

#[napi]
impl EitherSseResult {
    #[napi]
    pub fn take_subscription(&mut self) -> Option<NativeSseSubscription> {
        self.subscription.take()
    }
}

struct InMemoryMockBlobFetcher {
    blobs: std::sync::RwLock<std::collections::BTreeMap<String, Vec<u8>>>,
    fetch_delay_ms: std::sync::atomic::AtomicU64,
    fetch_calls: std::sync::atomic::AtomicUsize,
}

#[async_trait::async_trait]
impl brainfs_mount::cache::BlobFetcher for InMemoryMockBlobFetcher {
    async fn fetch_blob(
        &self,
        sha256: &str,
    ) -> std::result::Result<Vec<u8>, brainfs_mount::budget::MountErrno> {
        self.fetch_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let delay = self
            .fetch_delay_ms
            .load(std::sync::atomic::Ordering::SeqCst);
        if delay > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        }
        let guard = self.blobs.read().unwrap_or_else(|e| e.into_inner());
        guard
            .get(sha256)
            .cloned()
            .ok_or(brainfs_mount::budget::MountErrno::Enoent)
    }
}

fn mount_err_to_napi(err: brainfs_mount::budget::MountErrno) -> Error {
    let payload = json!({
        "code": err.code(),
        "errno": err.os_errno(),
        "message": err.to_string(),
    });
    Error::new(Status::GenericFailure, format!("BRAINFS_ERR:{payload}"))
}

#[napi]
pub struct NativeMountVfs {
    core: Arc<brainfs_mount::MountVfsCore>,
    fetcher: Arc<InMemoryMockBlobFetcher>,
}

#[napi]
impl NativeMountVfs {
    #[napi(factory)]
    pub fn create(workspace_id: String, budget_json: String, fetch_delay_ms: u32) -> Result<Self> {
        let budget: brainfs_mount::budget::MountBudgetConfig =
            serde_json::from_str(&budget_json)
                .map_err(|e| Error::new(Status::InvalidArg, format!("invalid budget JSON: {e}")))?;
        let fetcher = Arc::new(InMemoryMockBlobFetcher {
            blobs: std::sync::RwLock::new(std::collections::BTreeMap::new()),
            fetch_delay_ms: std::sync::atomic::AtomicU64::new(fetch_delay_ms as u64),
            fetch_calls: std::sync::atomic::AtomicUsize::new(0),
        });
        let core = brainfs_mount::MountVfsCore::new(workspace_id, budget, fetcher.clone(), None);
        Ok(Self { core, fetcher })
    }

    #[napi]
    pub fn set_fetch_delay_ms(&self, delay_ms: u32) {
        self.fetcher
            .fetch_delay_ms
            .store(delay_ms as u64, std::sync::atomic::Ordering::SeqCst);
    }

    #[napi]
    pub fn fetch_count(&self) -> u32 {
        self.fetcher
            .fetch_calls
            .load(std::sync::atomic::Ordering::SeqCst) as u32
    }

    #[napi]
    pub fn put_remote_blob(&self, sha256: String, content: Buffer) {
        self.fetcher
            .blobs
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(sha256, content.to_vec());
    }

    #[napi]
    pub fn seed_file(
        &self,
        path: String,
        sha256: String,
        byte_size: i64,
        mode: i32,
        commit_id: i64,
        mtime_ns: i64,
    ) {
        self.core.seed_remote_file(
            &path,
            &sha256,
            byte_size.max(0) as u64,
            mode,
            commit_id,
            mtime_ns,
        );
    }

    #[napi]
    pub fn apply_commit_event(&self, event_json: String, observed_now_ns: i64) -> Result<()> {
        let ev: brainfs_core::history::CommitEvent =
            serde_json::from_str(&event_json).map_err(|e| {
                Error::new(Status::InvalidArg, format!("invalid CommitEvent JSON: {e}"))
            })?;
        self.core.apply_remote_commit_event(&ev, observed_now_ns);
        Ok(())
    }

    #[napi]
    pub fn stat_node(&self, path: String) -> Result<String> {
        let node = self.core.stat_node(&path).map_err(mount_err_to_napi)?;
        Ok(serde_json::to_string(&node).unwrap())
    }

    #[napi]
    pub async fn open_file(&self, path: String, writable: bool) -> Result<String> {
        let (fh, flags) = self
            .core
            .open_file(&path, writable)
            .await
            .map_err(mount_err_to_napi)?;
        Ok(json!({ "fh": fh, "flags": flags }).to_string())
    }

    #[napi]
    pub fn read_handle(&self, fh: i64, offset: i64, size: u32) -> Result<Buffer> {
        let data = self
            .core
            .read_handle(fh as u64, offset.max(0) as u64, size as usize)
            .map_err(mount_err_to_napi)?;
        Ok(Buffer::from(data))
    }

    #[napi]
    pub fn release_handle(&self, fh: i64) -> Result<()> {
        self.core
            .release_handle(fh as u64)
            .map_err(mount_err_to_napi)
    }

    #[napi]
    pub fn set_custom_xattr(&self, path: String, attr_name: String, value: Buffer) -> Result<()> {
        self.core
            .set_custom_xattr(&path, &attr_name, value.to_vec())
            .map_err(mount_err_to_napi)
    }

    #[napi]
    pub fn listxattr(&self, path: String, size: u32) -> Result<String> {
        match self
            .core
            .listxattr(&path, size as usize)
            .map_err(mount_err_to_napi)?
        {
            brainfs_mount::XattrReply::Size(n) => {
                Ok(json!({ "kind": "size", "size": n }).to_string())
            }
            brainfs_mount::XattrReply::Data(b) => {
                let names: Vec<String> = b
                    .split(|c| *c == 0)
                    .filter(|s| !s.is_empty())
                    .map(|s| String::from_utf8_lossy(s).to_string())
                    .collect();
                Ok(json!({ "kind": "data", "size": b.len(), "names": names }).to_string())
            }
        }
    }

    #[napi]
    pub fn getxattr(&self, path: String, attr_name: String, size: u32) -> Result<String> {
        match self
            .core
            .getxattr(&path, &attr_name, size as usize)
            .map_err(mount_err_to_napi)?
        {
            brainfs_mount::XattrReply::Size(n) => {
                Ok(json!({ "kind": "size", "size": n }).to_string())
            }
            brainfs_mount::XattrReply::Data(b) => Ok(json!({
                "kind": "data",
                "size": b.len(),
                "utf8": String::from_utf8_lossy(&b),
            })
            .to_string()),
        }
    }
}

/// BFS-51 R10: the fsck of `@braingrid/brainfs/testing`. It takes a database URL only (D4); the
/// report is the JSON of `brainfs fsck --json`.
#[napi]
pub async fn fsck_workspace(database_url: String, workspace_id: String) -> Result<String> {
    let report = brainfs_core::fsck::check_workspace(&database_url, &workspace_id)
        .await
        .map_err(|e| {
            let code = match e {
                brainfs_core::fsck::FsckError::WorkspaceNotFound(_) => "not_found",
                _ => "storage_error",
            };
            let payload = json!({ "code": code, "message": e.to_string() });
            Error::new(Status::GenericFailure, format!("BRAINFS_ERR:{payload}"))
        })?;
    serde_json::to_string(&report).map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
}

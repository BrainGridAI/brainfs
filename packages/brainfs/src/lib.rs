use std::collections::BTreeMap;
use std::sync::Arc;

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use brainfs_core::projection::{
    ExecutableToolProjection, InMemoryMapProjection, ProjectionEntry, ProjectionInvokeOutcome,
    ProjectionProvider,
};
use brainfs_core::store::{
    BrainFsStore, LocalDirObjectStore, MemoryObjectStore, ObjectStoreBackend, PostgresStore,
};
use brainfs_core::turn::{BrainFsTurn, WriteFileOptions};
use brainfs_core::vfs::WriteRules;
use brainfs_core::{BrainFsError, BrainFsHandle, DEFAULT_WORKSPACE_MAX_BYTES};
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::oneshot;
use uuid::Uuid;

fn to_napi_err(err: BrainFsError) -> Error {
    let payload = json!({
        "code": err.code(),
        "message": err.to_string(),
    });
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
    ) -> Result<Self> {
        let cfg: JsOpenConfig = serde_json::from_str(&config_json)
            .map_err(|e| Error::new(Status::InvalidArg, format!("invalid BrainFsOptions: {e}")))?;

        let mut builder = BrainFsHandle::builder(&cfg.workspace_id)
            .max_bytes(cfg.max_bytes.unwrap_or(DEFAULT_WORKSPACE_MAX_BYTES));

        if let Some(url) = &cfg.database_url {
            let pg = PostgresStore::connect(url).map_err(to_napi_err)?;
            if cfg.migrate {
                pg.migrate(cfg.with_search).await.map_err(to_napi_err)?;
            }
            let store_arc: Arc<dyn BrainFsStore> = Arc::new(pg);
            builder = builder.store(store_arc);
        }

        if let Some(cb) = object_store_cb {
            builder = builder.object_store(Arc::new(JsObjectStoreBridge { cb: Arc::new(cb) }));
        } else if let Some(dir) = cfg.object_store_dir {
            builder = builder.object_store(Arc::new(LocalDirObjectStore::new(dir)));
        } else {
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
    pub async fn release_claim(&self, claim_id: String) -> Result<bool> {
        let id = Uuid::parse_str(&claim_id)
            .map_err(|e| Error::new(Status::InvalidArg, format!("invalid claim UUID: {e}")))?;
        self.handle.release_claim(id).await.map_err(to_napi_err)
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
    pub async fn read_lines(&self, path: String, start_line: u32, end_line: u32) -> Result<String> {
        self.turn
            .read_lines(&path, start_line as usize, end_line as usize)
            .await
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
        svc.set_global_projections(fs.handle.projections().clone());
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
        let obj_store: Option<Arc<dyn ObjectStoreBackend>> = match object_store_dir {
            Some(dir) => Some(Arc::new(LocalDirObjectStore::new(dir))),
            None => Some(Arc::new(MemoryObjectStore::new())),
        };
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

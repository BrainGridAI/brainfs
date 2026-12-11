use std::collections::BTreeMap;
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::BrainFsError;
use crate::vfs::{
    MODE_FILE_DEFAULT, MODE_TOOL_EXEC, PathViolationContext, normalize_rel_path_allow_root,
    to_abs_path,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionEntry {
    pub path: String,
    pub byte_size: u64,
    pub mode: i32,
    pub writable: bool,
    pub executable: bool,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub input_schema: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", content = "output", rename_all = "lowercase")]
pub enum ProjectionInvokeOutcome {
    Json(Value),
    Text(String),
    Error { message: String, code: i32 },
}

#[async_trait]
pub trait ProjectionProvider: Send + Sync {
    fn prefix(&self) -> &str;

    async fn list(&self) -> Result<Vec<ProjectionEntry>, BrainFsError>;

    async fn read(&self, sub_path: &str) -> Result<Option<Vec<u8>>, BrainFsError>;

    async fn write(&self, _sub_path: &str, _bytes: &[u8]) -> Result<(), BrainFsError> {
        Err(BrainFsError::ProjectionReadOnly {
            path: format!("{}/{}", self.prefix().trim_end_matches('/'), _sub_path),
        })
    }

    async fn invoke(
        &self,
        sub_path: &str,
        _args: Value,
    ) -> Result<ProjectionInvokeOutcome, BrainFsError> {
        Err(BrainFsError::InvalidArgument(format!(
            "projected path '{}/{}' is not an executable tool",
            self.prefix().trim_end_matches('/'),
            sub_path
        )))
    }
}

#[derive(Clone, Default)]
pub struct ProjectionRegistry {
    providers: Vec<(String, Arc<dyn ProjectionProvider>)>,
}

impl ProjectionRegistry {
    pub fn new() -> Self {
        Self {
            providers: Vec::new(),
        }
    }

    pub fn register(&mut self, provider: Arc<dyn ProjectionProvider>) -> Result<(), BrainFsError> {
        let rel = normalize_rel_path_allow_root(provider.prefix(), PathViolationContext::Read)?;
        if rel.is_empty() {
            return Err(BrainFsError::InvalidArgument(
                "projection prefix cannot be workspace root '/'".to_string(),
            ));
        }
        let norm_prefix = to_abs_path(&rel);
        self.providers.retain(|(p, _)| p != &norm_prefix);
        self.providers.push((norm_prefix, provider));
        self.providers
            .sort_by(|a, b| b.0.len().cmp(&a.0.len()).then_with(|| a.0.cmp(&b.0)));
        Ok(())
    }

    pub fn resolve(&self, abs_path: &str) -> Option<(Arc<dyn ProjectionProvider>, String)> {
        for (prefix, provider) in &self.providers {
            if abs_path == prefix {
                return Some((Arc::clone(provider), String::new()));
            }
            if let Some(rest) = abs_path.strip_prefix(prefix.as_str())
                && let Some(sub) = rest.strip_prefix('/')
            {
                return Some((Arc::clone(provider), sub.to_string()));
            }
        }
        None
    }

    pub async fn list_all(&self) -> Result<Vec<ProjectionEntry>, BrainFsError> {
        let mut all = Vec::new();
        for (prefix, provider) in &self.providers {
            let entries = provider.list().await?;
            for mut entry in entries {
                if !entry.path.starts_with('/') {
                    entry.path = if entry.path.is_empty() {
                        prefix.clone()
                    } else {
                        format!("{prefix}/{}", entry.path.trim_start_matches('/'))
                    };
                }
                all.push(entry);
            }
        }
        Ok(all)
    }

    pub fn is_empty(&self) -> bool {
        self.providers.is_empty()
    }

    /// Returns `true` if `abs_path` is inside a registered projection OR is an ancestor directory
    /// of any registered projection prefix.
    pub fn may_overlap(&self, abs_path: &str) -> bool {
        if self.providers.is_empty() {
            return false;
        }
        if abs_path == "/" {
            return true;
        }
        for (prefix, _) in &self.providers {
            if abs_path == prefix {
                return true;
            }
            if abs_path
                .strip_prefix(prefix.as_str())
                .is_some_and(|r| r.starts_with('/'))
            {
                return true;
            }
            if prefix
                .strip_prefix(abs_path)
                .is_some_and(|r| r.starts_with('/'))
            {
                return true;
            }
        }
        false
    }
}

pub struct InMemoryMapProjection {
    prefix: String,
    writable: bool,
    files: Arc<RwLock<BTreeMap<String, Vec<u8>>>>,
}

impl InMemoryMapProjection {
    pub fn new(
        prefix: impl Into<String>,
        writable: bool,
        initial: BTreeMap<String, Vec<u8>>,
    ) -> Self {
        let raw_prefix = prefix.into();
        let norm = to_abs_path(raw_prefix.trim_matches('/'));
        Self {
            prefix: norm,
            writable,
            files: Arc::new(RwLock::new(initial)),
        }
    }

    pub fn snapshot(&self) -> BTreeMap<String, Vec<u8>> {
        self.files.read().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

#[async_trait]
impl ProjectionProvider for InMemoryMapProjection {
    fn prefix(&self) -> &str {
        &self.prefix
    }

    async fn list(&self) -> Result<Vec<ProjectionEntry>, BrainFsError> {
        let guard = self.files.read().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .iter()
            .map(|(sub, data)| ProjectionEntry {
                path: format!("{}/{sub}", self.prefix.trim_end_matches('/')),
                byte_size: data.len() as u64,
                mode: MODE_FILE_DEFAULT,
                writable: self.writable,
                executable: false,
                description: None,
                input_schema: None,
            })
            .collect())
    }

    async fn read(&self, sub_path: &str) -> Result<Option<Vec<u8>>, BrainFsError> {
        let clean = sub_path.trim_start_matches('/');
        let guard = self.files.read().unwrap_or_else(|e| e.into_inner());
        Ok(guard.get(clean).cloned())
    }

    async fn write(&self, sub_path: &str, bytes: &[u8]) -> Result<(), BrainFsError> {
        if !self.writable {
            return Err(BrainFsError::ProjectionReadOnly {
                path: format!("{}/{}", self.prefix.trim_end_matches('/'), sub_path),
            });
        }
        let clean = sub_path.trim_start_matches('/').to_string();
        let mut guard = self.files.write().unwrap_or_else(|e| e.into_inner());
        guard.insert(clean, bytes.to_vec());
        Ok(())
    }
}

pub type ToolInvokeFn = Arc<
    dyn Fn(
            Value,
        ) -> futures_util::future::BoxFuture<
            'static,
            Result<ProjectionInvokeOutcome, BrainFsError>,
        > + Send
        + Sync,
>;

pub struct ExecutableToolProjection {
    tool_abs_path: String,
    description: String,
    input_schema: Value,
    handler: ToolInvokeFn,
}

impl ExecutableToolProjection {
    pub fn new(
        tool_abs_path: impl Into<String>,
        description: impl Into<String>,
        input_schema: Value,
        handler: ToolInvokeFn,
    ) -> Self {
        let raw = tool_abs_path.into();
        let abs = to_abs_path(raw.trim_matches('/'));
        Self {
            tool_abs_path: abs,
            description: description.into(),
            input_schema,
            handler,
        }
    }

    pub fn help_text(&self) -> String {
        render_tool_help(&self.tool_abs_path, &self.description, &self.input_schema)
    }
}

#[async_trait]
impl ProjectionProvider for ExecutableToolProjection {
    fn prefix(&self) -> &str {
        &self.tool_abs_path
    }

    async fn list(&self) -> Result<Vec<ProjectionEntry>, BrainFsError> {
        let stub = self.help_text();
        Ok(vec![ProjectionEntry {
            path: self.tool_abs_path.clone(),
            byte_size: stub.len() as u64,
            mode: MODE_TOOL_EXEC,
            writable: false,
            executable: true,
            description: Some(self.description.clone()),
            input_schema: Some(self.input_schema.clone()),
        }])
    }

    async fn read(&self, sub_path: &str) -> Result<Option<Vec<u8>>, BrainFsError> {
        if !sub_path.is_empty() {
            return Ok(None);
        }
        // Return a secret-free usage stub when inspected as a file.
        let stub = format!(
            "#!/bin/sh\n# Projected BrainFS host tool: {}\n# Run with --help for options.\n",
            self.tool_abs_path
        );
        Ok(Some(stub.into_bytes()))
    }

    async fn invoke(
        &self,
        sub_path: &str,
        args: Value,
    ) -> Result<ProjectionInvokeOutcome, BrainFsError> {
        if !sub_path.is_empty() {
            return Err(BrainFsError::NotFound {
                path: format!("{}/{sub_path}", self.tool_abs_path),
            });
        }
        (self.handler)(args).await
    }
}

pub fn render_tool_help(tool_path: &str, description: &str, schema: &Value) -> String {
    let mut out = String::new();
    out.push_str(&format!("Usage: {tool_path} [OPTIONS]\n\n"));
    if !description.trim().is_empty() {
        out.push_str(description.trim());
        out.push_str("\n\n");
    }
    out.push_str("Options:\n");
    out.push_str("  -h, --help    Print this help message and exit\n");

    let required: Vec<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();

    if let Some(props) = schema.get("properties").and_then(Value::as_object) {
        for (name, prop) in props {
            let ty = prop.get("type").and_then(Value::as_str).unwrap_or("value");
            let desc = prop
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("");
            let req_tag = if required.contains(&name.as_str()) {
                " (required)"
            } else {
                ""
            };
            if desc.is_empty() {
                out.push_str(&format!("  --{name} <{ty}>{req_tag}\n"));
            } else {
                out.push_str(&format!("  --{name} <{ty}>{req_tag}    {desc}\n"));
            }
        }
    }
    out
}

pub fn parse_tool_invocation_args(
    argv: &[String],
    stdin: &str,
    schema: Option<&Value>,
) -> Result<Option<Value>, BrainFsError> {
    if argv.len() == 1 && (argv[0] == "--help" || argv[0] == "-h") {
        return Ok(None);
    }

    if argv.is_empty() && !stdin.trim().is_empty() {
        let parsed: Value = serde_json::from_str(stdin.trim()).map_err(|err| {
            BrainFsError::InvalidArgument(format!("invalid JSON on tool stdin: {err}"))
        })?;
        return Ok(Some(parsed));
    }

    let props = schema
        .and_then(|s| s.get("properties"))
        .and_then(Value::as_object);

    let mut map = Map::new();
    let mut idx = 0;
    while idx < argv.len() {
        let token = &argv[idx];
        if let Some(rest) = token.strip_prefix("--") {
            if let Some((key, inline_val)) = rest.split_once('=') {
                let coerced = coerce_arg_value(key, inline_val, props);
                map.insert(key.to_string(), coerced);
                idx += 1;
            } else {
                let expected_bool = props
                    .and_then(|p| p.get(rest))
                    .and_then(|s| s.get("type"))
                    .and_then(Value::as_str)
                    == Some("boolean");
                if expected_bool && argv.get(idx + 1).is_none_or(|next| next.starts_with("--")) {
                    map.insert(rest.to_string(), Value::Bool(true));
                    idx += 1;
                } else if let Some(val_token) = argv.get(idx + 1) {
                    let coerced = coerce_arg_value(rest, val_token, props);
                    map.insert(rest.to_string(), coerced);
                    idx += 2;
                } else {
                    map.insert(rest.to_string(), Value::Bool(true));
                    idx += 1;
                }
            }
        } else {
            idx += 1;
        }
    }

    Ok(Some(Value::Object(map)))
}

fn coerce_arg_value(key: &str, raw: &str, props: Option<&Map<String, Value>>) -> Value {
    let declared_type = props
        .and_then(|p| p.get(key))
        .and_then(|s| s.get("type"))
        .and_then(Value::as_str);

    match declared_type {
        Some("integer") => raw
            .parse::<i64>()
            .map(|n| Value::Number(n.into()))
            .unwrap_or_else(|_| Value::String(raw.to_string())),
        Some("number") => raw
            .parse::<f64>()
            .ok()
            .and_then(serde_json::Number::from_f64)
            .map(Value::Number)
            .unwrap_or_else(|| Value::String(raw.to_string())),
        Some("boolean") => match raw {
            "true" | "1" => Value::Bool(true),
            "false" | "0" => Value::Bool(false),
            _ => Value::String(raw.to_string()),
        },
        Some("object") | Some("array") => {
            serde_json::from_str(raw).unwrap_or_else(|_| Value::String(raw.to_string()))
        }
        Some("string") => Value::String(raw.to_string()),
        _ => {
            if let Ok(n) = raw.parse::<i64>() {
                Value::Number(n.into())
            } else if raw == "true" {
                Value::Bool(true)
            } else if raw == "false" {
                Value::Bool(false)
            } else {
                Value::String(raw.to_string())
            }
        }
    }
}

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use bashkit::{Builtin, BuiltinContext, ExecResult, FileSystem, vfs_join};
use brainfs_core::projection::{
    ProjectionInvokeOutcome, parse_tool_invocation_args, render_tool_help,
};
use brainfs_core::turn::BrainFsTurn;
use grep_regex::RegexMatcher;
use grep_searcher::Searcher;
use grep_searcher::sinks::UTF8;
use serde_json::{Map, Value, json};

pub struct ProjectionInvokeBuiltin {
    pub turn: Arc<BrainFsTurn>,
}

#[async_trait]
impl Builtin for ProjectionInvokeBuiltin {
    async fn execute(&self, ctx: BuiltinContext<'_>) -> bashkit::Result<ExecResult> {
        let Some(tool_path) = ctx.args.first() else {
            return Ok(ExecResult::err(
                "__brainfs_invoke: missing projected tool path\n",
                2,
            ));
        };
        let rest_args = &ctx.args[1..];
        let stdin_str = ctx
            .stdin
            .map(|s| s.text_lossy().into_owned())
            .unwrap_or_default();

        let policy = self.turn.handle().policy();
        let rel = match policy.check_read(tool_path) {
            Ok(r) => r,
            Err(err) => return Ok(ExecResult::err(format!("{tool_path}: {err}\n"), 126)),
        };
        if let Err(err) = policy.check_write(tool_path) {
            return Ok(ExecResult::err(format!("{tool_path}: {err}\n"), 126));
        }
        let norm_abs = brainfs_core::vfs::to_abs_path(&rel);

        let projections = self.turn.handle().projections();
        let Some((provider, sub_path)) = projections.resolve(&norm_abs) else {
            return Ok(ExecResult::err(
                format!("{tool_path}: projected tool not found\n"),
                127,
            ));
        };

        let entries = provider
            .list()
            .await
            .map_err(|e| std::io::Error::other(e.to_string()))?;
        let Some(matching) = entries.iter().find(|e| e.path == norm_abs) else {
            return Ok(ExecResult::err(
                format!("{tool_path}: projected tool not found\n"),
                127,
            ));
        };

        let description = matching.description.as_deref().unwrap_or("");
        let schema = matching
            .input_schema
            .clone()
            .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));

        let parsed_args = match parse_tool_invocation_args(rest_args, &stdin_str, Some(&schema)) {
            Ok(None) => {
                // --help / -h: render local schema help without invoking host callback!
                let help = render_tool_help(&norm_abs, description, &schema);
                return Ok(ExecResult::ok(help));
            }
            Ok(Some(v)) => v,
            Err(err) => {
                return Ok(ExecResult::err(format!("{tool_path}: {err}\n"), 2));
            }
        };

        // Invoking a projected tool executes host side effects, so enforce write_rules too.
        if let Err(err) = policy.check_write(tool_path) {
            return Ok(ExecResult::err(format!("{tool_path}: {err}\n"), 126));
        }

        match provider.invoke(&sub_path, parsed_args).await {
            Ok(ProjectionInvokeOutcome::Json(val)) => {
                let text = serde_json::to_string(&val).unwrap_or_else(|_| "null".to_string());
                Ok(ExecResult::ok(format!("{text}\n")))
            }
            Ok(ProjectionInvokeOutcome::Text(mut text)) => {
                if !text.ends_with('\n') {
                    text.push('\n');
                }
                Ok(ExecResult::ok(text))
            }
            Ok(ProjectionInvokeOutcome::Error { message, code }) => {
                let exit = if code == 0 { 1 } else { code };
                Ok(ExecResult::err(format!("{message}\n"), exit))
            }
            Err(err) => Ok(ExecResult::err(format!("{tool_path}: {err}\n"), 1)),
        }
    }
}

pub struct BoundedYesBuiltin {
    pub max_bytes: usize,
}

#[async_trait]
impl Builtin for BoundedYesBuiltin {
    async fn execute(&self, ctx: BuiltinContext<'_>) -> bashkit::Result<ExecResult> {
        let word = if ctx.args.is_empty() {
            "y".to_string()
        } else {
            ctx.args.join(" ")
        };
        let line = format!("{word}\n");
        let target = self.max_bytes.saturating_add(65_536);
        let repeats = (target / line.len().max(1)).max(1);
        let mut out = String::with_capacity(repeats * line.len());
        for _ in 0..repeats {
            out.push_str(&line);
        }
        Ok(ExecResult::ok(out))
    }
}

pub struct ChangesBuiltin {
    pub turn: Arc<BrainFsTurn>,
}

#[async_trait]
impl Builtin for ChangesBuiltin {
    async fn execute(&self, ctx: BuiltinContext<'_>) -> bashkit::Result<ExecResult> {
        let as_json = ctx.args.iter().any(|a| a == "--json");
        let items = self.turn.overlay_changes().await;
        if as_json {
            let arr: Vec<Value> = items
                .into_iter()
                .map(|(op, path)| json!({ "op": op, "path": path }))
                .collect();
            let s = serde_json::to_string_pretty(&arr).unwrap_or_else(|_| "[]".to_string());
            return Ok(ExecResult::ok(format!("{s}\n")));
        }
        let mut out = String::new();
        for (op, path) in items {
            let tag = match op.as_str() {
                "add" => "A",
                "modify" => "M",
                "delete" => "D",
                "rename" => "R",
                "copy" => "C",
                _ => "?",
            };
            out.push_str(&format!("{tag} {path}\n"));
        }
        Ok(ExecResult::ok(out))
    }
}

async fn read_input_bytes(
    fs: &Arc<dyn FileSystem>,
    cwd: &Path,
    file_arg: Option<&str>,
    stdin: Option<&bashkit::StreamData>,
) -> std::result::Result<Vec<u8>, String> {
    if let Some(p) = file_arg.filter(|s| *s != "-") {
        let full = vfs_join(cwd, p);
        fs.read_file(&full).await.map_err(|e| format!("{p}: {e}"))
    } else if let Some(s) = stdin {
        Ok(s.as_bytes().to_vec())
    } else {
        Ok(Vec::new())
    }
}

pub struct XanBuiltin;

#[async_trait]
impl Builtin for XanBuiltin {
    async fn execute(&self, ctx: BuiltinContext<'_>) -> bashkit::Result<ExecResult> {
        let Some(subcmd) = ctx.args.first().map(String::as_str) else {
            return Ok(ExecResult::err(
                "Usage: xan <headers|count|select|search|slice> [args] [file]\n",
                2,
            ));
        };
        if subcmd == "--help" || subcmd == "-h" {
            return Ok(ExecResult::ok(
                "Usage: xan <headers|count|select|search|slice> [options] [file]\n",
            ));
        }

        match subcmd {
            "headers" => {
                let raw = match read_input_bytes(
                    &ctx.fs,
                    ctx.cwd,
                    ctx.args.get(1).map(String::as_str),
                    ctx.stdin,
                )
                .await
                {
                    Ok(b) => b,
                    Err(msg) => return Ok(ExecResult::err(format!("xan: {msg}\n"), 1)),
                };
                let mut rdr = csv::ReaderBuilder::new().from_reader(raw.as_slice());
                let headers = match rdr.headers() {
                    Ok(h) => h,
                    Err(e) => return Ok(ExecResult::err(format!("xan: {e}\n"), 1)),
                };
                let mut out = String::new();
                for (idx, h) in headers.iter().enumerate() {
                    out.push_str(&format!("{idx}\t{h}\n"));
                }
                Ok(ExecResult::ok(out))
            }
            "count" => {
                let raw = match read_input_bytes(
                    &ctx.fs,
                    ctx.cwd,
                    ctx.args.get(1).map(String::as_str),
                    ctx.stdin,
                )
                .await
                {
                    Ok(b) => b,
                    Err(msg) => return Ok(ExecResult::err(format!("xan: {msg}\n"), 1)),
                };
                let mut rdr = csv::ReaderBuilder::new().from_reader(raw.as_slice());
                let count = rdr.records().filter(Result::is_ok).count();
                Ok(ExecResult::ok(format!("{count}\n")))
            }
            "select" => {
                let Some(cols_arg) = ctx.args.get(1) else {
                    return Ok(ExecResult::err("xan select: missing column names\n", 2));
                };
                let raw = match read_input_bytes(
                    &ctx.fs,
                    ctx.cwd,
                    ctx.args.get(2).map(String::as_str),
                    ctx.stdin,
                )
                .await
                {
                    Ok(b) => b,
                    Err(msg) => return Ok(ExecResult::err(format!("xan: {msg}\n"), 1)),
                };
                let wanted: Vec<&str> = cols_arg.split(',').map(str::trim).collect();
                let mut rdr = csv::ReaderBuilder::new().from_reader(raw.as_slice());
                let headers = match rdr.headers() {
                    Ok(h) => h.clone(),
                    Err(e) => return Ok(ExecResult::err(format!("xan: {e}\n"), 1)),
                };
                let indices: Vec<usize> = wanted
                    .iter()
                    .filter_map(|w| headers.iter().position(|h| h == *w))
                    .collect();
                let mut wtr = csv::Writer::from_writer(Vec::new());
                let sel_headers: Vec<&str> =
                    indices.iter().filter_map(|&i| headers.get(i)).collect();
                let _ = wtr.write_record(&sel_headers);
                for rec in rdr.records().flatten() {
                    let row: Vec<&str> =
                        indices.iter().map(|&i| rec.get(i).unwrap_or("")).collect();
                    let _ = wtr.write_record(&row);
                }
                let out_bytes = wtr.into_inner().unwrap_or_default();
                Ok(ExecResult::ok(
                    String::from_utf8_lossy(&out_bytes).into_owned(),
                ))
            }
            "search" => {
                let Some(pattern) = ctx.args.get(1) else {
                    return Ok(ExecResult::err("xan search: missing pattern\n", 2));
                };
                let raw = match read_input_bytes(
                    &ctx.fs,
                    ctx.cwd,
                    ctx.args.get(2).map(String::as_str),
                    ctx.stdin,
                )
                .await
                {
                    Ok(b) => b,
                    Err(msg) => return Ok(ExecResult::err(format!("xan: {msg}\n"), 1)),
                };
                let matcher = match RegexMatcher::new(pattern) {
                    Ok(m) => m,
                    Err(e) => return Ok(ExecResult::err(format!("xan search: {e}\n"), 2)),
                };
                let mut rdr = csv::ReaderBuilder::new().from_reader(raw.as_slice());
                let headers = match rdr.headers() {
                    Ok(h) => h.clone(),
                    Err(e) => return Ok(ExecResult::err(format!("xan: {e}\n"), 1)),
                };
                let mut wtr = csv::Writer::from_writer(Vec::new());
                let _ = wtr.write_record(&headers);
                for rec in rdr.records().flatten() {
                    let joined = rec.iter().collect::<Vec<_>>().join(",");
                    let mut matched = false;
                    let _ = Searcher::new().search_slice(
                        &matcher,
                        joined.as_bytes(),
                        UTF8(|_, _| {
                            matched = true;
                            Ok(false)
                        }),
                    );
                    if matched {
                        let _ = wtr.write_record(&rec);
                    }
                }
                let out_bytes = wtr.into_inner().unwrap_or_default();
                Ok(ExecResult::ok(
                    String::from_utf8_lossy(&out_bytes).into_owned(),
                ))
            }
            "slice" => {
                let mut limit: usize = 10;
                let mut file_arg: Option<&str> = None;
                let mut i = 1;
                while i < ctx.args.len() {
                    if (ctx.args[i] == "-l" || ctx.args[i] == "--len")
                        && let Some(val) = ctx.args.get(i + 1)
                    {
                        limit = val.parse::<usize>().unwrap_or(10);
                        i += 2;
                        continue;
                    }
                    file_arg = Some(ctx.args[i].as_str());
                    i += 1;
                }
                let raw = match read_input_bytes(&ctx.fs, ctx.cwd, file_arg, ctx.stdin).await {
                    Ok(b) => b,
                    Err(msg) => return Ok(ExecResult::err(format!("xan: {msg}\n"), 1)),
                };
                let mut rdr = csv::ReaderBuilder::new().from_reader(raw.as_slice());
                let headers = match rdr.headers() {
                    Ok(h) => h.clone(),
                    Err(e) => return Ok(ExecResult::err(format!("xan: {e}\n"), 1)),
                };
                let mut wtr = csv::Writer::from_writer(Vec::new());
                let _ = wtr.write_record(&headers);
                for rec in rdr.records().flatten().take(limit) {
                    let _ = wtr.write_record(&rec);
                }
                let out_bytes = wtr.into_inner().unwrap_or_default();
                Ok(ExecResult::ok(
                    String::from_utf8_lossy(&out_bytes).into_owned(),
                ))
            }
            other => Ok(ExecResult::err(
                format!("xan: unknown subcommand '{other}'\n"),
                2,
            )),
        }
    }
}

pub struct HtmlToMarkdownBuiltin;

#[async_trait]
impl Builtin for HtmlToMarkdownBuiltin {
    async fn execute(&self, ctx: BuiltinContext<'_>) -> bashkit::Result<ExecResult> {
        if ctx.args.iter().any(|a| a == "--help" || a == "-h") {
            return Ok(ExecResult::ok("Usage: html-to-markdown [file]\n"));
        }
        let raw = match read_input_bytes(
            &ctx.fs,
            ctx.cwd,
            ctx.args.first().map(String::as_str),
            ctx.stdin,
        )
        .await
        {
            Ok(b) => b,
            Err(msg) => return Ok(ExecResult::err(format!("html-to-markdown: {msg}\n"), 1)),
        };
        let html = String::from_utf8_lossy(&raw);
        let md = convert_html_to_markdown(&html);
        Ok(ExecResult::ok(md))
    }
}

pub fn convert_html_to_markdown(html: &str) -> String {
    let mut out = String::new();
    let mut chars = html.chars().peekable();
    let mut skip_depth = 0usize;
    let mut pending_href: Option<String> = None;
    let mut link_text = String::new();
    let mut in_link = false;

    while let Some(ch) = chars.next() {
        if ch == '<' {
            let mut tag_raw = String::new();
            for tc in chars.by_ref() {
                if tc == '>' {
                    break;
                }
                tag_raw.push(tc);
            }
            let trimmed = tag_raw.trim();
            let lower = trimmed.to_ascii_lowercase();
            let tag_name = lower
                .split_whitespace()
                .next()
                .unwrap_or("")
                .trim_end_matches('/');

            if tag_name == "script" || tag_name == "style" || tag_name == "head" {
                if !trimmed.ends_with('/') {
                    skip_depth += 1;
                }
                continue;
            }
            if tag_name == "/script" || tag_name == "/style" || tag_name == "/head" {
                skip_depth = skip_depth.saturating_sub(1);
                continue;
            }
            if skip_depth > 0 {
                continue;
            }

            match tag_name {
                "h1" => out.push_str("\n# "),
                "h2" => out.push_str("\n## "),
                "h3" => out.push_str("\n### "),
                "h4" => out.push_str("\n#### "),
                "/h1" | "/h2" | "/h3" | "/h4" | "/p" | "/div" => out.push_str("\n\n"),
                "br" => out.push('\n'),
                "li" => out.push_str("\n- "),
                "strong" | "b" | "/strong" | "/b" => out.push_str("**"),
                "em" | "i" | "/em" | "/i" => out.push('*'),
                "code" | "/code" => out.push('`'),
                "pre" => out.push_str("\n```\n"),
                "/pre" => out.push_str("\n```\n"),
                "a" => {
                    pending_href = extract_attr(trimmed, "href");
                    in_link = true;
                    link_text.clear();
                }
                "/a" => {
                    in_link = false;
                    if let Some(href) = pending_href.take() {
                        out.push_str(&format!("[{}]({href})", link_text.trim()));
                    } else {
                        out.push_str(&link_text);
                    }
                    link_text.clear();
                }
                _ => {}
            }
        } else if skip_depth == 0 {
            if in_link {
                link_text.push(ch);
            } else {
                out.push(ch);
            }
        }
    }

    let decoded = out
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ");

    let mut collapsed = String::new();
    let mut blank_run = 0usize;
    for line in decoded.lines() {
        let trimmed_end = line.trim_end();
        if trimmed_end.trim().is_empty() {
            blank_run += 1;
            if blank_run <= 1 && !collapsed.is_empty() {
                collapsed.push('\n');
            }
        } else {
            blank_run = 0;
            collapsed.push_str(trimmed_end.trim_start_matches(' '));
            collapsed.push('\n');
        }
    }
    collapsed
}

fn extract_attr(tag: &str, attr_name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let needle = format!("{attr_name}=");
    let pos = lower.find(&needle)?;
    let rest = &tag[pos + needle.len()..].trim_start();
    let quote = rest.chars().next()?;
    if quote == '"' || quote == '\'' {
        let inner = &rest[1..];
        let end = inner.find(quote)?;
        Some(inner[..end].to_string())
    } else {
        Some(rest.split_whitespace().next()?.to_string())
    }
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct MiniSqlDb {
    tables: BTreeMap<String, MiniTable>,
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct MiniTable {
    columns: Vec<String>,
    rows: Vec<Vec<Value>>,
}

pub struct Sqlite3Builtin;

#[async_trait]
impl Builtin for Sqlite3Builtin {
    async fn execute(&self, ctx: BuiltinContext<'_>) -> bashkit::Result<ExecResult> {
        let mut json_mode = false;
        let mut positional: Vec<&str> = Vec::new();
        for arg in ctx.args {
            if arg == "-json" || arg == "--json" {
                json_mode = true;
            } else if arg == "--help" || arg == "-h" {
                return Ok(ExecResult::ok("Usage: sqlite3 [-json] [db_file] [sql]\n"));
            } else if !arg.starts_with('-') {
                positional.push(arg.as_str());
            }
        }

        let db_arg = positional.first().copied().unwrap_or(":memory:");
        let sql_input = if let Some(s) = positional.get(1) {
            (*s).to_string()
        } else if let Some(stdin) = ctx.stdin {
            stdin.text_lossy().into_owned()
        } else {
            String::new()
        };

        let db_path = if db_arg != ":memory:" {
            Some(vfs_join(ctx.cwd, db_arg))
        } else {
            None
        };

        let mut db: MiniSqlDb = if let Some(ref p) = db_path
            && let Ok(bytes) = ctx.fs.read_file(p).await
        {
            serde_json::from_slice(&bytes).unwrap_or_default()
        } else {
            MiniSqlDb::default()
        };

        let mut output = String::new();
        let mut mutated = false;

        for raw_stmt in sql_input.split(';') {
            let stmt = raw_stmt.trim();
            if stmt.is_empty() {
                continue;
            }
            if stmt == ".tables" {
                let names: Vec<&str> = db.tables.keys().map(String::as_str).collect();
                output.push_str(&names.join(" "));
                output.push('\n');
                continue;
            }
            let upper = stmt.to_ascii_uppercase();
            if upper.starts_with("CREATE TABLE") {
                if let Some((tname, cols)) = parse_create_table(stmt) {
                    db.tables.entry(tname).or_insert(MiniTable {
                        columns: cols,
                        rows: Vec::new(),
                    });
                    mutated = true;
                }
            } else if upper.starts_with("INSERT INTO") {
                if let Some((tname, vals)) = parse_insert_into(stmt)
                    && let Some(tbl) = db.tables.get_mut(&tname)
                {
                    tbl.rows.push(vals);
                    mutated = true;
                }
            } else if upper.starts_with("SELECT ") {
                match execute_select(&db, stmt, json_mode) {
                    Ok(s) => output.push_str(&s),
                    Err(err) => return Ok(ExecResult::err(format!("sqlite3: {err}\n"), 1)),
                }
            }
        }

        if mutated
            && let Some(ref p) = db_path
            && let Ok(bytes) = serde_json::to_vec(&db)
        {
            let _ = ctx.fs.write_file(p, &bytes).await;
        }

        Ok(ExecResult::ok(output))
    }
}

fn parse_create_table(stmt: &str) -> Option<(String, Vec<String>)> {
    let open = stmt.find('(')?;
    let close = stmt.rfind(')')?;
    let head = stmt[..open].trim();
    let tname = head
        .split_whitespace()
        .last()?
        .trim_matches('"')
        .to_string();
    let cols = stmt[open + 1..close]
        .split(',')
        .filter_map(|c| c.split_whitespace().next())
        .map(|c| c.trim_matches('"').to_string())
        .collect();
    Some((tname, cols))
}

fn parse_insert_into(stmt: &str) -> Option<(String, Vec<Value>)> {
    let upper = stmt.to_ascii_uppercase();
    let values_pos = upper.find("VALUES")?;
    let head = stmt[..values_pos].trim();
    let table_part = head
        .split('(')
        .next()?
        .split_whitespace()
        .nth(2)?
        .trim_matches('"')
        .to_string();
    let rest = stmt[values_pos + 6..].trim();
    let open = rest.find('(')?;
    let close = rest.rfind(')')?;
    let vals = rest[open + 1..close]
        .split(',')
        .map(|tok| {
            let t = tok.trim();
            if let Some(s) = t.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')) {
                Value::String(s.to_string())
            } else if let Ok(n) = t.parse::<i64>() {
                Value::Number(n.into())
            } else if let Ok(f) = t.parse::<f64>()
                && let Some(num) = serde_json::Number::from_f64(f)
            {
                Value::Number(num)
            } else {
                Value::String(t.to_string())
            }
        })
        .collect();
    Some((table_part, vals))
}

fn execute_select(db: &MiniSqlDb, stmt: &str, json_mode: bool) -> Result<String, String> {
    let upper = stmt.to_ascii_uppercase();
    let Some(from_pos) = upper.find(" FROM ") else {
        let expr = stmt[7..].trim().trim_matches('\'');
        return Ok(format!("{expr}\n"));
    };
    let proj_part = stmt[7..from_pos].trim();
    let after_from = stmt[from_pos + 6..].trim();
    let tname = after_from
        .split_whitespace()
        .next()
        .ok_or_else(|| "missing table name".to_string())?
        .trim_matches('"');
    let tbl = db
        .tables
        .get(tname)
        .ok_or_else(|| format!("no such table: {tname}"))?;

    if proj_part.eq_ignore_ascii_case("COUNT(*)") {
        return Ok(format!("{}\n", tbl.rows.len()));
    }

    let col_indices: Vec<(String, usize)> = if proj_part == "*" {
        tbl.columns
            .iter()
            .enumerate()
            .map(|(i, c)| (c.clone(), i))
            .collect()
    } else {
        proj_part
            .split(',')
            .filter_map(|c| {
                let clean = c.trim().trim_matches('"');
                tbl.columns
                    .iter()
                    .position(|tc| tc == clean)
                    .map(|idx| (clean.to_string(), idx))
            })
            .collect()
    };

    if json_mode {
        let arr: Vec<Value> = tbl
            .rows
            .iter()
            .map(|r| {
                let mut m = Map::new();
                for (cname, idx) in &col_indices {
                    m.insert(cname.clone(), r.get(*idx).cloned().unwrap_or(Value::Null));
                }
                Value::Object(m)
            })
            .collect();
        return Ok(format!(
            "{}\n",
            serde_json::to_string(&arr).unwrap_or_else(|_| "[]".to_string())
        ));
    }

    let mut out = String::new();
    for r in &tbl.rows {
        let parts: Vec<String> = col_indices
            .iter()
            .map(|(_, idx)| match r.get(*idx) {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Number(n)) => n.to_string(),
                Some(Value::Bool(b)) => b.to_string(),
                _ => String::new(),
            })
            .collect();
        out.push_str(&parts.join("|"));
        out.push('\n');
    }
    Ok(out)
}

/// Pure-Rust ripgrep slice search powered by `grep-regex` and `grep-searcher`.
pub fn rg_search_bytes(pattern: &str, bytes: &[u8]) -> Result<Vec<(u64, String)>, String> {
    let matcher = RegexMatcher::new(pattern).map_err(|e| e.to_string())?;
    let mut hits = Vec::new();
    Searcher::new()
        .search_slice(
            &matcher,
            bytes,
            UTF8(|line_num, line| {
                hits.push((
                    line_num,
                    line.trim_end_matches(&['\r', '\n'][..]).to_string(),
                ));
                Ok(true)
            }),
        )
        .map_err(|e| e.to_string())?;
    Ok(hits)
}

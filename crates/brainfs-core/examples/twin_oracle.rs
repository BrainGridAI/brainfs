//! BFS-51 R5: the Rust side of the SQL twin test. A test-only binary that ships in no package.
//!
//! It reads one JSON case a line from stdin, `{"pair": "glob" | "overlap" | "symlink", "a": .., "b": ..}`,
//! and prints one JSON line: `{"ok": true | false}` for an answer, or `{"err": "<message>"}` when
//! the Rust function refuses the input. `tests/integration/sql-twins.test.ts` sends the same case
//! to the SQL twin (`app_glob_matches`, `app_patterns_overlap`, `app_is_valid_rel_symlink`).

use std::io::{BufRead, Write};

use brainfs_core::claims::{pattern_matches_abs_path, patterns_overlap};
use brainfs_core::vfs::{PathViolationContext, resolve_symlink_rel};
use serde_json::{Value, json};

fn answer(case: &Value) -> Value {
    let a = case["a"].as_str().unwrap_or_default();
    let b = case["b"].as_str().unwrap_or_default();
    let result = match case["pair"].as_str() {
        Some("glob") => pattern_matches_abs_path(a, b),
        Some("overlap") => patterns_overlap(a, b),
        // `a` is the link path, `b` its target; an Ok resolution is a valid relative symlink.
        Some("symlink") => resolve_symlink_rel(a, b, PathViolationContext::Write).map(|_| true),
        other => return json!({ "err": format!("unknown pair {other:?}") }),
    };
    match result {
        Ok(v) => json!({ "ok": v }),
        Err(e) => json!({ "err": e.to_string() }),
    }
}

fn main() {
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line.expect("read a line of stdin");
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(case) => answer(&case),
            Err(e) => json!({ "err": format!("bad case: {e}") }),
        };
        writeln!(out, "{reply}").expect("write a line of stdout");
    }
}

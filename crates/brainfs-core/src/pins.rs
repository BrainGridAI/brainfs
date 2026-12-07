//! Blob pins: host-wide `(scope_id, sha256)` references that keep a blob through garbage
//! collection. This module holds the input rules (K2 digest, K5 scope, the batch limit) and the
//! one parser of the `{"ok": ...}` envelope that the pin SQL functions return.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::BrainFsError;

/// Most digests in one pin, unpin or stage batch, counted before duplicates are removed.
pub const MAX_PIN_BATCH: usize = 10_000;
/// Most Unicode code points in a scope id (K5).
pub const MAX_SCOPE_CHARS: usize = 512;
/// Page size of `list_pinned_blobs` when the caller gives no `limit`.
pub const DEFAULT_PIN_LIST_LIMIT: u32 = 1_000;
/// Largest page `list_pinned_blobs` returns.
pub const MAX_PIN_LIST_LIMIT: u32 = 10_000;
/// Pins removed per transaction by `unpin_scope`.
pub const UNPIN_SCOPE_BATCH: i32 = 10_000;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinResult {
    pub pinned: u64,
    pub already_pinned: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedBlob {
    pub sha256: String,
    pub byte_size: u64,
    pub created_at: DateTime<Utc>,
}

/// K5: 1 to 512 code points, at least one of them not white space, and no U+0000 (Postgres
/// text cannot hold it, so the in-memory store refuses it too).
pub fn validate_scope(scope_id: &str) -> Result<(), BrainFsError> {
    if scope_id.trim().is_empty()
        || scope_id.contains('\0')
        || scope_id.chars().count() > MAX_SCOPE_CHARS
    {
        return Err(BrainFsError::InvalidArgument(format!(
            "scope_id must hold 1 to {MAX_SCOPE_CHARS} characters, at least one that is not white space, and no NUL character"
        )));
    }
    Ok(())
}

/// K2: 64 lowercase hexadecimal characters.
pub fn is_valid_digest(sha256: &str) -> bool {
    sha256.len() == 64
        && sha256
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn validate_digest(sha256: &str) -> Result<(), BrainFsError> {
    if is_valid_digest(sha256) {
        Ok(())
    } else {
        Err(BrainFsError::InvalidArgument(
            "every sha256 must be 64 lowercase hexadecimal characters".to_string(),
        ))
    }
}

/// Checks the batch limit on the raw input, then each digest, and returns the digests
/// deduplicated and sorted ascending.
pub fn validate_batch(sha256s: &[String]) -> Result<Vec<String>, BrainFsError> {
    if sha256s.len() > MAX_PIN_BATCH {
        return Err(BrainFsError::InvalidArgument(format!(
            "a batch holds at most {MAX_PIN_BATCH} digests, got {}",
            sha256s.len()
        )));
    }
    for sha in sha256s {
        validate_digest(sha)?;
    }
    let mut sorted: Vec<String> = sha256s.to_vec();
    sorted.sort();
    sorted.dedup();
    Ok(sorted)
}

/// Checks `after` (K2) and `limit` (1 to 10,000) and returns the effective limit.
pub fn validate_list_args(after: Option<&str>, limit: Option<u32>) -> Result<u32, BrainFsError> {
    if let Some(after) = after
        && !is_valid_digest(after)
    {
        return Err(BrainFsError::InvalidArgument(
            "after must be 64 lowercase hexadecimal characters".to_string(),
        ));
    }
    let limit = limit.unwrap_or(DEFAULT_PIN_LIST_LIMIT);
    if limit == 0 || limit > MAX_PIN_LIST_LIMIT {
        return Err(BrainFsError::InvalidArgument(format!(
            "limit must be an integer from 1 to {MAX_PIN_LIST_LIMIT}"
        )));
    }
    Ok(limit)
}

/// Most digests a `blob_not_found` message names; the full list is in `sha256s`.
pub const MAX_DIGESTS_IN_MESSAGE: usize = 10;

/// The digests of a `blob_not_found` message: the first 10, then "and N more", so a refused
/// batch of 10,000 does not put 650 KB into the message.
pub fn summarize_digests(sha256s: &[String]) -> String {
    let shown = sha256s
        .iter()
        .take(MAX_DIGESTS_IN_MESSAGE)
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join(", ");
    match sha256s.len().saturating_sub(MAX_DIGESTS_IN_MESSAGE) {
        0 => shown,
        more => format!("{shown} and {more} more"),
    }
}

/// `blob_not_found` with the digests sorted ascending and deduplicated.
pub fn blob_not_found(mut sha256s: Vec<String>) -> BrainFsError {
    sha256s.sort();
    sha256s.dedup();
    BrainFsError::BlobNotFound { sha256s }
}

/// Returns the envelope when `ok` is true, else the error it names.
pub fn parse_envelope(value: &Value) -> Result<&Value, BrainFsError> {
    match value.get("ok").and_then(Value::as_bool) {
        Some(true) => Ok(value),
        Some(false) => {
            let code = value.get("code").and_then(Value::as_str).unwrap_or("");
            let message = value
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("pin call refused")
                .to_string();
            match code {
                "invalid_argument" => Err(BrainFsError::InvalidArgument(message)),
                "blob_not_found" => {
                    let shas = value
                        .get("sha256s")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|v| v.as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default();
                    Err(blob_not_found(shas))
                }
                other => Err(BrainFsError::Storage(format!(
                    "pin call failed with code '{other}': {message}"
                ))),
            }
        }
        None => Err(BrainFsError::Storage(format!(
            "pin call returned no ok field: {value}"
        ))),
    }
}

/// Reads a non-negative integer field of a successful envelope.
pub fn envelope_count(value: &Value, field: &str) -> Result<u64, BrainFsError> {
    parse_envelope(value)?
        .get(field)
        .and_then(Value::as_u64)
        .ok_or_else(|| BrainFsError::Storage(format!("pin call returned no '{field}' count")))
}

/// The `before` cutoff that `app_unpin_scope` returns, passed back on the next call.
pub fn envelope_before(value: &Value) -> Result<String, BrainFsError> {
    parse_envelope(value)?
        .get("before")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| BrainFsError::Storage("unpin call returned no 'before' cutoff".to_string()))
}

pub fn parse_pin_result(value: &Value) -> Result<PinResult, BrainFsError> {
    Ok(PinResult {
        pinned: envelope_count(value, "pinned")?,
        already_pinned: envelope_count(value, "alreadyPinned")?,
    })
}

pub fn parse_pinned_list(value: &Value) -> Result<Vec<PinnedBlob>, BrainFsError> {
    let pins = parse_envelope(value)?
        .get("pins")
        .cloned()
        .ok_or_else(|| BrainFsError::Storage("pin list returned no 'pins' array".to_string()))?;
    serde_json::from_value(pins)
        .map_err(|e| BrainFsError::Storage(format!("parse pin list failed: {e}")))
}

/// A blob read back by scope must have the recorded size and digest.
pub fn verify_pinned_bytes(sha256: &str, byte_size: u64, bytes: &[u8]) -> Result<(), BrainFsError> {
    if bytes.len() as u64 != byte_size {
        return Err(BrainFsError::Storage(format!(
            "pinned blob '{sha256}' has {} bytes, expected {byte_size}",
            bytes.len()
        )));
    }
    if crate::vfs::sha256_hex(bytes) != sha256 {
        return Err(BrainFsError::Storage(format!(
            "pinned blob '{sha256}' failed its sha256 check"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn scope_rules_follow_k5() {
        assert!(validate_scope("braingit:kernos:repo").is_ok());
        assert!(validate_scope("").is_err());
        assert!(validate_scope("   ").is_err());
        assert!(validate_scope("\t\n").is_err());
        assert!(validate_scope(&"é".repeat(512)).is_ok());
        assert!(validate_scope(&"a".repeat(513)).is_err());
        // Postgres text cannot hold U+0000, so every store refuses it as invalid_argument.
        assert!(validate_scope("\0").is_err());
        assert!(validate_scope("braingit:a\0b").is_err());
        assert!(validate_scope("\u{a0}\u{2003}\u{3000}").is_err());
        assert!(validate_scope("braingit:\u{a0}x").is_ok());
    }

    /// The SQL blank-scope class (table CHECK and app_pin_scope_error) names exactly the code
    /// points that `str::trim` removes, so Rust and SQL refuse the same scopes.
    #[test]
    fn sql_blank_scope_class_is_rust_white_space() {
        let sql = include_str!("../../../migrations/20261207101551_blob_pins.sql");
        let classes: Vec<&str> = sql
            .split("E'^[")
            .skip(1)
            .map(|rest| rest.split("]*$'").next().unwrap_or(""))
            .collect();
        assert_eq!(classes.len(), 2, "the CHECK and app_pin_scope_error");
        assert_eq!(classes[0], classes[1]);
        let code = |hex: &str| u32::from_str_radix(hex, 16).unwrap();
        let mut sql_set = std::collections::BTreeSet::new();
        // "\\u0009-\\u000d\\u0020..." becomes "0009-000d0020...": 4 hex digits, or a range.
        let flat = classes[0].replace("\\\\u", "");
        let mut rest = flat.as_str();
        while !rest.is_empty() {
            let lo = code(&rest[..4]);
            rest = &rest[4..];
            if let Some(range) = rest.strip_prefix('-') {
                sql_set.extend(lo..=code(&range[..4]));
                rest = &range[4..];
            } else {
                sql_set.insert(lo);
            }
        }
        let rust_set: std::collections::BTreeSet<u32> = (0..=0x10_FFFF_u32)
            .filter(|c| char::from_u32(*c).is_some_and(char::is_whitespace))
            .collect();
        assert_eq!(sql_set, rust_set);
    }

    #[test]
    fn batch_counts_before_dedup_and_sorts() {
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        assert_eq!(
            validate_batch(&[b.clone(), a.clone(), b.clone()]).unwrap(),
            vec![a.clone(), b]
        );
        assert!(validate_batch(&vec![a.clone(); 10_001]).is_err());
        assert!(validate_batch(&vec![a; 10_000]).is_ok());
        assert!(validate_batch(&["ABC".to_string()]).is_err());
        assert!(validate_batch(&["A".repeat(64)]).is_err());
    }

    #[test]
    fn list_args_bound_limit_and_after() {
        assert_eq!(validate_list_args(None, None).unwrap(), 1_000);
        assert!(validate_list_args(None, Some(0)).is_err());
        assert!(validate_list_args(None, Some(10_001)).is_err());
        assert_eq!(validate_list_args(None, Some(10_000)).unwrap(), 10_000);
        assert!(validate_list_args(Some("zz"), None).is_err());
    }

    #[test]
    fn blob_not_found_message_names_at_most_ten_digests() {
        let shas: Vec<String> = (0..10_000).map(|i| format!("{i:064x}")).collect();
        let err = blob_not_found(shas.clone());
        let message = err.to_string();
        assert!(
            message.len() < 1_000,
            "message holds {} bytes",
            message.len()
        );
        assert!(message.ends_with("and 9990 more"));
        match err {
            BrainFsError::BlobNotFound { sha256s } => assert_eq!(sha256s.len(), 10_000),
            other => panic!("unexpected {other:?}"),
        }
        assert_eq!(
            blob_not_found(vec!["b".repeat(64), "a".repeat(64)]).to_string(),
            format!("blob_not_found: {}, {}", "a".repeat(64), "b".repeat(64))
        );
    }

    #[test]
    fn envelope_maps_refusals() {
        let err = parse_pin_result(&json!({
            "ok": false, "code": "blob_not_found", "message": "x",
            "sha256s": ["b", "a", "a"]
        }))
        .unwrap_err();
        match err {
            BrainFsError::BlobNotFound { sha256s } => assert_eq!(sha256s, vec!["a", "b"]),
            other => panic!("unexpected {other:?}"),
        }
        assert_eq!(
            parse_pin_result(&json!({"ok": true, "pinned": 2, "alreadyPinned": 1})).unwrap(),
            PinResult {
                pinned: 2,
                already_pinned: 1
            }
        );
        assert!(matches!(
            parse_envelope(&json!({"ok": false, "code": "invalid_argument", "message": "m"})),
            Err(BrainFsError::InvalidArgument(_))
        ));
        let list = parse_pinned_list(&json!({"ok": true, "pins": [
            {"sha256": "a".repeat(64), "byteSize": 3, "createdAt": "2026-12-07T18:17:01.173869Z"}
        ]}))
        .unwrap();
        assert_eq!(list[0].byte_size, 3);
    }
}

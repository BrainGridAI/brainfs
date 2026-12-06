use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::BrainFsError;
use crate::vfs::{PathViolationContext, compile_glob_pattern, normalize_rel_path_allow_root};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathClaim {
    pub claim_id: Uuid,
    pub workspace_id: String,
    pub session_id: String,
    pub pattern: String,
    pub expires_at: DateTime<Utc>,
    pub created_at: DateTime<Utc>,
}

pub fn normalize_claim_pattern(raw: &str) -> Result<String, BrainFsError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(BrainFsError::InvalidArgument(
            "claim pattern cannot be empty".to_string(),
        ));
    }
    let abs = if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/{trimmed}")
    };
    // Ensure static prefix contains no '..' escape
    let prefix = static_glob_prefix(&abs);
    let _ = normalize_rel_path_allow_root(&prefix, PathViolationContext::Write)?;
    let _ = compile_glob_pattern(&abs)?;
    Ok(abs)
}

pub fn pattern_matches_abs_path(pattern: &str, abs_path: &str) -> Result<bool, BrainFsError> {
    let norm_pat = normalize_claim_pattern(pattern)?;
    if let Some(base) = norm_pat.strip_suffix("/**") {
        let base_dir = if base.is_empty() { "/" } else { base };
        if abs_path == base_dir
            || abs_path
                .strip_prefix(base_dir)
                .is_some_and(|rest| base_dir == "/" || rest.starts_with('/'))
        {
            return Ok(true);
        }
    }
    let matcher = compile_glob_pattern(&norm_pat)?.compile_matcher();
    Ok(matcher.is_match(abs_path))
}

pub fn patterns_overlap(pat_a: &str, pat_b: &str) -> Result<bool, BrainFsError> {
    let norm_a = normalize_claim_pattern(pat_a)?;
    let norm_b = normalize_claim_pattern(pat_b)?;
    if norm_a == norm_b {
        return Ok(true);
    }

    let a_has_wild = has_glob_meta(&norm_a);
    let b_has_wild = has_glob_meta(&norm_b);

    if !b_has_wild && pattern_matches_abs_path(&norm_a, &norm_b)? {
        return Ok(true);
    }
    if !a_has_wild && pattern_matches_abs_path(&norm_b, &norm_a)? {
        return Ok(true);
    }

    if a_has_wild && b_has_wild {
        let pref_a = static_glob_prefix(&norm_a);
        let pref_b = static_glob_prefix(&norm_b);
        if pref_a == "/" || pref_b == "/" || pref_a == pref_b {
            return Ok(true);
        }
        if pref_a
            .strip_prefix(&pref_b)
            .is_some_and(|rest| rest.starts_with('/'))
            || pref_b
                .strip_prefix(&pref_a)
                .is_some_and(|rest| rest.starts_with('/'))
        {
            return Ok(true);
        }
    }

    Ok(false)
}

fn has_glob_meta(pat: &str) -> bool {
    pat.contains('*') || pat.contains('?') || pat.contains('[') || pat.contains('{')
}

fn static_glob_prefix(abs_pat: &str) -> String {
    let mut kept = Vec::new();
    for seg in abs_pat.split('/') {
        if seg.is_empty() {
            continue;
        }
        if has_glob_meta(seg) {
            break;
        }
        kept.push(seg);
    }
    if kept.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", kept.join("/"))
    }
}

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
    // A '..' segment anywhere, also after a wildcard, is refused: a claim names paths as they
    // are stored, and a stored path holds no '..' (R6).
    if abs.split('/').any(|s| s == "..") {
        return Err(BrainFsError::InvalidArgument(format!(
            "claim pattern {raw:?} cannot hold a '..' segment"
        )));
    }
    // Ensure static prefix contains no '..' escape
    let prefix = static_glob_prefix(&abs);
    let _ = normalize_rel_path_allow_root(&prefix, PathViolationContext::Write)?;
    let _ = compile_glob_pattern(&abs)?;
    Ok(abs)
}

pub fn pattern_matches_abs_path(pattern: &str, abs_path: &str) -> Result<bool, BrainFsError> {
    let norm_pat = normalize_claim_pattern(pattern)?;
    // The shortcut is for a literal base only: a base with a wildcard (or a literal '*' in a
    // name) goes to the glob matcher, as the SQL twin does (RR2 FND65).
    if let Some(base) = norm_pat.strip_suffix("/**")
        && !has_glob_meta(base)
    {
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

/// BFS-51 R6: properties of the claim pattern code over generated input.
#[cfg(test)]
mod property_tests {
    use super::*;
    use proptest::prelude::*;
    use proptest::test_runner::{Config as ProptestConfig, RngSeed};

    /// K2: the cases of each property; tests/unit/fv-next-contracts.test.ts pins this number.
    const PROPERTY_CASES: u32 = 256;

    /// RR2 FND65: a recursive pattern whose base holds a wildcard takes no literal shortcut, so
    /// a path named with a literal '*' matches as in SQL.
    #[test]
    fn a_wildcard_base_takes_no_recursive_shortcut() {
        assert!(!pattern_matches_abs_path("/*/**", "/*").unwrap());
        assert!(pattern_matches_abs_path("/*/**", "/a/b").unwrap());
        assert!(pattern_matches_abs_path("/a/**", "/a").unwrap());
    }

    /// RR1 FND7: the counterexamples of the property, fixed: a '..' segment is refused wherever
    /// it stands, and a pattern with a '.' name or a '...' name still passes.
    #[test]
    fn a_parent_segment_is_refused_anywhere() {
        for raw in ["/a/../b", "/*/../b", "a/..", "..", "/a/**/../b", "/../x"] {
            assert!(
                normalize_claim_pattern(raw).is_err(),
                "{raw:?} was accepted"
            );
        }
        for raw in ["/a/.b", "/a/.../b", "/a..b/**"] {
            assert!(normalize_claim_pattern(raw).is_ok(), "{raw:?} was refused");
        }
    }

    fn config() -> ProptestConfig {
        ProptestConfig {
            cases: PROPERTY_CASES,
            rng_seed: RngSeed::Fixed(20261224),
            failure_persistence: None,
            ..ProptestConfig::default()
        }
    }

    /// RR6 FND121: the value that config() returns is K2's, whatever its source text holds;
    /// tests/unit/rust-properties.test.ts requires this test to pass.
    #[test]
    fn the_property_config_is_k2() {
        let c = config();
        assert_eq!(c.cases, PROPERTY_CASES);
        assert_eq!(c.rng_seed, RngSeed::Fixed(20261224));
        assert!(c.failure_persistence.is_none());
    }

    /// Patterns over the R5 alphabet, up to 12 characters.
    fn pattern() -> impl Strategy<Value = String> {
        prop::collection::vec(
            prop::sample::select(vec!["a", "b", "m", "d", "t", "x", "/", "*", "**", "?", "."]),
            1..=12,
        )
        .prop_map(|t| t.concat())
    }

    /// A pattern that matches `segments` by construction: each segment kept, `*`, or `?` for a
    /// one-character name, and optionally `/**` in place of the segments after the first `keep`.
    fn matching(segments: Vec<String>) -> impl Strategy<Value = String> {
        let n = segments.len();
        (prop::collection::vec(0u8..3, n), 0..=n).prop_map(move |(choice, keep)| {
            let mut out: Vec<String> = Vec::new();
            for (i, seg) in segments.iter().enumerate() {
                if keep < n && i == keep {
                    out.push("**".to_string());
                    break;
                }
                out.push(match choice[i] {
                    1 => "*".to_string(),
                    2 if seg.len() == 1 => "?".to_string(),
                    _ => seg.clone(),
                });
            }
            format!("/{}", out.join("/"))
        })
    }

    fn path_and_two_matches() -> impl Strategy<Value = (String, String, String)> {
        prop::collection::vec("[abmdtx]{1,3}", 1..=4).prop_flat_map(|segs| {
            let path = format!("/{}", segs.join("/"));
            (Just(path), matching(segs.clone()), matching(segs))
        })
    }

    proptest! {
        #![proptest_config(config())]

        #[test]
        fn normalize_claim_pattern_is_idempotent_and_absolute(raw in prop_oneof![pattern(), any::<String>()]) {
            if let Ok(v) = normalize_claim_pattern(&raw) {
                prop_assert!(v.starts_with('/'), "{v:?} does not start with /");
                prop_assert!(!v.split('/').any(|s| s == ".."), "{v:?} holds a .. segment");
                prop_assert_eq!(normalize_claim_pattern(&v).ok(), Some(v.clone()));
            }
        }

        #[test]
        fn patterns_overlap_is_symmetric(a in pattern(), b in pattern()) {
            prop_assert_eq!(patterns_overlap(&a, &b).ok(), patterns_overlap(&b, &a).ok());
        }

        #[test]
        fn two_patterns_that_match_one_path_overlap((path, a, b) in path_and_two_matches()) {
            prop_assert_eq!(pattern_matches_abs_path(&a, &path).ok(), Some(true), "{} must match {}", a, path);
            prop_assert_eq!(pattern_matches_abs_path(&b, &path).ok(), Some(true), "{} must match {}", b, path);
            prop_assert_eq!(patterns_overlap(&a, &b).ok(), Some(true), "{} and {} both match {}", a, b, path);
        }
    }
}

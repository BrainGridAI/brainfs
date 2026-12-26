use globset::{Glob, GlobBuilder, GlobSet, GlobSetBuilder};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::BrainFsError;

pub const MODE_FILE_DEFAULT: i32 = 0o644;
pub const MODE_FILE_EXEC: i32 = 0o755;
pub const MODE_TOOL_EXEC: i32 = 0o555;
pub const MODE_SYMLINK: i32 = 0o120777;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteRules {
    #[serde(default)]
    pub allow: Vec<String>,
    #[serde(default)]
    pub deny: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct AccessPolicy {
    has_read_roots: bool,
    read_roots: Vec<String>,
    allow_set: Option<GlobSet>,
    deny_set: Option<GlobSet>,
    raw_write_rules: WriteRules,
}

impl AccessPolicy {
    pub fn new(
        read_roots: Option<Vec<String>>,
        write_rules: Option<WriteRules>,
    ) -> Result<Self, BrainFsError> {
        let (has_read_roots, normalized_roots) = match read_roots {
            Some(roots) => {
                let mut out = Vec::with_capacity(roots.len());
                for root in roots {
                    let rel = normalize_rel_path_allow_root(&root, PathViolationContext::Read)?;
                    out.push(to_abs_path(&rel));
                }
                (true, out)
            }
            None => (false, Vec::new()),
        };

        let raw_rules = write_rules.unwrap_or_default();
        let allow_set = if raw_rules.allow.is_empty() {
            None
        } else {
            Some(compile_glob_list(&raw_rules.allow)?)
        };
        let deny_set = if raw_rules.deny.is_empty() {
            None
        } else {
            Some(compile_glob_list(&raw_rules.deny)?)
        };

        Ok(Self {
            has_read_roots,
            read_roots: normalized_roots,
            allow_set,
            deny_set,
            raw_write_rules: raw_rules,
        })
    }

    pub fn is_read_restricted(&self) -> bool {
        self.has_read_roots
    }

    pub fn read_roots(&self) -> &[String] {
        &self.read_roots
    }

    pub fn write_rules(&self) -> &WriteRules {
        &self.raw_write_rules
    }

    pub fn check_read(&self, raw_path: &str) -> Result<String, BrainFsError> {
        let rel = normalize_rel_path(raw_path, PathViolationContext::Read)?;
        let abs = to_abs_path(&rel);
        if self.has_read_roots && !self.is_under_read_roots(&abs) {
            return Err(BrainFsError::OutsideReadRoots { path: abs });
        }
        Ok(rel)
    }

    pub fn check_read_dir(&self, raw_prefix: &str) -> Result<String, BrainFsError> {
        let rel = normalize_rel_path_allow_root(raw_prefix, PathViolationContext::Read)?;
        if rel.is_empty() {
            if self.has_read_roots && self.read_roots.is_empty() {
                return Err(BrainFsError::OutsideReadRoots {
                    path: "/".to_string(),
                });
            }
            return Ok(rel);
        }
        let abs = to_abs_path(&rel);
        if self.has_read_roots && !self.is_under_or_ancestor_of_read_roots(&abs) {
            return Err(BrainFsError::OutsideReadRoots { path: abs });
        }
        Ok(rel)
    }

    pub fn check_write(&self, raw_path: &str) -> Result<String, BrainFsError> {
        let rel = normalize_rel_path(raw_path, PathViolationContext::Write)?;
        let abs = to_abs_path(&rel);
        if let Some(deny) = &self.deny_set
            && deny.is_match(&abs)
        {
            return Err(BrainFsError::OutsideWriteRule { path: abs });
        }
        if let Some(allow) = &self.allow_set
            && !allow.is_match(&abs)
        {
            return Err(BrainFsError::OutsideWriteRule { path: abs });
        }
        Ok(rel)
    }

    pub fn is_readable_abs(&self, abs_path: &str) -> bool {
        !self.has_read_roots || self.is_under_read_roots(abs_path)
    }

    fn is_under_read_roots(&self, abs_path: &str) -> bool {
        self.read_roots.iter().any(|root| {
            if root == "/" {
                true
            } else {
                abs_path == root
                    || abs_path
                        .strip_prefix(root.as_str())
                        .is_some_and(|rest| rest.starts_with('/'))
            }
        })
    }

    fn is_under_or_ancestor_of_read_roots(&self, abs_path: &str) -> bool {
        if self.is_under_read_roots(abs_path) {
            return true;
        }
        self.read_roots.iter().any(|root| {
            root.strip_prefix(abs_path)
                .is_some_and(|rest| rest.starts_with('/'))
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathViolationContext {
    Read,
    Write,
}

pub fn normalize_rel_path(raw: &str, ctx: PathViolationContext) -> Result<String, BrainFsError> {
    let rel = normalize_rel_path_allow_root(raw, ctx)?;
    if rel.is_empty() {
        return Err(BrainFsError::InvalidArgument(
            "file path cannot be workspace root '/'".to_string(),
        ));
    }
    Ok(rel)
}

pub fn normalize_rel_path_allow_root(
    raw: &str,
    ctx: PathViolationContext,
) -> Result<String, BrainFsError> {
    if raw.contains('\0') {
        return Err(BrainFsError::InvalidArgument(
            "path must not contain NUL bytes".to_string(),
        ));
    }
    if raw.is_empty() || raw == "/" || raw == "." {
        return Ok(String::new());
    }
    if raw.starts_with(char::is_whitespace) || raw.ends_with(char::is_whitespace) {
        return Err(BrainFsError::InvalidArgument(
            "path must not start or end with whitespace".to_string(),
        ));
    }

    let mut stack: Vec<&str> = Vec::new();
    for seg in raw.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if stack.pop().is_none() {
                return Err(match ctx {
                    PathViolationContext::Read => BrainFsError::OutsideReadRoots {
                        path: raw.to_string(),
                    },
                    PathViolationContext::Write => BrainFsError::OutsideWriteRule {
                        path: raw.to_string(),
                    },
                });
            }
            continue;
        }
        if seg.starts_with(char::is_whitespace) || seg.ends_with(char::is_whitespace) {
            return Err(BrainFsError::InvalidArgument(format!(
                "path segment '{seg}' must not start or end with whitespace"
            )));
        }
        stack.push(seg);
    }

    Ok(stack.join("/"))
}

pub fn resolve_symlink_rel(
    link_rel_path: &str,
    symlink_target: &str,
    ctx: PathViolationContext,
) -> Result<String, BrainFsError> {
    let violation = || match ctx {
        PathViolationContext::Read => BrainFsError::OutsideReadRoots {
            path: symlink_target.to_string(),
        },
        PathViolationContext::Write => BrainFsError::OutsideWriteRule {
            path: symlink_target.to_string(),
        },
    };
    if symlink_target.is_empty() || symlink_target.contains('\0') || symlink_target.starts_with('/')
    {
        return Err(violation());
    }

    let cleaned_link = link_rel_path.trim_matches('/');
    let mut stack: Vec<&str> = match cleaned_link.rfind('/') {
        Some(idx) => cleaned_link[..idx]
            .split('/')
            .filter(|s| !s.is_empty() && *s != ".")
            .collect(),
        None => Vec::new(),
    };

    let target_trimmed = symlink_target.strip_suffix('/').unwrap_or(symlink_target);
    if target_trimmed.is_empty() {
        return Err(violation());
    }

    let mut seen_normal = false;
    let mut seg_count = 0usize;
    for seg in target_trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            return Err(BrainFsError::InvalidArgument(format!(
                "non-canonical symlink target '{symlink_target}'"
            )));
        }
        seg_count += 1;
        if seg == ".." {
            // Reject any `..` after a normal segment so chained symlinks on a host mount
            // (`a/b/s -> ..` + `t -> a/b/s/../..`) can never escape the workspace root.
            if seen_normal || stack.pop().is_none() {
                return Err(violation());
            }
        } else {
            if seg.starts_with(char::is_whitespace) || seg.ends_with(char::is_whitespace) {
                return Err(BrainFsError::InvalidArgument(format!(
                    "path segment '{seg}' must not start or end with whitespace"
                )));
            }
            seen_normal = true;
            stack.push(seg);
        }
    }
    if seg_count == 0 {
        return Err(violation());
    }
    Ok(stack.join("/"))
}

pub fn to_abs_path(rel_path: &str) -> String {
    if rel_path.is_empty() {
        "/".to_string()
    } else if rel_path.starts_with('/') {
        rel_path.to_string()
    } else {
        format!("/{rel_path}")
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn compile_glob_pattern(pattern: &str) -> Result<Glob, BrainFsError> {
    let abs_pat = if pattern.starts_with('/') {
        pattern.to_string()
    } else {
        format!("/{pattern}")
    };
    GlobBuilder::new(&abs_pat)
        .literal_separator(true)
        .build()
        .map_err(|err| {
            BrainFsError::InvalidArgument(format!("invalid glob pattern '{pattern}': {err}"))
        })
}

fn compile_glob_list(patterns: &[String]) -> Result<GlobSet, BrainFsError> {
    let mut builder = GlobSetBuilder::new();
    for pat in patterns {
        let abs_pat = if pat.starts_with('/') {
            pat.clone()
        } else {
            format!("/{pat}")
        };
        if let Some(base) = abs_pat.strip_suffix("/**") {
            let base_pat = if base.is_empty() { "/" } else { base };
            builder.add(compile_glob_pattern(base_pat)?);
        }
        builder.add(compile_glob_pattern(&abs_pat)?);
    }
    builder
        .build()
        .map_err(|err| BrainFsError::InvalidArgument(format!("failed building glob set: {err}")))
}

/// BFS-51 R6: properties of the path normalizer over generated input.
#[cfg(test)]
mod property_tests {
    use super::*;
    use proptest::prelude::*;
    use proptest::test_runner::{Config as ProptestConfig, RngSeed};

    /// K2: the cases of each property; tests/unit/fv-next-contracts.test.ts pins this number.
    const PROPERTY_CASES: u32 = 256;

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

    /// Path-like input: names, `.`, `..`, empty segments, a leading `/`, spaces and NUL.
    fn path_like() -> impl Strategy<Value = String> {
        prop::collection::vec(
            prop::sample::select(vec!["a", "bc", ".", "..", "", " ", "x ", "\0", "/"]),
            0..=8,
        )
        .prop_map(|s| s.join("/"))
    }

    proptest! {
        #![proptest_config(config())]

        #[test]
        fn normalize_rel_path_is_idempotent_and_canonical(raw in prop_oneof![path_like(), any::<String>()]) {
            if let Ok(v) = normalize_rel_path(&raw, PathViolationContext::Write) {
                prop_assert!(!v.starts_with('/'), "{v:?} starts with /");
                for seg in v.split('/') {
                    prop_assert!(!seg.is_empty() && seg != "." && seg != "..", "{v:?} holds the segment {seg:?}");
                }
                prop_assert_eq!(normalize_rel_path(&v, PathViolationContext::Write).ok(), Some(v.clone()));
            }
        }
    }
}

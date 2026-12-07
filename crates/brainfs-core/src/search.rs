use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::vfs::{PathViolationContext, normalize_rel_path_allow_root};
use crate::{BrainFsError, K3_RRF_CONSTANT};

pub const EMBEDDING_DIM: usize = 1536;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SearchScope {
    All,
    Prefixes(Vec<String>),
}

impl SearchScope {
    pub fn from_read_roots(roots: Option<&[String]>) -> Self {
        let Some(list) = roots else {
            return Self::All;
        };
        let mut raw_norm = Vec::with_capacity(list.len());
        for raw in list {
            let Ok(rel) = normalize_rel_path_allow_root(raw, PathViolationContext::Read) else {
                continue;
            };
            if rel.is_empty() || rel == "." {
                return Self::All;
            }
            if !raw_norm.contains(&rel) {
                raw_norm.push(rel);
            }
        }
        raw_norm.sort();
        raw_norm.dedup();
        let root_set: std::collections::HashSet<&str> =
            raw_norm.iter().map(String::as_str).collect();
        let prefixes = raw_norm
            .iter()
            .filter(|r| {
                !r.bytes()
                    .enumerate()
                    .any(|(idx, b)| b == b'/' && root_set.contains(&r[..idx]))
            })
            .cloned()
            .collect();
        Self::Prefixes(prefixes)
    }

    /// Returns normalized, sorted, prefix-disjoint relative roots, or `None` when the scope
    /// covers the entire workspace (`All` or a root that normalizes to `"/"`).
    pub fn canonical_prefixes(&self) -> Option<std::borrow::Cow<'_, [String]>> {
        match self {
            Self::All => None,
            Self::Prefixes(roots) => {
                if Self::is_canonical_prefix_slice(roots) {
                    return Some(std::borrow::Cow::Borrowed(roots.as_slice()));
                }
                match Self::from_read_roots(Some(roots.as_slice())) {
                    Self::All => None,
                    Self::Prefixes(pruned) => Some(std::borrow::Cow::Owned(pruned)),
                }
            }
        }
    }

    fn is_canonical_prefix_slice(roots: &[String]) -> bool {
        let mut prev: Option<&str> = None;
        for r in roots {
            if r.is_empty()
                || r == "."
                || r.starts_with('/')
                || r.ends_with('/')
                || r.contains("//")
                || r.as_bytes().contains(&0)
                || r.trim() != r
            {
                return false;
            }
            if r.split('/')
                .any(|seg| seg.is_empty() || seg == "." || seg == "..")
            {
                return false;
            }
            if let Some(p) = prev
                && r.as_str() <= p
            {
                return false;
            }
            prev = Some(r.as_str());
        }
        let root_set: std::collections::HashSet<&str> = roots.iter().map(String::as_str).collect();
        !roots.iter().any(|r| {
            r.bytes()
                .enumerate()
                .any(|(idx, b)| b == b'/' && root_set.contains(&r[..idx]))
        })
    }

    pub fn matches_rel_path(&self, rel_path: &str) -> bool {
        let Some(roots) = self.canonical_prefixes() else {
            return true;
        };
        roots.iter().any(|root| {
            !root.is_empty()
                && (rel_path == root
                    || rel_path
                        .strip_prefix(root.as_str())
                        .is_some_and(|rest| rest.starts_with('/')))
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkInput {
    pub chunk_index: i32,
    pub content: String,
    #[serde(default)]
    pub embedding: Option<Vec<f32>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub path: String,
    pub chunk_index: i32,
    pub sha256: String,
    pub content: String,
    pub score: f64,
    pub fts_rank: Option<usize>,
    pub vector_rank: Option<usize>,
}

pub fn normalize_embedding_1536(raw: &[f32]) -> Result<Vec<f32>, BrainFsError> {
    if raw.len() > EMBEDDING_DIM {
        return Err(BrainFsError::InvalidArgument(format!(
            "embedding dimension {} exceeds maximum {}",
            raw.len(),
            EMBEDDING_DIM
        )));
    }
    if raw.is_empty() {
        return Err(BrainFsError::InvalidArgument(
            "embedding vector cannot be empty".to_string(),
        ));
    }
    let mut padded = vec![0.0_f32; EMBEDDING_DIM];
    padded[..raw.len()].copy_from_slice(raw);
    Ok(padded)
}

pub fn format_pgvector_literal(vec1536: &[f32]) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(vec1536.len() * 10 + 2);
    out.push('[');
    for (idx, val) in vec1536.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        let clean = if val.is_finite() { *val } else { 0.0 };
        let _ = write!(out, "{clean:.6}");
    }
    out.push(']');
    out
}

pub fn chunk_text_default(text: &str, max_chars: usize) -> Vec<String> {
    let cap = max_chars.max(128);
    if text.len() <= cap {
        return vec![text.to_string()];
    }
    let mut chunks = Vec::new();
    let mut current = String::new();
    for line in text.split_inclusive('\n') {
        if !current.is_empty() && current.len() + line.len() > cap {
            chunks.push(std::mem::take(&mut current));
        }
        current.push_str(line);
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f64 {
    let len = a.len().min(b.len());
    let mut dot = 0.0_f64;
    let mut norm_a = 0.0_f64;
    let mut norm_b = 0.0_f64;
    for i in 0..len {
        let av = f64::from(a[i]);
        let bv = f64::from(b[i]);
        dot += av * bv;
        norm_a += av * av;
        norm_b += bv * bv;
    }
    let denom = norm_a.sqrt() * norm_b.sqrt();
    if denom <= f64::EPSILON {
        0.0
    } else {
        dot / denom
    }
}

/// Reciprocal Rank Fusion (`K3: k = 60`) over 1-indexed full-text and vector ranked lists.
pub fn rrf_fuse(
    fts_candidates: Vec<(String, i32, String, String)>,
    vec_candidates: Vec<(String, i32, String, String)>,
    limit: usize,
) -> Vec<SearchHit> {
    let k = K3_RRF_CONSTANT as f64;
    let mut merged: BTreeMap<(String, i32), SearchHit> = BTreeMap::new();

    for (idx, (path, chunk_index, sha256, content)) in fts_candidates.into_iter().enumerate() {
        let rank = idx + 1;
        let add = 1.0 / (k + rank as f64);
        let entry = merged
            .entry((path.clone(), chunk_index))
            .or_insert_with(|| SearchHit {
                path,
                chunk_index,
                sha256,
                content,
                score: 0.0,
                fts_rank: None,
                vector_rank: None,
            });
        entry.score += add;
        entry.fts_rank = Some(rank);
    }

    for (idx, (path, chunk_index, sha256, content)) in vec_candidates.into_iter().enumerate() {
        let rank = idx + 1;
        let add = 1.0 / (k + rank as f64);
        let entry = merged
            .entry((path.clone(), chunk_index))
            .or_insert_with(|| SearchHit {
                path,
                chunk_index,
                sha256,
                content,
                score: 0.0,
                fts_rank: None,
                vector_rank: None,
            });
        entry.score += add;
        entry.vector_rank = Some(rank);
    }

    let mut hits: Vec<SearchHit> = merged.into_values().collect();
    hits.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.path.cmp(&b.path))
            .then_with(|| a.chunk_index.cmp(&b.chunk_index))
    });
    hits.truncate(limit.max(1));
    hits
}

#[cfg(test)]
mod tests {
    use super::SearchScope;

    #[test]
    fn search_scope_normalizes_roots_and_matches_segments() {
        assert_eq!(SearchScope::from_read_roots(None), SearchScope::All);
        assert_eq!(
            SearchScope::from_read_roots(Some(&[])),
            SearchScope::Prefixes(vec![])
        );
        for root in ["/", "", ".", "./", "/.", "//"] {
            assert_eq!(
                SearchScope::from_read_roots(Some(&[root.to_string()])),
                SearchScope::All,
                "root '{root}' should map to All"
            );
        }
        assert_eq!(
            SearchScope::from_read_roots(Some(&[
                "//projects//a//".to_string(),
                "/projects/b/../a".to_string(),
                "/p%_a".to_string(),
            ])),
            SearchScope::Prefixes(vec!["p%_a".to_string(), "projects/a".to_string()])
        );

        let scope = SearchScope::from_read_roots(Some(&["/projects/a".to_string()]));
        assert!(scope.matches_rel_path("projects/a"));
        assert!(scope.matches_rel_path("projects/a/x.md"));
        assert!(!scope.matches_rel_path("projects/ab/y.md"));
        assert!(!scope.matches_rel_path("projects/a.md"));
        assert!(!scope.matches_rel_path("projects/a-b/y.md"));

        assert_eq!(
            SearchScope::from_read_roots(Some(&[
                "/projects/a/x.md".to_string(),
                "/projects".to_string(),
                "/projects/a".to_string(),
                "/projects-2".to_string(),
            ])),
            SearchScope::Prefixes(vec!["projects".to_string(), "projects-2".to_string()])
        );
        assert_eq!(
            SearchScope::from_read_roots(Some(&[
                "/../secret".to_string(),
                " /// ".to_string(),
                "a\0b".to_string(),
            ])),
            SearchScope::Prefixes(vec![]),
            "invalid roots must fail closed and never widen to All"
        );

        let uncanonical = SearchScope::Prefixes(vec![
            "/projects/a/".to_string(),
            "projects".to_string(),
            "projects".to_string(),
        ]);
        assert_eq!(
            uncanonical.canonical_prefixes().as_deref(),
            Some(&["projects".to_string()][..])
        );
        assert_eq!(
            SearchScope::Prefixes(vec!["/".to_string()]).canonical_prefixes(),
            None
        );
    }
}

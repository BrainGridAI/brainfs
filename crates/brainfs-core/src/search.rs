use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::{BrainFsError, K3_RRF_CONSTANT};

pub const EMBEDDING_DIM: usize = 1536;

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

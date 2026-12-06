use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitSummary {
    pub commit_id: i64,
    pub workspace_id: String,
    pub parent_commit_id: i64,
    pub session_id: String,
    pub turn_id: String,
    pub checkpoint_seq: i32,
    pub is_checkpoint: bool,
    pub superseded_by: Option<i64>,
    pub message: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitChange {
    pub commit_id: i64,
    pub workspace_id: String,
    pub path: String,
    pub previous_path: Option<String>,
    pub op: String,
    pub sha256: Option<String>,
    pub previous_sha256: Option<String>,
    pub mode: i32,
    pub symlink_target: Option<String>,
    pub byte_size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitEvent {
    pub commit_id: i64,
    pub workspace_id: String,
    pub session_id: String,
    pub turn_id: String,
    pub message: String,
    pub created_at: DateTime<Utc>,
    pub changes: Vec<CommitChange>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRevision {
    pub commit_id: i64,
    pub path: String,
    pub previous_path: Option<String>,
    pub op: String,
    pub sha256: Option<String>,
    pub byte_size: u64,
    pub mode: i32,
    pub message: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HistoryVirtualQuery {
    ListRevisions { rel_path: String },
    ReadRevision { rel_path: String, commit_id: i64 },
}

/// Parses `.history/<path>` or `.history/<path>@<commit_id>` virtual lookups.
pub fn parse_history_virtual_path(rel_path: &str) -> Option<HistoryVirtualQuery> {
    let rest = rel_path.strip_prefix(".history/")?;
    if rest.is_empty() {
        return None;
    }
    if let Some((target_rel, rev_str)) = rest.rsplit_once('@')
        && !target_rel.is_empty()
        && let Ok(commit_id) = rev_str.parse::<i64>()
    {
        return Some(HistoryVirtualQuery::ReadRevision {
            rel_path: target_rel.to_string(),
            commit_id,
        });
    }
    Some(HistoryVirtualQuery::ListRevisions {
        rel_path: rest.to_string(),
    })
}

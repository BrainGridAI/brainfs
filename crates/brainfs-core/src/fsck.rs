//! `brainfs fsck`: the stored invariants of one workspace.
//!
//! Each invariant reads the tables of one workspace and returns the rows that BREAK it, so an
//! empty result is a pass. Every query runs in one `REPEATABLE READ READ ONLY` transaction, so
//! the eight answers describe one snapshot and nothing is written.
//!
//! Tenant scope: the workspace tables are read through `workspace_id = $1` only. A blob row is
//! read only for a digest that a row of the workspace names, and only its digest, size,
//! reference count, the host-wide count of rows that refer to it, and the digest of its inline
//! bytes. No workspace id, path or content of another workspace is read into the report.

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use serde_json::{Value, json};

use crate::store::PostgresStore;

/// Up to this many broken rows are printed for one invariant.
pub const SAMPLE_ROWS: usize = 3;

#[derive(Debug, Clone, Serialize)]
pub struct BrokenInvariant {
    pub id: &'static str,
    pub rule: &'static str,
    /// Up to `SAMPLE_ROWS` rows that break the rule.
    pub rows: Vec<Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsckReport {
    pub workspace_id: String,
    pub ok: bool,
    pub checked: Vec<&'static str>,
    pub broken: Vec<BrokenInvariant>,
}

/// Why fsck could not check the workspace. The CLI maps every variant to exit code 2.
#[derive(Debug, thiserror::Error)]
pub enum FsckError {
    #[error("cannot connect to Postgres: {0}")]
    Connect(String),
    #[error("the database has no brainfs schema (no table fs_workspaces): run brainfs migrate")]
    MissingSchema,
    #[error("workspace {0} not found")]
    WorkspaceNotFound(String),
    #[error(
        "brainfs fsck requires brainfs_admin while row-level security is on; run: GRANT brainfs_admin TO {0} WITH INHERIT FALSE, SET TRUE;"
    )]
    AdminRequired(String),
    #[error("fsck query failed: {0}")]
    Query(String),
}

struct SqlInvariant {
    id: &'static str,
    rule: &'static str,
    sql: &'static str,
}

/// The invariant ids, in report order.
pub const INVARIANT_IDS: [&str; 8] = [
    "I1-used-bytes",
    "I2-quota",
    "I3-head",
    "I4-blob-present",
    "I5-ref-count",
    "I6-file-or-directory",
    "I7-state-equals-history",
    "I8-hash-chain",
];

const I7_RULE: &str = "each file equals the newest change row of its path, and a path whose newest change is not a delete has a file";
const I8_RULE: &str = "each change row names, as previous content, the content its path held before the commit (for a rename onto an empty path, the content of its source)";

const SQL_INVARIANTS: [SqlInvariant; 6] = [
    SqlInvariant {
        id: "I1-used-bytes",
        rule: "fs_workspaces.used_bytes equals the sum of the file sizes",
        sql: "SELECT to_jsonb(x) FROM (
                SELECT w.used_bytes,
                       COALESCE((SELECT SUM(f.byte_size) FROM fs_files f
                                 WHERE f.workspace_id = $1), 0)::bigint AS sum_of_files
                FROM fs_workspaces w WHERE w.workspace_id = $1
              ) x WHERE x.used_bytes <> x.sum_of_files",
    },
    SqlInvariant {
        id: "I2-quota",
        rule: "used_bytes never exceeds max_bytes",
        sql: "SELECT to_jsonb(x) FROM (
                SELECT used_bytes, max_bytes FROM fs_workspaces
                WHERE workspace_id = $1 AND used_bytes > max_bytes
              ) x",
    },
    SqlInvariant {
        id: "I3-head",
        rule: "head_commit_id is the newest commit of the workspace",
        sql: "SELECT to_jsonb(x) FROM (
                SELECT w.head_commit_id,
                       COALESCE((SELECT MAX(c.commit_id) FROM fs_commits c
                                 WHERE c.workspace_id = $1), 0)::bigint AS newest_commit_id
                FROM fs_workspaces w WHERE w.workspace_id = $1
              ) x WHERE x.head_commit_id <> x.newest_commit_id",
    },
    SqlInvariant {
        id: "I4-blob-present",
        rule: "every file names a blob that exists and has the same size, and the inline bytes of every blob that a file or a change row names hash to its digest",
        // A blob that only the history names is read for its digest: a gcBlobs prune removes
        // the change rows before their blobs, so a named blob that is gone is not a fault here.
        sql: "SELECT to_jsonb(x) FROM (
                SELECT f.path, f.sha256, f.byte_size AS file_size, b.byte_size AS blob_size,
                       CASE WHEN b.content IS NULL THEN NULL
                            ELSE encode(sha256(b.content), 'hex') END AS inline_digest,
                       false AS history_only
                FROM fs_files f
                LEFT JOIN fs_blobs b ON b.sha256 = f.sha256
                WHERE f.workspace_id = $1
                UNION ALL
                SELECT NULL, b.sha256, NULL, b.byte_size,
                       CASE WHEN b.content IS NULL THEN NULL
                            ELSE encode(sha256(b.content), 'hex') END,
                       true
                FROM (
                  SELECT sha256 AS d FROM fs_commit_changes
                  WHERE workspace_id = $1 AND sha256 IS NOT NULL
                  UNION SELECT previous_sha256 FROM fs_commit_changes
                  WHERE workspace_id = $1 AND previous_sha256 IS NOT NULL
                ) h
                JOIN fs_blobs b ON b.sha256 = h.d
                WHERE NOT EXISTS (
                  SELECT 1 FROM fs_files f WHERE f.workspace_id = $1 AND f.sha256 = h.d
                )
              ) x
              WHERE (NOT x.history_only AND (x.blob_size IS NULL OR x.blob_size <> x.file_size))
                 OR (x.inline_digest IS NOT NULL AND x.inline_digest <> x.sha256)
              ORDER BY x.path, x.sha256",
    },
    SqlInvariant {
        id: "I5-ref-count",
        rule: "ref_count equals file rows plus change rows plus pin rows",
        // The counts are host-wide: a digest is shared across workspaces. Only digests that a
        // row of this workspace names are read, and only their counts reach the report.
        sql: "WITH named AS (
                SELECT sha256 FROM fs_files WHERE workspace_id = $1
                UNION SELECT sha256 FROM fs_commit_changes
                      WHERE workspace_id = $1 AND sha256 IS NOT NULL
                UNION SELECT previous_sha256 FROM fs_commit_changes
                      WHERE workspace_id = $1 AND previous_sha256 IS NOT NULL
              ), counted AS (
                SELECT b.sha256, b.ref_count,
                  (SELECT count(*) FROM fs_files f WHERE f.sha256 = b.sha256)
                  + (SELECT count(*) FROM (
                       SELECT cc.commit_id, cc.path FROM fs_commit_changes cc
                       WHERE cc.sha256 = b.sha256
                       UNION
                       SELECT cc.commit_id, cc.path FROM fs_commit_changes cc
                       WHERE cc.previous_sha256 = b.sha256
                     ) u)
                  + (SELECT count(*) FROM fs_blob_pins p WHERE p.sha256 = b.sha256) AS counted
                FROM fs_blobs b JOIN named n ON n.sha256 = b.sha256
              )
              SELECT to_jsonb(c) FROM counted c WHERE c.ref_count <> c.counted ORDER BY c.sha256",
    },
    SqlInvariant {
        id: "I6-file-or-directory",
        rule: "no path is a file and a directory at the same time",
        sql: "SELECT to_jsonb(x) FROM (
                SELECT parent.path AS file_path, child.path AS file_below_it
                FROM fs_files parent
                JOIN fs_files child
                  ON child.workspace_id = parent.workspace_id
                 AND left(child.path, length(parent.path) + 1) = parent.path || '/'
                WHERE parent.workspace_id = $1
                ORDER BY parent.path, child.path
              ) x",
    },
];

/// One change row, as I7 and I8 read it.
#[derive(Debug, Clone)]
struct Change {
    commit_id: i64,
    path: String,
    previous_path: Option<String>,
    /// `physical_op` when the SQL wrote one, else `op`. A row with `physical_op` is read as
    /// the physical change of its path, with no previous path, as the store's history does.
    kind: String,
    sha256: Option<String>,
    previous_sha256: Option<String>,
}

/// What a path held after a change row, as far as the history can prove it.
#[derive(Debug, Clone, PartialEq)]
enum Held {
    Content(String),
    Absent,
    /// A rename away from the path: a move empties it, a copy keeps it, and the row does not
    /// say which. The path is absent or still holds this content.
    AbsentOr(String),
    /// The history cannot prove the content (pruned).
    Unknown,
}

impl Held {
    /// Whether the path may hold `sha` (`None`: no file).
    fn allows(&self, sha: Option<&str>) -> bool {
        match (self, sha) {
            (Held::Unknown, _) => true,
            (Held::Absent, None) | (Held::AbsentOr(_), None) => true,
            (Held::Content(c), Some(s)) | (Held::AbsentOr(c), Some(s)) => c == s,
            (Held::Absent, Some(_)) | (Held::Content(_), None) => false,
        }
    }
}

/// Checks the invariants of one workspace. Never writes a row.
pub async fn check_workspace(
    database_url: &str,
    workspace_id: &str,
) -> Result<FsckReport, FsckError> {
    let store =
        PostgresStore::connect(database_url).map_err(|e| FsckError::Connect(e.to_string()))?;
    let mut client = store
        .pool()
        .get()
        .await
        .map_err(|e| FsckError::Connect(e.to_string()))?;
    let q = |e: tokio_postgres::Error| FsckError::Query(db_error_text(&e));

    let has_schema: bool = client
        .query_one("SELECT to_regclass('fs_workspaces') IS NOT NULL", &[])
        .await
        .map_err(q)?
        .get(0);
    if !has_schema {
        return Err(FsckError::MissingSchema);
    }

    let tx = client
        .build_transaction()
        .isolation_level(tokio_postgres::IsolationLevel::RepeatableRead)
        .read_only(true)
        .start()
        .await
        .map_err(q)?;

    let rls_known: bool = tx
        .query_one(
            "SELECT to_regprocedure('_brainfs_rls_on()') IS NOT NULL",
            &[],
        )
        .await
        .map_err(q)?
        .get(0);
    let rls_on = if rls_known {
        tx.query_one("SELECT _brainfs_rls_on()", &[])
            .await
            .map_err(q)?
            .get::<_, bool>(0)
    } else {
        false
    };
    if rls_on {
        let can_admin: bool = tx
            .query_one(
                "SELECT pg_catalog.pg_has_role(session_user, 'brainfs_admin', 'SET')",
                &[],
            )
            .await
            .map_err(q)?
            .get(0);
        if !can_admin {
            let who: String = tx
                .query_one("SELECT quote_ident(session_user)", &[])
                .await
                .map_err(q)?
                .get(0);
            return Err(FsckError::AdminRequired(who));
        }
        tx.execute(
            "SELECT pg_catalog.set_config('role', 'brainfs_admin', true)",
            &[],
        )
        .await
        .map_err(q)?;
    }

    let row = tx
        .query_opt(
            "SELECT pruned_through_commit_id FROM fs_workspaces WHERE workspace_id = $1",
            &[&workspace_id],
        )
        .await
        .map_err(q)?;
    let Some(row) = row else {
        return Err(FsckError::WorkspaceNotFound(workspace_id.to_string()));
    };
    let pruned_through: i64 = row.get(0);

    let mut broken = Vec::new();
    for inv in &SQL_INVARIANTS {
        let rows = tx.query(inv.sql, &[&workspace_id]).await.map_err(q)?;
        if !rows.is_empty() {
            broken.push(BrokenInvariant {
                id: inv.id,
                rule: inv.rule,
                rows: rows
                    .iter()
                    .take(SAMPLE_ROWS)
                    .map(|r| r.get::<_, Value>(0))
                    .collect(),
            });
        }
    }

    let files: HashMap<String, String> = tx
        .query(
            "SELECT path, sha256 FROM fs_files WHERE workspace_id = $1",
            &[&workspace_id],
        )
        .await
        .map_err(q)?
        .iter()
        .map(|r| (r.get::<_, String>(0), r.get::<_, String>(1)))
        .collect();
    let changes: Vec<Change> = tx
        .query(
            "SELECT commit_id, path,
                    CASE WHEN physical_op IS NULL THEN previous_path END,
                    COALESCE(physical_op, op), sha256, previous_sha256
             FROM fs_commit_changes
             WHERE workspace_id = $1 AND commit_id > $2 AND is_coalesced = false
             ORDER BY commit_id, path",
            &[&workspace_id, &pruned_through],
        )
        .await
        .map_err(q)?
        .iter()
        .map(|r| Change {
            commit_id: r.get(0),
            path: r.get(1),
            previous_path: r.get(2),
            kind: r.get(3),
            sha256: r.get(4),
            previous_sha256: r.get(5),
        })
        .collect();
    tx.commit().await.map_err(q)?;

    let pruned = pruned_through > 0;
    let i7 = state_equals_history(&files, &changes, pruned);
    if !i7.is_empty() {
        broken.push(BrokenInvariant {
            id: "I7-state-equals-history",
            rule: I7_RULE,
            rows: i7.into_iter().take(SAMPLE_ROWS).collect(),
        });
    }
    let i8 = hash_chain(&changes, pruned);
    if !i8.is_empty() {
        broken.push(BrokenInvariant {
            id: "I8-hash-chain",
            rule: I8_RULE,
            rows: i8.into_iter().take(SAMPLE_ROWS).collect(),
        });
    }
    broken.sort_by_key(|b| INVARIANT_IDS.iter().position(|id| *id == b.id));

    Ok(FsckReport {
        workspace_id: workspace_id.to_string(),
        ok: broken.is_empty(),
        checked: INVARIANT_IDS.to_vec(),
        broken,
    })
}

fn db_error_text(e: &tokio_postgres::Error) -> String {
    match e.as_db_error() {
        Some(db) => format!("{} ({})", db.message(), db.code().code()),
        None => e.to_string(),
    }
}

/// What `path` held after change `c`, which touches it as its path or as its rename source.
fn held_after(by_path: &HashMap<&str, Vec<&Change>>, c: &Change, path: &str, pruned: bool) -> Held {
    if c.path == path {
        if c.kind == "delete" {
            Held::Absent
        } else {
            c.sha256.clone().map_or(Held::Absent, Held::Content)
        }
    } else {
        // The rename source: a move empties it, a copy keeps what it held before.
        match held_before(by_path, path, c.commit_id, pruned) {
            Held::Content(sha) | Held::AbsentOr(sha) => Held::AbsentOr(sha),
            Held::Absent => Held::Absent,
            Held::Unknown => Held::Unknown,
        }
    }
}

/// The newest change row before `commit_id` that touches `path`, as its path or as its source.
fn newest_before<'a>(
    by_path: &HashMap<&str, Vec<&'a Change>>,
    path: &str,
    commit_id: i64,
) -> Option<&'a Change> {
    by_path
        .get(path)
        .and_then(|rows| rows.iter().rev().find(|c| c.commit_id < commit_id).copied())
}

/// Every change row by each path it touches, oldest first. Within one commit the path's own row
/// comes after a rename away from it, so a replacement written in the same commit wins.
fn index_by_path(changes: &[Change]) -> HashMap<&str, Vec<&Change>> {
    let mut by_path: HashMap<&str, Vec<&Change>> = HashMap::new();
    for c in changes {
        by_path.entry(c.path.as_str()).or_default().push(c);
        if let Some(prev) = c.previous_path.as_deref()
            && prev != c.path
        {
            by_path.entry(prev).or_default().push(c);
        }
    }
    for (path, rows) in by_path.iter_mut() {
        rows.sort_by_key(|c| (c.commit_id, c.path == *path));
    }
    by_path
}

/// I7: the file of each path equals what the newest change row of that path left there.
fn state_equals_history(
    files: &HashMap<String, String>,
    changes: &[Change],
    pruned: bool,
) -> Vec<Value> {
    let by_path = index_by_path(changes);
    let mut paths: Vec<&str> = by_path.keys().copied().collect();
    for p in files.keys() {
        if !by_path.contains_key(p.as_str()) {
            paths.push(p.as_str());
        }
    }
    paths.sort_unstable();
    paths.dedup();
    let mut broken = Vec::new();
    for path in paths {
        let file = files.get(path);
        let held = by_path
            .get(path)
            .and_then(|rows| rows.last())
            .map(|c| held_after(&by_path, c, path, pruned));
        let ok = match &held {
            Some(h) => h.allows(file.map(String::as_str)),
            None => pruned,
        };
        if !ok {
            broken.push(json!({
                "path": path,
                "file_sha256": file,
                "history": match held {
                    Some(Held::Content(sha)) => json!({ "sha256": sha }),
                    Some(Held::Absent) => json!("deleted"),
                    Some(Held::AbsentOr(sha)) => json!({ "deleted_or_sha256": sha }),
                    _ => json!(null),
                },
            }));
        }
    }
    broken
}

/// What `path` held before `commit_id`, as the history after the prune shows it.
fn held_before(
    by_path: &HashMap<&str, Vec<&Change>>,
    path: &str,
    commit_id: i64,
    pruned: bool,
) -> Held {
    match newest_before(by_path, path, commit_id) {
        Some(prev) => held_after(by_path, prev, path, pruned),
        None if pruned => Held::Unknown,
        None => Held::Absent,
    }
}

/// I8: each change row's previous digest is the content its path held before the commit. A
/// rename row names the content of its destination when one was there (the SQL writes
/// `COALESCE(destination, source)`), else the content of its source.
fn hash_chain(changes: &[Change], pruned: bool) -> Vec<Value> {
    let by_path = index_by_path(changes);
    let mut broken = Vec::new();
    let mut seen: HashSet<(i64, &str)> = HashSet::new();
    for c in changes {
        if !seen.insert((c.commit_id, c.path.as_str())) {
            continue;
        }
        let mut before = held_before(&by_path, c.path.as_str(), c.commit_id, pruned);
        if c.kind == "rename"
            && matches!(before, Held::Absent)
            && let Some(from) = c.previous_path.as_deref()
        {
            before = held_before(&by_path, from, c.commit_id, pruned);
        }
        if !before.allows(c.previous_sha256.as_deref()) {
            let expected = match before {
                Held::Content(sha) => json!(sha),
                Held::AbsentOr(sha) => json!({ "deleted_or_sha256": sha }),
                _ => json!(null),
            };
            broken.push(json!({
                "commit_id": c.commit_id,
                "path": c.path,
                "op": c.kind,
                "previous_sha256": c.previous_sha256,
                "content_before": expected,
            }));
        }
    }
    broken
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ch(commit_id: i64, path: &str, kind: &str, sha: Option<&str>, prev: Option<&str>) -> Change {
        Change {
            commit_id,
            path: path.to_string(),
            previous_path: None,
            kind: kind.to_string(),
            sha256: sha.map(str::to_string),
            previous_sha256: prev.map(str::to_string),
        }
    }

    #[test]
    fn bfs_44_i8_accepts_a_write_chain_and_refuses_a_wrong_previous_digest() {
        let ok = vec![
            ch(1, "a", "write", Some("A"), None),
            ch(2, "a", "write", Some("B"), Some("A")),
        ];
        assert!(hash_chain(&ok, false).is_empty());
        let bad = vec![
            ch(1, "a", "write", Some("A"), None),
            ch(2, "a", "write", Some("B"), Some("Z")),
        ];
        assert_eq!(hash_chain(&bad, false).len(), 1);
    }

    #[test]
    fn bfs_44_i8_reads_a_rename_against_its_source() {
        let mut mv = ch(2, "y", "rename", Some("A"), Some("A"));
        mv.previous_path = Some("x".to_string());
        let changes = vec![
            ch(1, "x", "write", Some("A"), None),
            mv,
            ch(3, "x", "write", Some("N"), None),
        ];
        assert!(hash_chain(&changes, false).is_empty());
        let files: HashMap<String, String> = [
            ("y".to_string(), "A".to_string()),
            ("x".to_string(), "N".to_string()),
        ]
        .into();
        assert!(state_equals_history(&files, &changes, false).is_empty());
    }

    #[test]
    fn bfs_44_i7_a_rename_source_is_absent_or_unchanged() {
        // x = A and z = B, then x is copied to y. x may be absent (a move) or A (a copy), never B.
        let mut cp = ch(2, "y", "rename", Some("A"), Some("A"));
        cp.previous_path = Some("x".to_string());
        let changes = vec![
            ch(1, "x", "write", Some("A"), None),
            ch(1, "z", "write", Some("B"), None),
            cp,
        ];
        let file = |pairs: &[(&str, &str)]| -> HashMap<String, String> {
            pairs
                .iter()
                .map(|(p, s)| (p.to_string(), s.to_string()))
                .collect()
        };
        assert!(
            state_equals_history(
                &file(&[("x", "A"), ("y", "A"), ("z", "B")]),
                &changes,
                false
            )
            .is_empty()
        );
        assert!(state_equals_history(&file(&[("y", "A"), ("z", "B")]), &changes, false).is_empty());
        assert_eq!(
            state_equals_history(
                &file(&[("x", "B"), ("y", "A"), ("z", "B")]),
                &changes,
                false
            )
            .len(),
            1
        );
        // A later write of x must name A or nothing as its previous content, never B.
        let mut later = changes.clone();
        later.push(ch(3, "x", "write", Some("C"), Some("B")));
        assert_eq!(hash_chain(&later, false).len(), 1);
    }

    #[test]
    fn bfs_44_i8_reads_a_rename_onto_a_file_against_its_destination() {
        // `a` = A and `c` = C, then `a` renames onto `c`: the SQL writes C, what `c` held.
        let mut mv = ch(2, "c", "rename", Some("A"), Some("C"));
        mv.previous_path = Some("a".to_string());
        let changes = vec![
            ch(1, "a", "write", Some("A"), None),
            ch(1, "c", "write", Some("C"), None),
            mv.clone(),
        ];
        assert!(hash_chain(&changes, false).is_empty());
        let mut wrong = mv;
        wrong.previous_sha256 = Some("A".to_string());
        let bad = vec![
            ch(1, "a", "write", Some("A"), None),
            ch(1, "c", "write", Some("C"), None),
            wrong,
        ];
        assert_eq!(hash_chain(&bad, false).len(), 1);
    }

    #[test]
    fn bfs_44_i7_refuses_a_file_whose_newest_change_is_a_delete() {
        let changes = vec![
            ch(1, "a", "write", Some("A"), None),
            ch(2, "a", "delete", None, Some("A")),
        ];
        let files: HashMap<String, String> = [("a".to_string(), "A".to_string())].into();
        assert_eq!(state_equals_history(&files, &changes, false).len(), 1);
        assert!(state_equals_history(&HashMap::new(), &changes, false).is_empty());
    }

    #[test]
    fn bfs_44_i7_skips_a_path_whose_history_was_pruned() {
        let files: HashMap<String, String> = [("a".to_string(), "A".to_string())].into();
        assert!(state_equals_history(&files, &[], true).is_empty());
        assert_eq!(state_equals_history(&files, &[], false).len(), 1);
    }
}

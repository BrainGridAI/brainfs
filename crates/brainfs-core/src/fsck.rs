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

use std::collections::{BTreeSet, HashMap, HashSet};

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
#[derive(Clone, Debug)]
enum Held {
    /// The path holds one of `shas`, or no file when `absent_ok`. A rename away from the path
    /// sets `absent_ok`: a move empties it, a copy keeps it, and the row does not say which.
    Known {
        absent_ok: bool,
        shas: BTreeSet<String>,
    },
    /// The history cannot prove the content (pruned).
    Unknown,
}

impl Held {
    fn absent() -> Held {
        Held::Known {
            absent_ok: true,
            shas: BTreeSet::new(),
        }
    }

    fn content(sha: &str) -> Held {
        Held::Known {
            absent_ok: false,
            shas: BTreeSet::from([sha.to_string()]),
        }
    }

    /// What a path holds before any history row: nothing, or unknown after a prune.
    fn initial(pruned: bool) -> Held {
        if pruned {
            Held::Unknown
        } else {
            Held::absent()
        }
    }

    /// Whether the path may hold `sha` (`None`: no file).
    fn allows(&self, sha: Option<&str>) -> bool {
        match (self, sha) {
            (Held::Unknown, _) => true,
            (Held::Known { absent_ok, .. }, None) => *absent_ok,
            (Held::Known { shas, .. }, Some(s)) => shas.contains(s),
        }
    }

    /// The rename source after the rename: absent, or what it held before.
    fn emptied(self) -> Held {
        match self {
            Held::Known { shas, .. } => Held::Known {
                absent_ok: true,
                shas,
            },
            Held::Unknown => Held::Unknown,
        }
    }

    fn describe(&self) -> Value {
        match self {
            Held::Unknown => Value::Null,
            Held::Known { absent_ok, shas } => {
                let list: Vec<&String> = shas.iter().collect();
                match (absent_ok, list.as_slice()) {
                    (true, []) => json!("deleted"),
                    (false, [one]) => json!({ "sha256": one }),
                    (true, _) => json!({ "deleted_or_sha256": list }),
                    (false, _) => json!({ "sha256_one_of": list }),
                }
            }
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
        .map_err(q)
        .and_then(|r| col(&r, 0))?;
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
        .map_err(q)
        .and_then(|r| col(&r, 0))?;
    let rls_on = if rls_known {
        tx.query_one("SELECT _brainfs_rls_on()", &[])
            .await
            .map_err(q)
            .and_then(|r| col::<bool>(&r, 0))?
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
            .map_err(q)
            .and_then(|r| col(&r, 0))?;
        if !can_admin {
            let who: String = tx
                .query_one("SELECT quote_ident(session_user)", &[])
                .await
                .map_err(q)
                .and_then(|r| col(&r, 0))?;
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
    let pruned_through: i64 = col(&row, 0)?;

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
                    .map(|r| col::<Value>(r, 0))
                    .collect::<Result<_, _>>()?,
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
        .map(|r| Ok((col::<String>(r, 0)?, col::<String>(r, 1)?)))
        .collect::<Result<_, FsckError>>()?;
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
        .map(|r| {
            Ok(Change {
                commit_id: col(r, 0)?,
                path: col(r, 1)?,
                previous_path: col(r, 2)?,
                kind: col(r, 3)?,
                sha256: col(r, 4)?,
                previous_sha256: col(r, 5)?,
            })
        })
        .collect::<Result<_, FsckError>>()?;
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

/// One column of a row. A column of an unexpected type is a query error, never a panic (RR6
/// FND38).
fn col<'a, T: tokio_postgres::types::FromSql<'a>>(
    row: &'a tokio_postgres::Row,
    i: usize,
) -> Result<T, FsckError> {
    row.try_get(i).map_err(|e| {
        let name = row.columns().get(i).map_or("?", |c| c.name());
        FsckError::Query(format!("column {name}: {e}"))
    })
}

fn db_error_text(e: &tokio_postgres::Error) -> String {
    match e.as_db_error() {
        Some(db) => format!("{} ({})", db.message(), db.code().code()),
        None => e.to_string(),
    }
}

/// The state of every path as the history replays it, one commit at a time.
struct Replay<'a> {
    state: HashMap<&'a str, Held>,
    pruned: bool,
}

impl<'a> Replay<'a> {
    fn get(&self, path: &str) -> Held {
        self.state
            .get(path)
            .cloned()
            .unwrap_or_else(|| Held::initial(self.pruned))
    }
}

/// Replays the history in one pass, oldest commit first. `visit` sees each row with the state
/// before its commit. A rename source is emptied or kept; a row on a path in the same commit
/// wins over a rename away from it, so a replacement written in that commit counts.
fn replay<'a>(
    changes: &'a [Change],
    pruned: bool,
    mut visit: impl FnMut(&'a Change, &Replay<'a>),
) -> Replay<'a> {
    let mut rows: Vec<&Change> = changes.iter().collect();
    rows.sort_by(|x, y| (x.commit_id, &x.path).cmp(&(y.commit_id, &y.path)));
    let mut r = Replay {
        state: HashMap::new(),
        pruned,
    };
    let mut start = 0;
    while start < rows.len() {
        let commit = rows[start].commit_id;
        let end = rows[start..]
            .iter()
            .position(|c| c.commit_id != commit)
            .map_or(rows.len(), |n| start + n);
        let group = &rows[start..end];
        for c in group {
            visit(c, &r);
        }
        let own: HashSet<&str> = group.iter().map(|c| c.path.as_str()).collect();
        let mut next: Vec<(&'a str, Held)> = Vec::new();
        for c in group {
            if let Some(from) = c.previous_path.as_deref()
                && from != c.path
                && !own.contains(from)
            {
                next.push((from, r.get(from).emptied()));
            }
        }
        for c in group {
            let after = match (c.kind.as_str(), c.sha256.as_deref()) {
                ("delete", _) | (_, None) => Held::absent(),
                (_, Some(sha)) => Held::content(sha),
            };
            next.push((c.path.as_str(), after));
        }
        for (path, held) in next {
            r.state.insert(path, held);
        }
        start = end;
    }
    r
}

/// I7: the file of each path equals what the history left there.
fn state_equals_history(
    files: &HashMap<String, String>,
    changes: &[Change],
    pruned: bool,
) -> Vec<Value> {
    let last = replay(changes, pruned, |_, _| {});
    let mut paths: Vec<&str> = last.state.keys().copied().collect();
    paths.extend(files.keys().map(String::as_str));
    paths.sort_unstable();
    paths.dedup();
    let mut broken = Vec::new();
    for path in paths {
        let file = files.get(path);
        let held = last.get(path);
        if !held.allows(file.map(String::as_str)) {
            broken.push(json!({
                "path": path,
                "file_sha256": file,
                "history": held.describe(),
            }));
        }
    }
    broken
}

/// I8: each change row's previous digest is the content its path held before the commit. A
/// rename row names the content of its destination when one was there (the SQL writes
/// `COALESCE(destination, source)`), else the content of its source; when the history cannot
/// say whether the destination was there, both are allowed.
fn hash_chain(changes: &[Change], pruned: bool) -> Vec<Value> {
    let mut broken = Vec::new();
    replay(changes, pruned, |c, r| {
        let mut before = r.get(c.path.as_str());
        let mut impossible = false;
        // A rename has a source that held a file, so `COALESCE(destination, source)` is never
        // empty, pruned history or not (RR3 FND24, RR4 FND33); a source the full history shows
        // empty cannot be renamed (RR4 FND34).
        if c.kind == "rename"
            && let Some(from) = c.previous_path.as_deref()
        {
            let source = r.get(from);
            impossible = c.previous_sha256.is_none()
                || matches!(&source, Held::Known { shas, .. } if shas.is_empty());
            before = match (before, source) {
                (Held::Unknown, _) => Held::Unknown,
                (
                    Held::Known {
                        absent_ok: false,
                        shas,
                    },
                    _,
                ) => Held::Known {
                    absent_ok: false,
                    shas,
                },
                (Held::Known { .. }, Held::Unknown) => Held::Unknown,
                (Held::Known { shas, .. }, Held::Known { shas: source, .. }) => Held::Known {
                    absent_ok: false,
                    shas: shas.union(&source).cloned().collect(),
                },
            };
        }
        if impossible || !before.allows(c.previous_sha256.as_deref()) {
            broken.push(json!({
                "commit_id": c.commit_id,
                "path": c.path,
                "op": c.kind,
                "previous_sha256": c.previous_sha256,
                "content_before": before.describe(),
            }));
        }
    });
    broken
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files_of(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(p, h)| (p.to_string(), h.to_string()))
            .collect()
    }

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
    fn bfs_44_i8_a_rename_onto_a_vacated_path_names_the_source() {
        // RR1 FND17: `x` = A and `z` = B; `x` moves to `y`, then `z` moves to `x`. The history
        // cannot say whether `x` was empty, so its previous digest may be A or B, never C.
        let rename = |id, to: &str, from: &str, sha, prev| {
            let mut c = ch(id, to, "rename", Some(sha), Some(prev));
            c.previous_path = Some(from.to_string());
            c
        };
        let changes = vec![
            ch(1, "x", "write", Some("A"), None),
            ch(1, "z", "write", Some("B"), None),
            rename(2, "y", "x", "A", "A"),
            rename(3, "x", "z", "B", "B"),
        ];
        assert!(hash_chain(&changes, false).is_empty());
        let files = files_of(&[("x", "B"), ("y", "A")]);
        assert!(state_equals_history(&files, &changes, false).is_empty());
        let mut bad = changes.clone();
        bad[3].previous_sha256 = Some("C".to_string());
        assert_eq!(hash_chain(&bad, false).len(), 1);
    }

    #[test]
    fn bfs_44_i8_a_rename_row_always_names_a_previous_digest() {
        // RR3 FND24: `x` = A, copy `x` to `y`, then move `x` to a new `z`. A rename row with no
        // previous digest is broken, though the copy left `x` possibly empty.
        let rename = |id, to: &str, from: &str, prev: Option<&str>| {
            let mut c = ch(id, to, "rename", Some("A"), prev);
            c.previous_path = Some(from.to_string());
            c
        };
        let ok = vec![
            ch(1, "x", "write", Some("A"), None),
            rename(2, "y", "x", Some("A")),
            rename(3, "z", "x", Some("A")),
        ];
        assert!(hash_chain(&ok, false).is_empty());
        let mut bad = ok.clone();
        bad[2].previous_sha256 = None;
        assert_eq!(hash_chain(&bad, false).len(), 1);
    }

    #[test]
    fn bfs_44_i8_a_pruned_rename_still_names_a_previous_digest() {
        // RR4 FND33: the history of `x` is pruned; a rename of `x` to a new `y` with no
        // previous digest is broken all the same.
        let mut mv = ch(5, "y", "rename", Some("A"), Some("A"));
        mv.previous_path = Some("x".to_string());
        assert!(hash_chain(std::slice::from_ref(&mv), true).is_empty());
        mv.previous_sha256 = None;
        assert_eq!(hash_chain(&[mv], true).len(), 1);
    }

    #[test]
    fn bfs_44_i8_a_rename_from_a_path_that_never_held_a_file_is_broken() {
        // RR4 FND34: `x` = A and `y` = B, then a rename onto `y` that names `z`, which never
        // held a file, as its source.
        let mut mv = ch(2, "y", "rename", Some("A"), Some("B"));
        mv.previous_path = Some("x".to_string());
        let ok = vec![
            ch(1, "x", "write", Some("A"), None),
            ch(1, "y", "write", Some("B"), None),
            mv.clone(),
        ];
        assert!(hash_chain(&ok, false).is_empty());
        let mut bad = ok.clone();
        bad[2].previous_path = Some("z".to_string());
        assert_eq!(hash_chain(&bad, false).len(), 1);
    }

    #[test]
    fn bfs_44_fsck_replays_a_long_history_in_one_pass() {
        // RR1 FND18: 100000 copies of one file must not recurse once per copy.
        let mut changes = vec![ch(1, "x", "write", Some("A"), None)];
        for n in 0..100_000 {
            let mut c = ch(n + 2, &format!("d{n}"), "rename", Some("A"), Some("A"));
            c.previous_path = Some("x".to_string());
            changes.push(c);
        }
        let started = std::time::Instant::now();
        assert!(hash_chain(&changes, false).is_empty());
        let mut files = files_of(&[("x", "A")]);
        for n in 0..100_000 {
            files.insert(format!("d{n}"), "A".to_string());
        }
        assert!(state_equals_history(&files, &changes, false).is_empty());
        assert!(started.elapsed() < std::time::Duration::from_secs(10));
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

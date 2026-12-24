import type pg from "pg";

// Invariants of one workspace, read from the tables. Each query returns the rows that BREAK the
// invariant, so an empty result is a pass. This is the seed of a `brainfs fsck` command: a user
// can run it on a live database after their own load test.

interface Invariant {
  id: string;
  rule: string;
  sql: string;
}

const INVARIANTS: Invariant[] = [
  {
    id: "I1-used-bytes",
    rule: "fs_workspaces.used_bytes equals the sum of the file sizes",
    sql: `
      SELECT w.used_bytes, COALESCE(s.total, 0) AS sum_of_files
      FROM fs_workspaces w
      LEFT JOIN (
        SELECT workspace_id, SUM(byte_size)::bigint AS total FROM fs_files GROUP BY workspace_id
      ) s USING (workspace_id)
      WHERE w.workspace_id = $1 AND w.used_bytes <> COALESCE(s.total, 0)`,
  },
  {
    id: "I2-quota",
    rule: "used_bytes never exceeds max_bytes",
    sql: `
      SELECT used_bytes, max_bytes FROM fs_workspaces
      WHERE workspace_id = $1 AND used_bytes > max_bytes`,
  },
  {
    id: "I3-head",
    rule: "head_commit_id is the newest commit of the workspace",
    sql: `
      SELECT w.head_commit_id, m.newest
      FROM fs_workspaces w
      LEFT JOIN (
        SELECT workspace_id, MAX(commit_id) AS newest FROM fs_commits GROUP BY workspace_id
      ) m USING (workspace_id)
      WHERE w.workspace_id = $1 AND w.head_commit_id <> COALESCE(m.newest, 0)`,
  },
  {
    id: "I4-blob-present",
    rule: "every file names a blob that exists and has the same size",
    sql: `
      SELECT f.path, f.sha256
      FROM fs_files f
      LEFT JOIN fs_blobs b ON b.sha256 = f.sha256
      WHERE f.workspace_id = $1 AND (b.sha256 IS NULL OR b.byte_size <> f.byte_size)`,
  },
  {
    id: "I5-ref-count",
    rule: "ref_count equals file rows plus change rows plus pin rows",
    sql: `
      SELECT b.sha256, b.ref_count,
        (SELECT count(*) FROM fs_files f WHERE f.sha256 = b.sha256)
        + (SELECT count(*) FROM fs_commit_changes cc
           WHERE cc.sha256 = b.sha256 OR cc.previous_sha256 = b.sha256)
        + (SELECT count(*) FROM fs_blob_pins p WHERE p.sha256 = b.sha256) AS counted
      FROM fs_blobs b
      WHERE b.sha256 IN (
        SELECT sha256 FROM fs_files WHERE workspace_id = $1
        UNION SELECT sha256 FROM fs_commit_changes WHERE workspace_id = $1 AND sha256 IS NOT NULL
        UNION SELECT previous_sha256 FROM fs_commit_changes
              WHERE workspace_id = $1 AND previous_sha256 IS NOT NULL
      )
      AND b.ref_count <> (
        (SELECT count(*) FROM fs_files f WHERE f.sha256 = b.sha256)
        + (SELECT count(*) FROM fs_commit_changes cc
           WHERE cc.sha256 = b.sha256 OR cc.previous_sha256 = b.sha256)
        + (SELECT count(*) FROM fs_blob_pins p WHERE p.sha256 = b.sha256)
      )`,
  },
  {
    id: "I6-file-or-directory",
    rule: "no path is a file and a directory at the same time",
    sql: `
      SELECT parent.path AS file_path, child.path AS file_below_it
      FROM fs_files parent
      JOIN fs_files child
        ON child.workspace_id = parent.workspace_id
       AND left(child.path, length(parent.path) + 1) = parent.path || '/'
      WHERE parent.workspace_id = $1`,
  },
  {
    id: "I7-state-equals-history",
    rule: "each file equals the newest change row of its path, and a deleted path has no file",
    sql: `
      WITH newest AS (
        SELECT DISTINCT ON (cc.path) cc.path, cc.op, cc.sha256
        FROM fs_commit_changes cc
        JOIN fs_commits c ON c.workspace_id = cc.workspace_id AND c.commit_id = cc.commit_id
        WHERE cc.workspace_id = $1 AND c.superseded_by IS NULL
        ORDER BY cc.path, cc.commit_id DESC
      ), moved_away AS (
        SELECT DISTINCT ON (cc.previous_path) cc.previous_path AS path, cc.commit_id
        FROM fs_commit_changes cc
        WHERE cc.workspace_id = $1 AND cc.op = 'rename' AND cc.previous_path IS NOT NULL
        ORDER BY cc.previous_path, cc.commit_id DESC
      )
      SELECT COALESCE(f.path, n.path) AS path, f.sha256 AS file_sha, n.op, n.sha256 AS history_sha
      FROM (SELECT * FROM fs_files WHERE workspace_id = $1) f
      FULL JOIN newest n ON n.path = f.path
      WHERE (f.path IS NOT NULL AND (n.path IS NULL OR n.op = 'delete' OR n.sha256 <> f.sha256))
         OR (f.path IS NULL AND n.op <> 'delete'
             AND NOT EXISTS (SELECT 1 FROM moved_away m WHERE m.path = n.path))`,
  },
  {
    id: "I8-hash-chain",
    rule: "each change row names, as previous content, the content the change row before it left",
    sql: `
      WITH chain AS (
        SELECT cc.path, cc.commit_id, cc.op, cc.previous_path, cc.previous_sha256,
          LAG(cc.sha256) OVER w AS left_by_previous,
          LAG(cc.op) OVER w AS previous_op
        FROM fs_commit_changes cc
        JOIN fs_commits c ON c.workspace_id = cc.workspace_id AND c.commit_id = cc.commit_id
        WHERE cc.workspace_id = $1 AND c.is_checkpoint = false AND cc.is_coalesced = false
        WINDOW w AS (PARTITION BY cc.path ORDER BY cc.commit_id)
      )
      SELECT path, commit_id, previous_sha256, left_by_previous
      FROM chain
      WHERE op = 'write' AND previous_op IS NOT NULL AND previous_op <> 'delete'
        AND previous_sha256 IS DISTINCT FROM left_by_previous`,
  },
];

/** Returns one line for each broken invariant; an empty list means the workspace is consistent. */
export async function fsck(pool: pg.Pool, workspaceId: string): Promise<string[]> {
  const broken: string[] = [];
  for (const inv of INVARIANTS) {
    const { rows } = await pool.query(inv.sql, [workspaceId]);
    if (rows.length > 0) {
      broken.push(`${inv.id} (${inv.rule}): ${JSON.stringify(rows.slice(0, 3))}`);
    }
  }
  return broken;
}

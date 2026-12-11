# Architecture

`brainfs` compiles one five-crate Rust 2024 workspace into two artifacts: the `@braingrid/brainfs` npm package (`napi-rs` v3, zero runtime npm dependencies) and the static `brainfs` CLI binary (`x86_64-unknown-linux-musl` on Linux, native Mach-O on macOS). Both artifacts speak to the same Postgres schema and Mount Gateway wire protocol.

```mermaid
flowchart LR
  subgraph Host["Application host (Next.js / Node / Serverless)"]
    SDK["@braingrid/brainfs + @braingrid/brainfs/ai\n(in-memory turn + VirtualShell)"]
    GW["@braingrid/brainfs/gateway\n(stateless HTTP + SSE)"]
    PROJ["ProjectionProvider::invoke\n(host credentials stay here)"]
  end

  subgraph DB["Postgres + optional Object Store"]
    PG[("fs_workspaces\nfs_files · fs_blobs\nfs_commits · fs_file_history\nfs_path_claims · fs_chunks")]
    OBJ[("S3 / R2 / GCS\nblobs > 256 KiB")]
  end

  subgraph Sandbox["Cloud sandbox or developer laptop"]
    CLI["brainfs mount / sync"]
    OS["Linux FUSE3 / unshare\nmacOS loopback NFSv3\nor notify sync --watch"]
  end

  SDK -->|"app_commit_fs_turn (CAS)"| PG
  SDK -->|"blobs > 256 KiB"| OBJ
  GW -->|"scoped workspace_id"| PG
  GW --> PROJ
  CLI <-->|"HTTPS + SSE + rolling token"| GW
  CLI --> OS
```

## Rust crate boundaries

| Crate | Responsibility |
|---|---|
| `crates/brainfs-core` | Storage trait (`BrainFsStore`), Postgres pool + JS `dbAdapter` bridge, content-addressed blob tiering, atomic `app_commit_fs_turn`, path claims, rename-aware `.history/`, hybrid RRF search, and `ProjectionProvider`. |
| `crates/brainfs-shell` | Turn-scoped virtual Bash (`everruns/bashkit`) with native Rust `rg`, `jq`, `awk`, `sed`, `sqlite3`, `xan`, `html-to-markdown`, `changes`, K5 execution limits, and `0555` projected tool shims. |
| `crates/brainfs-gateway` | Stateless Axum/Fetch HTTP + SSE Mount Gateway, HMAC-SHA256 bearer + rolling refresh tokens, `fs_gateway_sessions` revocation check, ranged blob reads, and `Last-Event-ID` commit replay. |
| `crates/brainfs-mount` | OS-independent mount VFS engine (`cache.rs`, `budget.rs`, open-fd snapshots, cancellation-safe singleflight hydration, xattrs, `.brainfsignore`), plus `fuse_linux.rs`, `nfs_macos.rs`, and `sync_watch.rs`. |
| `crates/brainfs-cli` | Standalone `brainfs` binary (`migrate`, `serve`, `token`, `ls`, `tree`, `cat`, `push`, `pull`, `mv`, `log`, `diff`, `restore`, `index`, `search`, `exec`, `mount`, `sync`, `flush`, `status`, `unmount`). |

Every network client in the workspace compiles against `rustls`. `Cargo.lock` contains zero occurrences of `openssl-sys` or `native-tls`, so `cargo zigbuild --release --target x86_64-unknown-linux-musl` produces a single self-contained Linux binary.

## Postgres schema and atomic turn commit

Two timestamped SQL migrations define the storage engine:

1. `migrations/20261206060000_brainfs_core.sql` creates `fs_workspaces`, `fs_blobs`, `fs_workspace_blobs`, `fs_files`, `fs_commits`, `fs_commit_changes`, `fs_path_claims`, `fs_gateway_sessions`, and the `app_commit_fs_turn` PL/pgSQL function.
2. `migrations/20261206060001_brainfs_search.sql` enables `vector` (`pgvector`) and creates `fs_chunks` with both a `GIN (tsv)` full-text index and an `HNSW (embedding vector_cosine_ops)` index when `withSearch: true` (or `brainfs migrate`) is run.

### How `app_commit_fs_turn` serializes mutations

Every turn buffers writes, ranged edits, deletes, and renames in memory, then commits in one database round trip:

1. The transaction acquires `pg_advisory_xact_lock(hashtext('brainfs'), hashtext(p_workspace_id))`, serializing concurrent writers on the same `workspace_id` without blocking other tenants.
2. If `(workspace_id, session_id, turn_id)` already exists in `fs_commits`, the function returns the original `commit_id` immediately without duplicating rows.
3. For every touched path, the function verifies active `fs_path_claims` (`exclusive` lease blocks other sessions) and checks `expected_sha256` against the current `fs_files.sha256` (`conflict` error on mismatch).
4. Net workspace byte delta is checked against `fs_workspaces.max_bytes` across writes, overwrites, and renames (`quota_exceeded` on overflow).
5. Reference counts on `fs_blobs` increment for newly referenced digests and decrement for replaced or deleted digests inside the same transaction.
6. A row in `fs_commits`, per-file rows in `fs_commit_changes`, and lineage rows in `fs_file_history` (preserving `file_lineage_id` across `rename_file`) land together, followed by `pg_notify('brainfs_commits', ...)` for live gateway subscribers.

### Inline vs object-storage blob tiering

Blobs at or below `262,144` bytes (`256 KiB`, constraint `K1`) live inline in `fs_blobs.content` (`BYTEA`). Blobs larger than `262,144` bytes reserve a `pending_until` lease in `fs_blobs`, stream to external object storage (`storage_key`), and clear `pending_until` once `app_commit_fs_turn` links the digest. Background garbage collection (`gcBlobs`) selects rows with `ref_count = 0` and an expired or null `pending_until` using `FOR UPDATE SKIP LOCKED`, deletes the external object first, and deletes the `fs_blobs` row only after object deletion succeeds.

### Blob pins

`fs_blob_pins (scope_id, sha256)` holds host-wide references from layers built on brainfs (migration `*_blob_pins.sql`). Pins are the fourth reference source: `ref_count` of a blob equals its `fs_files` rows, its distinct `fs_commit_changes` rows and its `fs_blob_pins` rows at every recompute (commit, checkpoint collapse, `gcBlobs` reconcile, pin and unpin). The `gcBlobs` claim and its final delete also refuse any blob with a pin row, so a pin and a GC run never lose bytes between them.

Every pin function takes its locks in one order: the workspace advisory lock (stage only), the scope advisory lock (`hashtextextended('brainfs_pin_scope:' || scope_id, 0)`), the `fs_blobs` rows in ascending `sha256` order `FOR NO KEY UPDATE`, then `fs_workspace_blobs`. A blob that a GC run has claimed (`gc_locked_until` set) is refused with `blob_not_found`. A pin is authorized by the workspace of the handle that writes it; `stagePinnedBlobs` and `readPinnedBlob` are authorized by the scope alone.

## Mount VFS cache, snapshot, and budget model

`crates/brainfs-mount` implements four invariants that keep POSIX tools fast and predictable under load:

- Non-blocking `open()` and kernel cache hints: regular content-addressed files open with `FOPEN_KEEP_CACHE`, while synthetic projected paths open with `FOPEN_DIRECT_IO`.
- Singleflight hydration and open-fd snapshot isolation: 16 concurrent readers opening an uncached digest coalesce onto one `tokio::sync::OnceCell` fetch. An open file descriptor pins its byte snapshot until `release()`, even if a remote turn updates that path to a new digest while the descriptor stays open.
- Digest-gated monotonic `mtime`: resyncing metadata advances a file's `mtime` only when its `SHA-256` digest changes, preventing spurious rebuild loops in `cargo`, `tsc`, and `vite`.
- Explicit semaphore budgets: `--max-open-files` returns `EMFILE`, `--max-ram-mb` returns `ENOSPC` when dirty or pinned buffers exceed budget while `--max-cache-mb` evicts cold cached blobs on disk, and `--max-inflight-fetches` bounds concurrent HTTP fetches (`EAGAIN` on timeout).

## Mount Gateway protocol

Sandboxes never receive `DATABASE_URL`, object-storage credentials, or third-party API keys. Instead, the host mints a short-lived HMAC-SHA256 `accessToken` (default 15 minutes) paired with a `refreshToken` bound to `fs_gateway_sessions(session_id, workspace_id, max_expires_at, revoked_at)`.

| Endpoint | Method | Purpose |
|---|---|---|
| `/healthz` | `GET` | Liveness check (`{"ok":true}`). |
| `/v1/token/refresh` | `POST` | Exchanges a non-revoked `refreshToken` within `max_expires_at` for a fresh `accessToken` and rotated `refreshToken`. |
| `/v1/tree` | `GET` | Returns `head_commit_id`, workspace file entries filtered by token `read_roots`, and active projections. |
| `/v1/blobs/{sha256}` | `GET` | Streams blob bytes (supports `Range: bytes=start-end`) only when `sha256` is reachable within the workspace and allowed `read_roots`. Answers `404 not_found` when the workspace cannot read the digest (absent, or held only by another workspace). For a token with `read_roots`, answers `403 outside_read_roots` when the workspace holds the digest but no path under those roots names it. |
| `/v1/blobs/{sha256}` | `PUT` | Streams raw binary blobs up to 256 MiB, verifies SHA-256 integrity, and stages workspace blob authorization prior to `POST /v1/commits`. |
| `/v1/commits` | `POST` | Uploads small inline blobs and commits a turn atomically after validating token `write_rules`, `read_roots`, and active path claims. |
| `/v1/projections/read` | `GET` | Reads dynamic bytes from a host `ProjectionProvider`. |
| `/v1/projections/write` | `POST` | Writes dynamic bytes through a writable host `ProjectionProvider` when permitted by `read_roots` and `write_rules`. |
| `/v1/projections/invoke` | `POST` | Executes `ProjectionProvider::invoke` on the host and returns structured JSON, text, or exit code to the caller. |
| `/v1/events` | `GET` | Server-Sent Events stream replaying commits after `Last-Event-ID` from `fs_commits` before streaming live notifications. |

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
    PG[("fs_workspaces\nfs_files · fs_blobs\nfs_commits · fs_commit_changes\nfs_path_claims · fs_chunks")]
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
| `crates/brainfs-cli` | Standalone `brainfs` binary (`migrate`, `serve`, `token`, `ls`, `tree`, `cat`, `push`, `pull`, `mv`, `log`, `diff`, `restore`, `index`, `search`, `exec`, `mount`, `sync`, `flush`, `status`, `unmount`, `fsck`). |

The npm package has four entry points: `@braingrid/brainfs` (the SDK), `@braingrid/brainfs/ai` (Vercel AI SDK tools), `@braingrid/brainfs/gateway` (the Mount Gateway) and `@braingrid/brainfs/testing` (the model runner, the history check, fault wrappers and `fsck` for your tests; see [guarantees.md](guarantees.md)).

Every network client in the workspace compiles against `rustls`. `Cargo.lock` contains zero occurrences of `openssl-sys` or `native-tls`, so `cargo zigbuild --release --target x86_64-unknown-linux-musl` produces a single self-contained Linux binary.

## Postgres schema and atomic turn commit

Timestamped SQL migrations define the storage engine. `migrate` records each one in `fs_schema_migrations` and applies it once:

1. `migrations/20261206060000_brainfs_core.sql` creates `fs_workspaces`, `fs_blobs`, `fs_workspace_blobs`, `fs_files`, `fs_commits`, `fs_commit_changes`, `fs_path_claims`, `fs_gateway_sessions`, and the `app_commit_fs_turn` PL/pgSQL function.
2. `migrations/20261206060001_brainfs_search.sql` enables `vector` (`pgvector`) and creates `fs_chunks` with both a `GIN (tsv)` full-text index and an `HNSW (embedding vector_cosine_ops)` index when `withSearch: true` (or `brainfs migrate --with-search`) is run.
3. `migrations/20261206221023_perf_bulk_ops.sql` and `migrations/20261207101551_blob_pins.sql` add the bulk read and write functions and the `fs_blob_pins` table.
4. `migrations/20261207145518_workspace_rpcs.sql` (always applied) adds one `app_*` SQL function per store operation, which the store calls when row-level security is on, and adds composite `(workspace_id, commit_id)` foreign keys.
5. `migrations/20261207145519_workspace_rls.sql` (only with `withRls: true` or `--with-rls`) enables row-level security.

### How `app_commit_fs_turn` serializes mutations

Every turn buffers writes, ranged edits, deletes, and renames in memory, then commits in one database round trip:

1. The transaction acquires `pg_advisory_xact_lock(hashtextextended(p_workspace_id, 0))`, serializing concurrent writers on the same `workspace_id` without blocking other tenants.
2. If `(workspace_id, session_id, turn_id)` already exists in `fs_commits`, the function returns the original `commit_id` immediately without duplicating rows.
3. For every touched path, the function verifies active `fs_path_claims` (`exclusive` lease blocks other sessions) and checks `expected_sha256` against the current `fs_files.sha256` (`conflict` error on mismatch).
4. Net workspace byte delta is checked against `fs_workspaces.max_bytes` across writes, overwrites, and renames (`quota_exceeded` on overflow).
5. Reference counts on `fs_blobs` increment for newly referenced digests and decrement for replaced or deleted digests inside the same transaction.
6. A row in `fs_commits` and per-file rows in `fs_commit_changes` (a rename records `previous_path`) land together, followed by `pg_notify('brainfs_commits', ...)` for live gateway subscribers.

### Inline vs object-storage blob tiering

Blobs at or below `262,144` bytes (`256 KiB`, constraint `K1`) live inline in `fs_blobs.content` (`BYTEA`). Blobs larger than `262,144` bytes reserve a `pending_until` lease in `fs_blobs`, stream to external object storage (`storage_key`), and clear `pending_until` once `app_commit_fs_turn` links the digest. Background garbage collection (`gcBlobs`) selects rows with `ref_count = 0` and an expired or null `pending_until` using `FOR UPDATE SKIP LOCKED`, deletes the external object first, and deletes the `fs_blobs` row only after object deletion succeeds.

### Blob pins

`fs_blob_pins (scope_id, sha256)` holds host-wide references from layers built on brainfs (migration `*_blob_pins.sql`). Pins are the fourth reference source: `ref_count` of a blob equals its `fs_files` rows, its distinct `fs_commit_changes` rows and its `fs_blob_pins` rows at every recompute (commit, checkpoint collapse, `gcBlobs` reconcile, pin and unpin). The `gcBlobs` claim and its final delete also refuse any blob with a pin row, so a pin and a GC run never lose bytes between them.

Every pin function takes its locks in one order: the workspace advisory lock (stage only), the scope advisory lock (`hashtextextended('brainfs_pin_scope:' || scope_id, 0)`), the `fs_blobs` rows in ascending `sha256` order `FOR NO KEY UPDATE`, then `fs_workspace_blobs`. A blob that a GC run has claimed (`gc_locked_until` set) is refused with `blob_not_found`. A pin is authorized by the workspace of the handle that writes it; `stagePinnedBlobs` and `readPinnedBlob` are authorized by the scope alone.

### Database-level tenant isolation and roles (opt-in `--with-rls`)

`PostgresStore` and the `dbAdapter` store read the RLS state of the database once and take one of two paths.

- RLS off (the default): reads and writes run inline SQL with explicit `workspace_id` predicates, as before this change. The commit (`app_commit_fs_turn`, `app_stage_and_commit_fs_turn`), claim acquisition, pin (not the pinned-blob read) and `gcBlobs` calls run their `app_*` functions, and the commit stages, locks and recounts its blobs inline in that function. Each inline statement calls `_brainfs_inline_mode()`, which raises SQLSTATE `55000` after the RLS migration runs. A store that cached "RLS off" then switches to the RLS path and retries the call, so it never runs inline SQL on an RLS database.
- RLS on: every tenant store method calls one public `app_*` SQL function. The function calls `app_enter_workspace(workspace_id)`, which sets `app.workspace_id` with `set_config(..., true)` (`SET LOCAL` semantics), runs its query with explicit `workspace_id` predicates, and restores the caller's role and `app.workspace_id` before it returns. No tenant state stays on a pooled connection, so the model is safe behind transaction-mode poolers (PgBouncer, Supavisor, RDS Proxy).

The two modes:

| | Default (`migrate: true`) | Opt-in (`withRls: true`, Postgres 16+) |
|---|---|---|
| Store calls | Inline SQL; commit, claim acquisition, pin (not the pinned-blob read) and `gcBlobs` calls run their `app_*` functions | One `app_*` function per call |
| `app_*` functions | `SECURITY INVOKER`, run with the caller's own privileges | `SECURITY INVOKER`, and each one runs `SET LOCAL ROLE brainfs_app` |
| 8 workspace tables (`fs_workspaces`, `fs_workspace_blobs`, `fs_files`, `fs_commits`, `fs_commit_changes`, `fs_path_claims`, `fs_gateway_sessions`, `fs_chunks`) | No row-level security | Policies `brainfs_workspace_isolation` (permissive) and `brainfs_workspace_isolation_strict` (restrictive): `workspace_id = current_setting('app.workspace_id')` for reads and writes. The restrictive policy keeps another permissive policy on the table from widening access. |
| Global `fs_blobs` and `fs_blob_pins` | Caller's table privileges | No row-level security; every privilege outside `brainfs_admin` is revoked |
| `_brainfs_definer_*` helpers | `SECURITY INVOKER`; the commit does not call them | `SECURITY DEFINER` owned by `brainfs_admin`, `EXECUTE` only for `brainfs_app` and `brainfs_admin`, pinned `search_path`; the only code that reads or writes `fs_blobs` and `fs_blob_pins` |

Cost. With RLS off, `W1` to `W9` in the `scripts/bench-postgres.mjs` A/B against the release before this change stay within 5%, or 40 us per SQL round trip. The single-file edit `W2` (about 1.5 ms) varies by up to 0.15 ms from run to run: in 4 runs it was 0.12 ms slower twice and 0.07 to 0.15 ms faster twice. With RLS on, each store call runs its `app_*` function: the RLS state check, `SET LOCAL ROLE`, `app.workspace_id` and, for blobs, a `SECURITY DEFINER` helper. In two RLS-on A/B runs (3 alternating rounds each, 5,000 files), the 100-file commit `W1` is 2.7 times faster, and `W6` (search index and queries) and `W8` (Mount Gateway commit and replay) stay within 6%. The other workloads pay a fixed cost per SQL round trip: `W7` (Mount Gateway reads) 50 to 72 us, `W3` (point reads) 99 to 111 us, and `W4` (listings) and `W5` (virtual shell) 109 to 239 us. The single-file edit `W2` takes 0.86 to 1.24 ms longer (+51% to +78%), and 8 concurrent agents (`W9`) take 15% to 18% longer. Search queries over 20,000 chunks (`S1` to `S3`) stay within 5%, but seeding and indexing those chunks takes 35.8 s against 13.5 s. In short, RLS on costs 0.1 to 0.25 ms per read round trip and about 1 ms per commit. The RLS-on budget is `max(30%, 250 us x SQL round trips, 1.5 ms)` on `W2` to `W9` and 5% on `W1` (`--with-rls --assert-max-regression-pct 30`).

Roles under RLS:

- The migration refuses a `brainfs_app` with `SUPERUSER`, `LOGIN` or `BYPASSRLS`, a `brainfs_admin` with `SUPERUSER` or `LOGIN`, and any non-superuser login, or `brainfs_app` itself, that inherits `brainfs_admin`, directly or through a group role. Each refusal is SQLSTATE `42501` and names the `ALTER ROLE` or `REVOKE` statement that fixes it.
- `brainfs_app` (`NOLOGIN NOINHERIT NOBYPASSRLS`) is the active role of every tenant call. A runtime login needs `GRANT brainfs_app TO <login> WITH INHERIT FALSE, SET TRUE`: it can assume the role inside a function, and it never inherits its privileges.
- `brainfs_admin` (`NOLOGIN NOINHERIT`, `BYPASSRLS` when a superuser migrates) owns the tables, `fs_blobs`, and the definer helpers. `gcBlobs` needs `GRANT brainfs_admin TO <login> WITH INHERIT FALSE, SET TRUE`: it prunes the workspace's history as `brainfs_app`, then reconciles `ref_count` across all workspaces and claims and deletes zero-reference blobs as `brainfs_admin`.
- A definer helper that takes a workspace refuses any workspace other than the active `app.workspace_id` (SQLSTATE `42501`). Content deduplicates across workspaces: the helpers return a blob only to a workspace that references or staged it.
- Pin calls follow the same model: `app_pin_blobs` and `app_stage_pinned_blobs` enter the workspace, and the scope-only calls (`app_unpin_blobs`, `app_unpin_scope`, `app_list_pinned_blobs`, `app_read_pinned_blob`) run as `brainfs_app`.

RLS fails closed. `_brainfs_assert_rls_consistent()` compares the ledger row `20261207145519_workspace_rls` with `relrowsecurity` on the 8 tables, and every `app_*` call raises SQLSTATE `42501` ("re-run brainfs migrate --with-rls") when they disagree. Under RLS every role can read the ledger, and only a login that ran `migrate` can add to it. In default mode a login that cannot read the ledger is checked against the table flags only. A plain `migrate` after RLS is on applies the RLS step again, so RLS never turns off. The repeated step changes only what differs, so it takes no `ACCESS EXCLUSIVE` table lock on a database that is already in the right state.

The first `migrate` after an upgrade to this version adds a `(workspace_id, commit_id)` unique key on `fs_commits` and validates the composite foreign keys of `fs_files` and `fs_commit_changes`. That step waits at most 5 seconds for each table lock: when a live transaction holds one of the three tables, `migrate` fails, changes nothing, and asks you to run it again. Building the key still locks the tables for the length of the build, so on a large database run that first `migrate` in a maintenance window.

Threat model. Row-level security stops a query that leaves out the `workspace_id` filter, for example a bug in a custom query or report, from reading or writing another workspace's rows. It does not isolate tenants that hold the database login: a login with `brainfs_app` can set `app.workspace_id` to any workspace, and a login with `brainfs_admin` reads every row. Keep the database login on the host, as the Mount Gateway does, and never give it to sandboxed code.

The migration owns every function in the brainfs schema whose name starts with `app_` or `_brainfs_`: under RLS it moves them to `brainfs_admin`. Keep host functions out of these prefixes, or in another schema.

A superuser session bypasses row-level security as in any Postgres database. To read tenant rows by hand, run `BEGIN; SET LOCAL ROLE brainfs_admin; ... COMMIT;`.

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

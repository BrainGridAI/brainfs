# BFS-9: Postgres row-level security blocks a query that leaves out the workspace filter

**Type:** improvement · **Size (predicted):** large (T3: escalator: **/*.sql, **/*_rls*, **/*-rls*) · **Parent:** BFS-9

## Goal

An application developer running multi-tenant workloads on `brainfs` gets database-enforced tenant isolation on every workspace table in Postgres 16+, so any non-superuser query or mutation that omits `WHERE workspace_id = ...` returns zero rows from other workspaces instead of leaking every tenant's data. Today tenant isolation lives only in application SQL predicates, and `migrations/` defines zero row-level security policies. Global content-addressed blob storage (`fs_blobs`) stays deduplicated across workspaces with direct tenant table privileges revoked so all blob access goes through workspace references, while garbage collection (`gcBlobs`) and database maintenance run through an explicit bypass role (`brainfs_admin`), safe on transaction-mode connection poolers and within 5% of baseline latency on the `BFS-7` benchmark.

**Fails if:**

- a non-superuser query against any of the 8 workspace tables with `app.workspace_id` unset or blank returns any row, or with `app.workspace_id` set to workspace A returns or mutates any row of workspace B.
- a `brainfs_app` query can `SELECT`, `INSERT`, `UPDATE`, or `DELETE` directly on `fs_blobs`, or deleting and garbage-collecting a deduplicated file in workspace A zeroes `fs_blobs.ref_count` or deletes a blob still referenced by workspace B.
- a transaction-mode pooled connection leaks `app.workspace_id` or active role state to the next checkout, `pnpm verify` fails, or any workload in `scripts/bench-postgres.mjs` regresses more than 5% or exceeds existing SQL wire round-trip caps.

**Prototype:** Open the prototype → https://app.radial.build/p/braingrid/BFS-9/1da0a288-8f18-400c-99f5-8187f73e6c9c · contracts only, no UI surface: no critic.

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Application Developer | `developer` (test fixture tenant `kernos`) | J1 Isolate workspace rows in Postgres · J2 Run cross-workspace garbage collection and maintenance |

Starting state of every scenario: Postgres 17 (minimum supported engine: Postgres 16+, K2) holds the applied `brainfs` migrations with search enabled unless the scenario states otherwise, and each scenario seeds fresh workspace ids `kernos-<uuid>` and `rival-<uuid>` (named `kernos` and `rival` below) so shared `TEST_DATABASE_URL` runs stay isolated. Raw SQL scenarios (`AC1` to `AC3`) execute over a `NOSUPERUSER NOBYPASSRLS` application login role granted `SELECT, INSERT, UPDATE, DELETE` on the 8 K1 tables, `USAGE, SELECT` on `fs_commits_commit_id_seq`, and `WITH INHERIT FALSE, SET TRUE` membership in `brainfs_app` (matching the post-migration ACL of both the managed-Postgres migration login and a dedicated app login). Store scenarios also run over a superuser `databaseUrl` to prove every store RPC drops privileges to `brainfs_app` locally. Cluster superusers and `BYPASSRLS` logins bypass Postgres RLS on raw SQL unless they run `SET LOCAL ROLE brainfs_app` (documented in `docs/architecture.md` and `docs/sdk.md`). An AI agent or sandbox daemon acts through a surface, never as an actor.

## Surfaces

The columns are the surfaces of the project ([surfaces.md](../surfaces.md)), all of them.

| Job | Node SDK | Mount Gateway | CLI and Mount |
|---|---|---|---|
| J1 Isolate workspace rows in Postgres | `BrainFs.open({ migrate: true })` and every `BrainFs` / `BrainFsTurn` operation over `databaseUrl` and `dbAdapter` · AC5, AC6 | `createGatewayHandler`, `mintGatewayToken`, and `revokeGatewaySession` over `BrainFsStore` · AC12 | `brainfs migrate [--with-search]` and direct `--database-url` commands over `PostgresStore` · AC4 |
| J2 Run cross-workspace garbage collection and maintenance | `BrainFs.gcBlobs()` over `databaseUrl` and `dbAdapter` · AC8, AC9 | no change | no change |

The Mount Gateway exposes no garbage collection or database admin route. The CLI exposes `brainfs migrate` (covered under J1) and has no `gc` subcommand; operators run cross-workspace SQL maintenance in `psql` with `SET LOCAL ROLE brainfs_admin` (AC9). A rule is proven one time, at the database/store boundary or on its owning surface.

## Application Developer

### J1 Isolate workspace rows in Postgres

When I store multiple customer workspaces in one Postgres database, I want Postgres itself to enforce `workspace_id` isolation on every tenant table and reset the workspace context at the end of every transaction, so a missing `WHERE` clause or pooled connection reuse can never read or modify another tenant's data.

**Flow:** no UI surface.

**Components:** no UI surface.

#### R1 Enforce workspace row-level security on every tenant table

When `brainfs` migrations have run on Postgres 16+, Postgres must enforce row-level security with policy `brainfs_workspace_isolation` (`USING` and `WITH CHECK` comparing `workspace_id` to `NULLIF(current_setting('app.workspace_id', true), '')`) on all 8 tenant tables (K1), and both `fs_files` and `fs_commit_changes` must reference `fs_commits(workspace_id, commit_id)` (`ON DELETE CASCADE` on `fs_commit_changes`) so a file or commit change in one workspace can never reference or cascade-delete a commit of another workspace.
If `app.workspace_id` is unset (`NULL`) or empty (`''`), then a non-superuser query on any tenant table must return 0 rows, `UPDATE` and `DELETE` must affect 0 rows, and `INSERT` must fail with SQLSTATE `42501`.
When `app.workspace_id` is set to a non-empty workspace id `W`, a non-superuser `SELECT`, `UPDATE`, or `DELETE` on any tenant table must see and affect only rows with `workspace_id = W` (0 rows when `W` has no existing rows), and `INSERT` must succeed when the new row's `workspace_id = W` (including creating a brand-new `fs_workspaces` row for `W`) and fail with SQLSTATE `42501` for any other `workspace_id`. AC1 must fail on the baseline on every row because `SELECT * FROM <table>` returns both `kernos` and `rival` rows when RLS is absent.

**Scope:** all 8 tenant tables in K1 (`fs_workspaces`, `fs_workspace_blobs`, `fs_files`, `fs_commits`, `fs_commit_changes`, `fs_path_claims`, `fs_gateway_sessions`, `fs_chunks`), `fs_commits_commit_id_seq`, and `fs_schema_migrations` ownership/ledger grants across `SELECT`, `INSERT` (existing and unused workspace ids, mismatched workspace ids, and composite `(workspace_id, commit_id)` FKs on `fs_files` and `fs_commit_changes`), `UPDATE`, and `DELETE`, and across migration orders (`withSearch: true` at once, `NOSUPERUSER CREATEROLE` running `withSearch: false` then `withSearch: true` with migrator raw DML preserved on `fs_chunks` then re-opening, atomic `dbAdapter` migration, pre-created roles on `NOCREATEROLE` hosts, missing roles on `NOCREATEROLE` hosts, and separate runtime login without `brainfs_app`). Out: `fs_blobs` access rules and `relrowsecurity = false` checks (R3); explicit `brainfs_admin` bypass sessions (R4); superuser connections entering `brainfs_app` through store RPCs (R2).

```gherkin
@AC1 @integration
Scenario Outline: A raw query with app.workspace_id set reads only that workspace's rows
  Given both "kernos" and "rival" hold seeded rows in <table> at matching relative paths and session ids
  When the non-superuser application connection runs `SET LOCAL app.workspace_id = 'kernos'` and `SELECT * FROM <table>` with no `WHERE` clause inside a transaction
  Then the query returns at least 1 row
  And every returned row has `workspace_id` equal to "kernos" and 0 rows have `workspace_id` equal to "rival"

  Examples:
    | table               |
    | fs_files            |
    | fs_commits          |
    | fs_commit_changes   |
    | fs_path_claims      |
    | fs_gateway_sessions |
    | fs_workspace_blobs  |
    | fs_chunks           |
    | fs_workspaces       |

@AC2 @integration
Scenario Outline: A raw query without a matching workspace context returns zero tenant rows
  Given both "kernos" and "rival" hold seeded rows in all 8 tenant tables
  And the non-superuser application connection is in state <context_state>
  When the connection runs `SELECT count(*) FROM <table>` across all 8 tenant tables with no `WHERE` clause
  Then all 8 counts equal 0

  Examples:
    | context_state                                                                                       |
    | fresh connection with `app.workspace_id` never set                                                  |
    | inside a transaction after `SET LOCAL app.workspace_id = ''`                                        |
    | on the same connection right after `COMMIT` of a transaction that set `app.workspace_id = 'kernos'` |
    | on the same connection right after `ROLLBACK` of a transaction that set `app.workspace_id = 'kernos'` |
    | inside a transaction after `SET LOCAL app.workspace_id = 'unused-workspace'`                        |

@AC3 @integration
Scenario Outline: Row-level security and composite commit foreign keys enforce workspace boundaries on writes
  Given both "kernos" (with commit C_k) and "rival" (with commit C_r) hold "/shared/config.json" and a workspace row
  When the non-superuser application connection executes <mutation> under <context>
  Then the outcome is <result>
  And "rival" still holds its original rows in `fs_workspaces`, `fs_files`, `fs_commits`, and `fs_commit_changes`

  Examples:
    | context                                    | mutation                                                                                              | result                         |
    | `app.workspace_id` not set                 | `INSERT INTO fs_workspaces (workspace_id) VALUES ('kernos')`                                          | rejected with SQLSTATE `42501` |
    | `SET LOCAL app.workspace_id = 'kernos'`    | `INSERT INTO fs_workspaces (workspace_id) VALUES ('rival')`                                           | rejected with SQLSTATE `42501` |
    | `SET LOCAL app.workspace_id = ''`          | `INSERT INTO fs_workspaces (workspace_id) VALUES ('')`                                                | rejected with SQLSTATE `42501` |
    | `SET LOCAL app.workspace_id = 'kernos'`    | `UPDATE fs_files SET mode = 493` (no `WHERE` clause)                                                  | updates only "kernos" (1 row)  |
    | `SET LOCAL app.workspace_id = 'kernos'`    | `DELETE FROM fs_files` (no `WHERE` clause)                                                            | deletes only "kernos" (1 row)  |
    | `app.workspace_id` not set                 | `DELETE FROM fs_files` (no `WHERE` clause)                                                            | deletes 0 rows                 |
    | `SET LOCAL app.workspace_id = 'fresh-ws'`  | `INSERT INTO fs_workspaces (workspace_id) VALUES ('fresh-ws')`                                        | inserts "fresh-ws" (1 row)     |
    | `SET LOCAL app.workspace_id = 'kernos'`    | `INSERT INTO fs_commit_changes (commit_id, workspace_id, path, op) VALUES (C_r, 'kernos', 'x', 'write')` | rejected with SQLSTATE `23503` |

@AC4 @integration @cli
Scenario Outline: Migrations configure roles, grants, and policies idempotently across roles and search-migration orders
  Given a clean database environment prepared under <setup>
  When the developer runs <sequence>
  Then <expected>

  Examples:
    | setup                                                                              | sequence                                                                                              | expected                                                                                                         |
    | `NOSUPERUSER CREATEROLE` migrator                                                  | `brainfs migrate --with-search` twice                                                                 | all 8 K1 tables have `relrowsecurity = true`, policy `brainfs_workspace_isolation`, and 0 rows with no context   |
    | `NOSUPERUSER CREATEROLE` migrator                                                  | `BrainFs.open({ migrate: true, withSearch: false })`, then `withSearch: true`, then `withSearch: true` | 7 core tables are protected after step 1, step 2 protects `fs_chunks` and grants the migrator raw RLS-enforced DML on `fs_chunks`, and step 3 is a clean no-op |
    | `NOSUPERUSER CREATEROLE` migrator                                                  | `BrainFs.open({ dbAdapter, migrate: true, withSearch: true })` twice                                  | atomic migration succeeds twice, records `fs_schema_migrations`, and enforces RLS on all 8 K1 tables             |
    | isolated container, `NOSUPERUSER NOCREATEROLE` user with DBA-bootstrapped `brainfs_*` roles (`INHERIT FALSE`) | `BrainFs.open({ migrate: true, withSearch: true })`                            | migration succeeds without calling `CREATE ROLE` and enforces RLS on all 8 K1 tables                             |
    | isolated container, `NOSUPERUSER NOCREATEROLE` user without `brainfs_*` roles      | `BrainFs.open({ migrate: true, withSearch: true })`                                                   | migration fails with a storage error naming `CREATE ROLE brainfs_admin` and `CREATE ROLE brainfs_app`            |
    | `NOSUPERUSER CREATEROLE` migrator with seeded "kernos" and "rival" workspaces      | `brainfs push`, `ls`, `cat`, `log`, `index`, `search`, and `exec` on "kernos"                         | every CLI subcommand succeeds on "kernos" and returns 0 items from "rival"                                       |
    | separate runtime login not yet granted `brainfs_app`                               | `BrainFs.open({ databaseUrl: ungrantedUrl })`                                                         | fails with a storage error naming `GRANT brainfs_app TO <role> WITH INHERIT FALSE, SET TRUE;`                    |
```

#### R2 Scope every store transaction with local workspace and tenant role settings

When `PostgresStore` or `JsDbAdapterStore` executes any of the 32 tenant methods on `BrainFsStore` (K4), it must invoke a public `SECURITY INVOKER` `app_*` entry-point RPC that calls `app_enter_workspace(p_workspace_id)` before accessing any table or calling any private `_brainfs_definer_*` helper, setting `role = 'brainfs_app'` and `app.workspace_id = p_workspace_id` with `is_local = true` (`SET LOCAL` semantics) on entry and restoring the caller's prior `role` and `app.workspace_id` before returning.
When an autocommit call or explicit transaction commits or rolls back on a connection that follows the pooler contract (no session-level `SET app.workspace_id` or `SET ROLE`), `current_user` must equal the connection's login role and `current_setting('app.workspace_id', true)` must be empty before the connection returns to the pool. If a shared `dbAdapter` connection arrives with a pre-existing session-level setting, the RPC must still overwrite `role` and `app.workspace_id` to `brainfs_app` and `p_workspace_id` for the entire BrainFS operation and restore the caller's prior setting on exit.

**Scope:** all 32 tenant methods of `BrainFsStore` in K4 (`ensure_workspace`, `get_workspace`, `stage_blob`, `stage_blobs_batch`, `inspect_blob`, `read_blob_with_size`, `read_blob_authorized`, `list_paths_for_blob`, `read_gateway_blob`, `get_file`, `read_file_fast`, `get_file_hashes_batch`, `get_files_batch`, `read_files_batch`, `list_files`, `list_dir_entries`, `stat_path_or_dir`, `max_checkpoint_seq`, `commit_turn`, `stage_and_commit_turn`, `acquire_claims`, `release_claim`, `list_active_claims`, `list_commits`, `file_history`, `commit_changes`, `commits_since`, `upsert_gateway_session`, `get_gateway_session`, `revoke_gateway_session`, `index_file_chunks`, `search_hybrid`) across `PostgresStore` (superuser URL and `NOSUPERUSER NOINHERIT` login holding zero direct table grants and only `GRANT brainfs_app ... WITH INHERIT FALSE, SET TRUE`) and `JsDbAdapterStore` (under that same zero-direct-grant `NOINHERIT` login, including explicit caller transactions and dirty session-level pre-state), plus Mount Gateway routes and CLI direct commands. Out: `MemoryStore` (in-memory unit double, R5), `migrate` (R1), and `gc_blobs` (R4).

```gherkin
@AC5 @integration @sdk
Scenario Outline: All 32 tenant store methods operate cleanly on their own workspace and enter brainfs_app locally
  Given "kernos" and "rival" hold inline and object-tier files, checkpoints, claims, commits, gateway sessions, and indexed search chunks at matching paths
  When the developer exercises all 32 K4 tenant store methods via <sdk_flow> bound to "kernos"
  Then every workspace stat, stage, single/batch read, list, dir listing, stat, checkpoint seq, commit, claim, history, diff, replay, session check, index, and search succeeds for "kernos" without SQLSTATE `42501` and returns 0 items from "rival"

  Examples:
    | sdk_flow                                                                                                                               |
    | SDK `BrainFs` over superuser `databaseUrl`                                                                                             |
    | SDK `BrainFs` over `NOSUPERUSER NOINHERIT` `databaseUrl` holding zero direct table grants and only `GRANT brainfs_app WITH INHERIT FALSE, SET TRUE` |
    | SDK `BrainFs` over `dbAdapter.query` on that same zero-direct-grant `NOINHERIT` login (including inside an explicit caller `BEGIN ... COMMIT`) |

@AC12 @integration @gateway
Scenario: Mount Gateway routes enforce workspace row-level security across tree, blobs, commits, events, and refresh
  Given "kernos" and "rival" hold files, staged blobs, commits, and gateway sessions at matching paths
  And a minted gateway token bundle for "kernos"
  When a gateway client calls `/v1/tree`, `/v1/blobs/{sha256}`, `/v1/commits`, `/v1/events`, and `/v1/token/refresh`, and then revokes the "kernos" session
  Then every route returns or mutates only "kernos" state, `/v1/token/refresh` fails with `401` after revocation, and "rival" sessions and files remain untouched

@AC6 @integration @sdk
Scenario: Transaction-mode connection pooling never leaks workspace or role state across checkouts
  Given a single `NOSUPERUSER` backend Postgres connection shared through a transaction-mode statement multiplexor (`max = 1`)
  And "kernos" holds "/secret.txt" with "kernos-only" and "rival" holds "/secret.txt" with "rival-only"
  When 32 operations on "kernos", 32 operations on "rival" (including a failing CAS conflict turn), 4 `BrainFs` reads on "kernos" preceded by a caller transaction that set `SET LOCAL app.workspace_id = 'rival'`, and 16 raw `SELECT * FROM fs_files` probes with no `app.workspace_id` run interleaved on that single backend connection
  Then every "kernos" read returns "kernos-only" and every "rival" read returns "rival-only"
  And all 16 raw `SELECT * FROM fs_files` probes return 0 rows
  And on the idle backend connection `current_user` equals the login role and `current_setting('app.workspace_id', true)` is empty
```

#### R3 Keep global content-addressed blobs isolated through tenant references

`fs_blobs` and `fs_schema_migrations` must keep `relrowsecurity = false` so identical content deduplicates across workspaces, while `PUBLIC`, `brainfs_app`, and every non-superuser role other than `brainfs_admin` (including any pre-existing direct grantee in `fs_blobs.relacl`) must hold zero direct `SELECT`, `INSERT`, `UPDATE`, or `DELETE` privileges on `fs_blobs`.
All caller-visible blob read surfaces (SDK `readFile`, `readFiles`, `inspectBlob`; CLI `cat` and `pull` delegating to SDK `readFile` or Mount Gateway `GET /v1/blobs/{sha256}`; Mount Gateway `GET /v1/blobs/{sha256}`; and public SQL read RPCs `app_inspect_blob`, `app_read_blob_slice`, `app_read_gateway_blob_slice`, `app_read_files_batch`) must require an existing reference for `app.workspace_id` (`fs_files`, `fs_commit_changes`, or `fs_workspace_blobs` for `app_inspect_blob`; `fs_files` or `fs_commit_changes` for byte reads).
Staging and commit blob RPCs (`app_stage_inline_blob`, `app_stage_inline_blobs_batch`, `app_stage_object_blob_prep`, `app_rotate_gc_locked_blob`, `app_authorize_workspace_blob`, `_brainfs_definer_lock_authorized_blobs`) and private `_brainfs_definer_*` helpers are internal store write plumbing rather than caller read APIs: `_brainfs_definer_*` helpers reject direct calls made outside `brainfs_app`/`brainfs_admin` or with a mismatched `app.workspace_id` (`42501`), inline staging verifies `encode(sha256(content), 'hex') = sha256` (`22023` on mismatch) and returns zero `fs_blobs` columns, `_brainfs_definer_lock_authorized_blobs` locks candidate `fs_blobs` rows during `app_commit_fs_turn_impl` and returns `byte_size` only for digests already authorized in `p_workspace_id`, and `app_stage_object_blob_prep` is an exempt internal staging-key coordinator returning only `(target_storage_key, is_gc_locked, ws_refs)` without returning blob bytes, `byte_size`, or global `ref_count`.

**Scope:** `fs_blobs` and `fs_schema_migrations` (`relrowsecurity = false`, plus revoking all pre-existing non-`brainfs_admin` grants in `fs_blobs.relacl`), caller-visible blob reads across SDK (`readFile`, `readFiles`, `inspectBlob`), CLI (`cat`, `pull`), Mount Gateway (`GET /v1/blobs/{sha256}`), and public read RPCs (`app_inspect_blob`, `app_read_blob_slice`, `app_read_gateway_blob_slice`, `app_read_files_batch`), internal store staging/commit blob helpers (`app_stage_inline_blob`, `app_stage_inline_blobs_batch`, `app_stage_object_blob_prep`, `app_rotate_gc_locked_blob`, `app_authorize_workspace_blob`, `_brainfs_definer_lock_authorized_blobs`) and private `_brainfs_definer_*` helpers, and direct SQL `SELECT`, `INSERT`, `UPDATE`, and `DELETE` attempts on `fs_blobs`. Out: global reference-count updates and `gcBlobs` blob deletion under `brainfs_admin` (R4).

```gherkin
@AC7 @integration @sdk
Scenario Outline: Global fs_blobs deduplicates across workspaces while blocking unreferenced reads and direct tenant SQL
  Given "kernos" and "rival" both commit identical inline content (`<= 256 KiB`, digest S_in) and identical object-tier content (`> 256 KiB`, digest S_obj)
  And workspace "outsider" has staged and committed neither digest
  When <probe> executes
  Then `fs_blobs` and `fs_schema_migrations` both have `relrowsecurity = false` and `fs_blobs` holds 1 row each for S_in and S_obj
  And <expected>

  Examples:
    | probe                                                                                                    | expected                                         |
    | "outsider" reads or inspects S_in and S_obj via `BrainFs`, `brainfs cat`, and `GET /v1/blobs/{sha256}`   | rejected with not-found (`404` on gateway)       |
    | `SET LOCAL ROLE brainfs_app` runs `SELECT content FROM fs_blobs`                                         | rejected with SQLSTATE `42501`                   |
    | `SET LOCAL ROLE brainfs_app` runs `INSERT INTO fs_blobs (sha256, byte_size) VALUES ('x',0)`              | rejected with SQLSTATE `42501`                   |
    | `SET LOCAL ROLE brainfs_app` runs `UPDATE fs_blobs SET ref_count = 0`                                    | rejected with SQLSTATE `42501`                   |
    | `SET LOCAL ROLE brainfs_app` runs `DELETE FROM fs_blobs`                                                 | rejected with SQLSTATE `42501`                   |
    | `NOINHERIT` app login directly calls `_brainfs_definer_read_blob_slice('outsider', S_in, NULL, NULL)`    | rejected with SQLSTATE `42501`                   |
    | pre-existing `NOSUPERUSER` role granted `SELECT ON fs_blobs` before RLS migration runs `SELECT * FROM fs_blobs` after migration | rejected with SQLSTATE `42501`          |
    | `app_stage_inline_blob('outsider', S_in, 'wrong-bytes')` runs with mismatched payload digest             | rejected with SQLSTATE `22023`                   |
```

### J2 Run cross-workspace garbage collection and maintenance

When I run blob garbage collection or administrative cross-workspace queries, I want `gcBlobs` and authorized maintenance sessions to use an explicit bypass role (`brainfs_admin`) so global blob reference counts stay accurate across tenants while unreferenced blobs are reclaimed safely.

**Flow:** no UI surface.

**Components:** no UI surface.

#### R4 Restrict cross-workspace garbage collection and maintenance to the explicit bypass role

When a workspace commit or `gcBlobs` updates `fs_blobs.ref_count`, `_brainfs_definer_recompute_blob_ref_counts(p_touched_shas, p_clear_pending_shas)` must count live references in `fs_files` and `fs_commit_changes` across all workspaces and clear `pending_until` on newly committed digests (`p_clear_pending_shas`) so committed-then-deleted blobs become eligible for immediate collection without waiting 15 minutes.
When `gcBlobs` runs, it must verify `pg_has_role(current_user, 'brainfs_admin', 'SET')`, prune `fs_commit_changes` and `fs_workspace_blobs` under `brainfs_app` for the target `workspace_id` only, switch locally to `brainfs_admin` (K2) for global zero-ref discovery, lease claim, and `DELETE FROM fs_blobs`, skip object-tier candidates (`storage_key IS NOT NULL`) while retaining their `fs_blobs` rows unlocked whenever `objectStore` is not configured on the handle, and restore the caller's prior role before returning.
If the connection's active role lacks `SET` privilege on `brainfs_admin`, then `SET LOCAL ROLE brainfs_admin` and `gcBlobs` must fail with SQLSTATE `42501` while tenant operations continue to work.

**Scope:** commit-time `ref_count` and `pending_until` reconciliation (`_brainfs_definer_recompute_blob_ref_counts`) and `gcBlobs` over `databaseUrl` and `dbAdapter`, for inline (`<= 256 KiB`) and object-store (`> 256 KiB`) blobs, immediate collection of newly committed then deleted digests, external `objectStore.delete` failure recovery, `gcBlobs` handles opened without an `objectStore` backend (`objectStore = None`), manual `SET LOCAL ROLE brainfs_admin` maintenance queries, and tenant-only login roles without `brainfs_admin`. Out: normal tenant reads and writes (R2), and raw tenant-table policy checks (R1).

```gherkin
@AC8 @integration @sdk
Scenario Outline: Deleting and garbage-collecting a shared digest in one workspace preserves live blobs in another workspace
  Given "kernos" and "rival" both commit "/doc.bin" with identical <tier> content (digest S)
  And "kernos" commits "/orphan.bin" with fresh unique <tier> content (digest U) and immediately deletes both "/doc.bin" and "/orphan.bin" without waiting 15 minutes
  When "kernos" runs `gcBlobs(0)` over <connection> after <object_store_behavior>
  Then <expected_outcome>
  And "rival" reads "/doc.bin" over <connection> and gets the exact original bytes

  Examples:
    | connection  | tier                     | object_store_behavior                        | expected_outcome                                                                                     |
    | databaseUrl | inline (`<= 256 KiB`)    | normal object store                          | `deletedBlobs` contains U immediately, excludes S, and `fs_blobs` keeps S with `ref_count >= 1`      |
    | databaseUrl | object (`> 256 KiB`)     | normal object store                          | `deletedBlobs` contains U immediately, excludes S, and `objectStore` keeps S's key and deletes U's   |
    | dbAdapter   | inline (`<= 256 KiB`)    | normal object store                          | `deletedBlobs` contains U immediately, excludes S, and `fs_blobs` keeps S with `ref_count >= 1`      |
    | dbAdapter   | object (`> 256 KiB`)     | normal object store                          | `deletedBlobs` contains U immediately, excludes S, and `objectStore` keeps S's key and deletes U's   |
    | databaseUrl | object (`> 256 KiB`)     | `objectStore.delete` throws once on U's key  | first `gcBlobs(0)` fails and clears `gc_locked_until` on U; retry deletes U while S stays untouched |
    | databaseUrl | object (`> 256 KiB`)     | handle reopened with `objectStore` omitted   | `gcBlobs(0)` skips U and retains U's unlocked `fs_blobs` row (`storage_key` intact); later `gcBlobs(0)` with `objectStore` deletes U |

@AC9 @integration @sdk
Scenario Outline: Only a login role granted brainfs_admin can assume the bypass role or run gcBlobs
  Given "kernos" and "rival" each hold 1 file and 1 unreferenced expired blob
  When a connection authenticated as <login_role> performs <action>
  Then <outcome>

  Examples:
    | login_role                                                       | action                                                               | outcome                                                                                  |
    | migration/admin role (granted `brainfs_admin` `NOINHERIT`)       | `SET LOCAL ROLE brainfs_admin; SELECT count(*) FROM fs_files;`       | returns the combined count across "kernos" and "rival", and resets to 0 rows post-commit |
    | dedicated GC role (granted `brainfs_app` and `brainfs_admin`)    | `BrainFs.gcBlobs()`                                                  | succeeds, deletes unreferenced blobs, and leaves `current_user` restored on exit         |
    | tenant-only role (granted `brainfs_app`, not `brainfs_admin`)    | normal `BrainFs` write, read, and search on "kernos"                 | succeeds and sees only "kernos"                                                          |
    | tenant-only role (granted `brainfs_app`, not `brainfs_admin`)    | `SET LOCAL ROLE brainfs_admin`                                       | rejected with SQLSTATE `42501`                                                           |
    | tenant-only role (granted `brainfs_app`, not `brainfs_admin`)    | `BrainFs.gcBlobs()`                                                  | rejected with storage permission error naming `brainfs_admin`                            |
```

## Always

#### R5 Pass pnpm verify and preserve wire budgets, index plans, and BFS-7 benchmark latency

With RLS active, the full `pnpm verify` check run must pass, `PostgresStore` must keep single-round-trip wire budgets (`<= 2` SQL round trips for 100-file `readFiles` and `<= 3` SQL round trips for 100-file `writeFiles` + `commit`), and Postgres must keep indexed access plans (`fs_files_pkey` or `idx_fs_files_ws_path_pattern`, `idx_fs_chunks_ws_tsv`, and `idx_fs_chunks_embedding_hnsw`).
In `scripts/bench-postgres.mjs`, both per-round aggregation (`aggregateRuns`) and `--assert-max-regression-pct <pct>` must key every sample by workload ID (`W1` through `W9` in default mode; `S1`, `S2`, and `S3` in `--search-bench` mode), reject missing, unknown, or duplicate workload IDs in any individual round or aggregated summary, require finite positive numbers (`> 0`) for every baseline and candidate `p50Ms` / `p95Ms` sample and a finite non-negative threshold (`>= 0`), verify `W1` through `W9` each regress at most `5%` against `origin/dev` in default mode, and in `--search-bench` mode verify `S1`, `S2`, and `S3` each regress at most `10%` against `origin/dev` while `S2` and `S3` also stay `<= 250 ms`.

**Scope:** `pnpm verify`, SQL wire round-trip caps (`readFiles` 100 paths, `writeFiles` + `commit` 100 files), `EXPLAIN` index usage across point lookup, prefix listing, full-text GIN search, unscoped HNSW vector search, and scoped exact vector search, plus ID-keyed per-round aggregation (`aggregateRuns`) and `evaluateRegressionGate` over `W1`..`W9` (default mode, `<= 5%`) and `S1`..`S3` (`--search-bench` mode, `<= 10%` on each of `S1`, `S2`, `S3` plus `<= 250 ms` absolute ceiling on `S2` and `S3`), covering missing/extra/duplicate IDs, per-round reordering, zero/negative/NaN/infinite metrics, and invalid thresholds. Out: functional tenant isolation of each RPC (R2).

```gherkin
@AC10 @integration
Scenario: Batch reads and writes keep their single-round-trip wire budgets with RLS active
  Given a workspace holding 6,000 seeded files accessed through the Postgres TCP wire counter proxy
  And prepared statements are warmed on the connection
  When the handle runs `readFiles` on 100 paths and commits a 100-file `writeFiles` turn
  Then `readFiles` completes in at most 2 SQL wire round trips
  And `writeFiles` plus `commit` completes in at most 3 SQL wire round trips

@AC11 @integration
Scenario: Tenant queries and search RPCs keep indexed plans without sequential scans
  Given a workspace holding 5,000 files and 5,000 indexed chunks (with `tsv` and `embedding`) and analyzed statistics
  When `EXPLAIN (FORMAT TEXT)` runs for point file lookup, prefix listing, full-text search, unscoped vector search, and scoped vector search
  Then point file lookup and prefix listing use `fs_files_pkey` or `idx_fs_files_ws_path_pattern` with no `Seq Scan on fs_files`
  And full-text search uses `idx_fs_chunks_ws_tsv`
  And unscoped vector search uses `idx_fs_chunks_embedding_hnsw` while scoped vector search computes exact distances without `idx_fs_chunks_embedding_hnsw`

@AC13 @unit
Scenario Outline: Benchmark aggregation and regression gate validate workload IDs, per-round ordering, baselines, and thresholds
  Given benchmark rounds and regression gate inputs with <case_input>
  When `aggregateRuns` and `evaluateRegressionGate` run
  Then the gate result is <verdict>

  Examples:
    | case_input                                                                                 | verdict                                                 |
    | core mode `W1`..`W9` with max delta `+4.9%` (`maxRegressionPct = 5`)                       | pass                                                    |
    | core mode `W3` at `+5.1%` while `W1`..`W2` and `W4`..`W9` are `0.0%` (`maxRegressionPct = 5`) | fail naming `W3` (`+5.1% > +5.0%`)                   |
    | round 2 results reordered (`W9`..`W1`) in `aggregateRuns` with true per-ID max delta `+2.0%` | pass and aggregate each `W1`..`W9` by ID, never index |
    | search mode `S1`, `S2`, `S3` with deltas `<= +10%` and `S2`, `S3` medians `<= 250 ms`      | pass                                                    |
    | search mode `S2` at `+11.2%` (`180 ms` vs `161.8 ms`) or `S3` at `260 ms`                  | fail naming `S2` regression or `S3` `> 250 ms` ceiling  |
    | `W6` missing or duplicate `W4` in any baseline or candidate round                          | fail naming missing `W6` or duplicate `W4`              |
    | baseline or candidate `p50Ms` / `p95Ms` equal to `0`, `-1`, `NaN`, or `Infinity`           | fail naming invalid metric sample                       |
    | `maxRegressionPct` equal to `NaN` or `-1`                                                  | fail naming invalid threshold                           |
```

## Docs and changelog

**Changelog** (improvement): **Database-enforced workspace isolation in Postgres.** `BrainFs.open({ migrate: true })` and `brainfs migrate` (Postgres 16+) now lock every workspace table to the active `workspaceId` inside each database transaction, so a custom query that leaves out a workspace filter returns zero rows instead of another tenant's files. Transaction-mode poolers (PgBouncer, Supavisor, Neon) reset the workspace setting automatically after each query, background `gcBlobs` jobs use `brainfs_admin`, and deployments that connect with a separate non-migration database login grant `GRANT brainfs_app TO <app_user> WITH INHERIT FALSE, SET TRUE;`.

**Docs:**

- `README.md`: update the "Multi-tenant isolation" row in the architecture comparison table to name Postgres row-level security (`brainfs_workspace_isolation` + `brainfs_app` / `brainfs_admin`) alongside `workspace_id` predicates, advisory locks, and HMAC tokens.
- `docs/architecture.md`: add "### Database-level tenant isolation and roles" under "## Postgres schema and atomic turn commit" (documenting the 8 K1 tables, global `fs_blobs` with direct tenant DML revoked, `app.workspace_id`, `brainfs_app` vs `brainfs_admin`, superuser raw-SQL behavior, cross-workspace `ref_count` reconciliation, and transaction-mode pooler safety), and remove stale `fs_file_history` / `file_lineage_id` wording in the existing schema overview.
- `docs/sdk.md`: add "### Postgres row-level security and connection poolers" under "## Opening a workspace" covering separate runtime vs migration logins (`GRANT brainfs_app TO <app_user> WITH INHERIT FALSE, SET TRUE`), dedicated GC worker logins (`brainfs_admin`), and the pooler rule (`SET LOCAL` only, never session-level `SET app.workspace_id`).
- `docs/cli.md`: update `brainfs migrate [--with-search]` to note Postgres 16+ role/policy setup and show `BEGIN; SET LOCAL ROLE brainfs_admin; ... COMMIT;` for administrative SQL inspection.

## Constraints

- **K1 Tenant tables (8):** `fs_workspaces`, `fs_workspace_blobs`, `fs_files`, `fs_commits`, `fs_commit_changes`, `fs_path_claims`, `fs_gateway_sessions`, and `fs_chunks` (when search migrations are applied). Source: `BFS-9` and `migrations/20261206060000_brainfs_core.sql`, `migrations/20261206060001_brainfs_search.sql`.
- **K2 Postgres floor and database roles (2):** Postgres 16+ (`server_version_num >= 160000`, required for `GRANT <role> TO <member> WITH INHERIT FALSE, SET TRUE`). `brainfs_app` (`NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`) is the active tenant role for every store RPC; `brainfs_admin` (`NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE`, plus `BYPASSRLS` when migrated by a superuser) owns the 8 K1 tables and `fs_blobs`, and no `LOGIN` role may hold `inherit_option = true` on `brainfs_admin`. Source: `BFS-9` item 5 and PostgreSQL 16/17 role-grant semantics.
- **K3 Benchmark and wire ceiling:** `<= 5%` median latency regression across `W1` through `W9` (`<= 10%` on 20,000-chunk `--search-bench`) in `scripts/bench-postgres.mjs` alternating A/B runs against `origin/dev`, `<= 2` SQL wire round trips for 100-file `readFiles`, and `<= 3` SQL wire round trips for 100-file `writeFiles` + `commit`. Source: `BFS-9`, `.braingrid/plans/BFS-8.md`, and `tests/integration/perf-and-battle.test.ts`.
- **K4 Tenant store methods (32):** `ensure_workspace`, `get_workspace`, `stage_blob`, `stage_blobs_batch`, `inspect_blob`, `read_blob_with_size`, `read_blob_authorized`, `list_paths_for_blob`, `read_gateway_blob`, `get_file`, `read_file_fast`, `get_file_hashes_batch`, `get_files_batch`, `read_files_batch`, `list_files`, `list_dir_entries`, `stat_path_or_dir`, `max_checkpoint_seq`, `commit_turn`, `stage_and_commit_turn`, `acquire_claims`, `release_claim`, `list_active_claims`, `list_commits`, `file_history`, `commit_changes`, `commits_since`, `upsert_gateway_session`, `get_gateway_session`, `revoke_gateway_session`, `index_file_chunks`, and `search_hybrid` (all 34 `BrainFsStore` methods minus `migrate` and `gc_blobs`). Source: `crates/brainfs-core/src/store.rs`.

## Assumptions

- `current_setting('app.workspace_id', true)` is `STABLE` (`provolatile = 's'`) and `set_config(..., true)` is `VOLATILE` (`provolatile = 'v'`). Calling both in one SQL `PlannedStmt` (`CTE` or `LATERAL`) allows the planner to evaluate `current_setting` before `set_config`; calling `PERFORM set_config(...)` inside a PL/pgSQL RPC executes strictly before SPI plans or runs the inner query. Checked: verified with `EXPLAIN (ANALYZE)` on `pgvector/pgvector:pg17`.
- After `SET LOCAL app.workspace_id = 'kernos'; COMMIT;`, Postgres resets `current_setting('app.workspace_id', true)` to `''` rather than `NULL`; `NULLIF(current_setting('app.workspace_id', true), '')` normalizes both `NULL` and `''` to `NULL`. Checked: verified on `pgvector/pgvector:pg17`.
- In Postgres 16+, `GRANT brainfs_admin TO <migrator> WITH INHERIT FALSE, SET TRUE` prevents `<migrator>` from inheriting table-owner RLS bypass while allowing `PERFORM set_config('role', 'brainfs_admin', true)` during migrations and `gcBlobs`. Function-header `SET role = 'brainfs_admin'` checks the function owner rather than the caller and would let unprivileged callers escalate, whereas `SECURITY INVOKER` + `pg_has_role(current_user, 'brainfs_admin', 'SET')` + `set_config('role', ...)` enforces caller privilege and restores the caller's prior role before exit. Checked: verified empirically on `pgvector/pgvector:pg17`.
- PostgreSQL's full-text `@@` (`ts_match_vq`) operator is not `LEAKPROOF`, so running full-text search on `fs_chunks` as non-owner `brainfs_app` prevents `Bitmap Index Scan` on `idx_fs_chunks_ws_tsv`; executing `app_search_*` as `SECURITY DEFINER` owned by `brainfs_admin` (`SET search_path = pg_catalog, pg_temp`, `%I`-qualified, explicit `p_workspace_id` validation and `WHERE c.workspace_id = p_workspace_id AND f.workspace_id = p_workspace_id`) preserves `idx_fs_chunks_ws_tsv` while raw SQL against `fs_chunks` stays gated by RLS. Checked: verified with `EXPLAIN` on `pgvector/pgvector:pg17`.
- `BrainFsDbAdapter.query(sql, params)` in `packages/brainfs/src/index.ts` unwraps `{ __brainfsB64 }` only on top-level array parameters and expects JSON-serializable row values (`encode(bytes, 'base64')` text for returned byte slices, JSON/text arrays for batch inputs). Checked: `packages/brainfs/src/index.ts` and `packages/brainfs/src/lib.rs`.

## Decisions

- **D14** (made): Spec approved as `af6a62517ade`, prototype attachment `1da0a288-8f18-400c-99f5-8187f73e6c9c`. Decided: the user (`"/kit-materialize"`).

## Technical design

### Approach

Enforce database-level workspace isolation through `migrations/20261207145518_workspace_rls.sql` and complete RPC coverage across all 34 `BrainFsStore` methods:

1. **Roles, ownership, ledger, composite FKs, and migration lifecycle (`app_ensure_brainfs_rls(p_caller_role text DEFAULT current_user)`):**
   - Check `current_setting('server_version_num')::int >= 160000` (K2). Capture `v_prev_role := current_user`. If `brainfs_admin` or `brainfs_app` is missing in `pg_roles`, require `rolsuper OR rolcreaterole` (raising actionable 4-line DBA bootstrap SQL on failure, AC4.5), create both as `NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`, and `IF rolsuper` run `ALTER ROLE brainfs_admin BYPASSRLS`. Ensure `p_caller_role` holds `WITH INHERIT FALSE, SET TRUE` membership in both `brainfs_admin` and `brainfs_app` (`pg_has_role(..., 'SET')`), and verify zero `LOGIN` roles hold `inherit_option = true` on `brainfs_admin`.
   - **While `current_user` is still the active migration/table owner (before `SET LOCAL ROLE brainfs_admin`)**: grant `USAGE, CREATE ON SCHEMA current_schema() TO brainfs_admin` and `USAGE ON SCHEMA current_schema() TO brainfs_app` (raising `42501` naming `GRANT USAGE, CREATE ON SCHEMA ... TO brainfs_admin` if `brainfs_admin` still lacks `CREATE`), drop the dead 8-arg `app_commit_fs_turn` overload, and transfer ownership of `fs_schema_migrations`, `fs_blobs`, every present K1 table (`fs_chunks` guarded by `to_regclass`), and existing BrainFS `app_*` functions whose owner is not yet `brainfs_admin` to `brainfs_admin` (`P2`, `P14`).
   - **Switch `SET LOCAL ROLE brainfs_admin`** (restoring `v_prev_role` before returning): add `UNIQUE (workspace_id, commit_id)` on `fs_commits` (`IF NOT EXISTS`) and upgrade both `fs_files_commit_id_fkey` and `fs_commit_changes_commit_id_fkey` to `FOREIGN KEY (workspace_id, commit_id) REFERENCES fs_commits(workspace_id, commit_id)` (`ON DELETE CASCADE` on `fs_commit_changes`, `P4`). On `fs_schema_migrations`, `REVOKE ALL FROM PUBLIC` and grant `SELECT, INSERT` to `p_caller_role` (`P14`). On `fs_commits_commit_id_seq`, `REVOKE ALL FROM PUBLIC` and grant `USAGE, SELECT` to `brainfs_app` and `p_caller_role`. On each present K1 table, `ENABLE ROW LEVEL SECURITY`, apply `FORCE ROW LEVEL SECURITY` iff `brainfs_admin` has `rolbypassrls` (else `NO FORCE`), recreate policy `brainfs_workspace_isolation` (`USING` and `WITH CHECK` `workspace_id = NULLIF(current_setting('app.workspace_id', true), '')`), `REVOKE ALL FROM PUBLIC`, and grant `SELECT, INSERT, UPDATE, DELETE` to `brainfs_app` and `p_caller_role` (`P15`). On `fs_blobs`, `DISABLE ROW LEVEL SECURITY`, `REVOKE ALL FROM PUBLIC`, and dynamically iterate `aclexplode(c.relacl)` on `fs_blobs` to `REVOKE ALL ON TABLE fs_blobs FROM %I` for every grantee role `<> 'brainfs_admin'` (`P20`).
   - Both `PostgresStore::migrate` and `JsDbAdapterStore::migrate` acquire `pg_advisory_xact_lock(hashtextextended('brainfs_schema_migrate', 0))`, capture `v_caller := current_user`, run `CREATE EXTENSION IF NOT EXISTS vector` as `v_caller` when `with_search` is true and `vector` is not yet installed, and switch `SET LOCAL ROLE brainfs_admin` at the start of `migrate()` iff `fs_schema_migrations` already exists in `current_schema()` and is owned by `brainfs_admin` (`P2`, `P14`). Whenever `20261206060001_brainfs_search` applies after `20261207145518_workspace_rls`, `migrate()` calls `SELECT app_ensure_brainfs_rls(v_caller)` in the same transaction (`JsDbAdapterStore::migrate` runs in one single-connection multi-statement block, `P3`, `P15`).

2. **Two-layer RPC boundary (`SECURITY INVOKER` `app_*` wrappers -> `_brainfs_definer_*` helpers) across all 32 tenant methods (`R2`, `K4`, `P16`, `B4`):**
   - Public entry-point layer (`app_*`, all `SECURITY INVOKER`, `GRANT EXECUTE TO PUBLIC`): every one of the 32 K4 store methods calls a `SECURITY INVOKER` `app_*` wrapper (`P16`). Each wrapper saves caller `v_prev_role` and `v_prev_ws`, calls `app_enter_workspace(p_workspace_id)` (which checks `p_workspace_id` non-blank `22023`, checks `pg_has_role(current_user, 'brainfs_app', 'SET')` `42501`, and runs `SET LOCAL ROLE brainfs_app` + `set_config('app.workspace_id', p_workspace_id, true)` in invoker context where `SET ROLE` is permitted), executes tenant SQL and/or calls private `_brainfs_definer_*` helpers now that `current_user = 'brainfs_app'`, and restores `v_prev_role` and `v_prev_ws` before exit.
   - Private definer layer (`_brainfs_definer_*`, `SECURITY DEFINER` owned by `brainfs_admin`, `SET search_path = pg_catalog, pg_temp`, `%I`-qualified, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO brainfs_app, brainfs_admin`): never called directly by store clients and never run `SET ROLE`; each verifies `pg_catalog.current_setting('app.workspace_id', true) = p_workspace_id` (`42501` on mismatch).
   - Map all 32 K4 methods to `SECURITY INVOKER` `app_*` wrappers (with `bytea` returned raw for `PostgresStore` and `encode(..., 'base64')` / `jsonb` for `JsDbAdapterStore`):
     - Workspace (2): `ensure_workspace` -> `app_ensure_workspace`, `get_workspace` -> `app_get_workspace`.
     - Staging & blob reads (7, wrapping `_brainfs_definer_upsert_inline_blobs`, `_brainfs_definer_prep_object_blob`, `_brainfs_definer_rotate_gc_locked_blob`, `_brainfs_definer_inspect_blob`, `_brainfs_definer_read_blob_slice`): `stage_blob` -> `app_stage_inline_blob` / `app_stage_object_blob_prep` + `app_rotate_gc_locked_blob` + `app_authorize_workspace_blob`; `stage_blobs_batch` -> `app_stage_inline_blobs_batch`; `inspect_blob` -> `app_inspect_blob`; `read_blob_with_size` & `read_blob_authorized` -> `app_read_blob_slice`; `list_paths_for_blob` -> `app_list_paths_for_blob`; `read_gateway_blob` -> `app_read_gateway_blob_slice`.
     - Files & directories (8, with `app_read_files_batch` wrapping `_brainfs_definer_read_files_blobs` for matched `fs_files` rows): `get_file` & `get_files_batch` -> `app_get_files_batch`; `read_file_fast` & `read_files_batch` -> `app_read_files_batch`; `get_file_hashes_batch` -> `app_get_file_hashes_batch`; `list_files` -> `app_list_files`; `list_dir_entries` -> `app_list_dir_entries`; `stat_path_or_dir` -> `app_stat_path_or_dir`.
     - Turns & claims (6, wrapping `_brainfs_definer_lock_authorized_blobs` for `app_commit_fs_turn_impl`'s pre-commit `fs_blobs` `FOR NO KEY UPDATE` lock + workspace authorization read (`P19`), `_brainfs_definer_recompute_blob_ref_counts`, and `_brainfs_definer_upsert_inline_blobs`): `max_checkpoint_seq` -> `app_max_checkpoint_seq`; `commit_turn` -> `app_commit_fs_turn`; `stage_and_commit_turn` -> `app_stage_and_commit_fs_turn` (+ `app_stage_and_commit_fs_turn_b64`); `acquire_claims` -> `app_acquire_fs_claims`; `release_claim` -> `app_release_claim`; `list_active_claims` -> `app_list_active_claims`.
     - History & gateway sessions (7): `list_commits` -> `app_list_commits`; `file_history` -> `app_file_history_page`; `commit_changes` -> `app_commit_changes`; `commits_since` -> `app_commits_since`; `upsert_gateway_session` -> `app_upsert_gateway_session`; `get_gateway_session` -> `app_get_gateway_session`; `revoke_gateway_session` -> `app_revoke_gateway_session`.
     - Search (2, created when `fs_chunks` exists): `index_file_chunks` -> `app_index_file_chunks`; `search_hybrid` -> `SECURITY INVOKER` `app_search_fts`, `app_search_vec`, `app_search_hybrid` wrapping `_brainfs_definer_search_fts`, `_brainfs_definer_search_vec`, `_brainfs_definer_search_hybrid` (preserving `idx_fs_chunks_ws_tsv` for non-leakproof `@@` and `idx_fs_chunks_embedding_hnsw`).

3. **Global blob reference counting and explicit GC bypass (`R4`, `P18`, `B5`):**
   - `_brainfs_definer_recompute_blob_ref_counts(p_touched_shas text[], p_clear_pending_shas text[] DEFAULT NULL) RETURNS void` (`SECURITY DEFINER`, owned by `brainfs_admin`, `SET search_path = pg_catalog, pg_temp`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO brainfs_app, brainfs_admin`) locks `fs_blobs` in sorted `sha256` order, recomputes global `ref_count` across all workspaces' `fs_files` and `fs_commit_changes`, clears `pending_until` for digests in `p_clear_pending_shas` (`P8`), and returns `void`.
   - `gc_blobs` uses 3 `SECURITY INVOKER` RPCs (`app_gc_prune_and_collect`, `app_gc_claim_blob(p_sha256, p_allow_external)`, `app_gc_finish_blob`) that check `pg_has_role(current_user, 'brainfs_admin', 'SET')` (`42501` if absent), save caller `role`/`app.workspace_id`, prune workspace history/staging as `brainfs_app`, switch locally to `brainfs_admin` for global candidate discovery/claim/delete, skip object-tier candidates (`storage_key IS NOT NULL`) while retaining their `fs_blobs` rows unlocked whenever `p_allow_external = false` (`object_store.is_none()`, `P18`), and restore caller `role`/`app.workspace_id` on exit while keeping external `object_store.delete` outside open SQL transactions.

- Planner's call: revoke direct `SELECT, INSERT, UPDATE, DELETE` on `fs_blobs` from `brainfs_app`, wrap every `_brainfs_definer_*` blob/search helper in a `SECURITY INVOKER` `app_*` entry point, and treat staging RPCs as internal store write plumbing outside the caller read API (`B3`, `B4`).
- Planner's call: when `gcBlobs` runs on a handle without an `objectStore` backend (`object_store = None`), skip zero-ref object-tier candidates (`storage_key IS NOT NULL`) and retain their `fs_blobs` records unlocked so inline blobs are still collected without orphaning external objects (`B5`).
- Planner's call: require Postgres 16+ (`server_version_num >= 160000`) so `GRANT brainfs_admin TO <migrator> WITH INHERIT FALSE, SET TRUE` prevents table-owner RLS inheritance on managed non-superuser Postgres.
- Planner's call: overwrite `role` and `app.workspace_id` on entry and restore caller values on exit in every RPC, while documenting that raw SQL callers on shared pools must use `SET LOCAL` rather than session-level `SET` (`B2`).
- Planner's call: in `--search-bench` mode (`S1`, `S2`, `S3`), enforce both `<= 10%` median regression against baseline on each of `S1`, `S2`, and `S3` and the existing `<= 250 ms` absolute ceiling on `S2` and `S3` (`B6`).

### Data and state

Adds `migrations/20261207145518_workspace_rls.sql`, transfers `fs_schema_migrations`, `fs_blobs`, and the 8 K1 tables to `brainfs_admin`, adds `UNIQUE (workspace_id, commit_id)` on `fs_commits`, upgrades `fs_files_commit_id_fkey` and `fs_commit_changes_commit_id_fkey` to `(workspace_id, commit_id) REFERENCES fs_commits(workspace_id, commit_id)` (`ON DELETE CASCADE` on `fs_commit_changes`), and drops the unused 8-arg `app_commit_fs_turn` overload. Existing rows stay intact in place.

```mermaid
sequenceDiagram
    participant Caller as PostgresStore / JsDbAdapterStore
    participant RPC as app_* PL/pgSQL RPC
    participant PG as Postgres RLS (8 K1 tables)
    participant Blobs as fs_blobs (brainfs_admin definer)

    Caller->>RPC: 1 wire RTT: SELECT * FROM app_read_files_batch(ws, paths)
    RPC->>PG: save caller role/ws -> role='brainfs_app', app.workspace_id=ws
    RPC->>PG: SELECT fs_files (WHERE workspace_id = ws + RLS policy)
    RPC->>Blobs: read inline bytes only for matched fs_files digests
    RPC-->>Caller: rows + restore caller role/ws

    Note over Caller,Blobs: Garbage collection (gcBlobs)
    Caller->>RPC: app_gc_prune_and_collect(ws, retain)
    RPC->>PG: verify pg_has_role(current_user,'brainfs_admin','SET')
    RPC->>PG: role='brainfs_app', app.workspace_id=ws -> prune ws history & staging
    RPC->>Blobs: role='brainfs_admin' -> global ref_count check, return zero-ref shas
    Caller->>RPC: app_gc_claim_blob(sha) -> external objectStore.delete -> app_gc_finish_blob(sha)
```

### Contracts

No TypeScript (`packages/brainfs/src/index.ts`), Rust (`BrainFsHandle`, `BrainFsStore`), HTTP Mount Gateway, or CLI flag signatures change. SQL contracts in `migrations/20261207145518_workspace_rls.sql`:

```sql
CREATE POLICY brainfs_workspace_isolation ON <table>
  FOR ALL
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), ''))
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), ''));

SELECT app_enter_workspace($1); -- sets local role = 'brainfs_app' and local app.workspace_id = $1
```

### Service boundaries

All 32 tenant methods in `PostgresStore` and `JsDbAdapterStore` execute exclusively through `SECURITY INVOKER` `app_*` entry-point RPCs (`AC5.2` and `AC5.3` prove this at runtime using a `NOINHERIT` login with zero direct table or `_brainfs_definer_*` grants). Every `_brainfs_definer_*` helper uses `SECURITY DEFINER`, `SET search_path = pg_catalog, pg_temp`, `%I`-qualified identifiers, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO brainfs_app, brainfs_admin`, and never executes `SET ROLE`.

### Replace or coexist

Replaces raw inline `fs_*` client SQL in `PostgresStore` and `JsDbAdapterStore`, drops the legacy 8-arg `app_commit_fs_turn` overload, and updates `BFS-8` `AC8` in `tests/integration/vfs-and-gateway.test.ts` to capture live nested search plans via `auto_explain` (when superuser/available) and `EXPLAIN` on the live `app_search_*` query body.

### UI library

no UI surface.

### Events

none.

### Proof needs

No external cloud write or third-party credential. Integration scenarios run against local Postgres 17 + `pgvector` (`TEST_DATABASE_URL` or ephemeral Docker `pgvector/pgvector:pg17`, with `AC4.4` and `AC4.5` spinning up an isolated ephemeral container when cluster roles already exist). Speed and wire proof:
1. `node scripts/bench-postgres.mjs --ab-baseline-root <clean-origin-dev-worktree> --repo-root <this-worktree> --ab-rounds 3 --tree-files 5000 --assert-max-regression-pct 5`
2. `node scripts/bench-postgres.mjs --ab-baseline-root <clean-origin-dev-worktree> --repo-root <this-worktree> --search-bench --search-chunks 20000 --search-runs 5 --assert-max-regression-pct 10`
Open sibling PRs (`#3: BFS-14`, `#4: BFS-17`, `#5: BFS-15`) are not dependencies; whichever of `#5: BFS-15` (`fs_blob_pins`) or `BFS-9` merges second adds `fs_blob_pins` to `app_ensure_brainfs_rls()` and `_brainfs_definer_recompute_blob_ref_counts` on rebase.

### Rollout

none. Open-source library and CLI package; existing multi-role Postgres deployments grant `GRANT brainfs_app TO <app_user> WITH INHERIT FALSE, SET TRUE;` when running `migrate` from a separate migration role (documented in `docs/sdk.md` and `docs/changelog.md`).

### Files

modify:

- `crates/brainfs-core/src/store.rs`: register `20261207145518_workspace_rls.sql`, switch to `brainfs_admin` in `migrate()` when present, re-run `app_ensure_brainfs_rls()` when `with_search` applies after RLS, and route all 32 tenant methods plus `gc_blobs` through `app_*` RPCs.
- `packages/brainfs/src/lib.rs`: make `JsDbAdapterStore::migrate` atomic with `pg_advisory_xact_lock`, `brainfs_admin` switch, and `fs_schema_migrations`, and route all 32 tenant methods plus `gc_blobs` through `app_*` RPCs.
- `tests/integration/vfs-and-gateway.test.ts`: update `BFS-8` `AC8` search plan inspection for `app_search_*` RPCs.
- `scripts/bench-postgres.mjs`: add `evaluateRegressionGate` and `--assert-max-regression-pct <pct>` matched by workload ID across `W1`..`W9` and `--search-bench`.
- `README.md`: update the architecture comparison table's Multi-tenant isolation row.
- `docs/architecture.md`: document RLS policies, `brainfs_app` / `brainfs_admin`, `fs_blobs` definer boundary, and remove stale `fs_file_history` / `file_lineage_id` references.
- `docs/sdk.md`: document separate migration vs runtime login grants (`brainfs_app`, `brainfs_admin`) and transaction-mode pooler contract.
- `docs/cli.md`: document Postgres 16+ role/policy setup in `brainfs migrate` and `SET LOCAL ROLE brainfs_admin` inspection.
- `docs/changelog.md`: add the `Unreleased` `### Improvement` changelog entry.

create:

- `migrations/20261207145518_workspace_rls.sql`: roles, composite `(workspace_id, commit_id)` FKs, `app_ensure_brainfs_rls()`, `brainfs_workspace_isolation` policies, `app_enter_workspace`, `_brainfs_definer_*` helpers, all 32 tenant `app_*` wrapper RPCs, and `app_gc_*` RPCs.
- `tests/integration/postgres-rls.test.ts`: scenarios `AC1` through `AC12`.
- `tests/unit/bench-regression-gate.test.ts`: scenario `AC13` (`evaluateRegressionGate` unit tests).

## Record

- Agent: Grok Build. Session ID: 1337cb52-cd27-4736-9201-83506823e24e.
- Baseline: origin/dev @ c581308907ae17ce86903bb388d3a855ccf4ee73 fetched 2026-12-07T22:55Z.
- Proof: a test proves a scenario by its name (`BFS-9 AC1: ...`), and an example of an outline by its number (`AC1.1`).
- Plan review: P1 → R1 · P2 → R1 · P3 → AC4 · P4 → R1 · P5 → R2 · P6 → R2 · P7 → R3 · P8 → R4 · P9 → AC13 · P10 → R5 · P11 → R1 · P12 → R5 · P13 → AC7 · P14 → R1 · P15 → AC4 · P16 → R2 · P17 → AC5 · P18 → R4 · P19 → R3 · P20 → AC7 · P21 → R5 · P22 → AC13 · B1 → R1 · B2 → Planner's call · B3 → R3 · B4 → Planner's call · B5 → Planner's call · B6 → Planner's call
- Adversarial review (Opus 5.5, fresh agent): `fs_blobs` direct DML leak → R3, AC7 · managed-Postgres grant/transfer order & subsequent `migrate()` owner role → Technical design step 1, AC4.1 to AC4.3 · separate runtime login without `brainfs_app` → AC4.7, Docs, Changelog · Postgres 16+ `INHERIT FALSE` floor → K2, R1 · complete 32-method `BrainFsStore` RPC table + drop legacy 8-arg `app_commit_fs_turn` → K4, R2, AC5 · non-leakproof `@@` GIN index loss → Technical design step 2 (`app_search_*`), AC11 · point lookup index name → AC11 · caller role/workspace restoration mid-transaction → R2, AC5.3, AC6 · `dbAdapter` base64/JSON contracts → Assumptions, Technical design step 2 · isolated container for `NOCREATEROLE` rows → AC4.4, AC4.5 · composite `(workspace_id, commit_id)` FK → R1, AC3.8 · `REVOKE EXECUTE FROM PUBLIC` on `SECURITY DEFINER` → Service boundaries · stale `docs/architecture.md` `fs_file_history` → Docs. Verdict: fixed in full.
- Inputs checked: raw `SELECT *` on all 8 tables with `app.workspace_id` set (AC1.1 to AC1.8) · `app.workspace_id` unset, empty `''`, post-`COMMIT`, post-`ROLLBACK`, and unused workspace id (AC2.1 to AC2.5) · uncontextualized, cross-workspace, empty `''`, new-workspace `INSERT`, `UPDATE`, `DELETE`, and cross-workspace `commit_id` FK (AC3.1 to AC3.8) · `NOSUPERUSER CREATEROLE` repeated/deferred search/adapter migrations, `NOCREATEROLE` with/without roles, CLI subcommands, and ungranted runtime login (AC4.1 to AC4.7) · all 32 K4 tenant methods across superuser URL, `NOSUPERUSER` tenant-only URL, explicit caller tx `dbAdapter`, and Mount Gateway (AC5.1 to AC5.3, AC12) · 84 interleaved ops, conflict rollback, caller tx pre-state, and idle `current_user`/`app.workspace_id` checks on `max = 1` pool (AC6) · `fs_blobs` dedup, unreferenced read denial, and blocked direct `SELECT`/`INSERT`/`UPDATE`/`DELETE` as `brainfs_app` (AC7.1 to AC7.5) · immediate `pending_until` clear + shared digest survival across delete + `gcBlobs(0)` and `objectStore.delete` retry (AC8.1 to AC8.5) · `brainfs_admin` vs tenant-only `brainfs_app` privileges (AC9.1 to AC9.5) · wire round-trip caps (AC10), `EXPLAIN` B-tree/GIN/HNSW plans (AC11), and `--assert-max-regression-pct` unit + 3-round A/B gates (AC13, Proof needs).
- Children: none yet. Materialize adds one `## Tree` section.
- Approval: pending.

## Tree

| Child | Title | Blocked by | Proves | Tags |
| :--- | :--- | :--- | :--- | :--- |
| BFS-29 | Queries, turns, mounts, and garbage collection stay within their workspace or admin role | none | AC1, AC2, AC3, AC4, AC5, AC6, AC7, AC8, AC9, AC10, AC11, AC12 | `[auth, db]` |
| BFS-30 | Latency checks enforce regression budgets and operators find the isolation setup documented | BFS-29 | AC13 | `[db]` |

### Coverage matrix

| Scenario | Child |
| :--- | :--- |
| AC1 | BFS-29 |
| AC2 | BFS-29 |
| AC3 | BFS-29 |
| AC4 | BFS-29 |
| AC5 | BFS-29 |
| AC6 | BFS-29 |
| AC7 | BFS-29 |
| AC8 | BFS-29 |
| AC9 | BFS-29 |
| AC10 | BFS-29 |
| AC11 | BFS-29 |
| AC12 | BFS-29 |
| AC13 | BFS-30 |

- **Surfaces:** J1 `@sdk` -> BFS-29 · J1 `@gateway` -> BFS-29 · J1 `@cli` -> BFS-29 · J2 `@sdk` -> BFS-29.
- **Docs and changelog:** `README.md`, `docs/architecture.md`, `docs/sdk.md`, `docs/cli.md`, `docs/changelog.md` -> BFS-30.
- **UI library / components:** no UI surface.
- **Events:** none.
- **Proof needs:** local Postgres 17 + `pgvector` integration checks (`NOSUPERUSER CREATEROLE`, isolated `NOCREATEROLE`, `NOINHERIT` zero-direct-grant `brainfs_app`, `brainfs_admin` GC, `max = 1` pooler, wire RTTs, `EXPLAIN` + `auto_explain`) and `#5: BFS-15` (`fs_blob_pins`) rebase contingency -> BFS-29 · 3-round alternating A/B `scripts/bench-postgres.mjs` gates (`--assert-max-regression-pct 5` on `W1`..`W9` and `--search-bench --assert-max-regression-pct 10` on `S1`..`S3`) against `origin/dev` -> BFS-30.
- **Files:** `crates/brainfs-core/src/store.rs`, `packages/brainfs/src/lib.rs`, `tests/integration/vfs-and-gateway.test.ts`, `migrations/20261207145518_workspace_rls.sql`, `tests/integration/postgres-rls.test.ts` -> BFS-29 · `scripts/bench-postgres.mjs`, `README.md`, `docs/architecture.md`, `docs/sdk.md`, `docs/cli.md`, `docs/changelog.md`, `tests/unit/bench-regression-gate.test.ts` -> BFS-30.

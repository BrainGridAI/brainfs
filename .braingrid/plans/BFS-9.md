# BFS-9: Postgres row-level security blocks a query that leaves out the workspace filter

**Type:** improvement · **Size (predicted):** large (T3: escalator: **/*.sql, **/*_rls*, **/*-rls*) · **Parent:** BFS-9

## Goal

An application developer running multi-tenant workloads on `brainfs` can opt into database-enforced tenant isolation on Postgres 16+ via `BrainFs.open({ migrate: true, withRls: true })` or `brainfs migrate --with-rls` (D15), so any non-superuser query or mutation that omits `WHERE workspace_id = ...` returns zero rows from other workspaces instead of leaking every tenant's data, while default migrations (`withRls` omitted or `false`) keep standard single-role and restricted `NOCREATEROLE` Postgres setups unchanged. Today `migrations/` defines zero row-level security policies. When row-level security is enabled, global content-addressed blob storage (`fs_blobs`) stays deduplicated across workspaces with direct tenant table privileges revoked so all blob access goes through workspace references, while garbage collection (`gcBlobs`) and database maintenance run through an explicit bypass role (`brainfs_admin`), safe on transaction-mode connection poolers, and within the K3 latency budgets of baseline on the `BFS-7` benchmark: the default budget with RLS off, and a measured RLS-on budget with RLS on (Q5).

**Fails if:**

- on an RLS-enabled database, a non-superuser query against any of the 8 workspace tables with `app.workspace_id` unset or blank returns any row, or with `app.workspace_id` set to workspace A returns or mutates any row of workspace B, or disabling RLS on one table lets BrainFS store, gateway, or CLI RPCs proceed instead of failing closed.
- on a default database (`withRls` omitted or `false`), `migrate` requires `CREATEROLE` or Postgres 16, enables RLS unexpectedly, or escalates an unprivileged login's access to `fs_blobs` through public wrapper functions.
- on an RLS-enabled database, a `brainfs_app` query can `SELECT`, `INSERT`, `UPDATE`, or `DELETE` directly on `fs_blobs`, deleting and garbage-collecting a deduplicated file in workspace A deletes a blob still referenced by workspace B, a transaction-mode pooled connection leaks `app.workspace_id` or active role state, `pnpm verify` fails, or any workload in `scripts/bench-postgres.mjs` regresses more than its budget: with RLS off 5%, or 40 us per SQL round trip when larger (D42; `W1` stays 5%), and with `--with-rls` the RLS-on budget of K3 (Q5).

**Prototype:** [Open the prototype](https://app.radial.build/p/braingrid/BFS-9/9cfc868d-b61b-403b-8f8c-12e9322cd298) · contracts only, no UI surface: no critic.

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Application Developer | `developer` (test fixture tenant `kernos`) | J1 Isolate workspace rows in Postgres · J2 Run cross-workspace garbage collection and maintenance |

Starting state of every scenario: Postgres 17 (minimum engine for `--with-rls`: Postgres 16+, K2) holds the applied `brainfs` migrations with search and RLS enabled (`withSearch: true, withRls: true`) unless the scenario states otherwise, and each scenario seeds fresh workspace ids `kernos-<uuid>` and `rival-<uuid>` (named `kernos` and `rival` below) so shared `TEST_DATABASE_URL` runs stay isolated. Raw SQL RLS scenarios (`AC1` to `AC3`) execute over a `NOSUPERUSER NOBYPASSRLS` application login role granted `SELECT, INSERT, UPDATE, DELETE` on the 8 K1 tables, `USAGE, SELECT` on `fs_commits_commit_id_seq`, and `WITH INHERIT FALSE, SET TRUE` membership in `brainfs_app`. Store scenarios also run over a superuser `databaseUrl` to prove every store RPC drops privileges to `brainfs_app` locally when RLS is enabled, and in default non-RLS mode (`AC14`) to prove opt-in parity. Cluster superusers and `BYPASSRLS` logins bypass Postgres RLS on raw SQL unless they run `SET LOCAL ROLE brainfs_app` (documented in `docs/architecture.md` and `docs/sdk.md`). An AI agent or sandbox daemon acts through a surface, never as an actor.

## Surfaces

The columns are the surfaces of the project ([surfaces.md](../surfaces.md)), all of them.

| Job | Node SDK | Mount Gateway | CLI and Mount |
|---|---|---|---|
| J1 Isolate workspace rows in Postgres | `BrainFs.open({ migrate: true, withRls?: boolean })` and every `BrainFs` / `BrainFsTurn` operation over `databaseUrl` and `dbAdapter` · AC5, AC6 | `createGatewayHandler`, `mintGatewayToken`, and `revokeGatewaySession` over `BrainFsStore` · AC12 | `brainfs migrate [--with-search] [--with-rls]` and direct `--database-url` commands over `PostgresStore` · AC4, AC14 |
| J2 Run cross-workspace garbage collection and maintenance | `BrainFs.gcBlobs()` over `databaseUrl` and `dbAdapter` · AC8, AC9 | no change | no change |

The Mount Gateway exposes no garbage collection or database admin route, and runtime handles (`BrainFs.open` without `migrate: true`, `createGatewayHandler`, `brainfs serve`, `brainfs ls/push/cat/...`) automatically follow the database's active RLS mode without needing a runtime flag. The CLI exposes `brainfs migrate [--with-search] [--with-rls]` (covered under J1) and has no `gc` subcommand; operators on RLS-enabled databases run cross-workspace SQL maintenance in `psql` with `SET LOCAL ROLE brainfs_admin` (AC9). A rule is proven one time, at the database/store boundary or on its owning surface.

## Application Developer

### J1 Isolate workspace rows in Postgres

When I store multiple customer workspaces in one Postgres database, I want to opt into Postgres-enforced `workspace_id` row-level security (`withRls: true` / `--with-rls`, D15) that resets workspace context at the end of every transaction while keeping default migrations zero-ceremony on single-role or `NOCREATEROLE` databases, so multi-tenant deployments get hard database isolation without breaking simpler setups.

**Flow:** no UI surface.

**Components:** no UI surface.

#### R1 Enforce opt-in workspace row-level security on every tenant table while preserving default mode

When `brainfs` migrations run with `withRls` omitted or `false` on a database where `20261207145519_workspace_rls` has not been applied (D15, D16), `migrate` must apply `20261207145518_workspace_rpcs` (installing the composite `(workspace_id, commit_id)` foreign keys after verifying zero orphan cross-workspace `commit_id` references, all `app_*` and `_brainfs_definer_*` functions as `SECURITY INVOKER`, and search RPCs when `fs_chunks` is present) without creating roles, transferring table ownership, revoking table grants, or enabling row-level security (`relrowsecurity = false` across all tables).
When `brainfs` migrations run with `withRls: true` or `--with-rls` on Postgres 16+ (or when `20261207145519_workspace_rls` is already recorded in `fs_schema_migrations`, making RLS monotonic once enabled, D16), Postgres must enforce row-level security with policy `brainfs_workspace_isolation` (`USING` and `WITH CHECK` comparing `workspace_id` to `NULLIF(current_setting('app.workspace_id', true), '')`) on all present tenant tables (K1), `brainfs migrate` must report both requested `withRls` and effective `rlsEnabled` in its JSON output, and any mismatch between the `20261207145519_workspace_rls` ledger entry and `relrowsecurity` on present K1 tables must make every BrainFS store, gateway, and CLI RPC (`app_enter_workspace` and `app_gc_*`) fail closed with SQLSTATE `42501`.
On an RLS-enabled database, if `app.workspace_id` is unset (`NULL`) or empty (`''`), then a non-superuser query on any tenant table must return 0 rows, `UPDATE` and `DELETE` must affect 0 rows, and `INSERT` must fail with SQLSTATE `42501`; when `app.workspace_id` is set to a non-empty workspace id `W`, a non-superuser `SELECT`, `UPDATE`, or `DELETE` on any tenant table must see and affect only rows with `workspace_id = W` (0 rows when `W` has no existing rows), and `INSERT` must succeed when `workspace_id = W` and fail with SQLSTATE `42501` for any other `workspace_id`. AC1 must fail on the baseline on every row because `SELECT * FROM <table>` returns both `kernos` and `rival` rows when RLS is absent.

**Scope:** default OFF mode (`withRls` omitted/`false`, deferred `withSearch: true` in OFF mode, `SECURITY INVOKER` non-escalation on unprivileged roles, unsupported `withRls: true` rejection on custom `BrainFsStore` implementations), in-place OFF-to-ON upgrade, monotonic `withRls: false` on already-enabled databases (including deferred `withSearch: true` after `--with-rls`), fail-closed `relrowsecurity` consistency check on store/gateway/CLI RPC entry (`app_enter_workspace` and `app_gc_*`; PostgreSQL provides no `ON SELECT` trigger for raw table queries after an administrator runs `ALTER TABLE ... DISABLE ROW LEVEL SECURITY`), CLI JSON `{ ok, withSearch, withRls, rlsEnabled }` output, all 8 tenant tables in K1 (`fs_workspaces`, `fs_workspace_blobs`, `fs_files`, `fs_commits`, `fs_commit_changes`, `fs_path_claims`, `fs_gateway_sessions`, `fs_chunks`), `fs_commits_commit_id_seq`, and `fs_schema_migrations` ownership/ledger grants across `SELECT`, `INSERT`, `UPDATE`, `DELETE`, composite `(workspace_id, commit_id)` FKs, `NOSUPERUSER CREATEROLE`, `NOCREATEROLE` with/without roles, and separate runtime logins. Out: `fs_blobs` ON-mode access rules and `relrowsecurity = false` checks (R3); explicit `brainfs_admin` bypass sessions (R4); store RPC local role/workspace scoping (R2).

```gherkin
@AC1 @integration
Scenario Outline: A raw query with app.workspace_id set reads only that workspace's rows
  Given an RLS-enabled database (`withRls: true`) where both "kernos" and "rival" hold seeded rows in <table> at matching relative paths and session ids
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
  Given an RLS-enabled database (`withRls: true`) where both "kernos" and "rival" hold seeded rows in all 8 tenant tables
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
  Given an RLS-enabled database (`withRls: true`) where both "kernos" (with commit C_k) and "rival" (with commit C_r) hold "/shared/config.json" and a workspace row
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
Scenario Outline: Opt-in RLS migrations configure roles, grants, and policies idempotently across roles and search-migration orders
  Given a clean database environment prepared under <setup>
  When the developer runs <sequence>
  Then <expected>

  Examples:
    | setup                                                                              | sequence                                                                                              | expected                                                                                                         |
    | `NOSUPERUSER CREATEROLE` migrator                                                  | `brainfs migrate --with-search --with-rls` twice                                                      | prints `"withRls":true,"rlsEnabled":true`, and all 8 K1 tables have `relrowsecurity = true` and policy `brainfs_workspace_isolation` |
    | `NOSUPERUSER CREATEROLE` migrator                                                  | `BrainFs.open({ migrate: true, withSearch: false, withRls: true })`, then `withSearch: true` (omitting `withRls`), then `withSearch: true` | 7 core tables are protected after step 1, step 2 installs search RPCs and protects `fs_chunks` with migrator raw RLS-enforced DML, and step 3 is a no-op |
    | `NOSUPERUSER CREATEROLE` migrator                                                  | `BrainFs.open({ dbAdapter, migrate: true, withSearch: true, withRls: true })` twice                   | atomic migration succeeds twice, records `fs_schema_migrations`, and enforces RLS on all 8 K1 tables             |
    | isolated container, `NOSUPERUSER NOCREATEROLE` user with DBA-bootstrapped `brainfs_*` roles (`INHERIT FALSE`) | `BrainFs.open({ migrate: true, withSearch: true, withRls: true })`             | migration succeeds without calling `CREATE ROLE` and enforces RLS on all 8 K1 tables                             |
    | isolated container, `NOSUPERUSER NOCREATEROLE` user without `brainfs_*` roles      | `BrainFs.open({ migrate: true, withSearch: true, withRls: true })`                                    | migration fails with a storage error naming `CREATE ROLE brainfs_admin` and `CREATE ROLE brainfs_app`            |
    | `NOSUPERUSER CREATEROLE` migrator with RLS-enabled seeded "kernos" and "rival" workspaces | `brainfs push`, `ls`, `cat`, `log`, `index`, `search`, and `exec` on "kernos"                  | every CLI subcommand succeeds on "kernos" and returns 0 items from "rival"                                       |
    | separate runtime login not yet granted `brainfs_app` on an RLS-enabled database    | `BrainFs.open({ databaseUrl: ungrantedUrl })`                                                         | fails with a storage error naming `GRANT brainfs_app TO <role> WITH INHERIT FALSE, SET TRUE;`                    |

@AC14 @integration @cli
Scenario Outline: Default migrations keep row-level security off while supporting in-place upgrade and fail-closed consistency
  Given a clean database environment prepared under <setup>
  When the developer runs <sequence>
  Then <expected>

  Examples:
    | setup                                                                              | sequence                                                                                              | expected                                                                                                         |
    | isolated container, `NOSUPERUSER NOCREATEROLE` user without `brainfs_*` roles      | `brainfs migrate --with-search` (omitting `--with-rls`) followed by `BrainFs` read, write, search, and `gcBlobs` | prints `"withRls":false,"rlsEnabled":false`, creates 0 `brainfs_*` roles, keeps `relrowsecurity = false` on all 8 tables, and all operations succeed |
    | default migrated DB (`withRls: false`) + unprivileged login holding only `USAGE ON SCHEMA` and zero table grants | unprivileged login calls `app_read_files_batch('kernos', ARRAY['doc.txt'])` and `app_gc_prune_and_collect('kernos', 0)` | both calls fail with SQLSTATE `42501` because OFF-mode functions are `SECURITY INVOKER` and grant zero escalated table access |
    | `NOSUPERUSER CREATEROLE` user                                                      | `BrainFs.open({ migrate: true, withSearch: false })` then `BrainFs.open({ migrate: true, withSearch: true })` (both omitting `withRls`) | deferred search installs `app_index_file_chunks` and `app_search_*` in OFF mode, `indexFile` and `search` succeed, and `relrowsecurity` stays `false` |
    | `NOSUPERUSER CREATEROLE` user with "kernos" and "rival" files, blobs, and chunks seeded under `withRls: false` | `brainfs migrate --with-rls`, then `brainfs migrate` (omitting `--with-rls`), then `BrainFs.open({ databaseUrl })` without `withRls` | first command prints `"withRls":true,"rlsEnabled":true`, second prints `"withRls":false,"rlsEnabled":true` keeping RLS active on all 8 tables, and existing data stays readable per workspace |
    | RLS-enabled DB (`withRls: true`) where an administrator runs `ALTER TABLE fs_files DISABLE ROW LEVEL SECURITY` | `BrainFs.open({ databaseUrl })` or `gcBlobs()` runs on "kernos"                                       | rejected closed with SQLSTATE `42501` naming inconsistent RLS state until `brainfs migrate --with-rls` re-enables RLS |
    | custom `BrainFsStore` implementation that overrides only `migrate(&self, with_search)` | `store.migrate_with_options(MigrateOptions { with_search: false, with_rls: true })`                   | rejected with `invalid_argument` naming `withRls` unsupported                                                    |
```

#### R2 Scope every store transaction with local workspace settings and active RLS tenant role

With RLS off (Q5), `PostgresStore` and `JsDbAdapterStore` must run every K4 tenant method as inline SQL with explicit `workspace_id` predicates, except the commit, claim acquisition, pin (not the pinned-blob read) and `gc_blobs` calls, which run their `app_*` RPCs, and the caller's `role` and `app.workspace_id` must be the same after each call as before it.
When RLS is on and `PostgresStore` or `JsDbAdapterStore` executes any of the 32 tenant methods on `BrainFsStore` (K4), it must invoke a public `SECURITY INVOKER` `app_*` entry-point RPC that calls `app_enter_workspace(p_workspace_id)` before accessing any table or calling any `_brainfs_definer_*` helper, always setting `app.workspace_id = p_workspace_id` with `is_local = true` (`SET LOCAL` semantics) and, whenever RLS is enabled on the schema, also verifying `pg_has_role(current_user, 'brainfs_app', 'SET')` (`42501` if absent) and setting `role = 'brainfs_app'` locally while restoring the caller's prior `role` and `app.workspace_id` before returning.
When an autocommit call or explicit transaction commits or rolls back on a connection that follows the pooler contract (no session-level `SET app.workspace_id` or `SET ROLE`), `current_user` must equal the connection's login role and `current_setting('app.workspace_id', true)` must be empty before the connection returns to the pool. With RLS on, if a shared `dbAdapter` connection arrives with a pre-existing session-level setting, the RPC must still overwrite `app.workspace_id` and `role` for the entire BrainFS operation and restore the caller's prior setting on exit. With RLS off, each call must leave a pre-existing session-level setting as it found it (Q5).

**Scope:** all 32 tenant methods of `BrainFsStore` in K4 (`ensure_workspace`, `get_workspace`, `stage_blob`, `stage_blobs_batch`, `inspect_blob`, `read_blob_with_size`, `read_blob_authorized`, `list_paths_for_blob`, `read_gateway_blob`, `get_file`, `read_file_fast`, `get_file_hashes_batch`, `get_files_batch`, `read_files_batch`, `list_files`, `list_dir_entries`, `stat_path_or_dir`, `max_checkpoint_seq`, `commit_turn`, `stage_and_commit_turn`, `acquire_claims`, `release_claim`, `list_active_claims`, `list_commits`, `file_history`, `commit_changes`, `commits_since`, `upsert_gateway_session`, `get_gateway_session`, `revoke_gateway_session`, `index_file_chunks`, `search_hybrid`) across `PostgresStore` (superuser URL, `NOSUPERUSER NOINHERIT` zero-direct-grant `brainfs_app` URL under RLS, and default non-RLS URL) and `JsDbAdapterStore` (under both RLS zero-direct-grant `NOINHERIT` login and default non-RLS login, including explicit caller transactions and dirty session-level pre-state), plus Mount Gateway routes and CLI direct commands. Out: `MemoryStore` (in-memory unit double, R5), `migrate` / `migrate_with_options` (R1), and `gc_blobs` (R4).

```gherkin
@AC5 @integration @sdk
Scenario Outline: All 32 tenant store methods operate cleanly on their own workspace and enter brainfs_app locally when RLS is enabled
  Given an RLS-enabled database (`withRls: true`) where "kernos" and "rival" hold inline and object-tier files, checkpoints, claims, commits, gateway sessions, and indexed search chunks at matching paths
  When the developer exercises all 32 K4 tenant store methods via <sdk_flow> bound to "kernos"
  Then every workspace stat, stage, single/batch read, list, dir listing, stat, checkpoint seq, commit, claim, history, diff, replay, session check, index, and search succeeds for "kernos" without SQLSTATE `42501` and returns 0 items from "rival"

  Examples:
    | sdk_flow                                                                                                                               |
    | SDK `BrainFs` over superuser `databaseUrl`                                                                                             |
    | SDK `BrainFs` over `NOSUPERUSER NOINHERIT` `databaseUrl` holding zero direct table grants and only `GRANT brainfs_app WITH INHERIT FALSE, SET TRUE` |
    | SDK `BrainFs` over `dbAdapter.query` on that same zero-direct-grant `NOINHERIT` login (including inside an explicit caller `BEGIN ... COMMIT`) |

@AC12 @integration @gateway
Scenario: Mount Gateway routes enforce workspace row-level security across tree, blobs, commits, events, and refresh
  Given an RLS-enabled database (`withRls: true`) where "kernos" and "rival" hold files, staged blobs, commits, and gateway sessions at matching paths
  And a minted gateway token bundle for "kernos"
  When a gateway client calls `/v1/tree`, `/v1/blobs/{sha256}`, `/v1/commits`, `/v1/events`, and `/v1/token/refresh`, and then revokes the "kernos" session
  Then every route returns or mutates only "kernos" state, `/v1/token/refresh` fails with `401` after revocation, and "rival" sessions and files remain untouched

@AC6 @integration @sdk
Scenario: Transaction-mode connection pooling never leaks workspace or role state across checkouts
  Given an RLS-enabled database (`withRls: true`) and a single `NOSUPERUSER` backend Postgres connection shared through a transaction-mode statement multiplexor (`max = 1`)
  And "kernos" holds "/secret.txt" with "kernos-only" and "rival" holds "/secret.txt" with "rival-only"
  When 32 operations on "kernos", 32 operations on "rival" (including a failing CAS conflict turn), 4 `BrainFs` reads on "kernos" preceded by a caller transaction that set `SET LOCAL app.workspace_id = 'rival'`, and 16 raw `SELECT * FROM fs_files` probes with no `app.workspace_id` run interleaved on that single backend connection
  Then every "kernos" read returns "kernos-only" and every "rival" read returns "rival-only"
  And all 16 raw `SELECT * FROM fs_files` probes return 0 rows
  And on the idle backend connection `current_user` equals the login role and `current_setting('app.workspace_id', true)` is empty
```

#### R3 Keep global content-addressed blobs isolated through tenant references

`fs_blobs` and `fs_schema_migrations` must keep `relrowsecurity = false` so identical content deduplicates across workspaces, and when RLS is enabled (`withRls: true`), `PUBLIC`, `brainfs_app`, and every non-superuser role other than `brainfs_admin` (including any pre-existing table-level grantee in `fs_blobs.relacl` or column-level grantee in `pg_attribute.attacl`) must hold zero direct table or column `SELECT`, `INSERT`, `UPDATE`, or `DELETE` privileges on `fs_blobs`.
All caller-visible blob read surfaces (SDK `readFile`, `readFiles`, `inspectBlob`; CLI `cat` and `pull` delegating to SDK `readFile` or Mount Gateway `GET /v1/blobs/{sha256}`; Mount Gateway `GET /v1/blobs/{sha256}`; and public SQL read RPCs `app_inspect_blob`, `app_read_blob_slice`, `app_read_gateway_blob_slice`, `app_read_files_batch`) must require an existing reference for the requested workspace (`app.workspace_id` on the RLS-on path) (`fs_files`, `fs_commit_changes`, or `fs_workspace_blobs` for `app_inspect_blob`; `fs_files` or `fs_commit_changes` for byte reads).
Staging and commit blob RPCs (`app_stage_inline_blob`, `app_stage_inline_blobs_batch`, `app_stage_object_blob_prep`, `app_rotate_gc_locked_blob`, `app_authorize_workspace_blob`, `_brainfs_definer_lock_authorized_blobs`) and `_brainfs_definer_*` helpers are internal store write plumbing rather than caller read APIs: when RLS is enabled, `_brainfs_definer_*` helpers are promoted to `SECURITY DEFINER` owned by `brainfs_admin` with `EXECUTE` revoked from `PUBLIC` and every non-`('brainfs_app', 'brainfs_admin')` grantee in `proacl` (`42501` on direct calls outside `brainfs_app`/`brainfs_admin` or on `app.workspace_id <> p_workspace_id`), inline staging verifies `encode(sha256(content), 'hex') = sha256` (`22023` on mismatch) and returns zero `fs_blobs` columns, `_brainfs_definer_lock_authorized_blobs` returns `byte_size` only for digests already authorized in `p_workspace_id`, and `app_stage_object_blob_prep` returns only `(target_storage_key, is_gc_locked, ws_refs)` without blob bytes, `byte_size`, or global `ref_count`.

**Scope:** `fs_blobs` and `fs_schema_migrations` (`relrowsecurity = false`, plus ON-mode revocation of all non-`brainfs_admin` table and column grants across `fs_blobs.relacl`, `pg_attribute.attacl`, and `_brainfs_definer_*` `proacl`), caller-visible blob reads across SDK (`readFile`, `readFiles`, `inspectBlob`), CLI (`cat`, `pull`), Mount Gateway (`GET /v1/blobs/{sha256}`), and public read RPCs (`app_inspect_blob`, `app_read_blob_slice`, `app_read_gateway_blob_slice`, `app_read_files_batch`), internal store staging/commit blob helpers (`app_stage_inline_blob`, `app_stage_inline_blobs_batch`, `app_stage_object_blob_prep`, `app_rotate_gc_locked_blob`, `app_authorize_workspace_blob`, `_brainfs_definer_lock_authorized_blobs`) and `_brainfs_definer_*` helpers, and direct SQL `SELECT`, `INSERT`, `UPDATE`, and `DELETE` attempts on `fs_blobs` when RLS is enabled. Out: global reference-count updates and `gcBlobs` blob deletion under `brainfs_admin` (R4), and OFF-mode `SECURITY INVOKER` behavior (R1).

```gherkin
@AC7 @integration @sdk
Scenario Outline: Global fs_blobs deduplicates across workspaces while blocking unreferenced reads and direct tenant SQL
  Given an RLS-enabled database (`withRls: true`) where "kernos" and "rival" both commit identical inline content (`<= 256 KiB`, digest S_in) and identical object-tier content (`> 256 KiB`, digest S_obj)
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
    | pre-existing `NOSUPERUSER` role granted column `SELECT (content) ON fs_blobs` and `EXECUTE` on helpers before `--with-rls` runs `SELECT content FROM fs_blobs` after `--with-rls` | rejected with SQLSTATE `42501` |
    | `app_stage_inline_blob('outsider', S_in, 'wrong-bytes')` runs with mismatched payload digest             | rejected with SQLSTATE `22023`                   |
```

### J2 Run cross-workspace garbage collection and maintenance

When I run blob garbage collection or administrative cross-workspace queries on an RLS-enabled database, I want `gcBlobs` and authorized maintenance sessions to use an explicit bypass role (`brainfs_admin`) while keeping `gcBlobs` zero-role in default non-RLS mode, so global blob reference counts stay accurate across tenants and unreferenced blobs are reclaimed safely.

**Flow:** no UI surface.

**Components:** no UI surface.

#### R4 Restrict cross-workspace garbage collection and maintenance to the explicit bypass role when RLS is enabled

When a workspace commit or `gcBlobs` updates `fs_blobs.ref_count`, `_brainfs_definer_recompute_blob_ref_counts(p_touched_shas, p_clear_pending_shas)` (or, in a commit with RLS off, the same recount inline in `app_commit_fs_turn_impl`, Q5) must count live references in `fs_files` and `fs_commit_changes` across all workspaces and clear `pending_until` on newly committed digests (`p_clear_pending_shas`) so committed-then-deleted blobs become eligible for immediate collection without waiting 15 minutes.
When `gcBlobs` runs on an RLS-enabled database, it must verify `pg_has_role(current_user, 'brainfs_admin', 'SET')` (failing with SQLSTATE `42501` naming `brainfs_admin` if absent while normal tenant operations continue to work), prune `fs_commit_changes` and `fs_workspace_blobs` under `brainfs_app` for the target `workspace_id` only, switch locally to `brainfs_admin` (K2) for global zero-ref discovery, lease claim, and `DELETE FROM fs_blobs`, skip object-tier candidates (`storage_key IS NOT NULL`) while retaining their `fs_blobs` rows unlocked whenever `objectStore` is not configured on the handle, and restore the caller's prior role and `app.workspace_id` before returning. When `gcBlobs` runs on a non-RLS database (`rlsEnabled = false`), it must run the same workspace prune, global reference check, and `objectStore = None` skip logic directly as `current_user` without requiring `brainfs_admin`.

**Scope:** commit-time `ref_count` and `pending_until` reconciliation (`_brainfs_definer_recompute_blob_ref_counts`, or the same recount inline in `app_commit_fs_turn_impl` in a commit with RLS off, Q5) and `gcBlobs` over `databaseUrl` and `dbAdapter` (both RLS-enabled under `brainfs_admin` and non-RLS in AC14), for inline (`<= 256 KiB`) and object-store (`> 256 KiB`) blobs, immediate collection of newly committed then deleted digests, external `objectStore.delete` failure recovery, `gcBlobs` handles opened without an `objectStore` backend (`objectStore = None`), manual `SET LOCAL ROLE brainfs_admin` maintenance queries, and tenant-only login roles without `brainfs_admin`. Out: normal tenant reads and writes (R2), and raw tenant-table policy checks (R1).

```gherkin
@AC8 @integration @sdk
Scenario Outline: Deleting and garbage-collecting a shared digest in one workspace preserves live blobs in another workspace
  Given an RLS-enabled database (`withRls: true`) where "kernos" and "rival" both commit "/doc.bin" with identical <tier> content (digest S)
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
Scenario Outline: Only a login role granted brainfs_admin can assume the bypass role or run gcBlobs when RLS is enabled
  Given an RLS-enabled database (`withRls: true`) where "kernos" and "rival" each hold 1 file and 1 unreferenced expired blob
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

In both RLS-enabled and default modes, the full `pnpm verify` check run must pass, `PostgresStore` must keep single-round-trip wire budgets (`<= 2` SQL round trips for 100-file `readFiles` and `<= 3` SQL round trips for 100-file `writeFiles` + `commit`), and Postgres must keep indexed access plans (`fs_files_pkey` or `idx_fs_files_ws_path_pattern`, `idx_fs_chunks_ws_tsv`, and `idx_fs_chunks_embedding_hnsw`).
In `scripts/bench-postgres.mjs`, `--with-rls` must enable RLS on the candidate checkout during A/B runs, and both per-round aggregation (`aggregateRuns`) and `--assert-max-regression-pct <pct>` must key every sample by workload ID (`W1` through `W9` in default mode; `S1`, `S2`, and `S3` in `--search-bench` mode), reject missing, unknown, or duplicate workload IDs in any individual round or aggregated summary, require finite positive numbers (`> 0`) for every baseline and candidate `p50Ms` / `p95Ms` sample and a finite non-negative threshold (`>= 0`), verify `W1` through `W9` with RLS off each regress at most `max(5%, 40 us x SQL round trips)` against `origin/dev` in default mode (D42; `W1` keeps a flat `5%`), verify `W2` through `W9` with `--with-rls` each regress at most `max(30%, 250 us x SQL round trips, 1.5 ms)` while `W1` keeps `5%` (the RLS-on budget, Q5), and in `--search-bench --with-rls` mode verify `S1`, `S2`, and `S3` each regress at most `10%` against `origin/dev` while `S2` and `S3` also stay `<= 250 ms`.

**Scope:** `pnpm verify`, SQL wire round-trip caps (`readFiles` 100 paths, `writeFiles` + `commit` 100 files) with RLS active, `EXPLAIN` index usage in both RLS-enabled and non-RLS modes across point lookup, prefix listing, full-text GIN search, unscoped HNSW vector search, and scoped exact vector search, plus `--with-rls`, ID-keyed per-round aggregation (`aggregateRuns`), and `evaluateRegressionGate` over `W1`..`W9` (default mode: `<= max(5%, 40 us x SQL round trips)` on `W2`..`W9` and `<= 5%` on `W1` with RLS off, and `<= max(30%, 250 us x SQL round trips, 1.5 ms)` on `W2`..`W9` and `<= 5%` on `W1` with `--with-rls`, percentages compared at 0.1% precision) and `S1`..`S3` (`--search-bench` mode, `<= 10%` on each of `S1`, `S2`, `S3` plus `<= 250 ms` absolute ceiling on `S2` and `S3`), covering missing/extra/duplicate IDs, per-round reordering, zero/negative/NaN/infinite metrics, and invalid thresholds. Out: functional tenant isolation of each RPC (R2).

```gherkin
@AC10 @integration
Scenario: Batch reads and writes keep their single-round-trip wire budgets with RLS active
  Given an RLS-enabled workspace (`withRls: true`) holding 6,000 seeded files accessed through the Postgres TCP wire counter proxy
  And prepared statements are warmed on the connection
  When the handle runs `readFiles` on 100 paths and commits a 100-file `writeFiles` turn
  Then `readFiles` completes in at most 2 SQL wire round trips
  And `writeFiles` plus `commit` completes in at most 3 SQL wire round trips

@AC11 @integration
Scenario Outline: Tenant queries and search RPCs keep indexed plans without sequential scans in both modes
  Given a workspace migrated with <rls_mode> holding 5,000 files and 5,000 indexed chunks (with `tsv` and `embedding`) and analyzed statistics
  When `EXPLAIN (FORMAT TEXT)` runs for point file lookup, prefix listing, full-text search, unscoped vector search, and scoped vector search on the `app_*` RPC query bodies (the path the store runs with RLS on)
  And, with `withRls: false`, the same five SDK calls run through the Postgres TCP wire proxy, and `EXPLAIN EXECUTE` runs on each inline statement the store sent (each one carries `_brainfs_inline_mode()`, Q5) with the values the SDK bound
  Then point file lookup and prefix listing use `fs_files_pkey` or `idx_fs_files_ws_path_pattern` with no `Seq Scan on fs_files`
  And full-text search uses `idx_fs_chunks_ws_tsv`
  And unscoped vector search uses `idx_fs_chunks_embedding_hnsw` while scoped vector search computes exact distances without `idx_fs_chunks_embedding_hnsw`

  Examples:
    | rls_mode                     |
    | `withRls: false` (default)   |
    | `withRls: true` (RLS active) |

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
    | `--with-rls` core mode: `W2` (2 round trips, `2 ms`) at `+1.5 ms`, or `W3` (100 round trips) at `+25 ms` (`maxRegressionPct = 30`) | pass: the `1.5 ms` floor and `100 x 250 us` allowance |
    | `--with-rls` core mode: `W2` at `+1.51 ms`, `W3` at `+25.1 ms`, or `W1` at `+6.0%` (`maxRegressionPct = 30`) | fail naming the workload (`W1` keeps `5%`)          |
    | `floorMs` or `flatMaxRegressionPct` equal to `NaN` or `-1`                                  | fail naming the invalid value                           |
```

## Docs and changelog

**Changelog** (improvement): **Opt-in database-enforced workspace isolation.** Pass `withRls: true` to `BrainFs.open({ migrate: true, withRls: true })` or `--with-rls` to `brainfs migrate` on Postgres 16+ to lock every workspace table to the active `workspaceId` inside each database transaction, so a custom query that leaves out a workspace filter returns zero rows instead of another tenant's files. Default `migrate` keeps direct table access unchanged for single-role and managed Postgres setups without role-creation privileges.

**Docs:**

- `README.md`: update the "Multi-tenant isolation" row in the architecture comparison table and the Postgres setup bullets to document opt-in Postgres row-level security (`withRls: true` / `brainfs migrate --with-rls`, `brainfs_workspace_isolation` + `brainfs_app` / `brainfs_admin`) alongside default `workspace_id` predicates, advisory locks, and HMAC tokens.
- `docs/architecture.md`: add "### Database-level tenant isolation and roles (opt-in `--with-rls`)" under "## Postgres schema and atomic turn commit" (documenting the default path, inline SQL plus the commit, claim acquisition, pin and `gcBlobs` RPCs as `SECURITY INVOKER`, vs the opt-in RLS mode of one `app_*` RPC per call (Q5), its measured cost and its benchmark budget, across the 8 K1 tables, global `fs_blobs` with direct tenant DML revoked under RLS, `app.workspace_id`, `brainfs_app` vs `brainfs_admin`, superuser raw-SQL behavior, cross-workspace `ref_count` reconciliation, and transaction-mode pooler safety), and remove stale `fs_file_history` / `file_lineage_id` wording in the existing schema overview.
- `docs/sdk.md`: add "### Postgres row-level security and connection poolers (`withRls`)" under "## Opening a workspace" covering `BrainFs.open({ migrate: true, withRls: true })`, monotonic upgrade semantics, separate runtime vs migration logins (`GRANT brainfs_app TO <app_user> WITH INHERIT FALSE, SET TRUE`), dedicated GC worker logins (`brainfs_admin`), and the pooler rule (`SET LOCAL` only, never session-level `SET app.workspace_id`).
- `docs/cli.md`: update `brainfs migrate [--with-search] [--with-rls]` to document `{ ok, withSearch, withRls, rlsEnabled }`, Postgres 16+ role/policy setup when `--with-rls` is passed, and `BEGIN; SET LOCAL ROLE brainfs_admin; ... COMMIT;` for administrative SQL inspection.

## Constraints

- **K1 Tenant tables (8):** `fs_workspaces`, `fs_workspace_blobs`, `fs_files`, `fs_commits`, `fs_commit_changes`, `fs_path_claims`, `fs_gateway_sessions`, and `fs_chunks` (when search migrations are applied). Source: `BFS-9` and `migrations/20261206060000_brainfs_core.sql`, `migrations/20261206060001_brainfs_search.sql`.
- **K2 Postgres floor and database roles for `--with-rls` (2):** Postgres 16+ (`server_version_num >= 160000`, required only when `withRls: true` / `--with-rls` applies `GRANT <role> TO <member> WITH INHERIT FALSE, SET TRUE`; default `withRls: false` imposes no role or Postgres 16 requirement). `brainfs_app` (`NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`) is the active tenant role for every store RPC when RLS is enabled; `brainfs_admin` (`NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE`, plus `BYPASSRLS` when migrated by a superuser) owns the 8 K1 tables, `fs_blobs`, and promoted `_brainfs_definer_*` helpers when RLS is enabled, and no `LOGIN` role may hold `inherit_option = true` on `brainfs_admin`. Source: `BFS-9` item 5, D15, D16, and PostgreSQL 16/17 role-grant semantics.
- **K3 Benchmark and wire ceiling:** percentages are compared at 0.1% precision; with RLS off, `<= max(5%, 40 us x SQL round trips)` median latency regression across `W2` through `W9` and `<= 5%` on `W1` (D42, 2026-12-08; Q5, 2026-12-22: with RLS off the store runs the inline SQL of `origin/dev`); with `--with-rls`, the RLS-on budget `<= max(30%, 250 us x SQL round trips, 1.5 ms)` on `W2` through `W9` and `<= 5%` on `W1` (Q5, 2026-12-23: every RLS-on call runs an `app_*` RPC that checks the RLS state, sets the role and `app.workspace_id`, and a commit also runs `SECURITY DEFINER` blob helpers, so RLS on costs 0.1 to 0.25 ms per read round trip and about 1 ms per commit; measured at `b5f3cb9` in two runs of 3 alternating rounds at 5-minute load under 8: `W1` 2.7x faster, `W6` +0.3% and +2.0%, `W8` +4.8% and +5.6%, `W7` +16.6% and +11.4% (50 to 72 us per round trip), `W3` +31.9% and +28.4% (99 to 111 us per round trip), `W4` +34.6% and +21.3%, `W5` +20.5% and +37.9% (`W4` and `W5` 109 to 239 us per round trip), `W9` +14.5% and +17.5%, `W2` +77.7% and +50.9% (+1.24 ms and +0.86 ms per turn); seeding and indexing 20,000 search chunks took 35.8 s against 13.5 s at `e8b5d85`; with RLS off, `W2` measured +0.122, -0.066, +0.126 and -0.150 ms in four runs at `b5f3cb9`, and a probe shaped like `W2` ran 0.70 to 0.78 ms of server time per turn against 0.78 to 1.16 ms on `origin/dev`) (`<= 10%` on 20,000-chunk `--search-bench --with-rls`) in `scripts/bench-postgres.mjs` alternating A/B runs against `origin/dev`, `<= 2` SQL wire round trips for 100-file `readFiles`, and `<= 3` SQL wire round trips for 100-file `writeFiles` + `commit`. Source: `BFS-9`, `.braingrid/plans/BFS-8.md`, and `tests/integration/perf-and-battle.test.ts`.
- **K4 Tenant store methods (32):** `ensure_workspace`, `get_workspace`, `stage_blob`, `stage_blobs_batch`, `inspect_blob`, `read_blob_with_size`, `read_blob_authorized`, `list_paths_for_blob`, `read_gateway_blob`, `get_file`, `read_file_fast`, `get_file_hashes_batch`, `get_files_batch`, `read_files_batch`, `list_files`, `list_dir_entries`, `stat_path_or_dir`, `max_checkpoint_seq`, `commit_turn`, `stage_and_commit_turn`, `acquire_claims`, `release_claim`, `list_active_claims`, `list_commits`, `file_history`, `commit_changes`, `commits_since`, `upsert_gateway_session`, `get_gateway_session`, `revoke_gateway_session`, `index_file_chunks`, and `search_hybrid` (all 34 `BrainFsStore` methods minus `migrate` and `gc_blobs`). Source: `crates/brainfs-core/src/store.rs`.

## Assumptions

- `current_setting('app.workspace_id', true)` is `STABLE` (`provolatile = 's'`) and `set_config(..., true)` is `VOLATILE` (`provolatile = 'v'`). Calling `PERFORM set_config(...)` inside a PL/pgSQL RPC executes strictly before SPI plans or runs the inner query. Checked: verified with `EXPLAIN (ANALYZE)` on `pgvector/pgvector:pg17`.
- After `SET LOCAL app.workspace_id = 'kernos'; COMMIT;`, Postgres resets `current_setting('app.workspace_id', true)` to `''` rather than `NULL`; `NULLIF(current_setting('app.workspace_id', true), '')` normalizes both `NULL` and `''` to `NULL`. Checked: verified on `pgvector/pgvector:pg17`.
- Inside a `SECURITY DEFINER` function, PostgreSQL sets `current_user` to the function owner (`brainfs_admin`); restricting direct caller entry to `brainfs_app` and `brainfs_admin` requires revoking `EXECUTE` from `PUBLIC` and all other roles in `pg_proc.proacl` (`GRANT EXECUTE TO brainfs_app, brainfs_admin`) while keeping `_brainfs_definer_*` as `SECURITY INVOKER` when RLS is off so unprivileged roles gain zero escalated table privileges. Checked: PostgreSQL `CREATE FUNCTION` documentation and `pgvector/pgvector:pg17`.
- PostgreSQL's full-text `@@` (`ts_match_vq`) operator is not `LEAKPROOF`, so running full-text search on `fs_chunks` under RLS as non-owner `brainfs_app` prevents `Bitmap Index Scan` on `idx_fs_chunks_ws_tsv`; promoting `_brainfs_definer_search_*` to `SECURITY DEFINER` owned by `brainfs_admin` when RLS is enabled (while keeping explicit `WHERE c.workspace_id = p_workspace_id AND f.workspace_id = p_workspace_id`) preserves `idx_fs_chunks_ws_tsv` in both modes. Checked: verified with `EXPLAIN` on `pgvector/pgvector:pg17`.
- `BrainFsDbAdapter.query(sql, params)` in `packages/brainfs/src/index.ts` unwraps `{ __brainfsB64 }` only on top-level array parameters and expects JSON-serializable row values (`encode(bytes, 'base64')` text for returned byte slices, JSON/text arrays for batch inputs). Checked: `packages/brainfs/src/index.ts` and `packages/brainfs/src/lib.rs`.

## Decisions

- **D15** (made): Make Postgres row-level security opt-in during migration (`withRls: true` / `--with-rls`, default `false`) rather than mandatory, superseding `D14`. Decided: the user (`"yes lets regroud to be optional"`).
- **D16** (made): Use a two-migration split (`20261207145518_workspace_rpcs.sql` always applied with `SECURITY INVOKER` functions and deferred search RPC installation; `20261207145519_workspace_rls.sql` applied on `withRls: true` / `--with-rls` with monotonic persistence, `SECURITY DEFINER` promotion + function/table ACL lockdown, fail-closed `relrowsecurity` consistency check, and CLI `rlsEnabled` reporting). Decided: Codex-advised (`gpt-6-astra`).
- **Q5** (made): Two store paths. With RLS off, the store runs the inline SQL of `origin/dev` (no extra RPC cost, the same isolation as `origin/dev`), and the commit RPC stages, authorizes and recounts its blobs inline while it keeps the BFS-9 isolation fixes (workspace blob authorization, each change counted once); the RLS-off A/B keeps the D42 gate. With RLS on, the store runs the `app_*` RPCs, and the RLS-on A/B has its own measured budget (K3): `max(30%, 250 us x SQL round trips, 1.5 ms)` on `W2` through `W9` and `5%` on `W1`. Decided: the user (`"A"`, 2026-12-22; the budget `"1"`, 2026-12-23, after `b5f3cb9` measured 50 to 240 us per read round trip and 0.86 to 1.24 ms per `W2` commit, above the 50 to 100 us first estimated).
- **D18** (made): Spec approved as `6ddfdea80b39`, prototype attachment `9cfc868d-b61b-403b-8f8c-12e9322cd298`. Decided: the user (`"/kit-accept-plan work with max autonomy. dont stop until you are done. Use your best judgement for questions, you alweays have codex if you need a second opinion"`).

## Technical design

### Approach

Deliver opt-in database-level workspace isolation (`D15`, `D16`) with one unified 34-method RPC store implementation across `PostgresStore` and `JsDbAdapterStore`:

1. **Always-applied RPC & FK migration (`migrations/20261207145518_workspace_rpcs.sql`, default OFF mode):**
   - Verify zero orphan cross-workspace `(workspace_id, commit_id)` rows exist in `fs_files` or `fs_commit_changes`, add `UNIQUE (workspace_id, commit_id)` on `fs_commits` (`IF NOT EXISTS`), upgrade `fs_files_commit_id_fkey` and `fs_commit_changes_commit_id_fkey` to `FOREIGN KEY (workspace_id, commit_id) REFERENCES fs_commits(workspace_id, commit_id)` (`ON DELETE CASCADE` on `fs_commit_changes`), and drop the dead 8-arg `app_commit_fs_turn` overload.
   - Define `_brainfs_assert_rls_consistent() RETURNS boolean` via dynamic `EXECUTE format(...)` inside a `DO $$ DECLARE v_schema text := current_schema(); ... $$` block so every catalog/table reference (`%I.fs_schema_migrations` and `pg_catalog.pg_namespace` / `pg_catalog.pg_class` for `v_schema`) is bound at function creation time rather than calling `current_schema()` at runtime (`P23`, surviving `SET search_path = pg_catalog, pg_temp` after ON-mode promotion): reads `v_expected := EXISTS (SELECT 1 FROM <v_schema>.fs_schema_migrations WHERE version = '20261207145519_workspace_rls')`, checks `c.relrowsecurity` across all present K1 tables in `v_schema`, raises SQLSTATE `42501` (`brainfs RLS state inconsistent across schema tables; re-run brainfs migrate --with-rls`) if any present K1 table disagrees with `v_expected`, and returns `v_expected`.
   - Define `app_enter_workspace(p_workspace_id text) RETURNS void` (`SECURITY INVOKER`): rejects blank `p_workspace_id` (`22023`), calls `v_rls := _brainfs_assert_rls_consistent()`, and when `v_rls` is `false` sets `PERFORM set_config('app.workspace_id', p_workspace_id, true)` without touching `role`; when `v_rls` is `true`, verifies `pg_has_role(current_user, 'brainfs_app', 'SET')` (`42501` naming `GRANT brainfs_app TO <role> WITH INHERIT FALSE, SET TRUE;`) and runs `SET LOCAL ROLE brainfs_app` + `PERFORM set_config('app.workspace_id', p_workspace_id, true)`.
   - Define all 30 core `app_*` wrappers, all `_brainfs_definer_*` blob/ref-count helpers (including `_brainfs_definer_recompute_blob_ref_counts(p_touched_shas, p_clear_pending_shas)` clearing `pending_until`), `app_ensure_search_rpcs()` (creating `app_index_file_chunks`, `app_search_fts`, `app_search_vec`, `app_search_hybrid`, and `_brainfs_definer_search_*` whenever `fs_chunks` exists), and the 3 `app_gc_*` functions (`app_gc_prune_and_collect`, `app_gc_claim_blob(p_sha256, p_allow_external)`, `app_gc_finish_blob`) **all as `SECURITY INVOKER`** in OFF mode so zero role creation, zero ownership changes, and zero privilege escalation occur when `withRls` is `false`. Call `app_ensure_search_rpcs()` at the end of `20261207145518_workspace_rpcs.sql` if `fs_chunks` already exists.

2. **Opt-in RLS enforcement migration (`migrations/20261207145519_workspace_rls.sql`, monotonic ON mode):**
   - Define and invoke idempotent `app_ensure_brainfs_rls(p_caller_role text DEFAULT current_user)`:
     - Check `current_setting('server_version_num')::int >= 160000` (K2). Capture `v_prev_role := current_setting('role')`. If `brainfs_admin` or `brainfs_app` is missing in `pg_roles`, require `rolsuper OR rolcreaterole` (raising actionable 4-line DBA bootstrap SQL on failure, AC4.5), create both as `NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`, and `IF rolsuper` run `ALTER ROLE brainfs_admin BYPASSRLS`. Ensure `p_caller_role` holds `WITH INHERIT FALSE, SET TRUE` membership in both `brainfs_admin` and `brainfs_app` (`pg_has_role(..., 'SET')`), and verify zero `LOGIN` roles hold `inherit_option = true` on `brainfs_admin`.
     - While `current_user` is still the active migration/table owner: grant `USAGE, CREATE ON SCHEMA current_schema() TO brainfs_admin` and `USAGE ON SCHEMA current_schema() TO brainfs_app` (`42501` naming `GRANT USAGE, CREATE ON SCHEMA ... TO brainfs_admin` if `brainfs_admin` still lacks `CREATE`), run `app_ensure_search_rpcs()` if `fs_chunks` exists, and transfer ownership of `fs_schema_migrations`, `fs_blobs`, every present K1 table, and every BrainFS `app_*` / `_brainfs_definer_*` function in `current_schema()` to `brainfs_admin`.
     - Switch `SET LOCAL ROLE brainfs_admin` (restoring `set_config('role', v_prev_role, true)` before exit): promote every `_brainfs_definer_*` helper (and `_brainfs_assert_rls_consistent`, so `NOINHERIT` logins with zero direct `fs_schema_migrations` grants can read the boolean consistency check without exposing ledger rows!) to `SECURITY DEFINER SET search_path = pg_catalog, pg_temp`, iterate `aclexplode(p.proacl)` on every `_brainfs_definer_*` function to `REVOKE ALL ON FUNCTION ... FROM %I` for every grantee not in `('brainfs_app', 'brainfs_admin')` plus `PUBLIC`, and `GRANT EXECUTE` on `_brainfs_definer_*` to `brainfs_app, brainfs_admin` (`GRANT EXECUTE` on `_brainfs_assert_rls_consistent` to `PUBLIC`). Lock down `fs_schema_migrations` (`REVOKE ALL FROM PUBLIC`, `GRANT SELECT, INSERT TO p_caller_role`) and `fs_commits_commit_id_seq` (`REVOKE ALL FROM PUBLIC`, `GRANT USAGE, SELECT TO brainfs_app, p_caller_role`). On each present K1 table, `ENABLE ROW LEVEL SECURITY`, apply `FORCE ROW LEVEL SECURITY` iff `brainfs_admin.rolbypassrls` (else `NO FORCE`), recreate policy `brainfs_workspace_isolation` (`USING` and `WITH CHECK` `workspace_id = NULLIF(current_setting('app.workspace_id', true), '')`), `REVOKE ALL FROM PUBLIC`, and grant `SELECT, INSERT, UPDATE, DELETE` to `brainfs_app` and `p_caller_role`. On `fs_blobs`, `DISABLE ROW LEVEL SECURITY`, `REVOKE ALL FROM PUBLIC`, and iterate the union of table grantees (`aclexplode(c.relacl)`) and column grantees (`aclexplode(a.attacl)` across `pg_catalog.pg_attribute` where `a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped`) to run `REVOKE ALL PRIVILEGES ON TABLE %I.fs_blobs FROM %I` (removing both table and column grants, `P20`) for every grantee `<> 'brainfs_admin'`.

3. **Store migration options, unified 34-method RPC routing, and CLI reporting:**
   - Add `MigrateOptions { pub with_search: bool, pub with_rls: bool }` and `BrainFsStore::migrate_with_options(&self, opts: MigrateOptions)` in `crates/brainfs-core/src/store.rs` with a default trait implementation delegating to `self.migrate(opts.with_search)` when `!opts.with_rls` and returning `BrainFsError::InvalidArgument` when `opts.with_rls` is `true` (`AC14.6`). Wire `withRls?: boolean` in `packages/brainfs/src/index.ts` and `packages/brainfs/src/lib.rs`, and `--with-rls` on `brainfs migrate` in `crates/brainfs-cli/src/main.rs` printing `{"ok": true, "withSearch": ..., "withRls": ..., "rlsEnabled": ...}`.
   - Both `PostgresStore::migrate_with_options` and `JsDbAdapterStore::migrate_with_options` run atomically on a single connection under `pg_advisory_xact_lock(hashtextextended('brainfs_schema_migrate', 0))`, capture `v_caller := current_user`, run `CREATE EXTENSION IF NOT EXISTS vector` as `v_caller` when `with_search` is true, switch `SET LOCAL ROLE brainfs_admin` at entry iff `fs_schema_migrations` already exists and is owned by `brainfs_admin`, apply `20261206060000_brainfs_core`, optional `20261206060001_brainfs_search`, `20261206221023_perf_bulk_ops`, and `20261207145518_workspace_rpcs`, call `SELECT app_ensure_search_rpcs()` whenever search newly applies after `20261207145518_workspace_rpcs`, and apply/re-run `20261207145519_workspace_rls` (`SELECT app_ensure_brainfs_rls(v_caller)`) whenever `opts.with_rls` is `true` OR `20261207145519_workspace_rls` is already in `fs_schema_migrations` (`D16`).
   - With RLS off (Q5), run the inline SQL of `origin/dev` for every K4 tenant method except the commit, claim acquisition, pin (not the pinned-blob read) and `gc_blobs` calls. Each inline statement calls `_brainfs_inline_mode()`, which the RLS migration makes raise SQLSTATE `55000`, so a store that cached "RLS off" switches to the RPCs and retries. The commit wrappers skip `app_enter_workspace` when `_brainfs_rls_on()` is `false` and run the blob steps inline in `app_commit_fs_turn_impl`.
   - With RLS on, route all 32 K4 tenant methods and `gc_blobs` in `PostgresStore` and `JsDbAdapterStore` through the `SECURITY INVOKER` `app_*` wrappers (`app_ensure_workspace`, `app_get_workspace`, `app_stage_inline_blob`, `app_stage_inline_blobs_batch`, `app_stage_object_blob_prep`, `app_rotate_gc_locked_blob`, `app_authorize_workspace_blob`, `app_inspect_blob`, `app_read_blob_slice`, `app_list_paths_for_blob`, `app_read_gateway_blob_slice`, `app_get_files_batch`, `app_read_files_batch`, `app_get_file_hashes_batch`, `app_list_files`, `app_list_dir_entries`, `app_stat_path_or_dir`, `app_max_checkpoint_seq`, `app_commit_fs_turn`, `app_stage_and_commit_fs_turn` / `_b64`, `app_acquire_fs_claims`, `app_release_claim`, `app_list_active_claims`, `app_list_commits`, `app_file_history_page`, `app_commit_changes`, `app_commits_since`, `app_upsert_gateway_session`, `app_get_gateway_session`, `app_revoke_gateway_session`, `app_index_file_chunks`, `app_search_fts` / `_vec` / `_hybrid`, and `app_gc_prune_and_collect` / `app_gc_claim_blob` / `app_gc_finish_blob`), keeping external `object_store.delete` outside open SQL transactions.

- Planner's call: make `withRls` opt-in (`default: false`) and monotonic once enabled on a database, matching `withSearch` (`D15`, `D16`).
- Planner's call: keep `_brainfs_definer_*` as `SECURITY INVOKER` in OFF mode and promote them to `SECURITY DEFINER` owned by `brainfs_admin` (with `proacl` restricted to `brainfs_app, brainfs_admin`) only when `--with-rls` / `withRls: true` runs (`D16`).
- Planner's call: promote boolean-only `_brainfs_assert_rls_consistent()` (with its target schema literal bound via `format('%I', v_schema)` at creation time, never `current_schema()` at runtime, `P23`) to `SECURITY DEFINER` (`GRANT EXECUTE TO PUBLIC`) when RLS is enabled so `NOINHERIT` runtime logins verify ledger-vs-`relrowsecurity` consistency on every store, gateway, and CLI RPC entry (`B7`: tamper detection guarantees fail-closed RPC rejection, as PostgreSQL provides no `ON SELECT` trigger to intercept raw table queries after an administrator runs `ALTER TABLE ... DISABLE ROW LEVEL SECURITY`).
- Planner's call: when `gcBlobs` runs on a handle without an `objectStore` backend (`object_store = None`), skip zero-ref object-tier candidates (`storage_key IS NOT NULL`) and retain their `fs_blobs` records unlocked.
- Planner's call: overwrite `role` (when RLS is enabled) and `app.workspace_id` on entry via `current_setting('role')` save/restore and document `SET LOCAL` for raw SQL callers on shared pools.
- Planner's call: add `--with-rls` to `scripts/bench-postgres.mjs` so A/B gates measure active RLS on the candidate against `origin/dev`, enforcing the K3 RLS-on budget across `W1`..`W9` and both `<= 10%` on `S1`..`S3` and `<= 250 ms` on `S2` and `S3`; the A/B without `--with-rls` enforces the K3 default budget (Q5).

### Data and state

Adds always-applied `migrations/20261207145518_workspace_rpcs.sql` (composite `(workspace_id, commit_id)` FKs, dropping dead 8-arg `app_commit_fs_turn`, and `SECURITY INVOKER` `app_*` / `_brainfs_definer_*` / `app_gc_*` RPCs) and opt-in `migrations/20261207145519_workspace_rls.sql` (transferring `fs_schema_migrations`, `fs_blobs`, present K1 tables, and BrainFS functions to `brainfs_admin`, promoting `_brainfs_definer_*` to `SECURITY DEFINER`, enabling `brainfs_workspace_isolation` RLS policies, and revoking non-`brainfs_admin` `fs_blobs` grants). Existing rows stay intact across both default migration and in-place `--with-rls` upgrade.

```mermaid
sequenceDiagram
    participant Caller as PostgresStore / JsDbAdapterStore
    participant RPC as app_* (SECURITY INVOKER)
    participant Guard as _brainfs_assert_rls_consistent()
    participant PG as Tenant Tables (8 K1)
    participant Blobs as _brainfs_definer_* -> fs_blobs

    alt rlsEnabled = false (default, Q5)
        Caller->>PG: 1 wire RTT: inline SELECT ... WHERE workspace_id = ws AND _brainfs_inline_mode()
        PG-->>Caller: rows (55000 after the RLS migration: switch to the RPC path and retry)
    else rlsEnabled = true (--with-rls)
        Caller->>RPC: 1 wire RTT: SELECT * FROM app_read_files_batch(ws, paths)
        RPC->>Guard: check ledger vs relrowsecurity (fail closed 42501 on mismatch)
        RPC->>PG: SET LOCAL ROLE brainfs_app + app.workspace_id = ws (RLS enforced)
        RPC->>Blobs: SECURITY DEFINER (brainfs_admin) read matched digests
        RPC-->>Caller: rows + restore caller role/ws
    end
```

### Contracts

```ts
// packages/brainfs/src/index.ts
export interface BrainFsOptions {
  // ...existing fields
  migrate?: boolean;
  withSearch?: boolean;
  withRls?: boolean; // default false; enables Postgres 16+ RLS during migrate: true
}
```

```rust
// crates/brainfs-core/src/store.rs
#[derive(Debug, Clone, Copy, Default)]
pub struct MigrateOptions {
    pub with_search: bool,
    pub with_rls: bool,
}

pub trait BrainFsStore: Send + Sync {
    async fn migrate(&self, with_search: bool) -> Result<(), BrainFsError>;
    async fn migrate_with_options(&self, opts: MigrateOptions) -> Result<(), BrainFsError> {
        if opts.with_rls {
            return Err(BrainFsError::InvalidArgument(
                "withRls is not supported by this BrainFsStore implementation".into(),
            ));
        }
        self.migrate(opts.with_search).await
    }
    // ...32 tenant methods + gc_blobs unchanged
}
```

```sh
# crates/brainfs-cli/src/main.rs
brainfs migrate [--with-search] [--with-rls]
# stdout: {"ok":true,"withSearch":true,"withRls":true,"rlsEnabled":true}
```

### Service boundaries

With RLS on, all 32 tenant methods in `PostgresStore` and `JsDbAdapterStore` execute through `SECURITY INVOKER` `app_*` entry-point RPCs; with RLS off, they run inline SQL except the commit, claim acquisition, pin (not the pinned-blob read) and `gc_blobs` RPCs (Q5). When `rlsEnabled = false`, `_brainfs_definer_*` helpers stay `SECURITY INVOKER` so functions grant zero privileges beyond the caller's own table ACLs (`AC14.2`). When `rlsEnabled = true`, `_brainfs_definer_*` helpers run as `SECURITY DEFINER` owned by `brainfs_admin` with `SET search_path = pg_catalog, pg_temp`, `%I`-qualified identifiers, `REVOKE ALL FROM PUBLIC` + `proacl` cleanup, `GRANT EXECUTE TO brainfs_app, brainfs_admin`, and never execute `SET ROLE` (`AC5.2`, `AC5.3`, `AC7.6`).

### Replace or coexist

With RLS on, replaces raw inline `fs_*` client SQL in `PostgresStore` and `JsDbAdapterStore` with unified `app_*` RPC calls; with RLS off, keeps the inline SQL (Q5). Drops the legacy 8-arg `app_commit_fs_turn` overload, keeps `BrainFsStore::migrate(with_search)` compatible via default `migrate_with_options`, and updates `BFS-8` `AC8` in `tests/integration/vfs-and-gateway.test.ts` to capture live nested search plans via `auto_explain` (when superuser/available) and `EXPLAIN` on the live `_brainfs_definer_search_*` query body.

### UI library

no UI surface.

### Events

none.

### Proof needs

No external cloud write or third-party credential. Integration scenarios run against local Postgres 17 + `pgvector` (`TEST_DATABASE_URL` or ephemeral Docker `pgvector/pgvector:pg17`, with `AC4.4`, `AC4.5`, and `AC14.1` spinning up an isolated ephemeral container when cluster roles already exist). Speed and wire proof against `origin/dev`, with RLS off and with active RLS on the candidate (Q5):
1. `node scripts/bench-postgres.mjs --ab-baseline-root <clean-origin-dev-worktree> --repo-root <this-worktree> --ab-rounds 3 --scale 3 --tree-files 5000 --assert-max-regression-pct 5`
2. `node scripts/bench-postgres.mjs --ab-baseline-root <clean-origin-dev-worktree> --repo-root <this-worktree> --with-rls --ab-rounds 3 --scale 3 --tree-files 5000 --assert-max-regression-pct 30`
3. `node scripts/bench-postgres.mjs --ab-baseline-root <clean-origin-dev-worktree> --repo-root <this-worktree> --with-rls --search-bench --search-chunks 20000 --search-runs 5 --assert-max-regression-pct 10`
Open sibling PRs (`#3: BFS-14`, `#4: BFS-17`, `#5: BFS-15`) are not dependencies; whichever of `#5: BFS-15` (`fs_blob_pins`) or `BFS-9` merges second adds `fs_blob_pins` to `app_ensure_brainfs_rls()`, `_brainfs_assert_rls_consistent()`, and `_brainfs_definer_recompute_blob_ref_counts` on rebase.

### Rollout

none. Open-source library and CLI package; default `migrate` behavior stays backward-compatible, and operators opting into `--with-rls` / `withRls: true` with separate runtime logins grant `GRANT brainfs_app TO <app_user> WITH INHERIT FALSE, SET TRUE;` (documented in `docs/sdk.md`, `docs/cli.md`, and `docs/changelog.md`).

### Files

modify:

- `crates/brainfs-core/src/store.rs`: add `MigrateOptions` and `BrainFsStore::migrate_with_options`, register `20261207145518_workspace_rpcs.sql` and opt-in `20261207145519_workspace_rls.sql`, handle deferred search + monotonic RLS in `PostgresStore::migrate_with_options`, expose `PostgresStore::is_rls_enabled`, and route all 32 tenant methods plus `gc_blobs` through `app_*` RPCs with RLS on; with RLS off, run the inline SQL except the commit, claim acquisition, pin (not the pinned-blob read) and `gc_blobs` RPCs (Q5).
- `packages/brainfs/src/index.ts`: add `withRls?: boolean` to `BrainFsOptions` and pass it into `NativeBrainFs.open`.
- `packages/brainfs/src/lib.rs`: add `with_rls` to `JsOpenConfig`, implement atomic single-connection `JsDbAdapterStore::migrate_with_options` with `pg_advisory_xact_lock`, deferred search, and monotonic RLS, and route all 32 tenant methods plus `gc_blobs` through `app_*` RPCs with RLS on; with RLS off, run the inline SQL except the commit, claim acquisition, pin (not the pinned-blob read) and `gc_blobs` RPCs (Q5).
- `crates/brainfs-cli/src/main.rs`: add `--with-rls` to `brainfs migrate` and print `{ ok, withSearch, withRls, rlsEnabled }`.
- `tests/integration/vfs-and-gateway.test.ts`: update `BFS-8` `AC8` search plan inspection for `app_search_*` RPCs.
- `scripts/bench-postgres.mjs`: add `--with-rls`, ID-keyed `aggregateRuns`, `evaluateRegressionGate`, and `--assert-max-regression-pct <pct>` across `W1`..`W9` and `--search-bench`.
- `README.md`: update the architecture comparison table and Postgres setup section for opt-in `withRls: true` / `--with-rls`.
- `docs/architecture.md`: document the default path (inline SQL plus the commit, claim acquisition, pin and `gcBlobs` RPCs) vs opt-in RLS mode (`brainfs_app` / `brainfs_admin`, `fs_blobs` definer boundary, measured cost and budget, Q5), and remove stale `fs_file_history` / `file_lineage_id` references.
- `docs/sdk.md`: document `BrainFs.open({ migrate: true, withRls: true })`, monotonic upgrade, separate runtime/GC login grants, and transaction-mode pooler contract.
- `docs/cli.md`: document `brainfs migrate [--with-search] [--with-rls]` (`rlsEnabled` output, Postgres 16+ role setup, and `SET LOCAL ROLE brainfs_admin` inspection).
- `docs/changelog.md`: add the `Unreleased` `### Improvement` changelog entry.

create:

- `migrations/20261207145518_workspace_rpcs.sql`: orphan check + composite `(workspace_id, commit_id)` FKs, dropping legacy 8-arg `app_commit_fs_turn`, `_brainfs_assert_rls_consistent()`, `app_enter_workspace`, `app_ensure_search_rpcs()`, all `SECURITY INVOKER` `app_*` wrappers, `_brainfs_definer_*` helpers, and `app_gc_*` RPCs.
- `migrations/20261207145519_workspace_rls.sql`: `app_ensure_brainfs_rls()` creating/verifying `brainfs_admin` and `brainfs_app`, transferring ownership, promoting `_brainfs_definer_*` and `_brainfs_assert_rls_consistent` to `SECURITY DEFINER` with `proacl` lockdown, enabling `brainfs_workspace_isolation` RLS on all present K1 tables, and revoking non-`brainfs_admin` `fs_blobs` grants.
- `tests/integration/postgres-rls.test.ts`: scenarios `AC1` through `AC12` and `AC14`.
- `tests/unit/bench-regression-gate.test.ts`: scenario `AC13` (`aggregateRuns` and `evaluateRegressionGate` unit tests).

## Record

- Agent: Grok Build. Session ID: 1337cb52-cd27-4736-9201-83506823e24e.
- Build agent: Grok Build.
- Build session: 1337cb52-cd27-4736-9201-83506823e24e.
- Baseline: origin/dev @ c581308907ae17ce86903bb388d3a855ccf4ee73 fetched 2026-12-08T00:56Z.
- Proof: a test proves a scenario by its name (`BFS-9 AC1: ...`), and an example of an outline by its number (`AC1.1`).
- Plan review: P1 → R1 · P2 → R1 · P3 → AC4 · P4 → R1 · P5 → R2 · P6 → R2 · P7 → R3 · P8 → R4 · P9 → AC13 · P10 → R5 · P11 → R1 · P12 → R5 · P13 → AC7 · P14 → R1 · P15 → AC4 · P16 → R2 · P17 → AC5 · P18 → R4 · P19 → R3 · P20 → R3 · P21 → R5 · P22 → AC13 · P23 → R1 · P24 → R1 · B1 → R1 · B2 → Planner's call · B3 → R3 · B4 → Planner's call · B5 → Planner's call · B6 → Planner's call · B7 → Planner's call
- Inputs checked: default non-RLS migration on `NOCREATEROLE` without roles, OFF-mode `SECURITY INVOKER` non-escalation, deferred search in OFF mode, in-place OFF-to-ON upgrade, monotonic `withRls: false` on already-enabled DB, fail-closed `relrowsecurity` tamper check, and unsupported custom `BrainFsStore` `withRls: true` (AC14.1 to AC14.6) · raw `SELECT *` on all 8 tables with `app.workspace_id` set (AC1.1 to AC1.8) · `app.workspace_id` unset, empty `''`, post-`COMMIT`, post-`ROLLBACK`, and unused workspace id (AC2.1 to AC2.5) · uncontextualized, cross-workspace, empty `''`, new-workspace `INSERT`, `UPDATE`, `DELETE`, and cross-workspace `commit_id` FK (AC3.1 to AC3.8) · `NOSUPERUSER CREATEROLE` repeated/deferred search/adapter `--with-rls` migrations, `NOCREATEROLE` with/without roles, CLI subcommands, and ungranted runtime login (AC4.1 to AC4.7) · all 32 K4 tenant methods across superuser URL, `NOSUPERUSER` tenant-only URL, explicit caller tx `dbAdapter`, and Mount Gateway (AC5.1 to AC5.3, AC12) · 84 interleaved ops, conflict rollback, caller tx pre-state, and idle `current_user`/`app.workspace_id` checks on `max = 1` pool (AC6) · `fs_blobs` dedup, unreferenced read denial, and blocked direct `SELECT`/`INSERT`/`UPDATE`/`DELETE`/helper calls as `brainfs_app` (AC7.1 to AC7.8) · immediate `pending_until` clear + shared digest survival across delete + `gcBlobs(0)`, `objectStore.delete` retry, and `objectStore` omitted (AC8.1 to AC8.6) · `brainfs_admin` vs tenant-only `brainfs_app` privileges (AC9.1 to AC9.5) · wire round-trip caps (AC10), `EXPLAIN` B-tree/GIN/HNSW plans in both modes (AC11.1, AC11.2), and `--with-rls` + `--assert-max-regression-pct` unit + 3-round A/B gates (AC13, Proof needs).
- Children: BFS-29, BFS-30.
- Approval: D18.

## Tree

| Child | Title | Blocked by | Proves | Tags |
| :--- | :--- | :--- | :--- | :--- |
| BFS-29 | Queries, turns, mounts, and garbage collection stay within their workspace or admin role | none | AC1, AC2, AC3, AC4, AC5, AC6, AC7, AC8, AC9, AC10, AC11, AC12, AC14 | `[auth, db]` |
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
| AC14 | BFS-29 |

- **Surfaces:** J1 `@sdk` -> BFS-29 · J1 `@gateway` -> BFS-29 · J1 `@cli` -> BFS-29 · J2 `@sdk` -> BFS-29.
- **Docs and changelog:** `README.md`, `docs/architecture.md`, `docs/sdk.md`, `docs/cli.md`, `docs/changelog.md` -> BFS-30.
- **UI library / components:** no UI surface.
- **Events:** none.
- **Proof needs:** local Postgres 17 + `pgvector` integration checks (default OFF mode, `NOSUPERUSER CREATEROLE`, isolated `NOCREATEROLE`, `NOINHERIT` zero-direct-grant `brainfs_app`, `brainfs_admin` GC, `max = 1` pooler, wire RTTs, `EXPLAIN` + `auto_explain`) and `#5: BFS-15` (`fs_blob_pins`) rebase contingency -> BFS-29 · 3-round alternating A/B `scripts/bench-postgres.mjs` gates (`--assert-max-regression-pct 5` on `W1`..`W9` with RLS off, `--with-rls --assert-max-regression-pct 30` on `W1`..`W9`, which adds 250 us per SQL round trip, a 1.5 ms floor and `W1` at 5% (Q5), and `--with-rls` `--search-bench --assert-max-regression-pct 10` on `S1`..`S3`) against `origin/dev` -> BFS-30.
- **Files:** `crates/brainfs-core/src/store.rs`, `packages/brainfs/src/index.ts`, `packages/brainfs/src/lib.rs`, `crates/brainfs-cli/src/main.rs`, `tests/integration/vfs-and-gateway.test.ts`, `migrations/20261207145518_workspace_rpcs.sql`, `migrations/20261207145519_workspace_rls.sql`, `tests/integration/postgres-rls.test.ts` -> BFS-29 · `scripts/bench-postgres.mjs`, `README.md`, `docs/architecture.md`, `docs/sdk.md`, `docs/cli.md`, `docs/changelog.md`, `tests/unit/bench-regression-gate.test.ts` -> BFS-30.

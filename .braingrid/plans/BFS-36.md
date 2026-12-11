# BFS-36: A full test run starts one database server instead of one for each test file

**Type:** improvement · **Size (predicted):** medium (T2: ≤12 files, lines unknown at plan time, 5 subsystems) · **Parent:** BFS-36

## Goal

A maintainer runs the brainfs check run on a Mac and Docker starts one Postgres server for the
whole run, or reuses the one that already runs, instead of one container for each integration
test file. Each test file still gets its own empty-of-others database, so test isolation stays
the same, and the Docker VM no longer runs initdb and every migration once per file.

**Fails if:**

- a check run still starts a `pgvector/pgvector:pg17` container for each integration test file.
- a check run in one worktree breaks a check run that is active in another worktree.
- a test file sees a row that another test file wrote.

**Prototype:** skipped. The change has no reviewable surface: it changes test setup only, and no
person sees or calls anything new on the SDK, the gateway or the CLI.

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Maintainer | none (a local shell with Docker) | J1 Run the integration suite on one server |

Starting state of every scenario: Docker runs on the machine, the CLI and the native addon are
built (`node scripts/rust-gate.mjs build`), and `BRAINFS_TEST_PG_URL` is unset. A `Given` of a
scenario replaces the part of the starting state that it names.

## Surfaces

| Job | Node SDK | Mount Gateway | CLI and Mount |
|---|---|---|---|
| J1 Run the integration suite on one server | no change | no change | no change |

The tests call the SDK, the gateway and the CLI as before, against a per-file database URL. The
setup calls `brainfs migrate --with-search` once per migration set; the CLI does not change. Every
scenario of this plan runs against the test setup, with no surface tag.

## Maintainer

### J1 Run the integration suite on one server

When I run the check run or the release cut, I want the integration suite to use one Postgres
server, so Docker does not start, initialize and migrate a server for every test file and the
Docker VM stays usable for other work.

#### R1 One server for each run

When the integration project starts and no server is named (R6), the setup must start the
container `brainfs-test-pg` (K2) from `pgvector/pgvector:pg17` (K3), or reuse it when it already
runs or restart it when it is stopped, and every integration test file must get its database on
that server. The setup must not remove `brainfs-test-pg` at the end of a run, because a run in
another worktree may use it. No integration test file may start its own Postgres container, and
no Rust test may start one.

**Scope:** each `.test.ts` file under `tests/integration/`, at any depth, and each `.rs` file
under `crates/`. The 7 files that need a database get it from the helper: `vfs-and-gateway`,
`blob-pins`, `blob-pins-migrate`, `blob-pins-probes`, `perf-and-battle`, `cloud-sandboxes`
and `mount-auto-save`. The guard reads the literal forms: a source that holds the image name
`pgvector/pgvector` and the string `"run"`, and the text `TEST_DATABASE_URL`. Out: a container
start or a variable read built from constants or a wrapper, which review covers (D5) · the files
of `tests/integration/helpers/`, which are the setup itself (R2) · `blob-pins-bench.test.ts`,
which asks for no database and calls a benchmark script that keeps its own server, as the cloud
benchmark of `cloud-sandboxes.test.ts` does (D2).

```gherkin
@AC1 @unit
Scenario: No test file starts its own Postgres container
  Given every .test.ts file under tests/integration/ and every .rs file under crates/
  When the guard scans them
  Then no file outside tests/integration/helpers/ holds "pgvector/pgvector" in a docker "run" argument list
  And no file outside tests/integration/helpers/ holds the text TEST_DATABASE_URL

@AC2 @integration
Scenario: A second setup reuses the running server
  Given the container "brainfs-test-pg" runs
  When the setup runs a second time
  Then it returns the same container id and the same admin URL
  And the container's start time is unchanged
```

#### R2 Migrate once into a template

When the setup runs, it must migrate one template database for the current set of migration
files, with search, and build it only when no complete template for that set exists. A template
is complete when it is marked as a template, refuses connections, and its database comment lists
the version of every file in `migrations/`, which the setup writes only after it read the same
versions from the template's `fs_schema_migrations`. If the built CLI
installs fewer versions than the files, then the setup must fail with a message that names the
missing versions and says to rebuild, and must not mark the template.

**Scope:** every `.sql` file in `migrations/` (4 at the baseline), and every file database that
a test file asks for without `empty`. Out: an empty database (R4) · a CLI built from other bytes
of the same migration files, which `pnpm test:all` rules out by building the CLI from the same
tree first (D4).

```gherkin
@AC3 @unit
Scenario: The template name follows the bytes of the migration files
  Given the migration files of the baseline
  When one byte of one migration file changes
  Then the template name changes
  And the same files in the same order give the same template name

@AC4 @integration
Scenario: A file database holds every migration
  Given the template for the current migration files exists
  When a test file asks for a database
  Then its fs_schema_migrations lists 20261206060000_brainfs_core, 20261206060001_brainfs_search, 20261206221023_perf_bulk_ops and 20261207101551_blob_pins
  And its name starts with "brainfs_t_"

@AC5 @integration
Scenario: A CLI older than the migration files fails the setup
  Given a migrator that installs every version except 20261207101551_blob_pins
  When the setup builds a new template
  Then it fails with a message that names 20261207101551_blob_pins and "rebuild"
  And the template is not marked as a template
```

#### R3 Each file gets its own database

When a test file asks for a database, the helper must create a new database for that file only
and return its URL. When the file ends, the helper must drop that database, also while a
connection to it stays open, and a drop of a database that is already gone must succeed.

**Scope:** each call of `startTestPostgresContainer` from a `beforeAll` of an integration test
file, and the `afterAll` of that file. Out: the databases that a test makes inside its own file
database's server (`blob-pins-migrate` rows), which take a name from the same generator so the
sweep finds them (R7).

```gherkin
@AC6 @integration
Scenario: Two files never see each other's rows
  Given test file A and test file B each got a database
  When file A writes the workspace "kernos" with the file "notes.md"
  Then file B lists no workspace "kernos"
  And the two URLs name two different databases

@AC7 @integration
Scenario Outline: The database goes away with its file
  Given a test file database <state>
  When the helper drops the database
  Then the drop succeeds
  And pg_database has no row with that name

  Examples:
    | state                                  |
    | with an open BrainFs handle on it      |
    | that another drop already removed      |
```

#### R4 An empty database where a test needs one

Where a test file asks for an empty database, the helper must create it from `template0`, so it
holds no brainfs object even when `template1` of the server holds some, and the test can build
an old schema or apply the migration files itself.

**Scope:** the 2 files that ask for `empty`: `blob-pins-migrate` (it builds a 0.1.0 schema) and
`blob-pins-probes` (it applies the tree's SQL files itself). Out: none.

```gherkin
@AC8 @integration
Scenario Outline: The kind of database a file asks for
  Given the template for the current migration files exists
  And template1 of the server holds a table named fs_blobs
  When a test file asks for a database with empty set to <empty>
  Then the table fs_blobs is <present>
  And fs_schema_migrations is <migrations>

  Examples:
    | empty | present | migrations |
    | false | present | present    |
    | true  | absent  | absent     |
```

#### R5 Test-only server settings

When the setup starts `brainfs-test-pg`, it must run it with `fsync=off`,
`synchronous_commit=off` and `full_page_writes=off` (K4). If a reused `brainfs-test-pg` runs with
any of them on, then the setup must fail with a message that says to run
`docker rm -f -v brainfs-test-pg`. Where the server is named by the environment (R6), the setup
must not read or change its settings.

```gherkin
@AC9 @integration
Scenario Outline: The server the setup owns writes less to disk
  Given the setup started or reused "brainfs-test-pg"
  When a test reads the setting <name>
  Then it is "off"

  Examples:
    | name               |
    | fsync              |
    | synchronous_commit |
    | full_page_writes   |

@AC19 @integration
Scenario: A reused server with a setting on fails the setup
  Given a session of the server in which synchronous_commit is on
  When the setup checks the settings of a server it owns
  Then it fails with a message that names "synchronous_commit=on" and "docker rm -f -v brainfs-test-pg"
```

#### R6 A server named by the environment

When `BRAINFS_TEST_PG_URL` (K5) holds a URL, the setup must use that server for the template and
the file databases, and the setup and the helper must not call Docker. `TEST_DATABASE_URL` is its
older name, read only when `BRAINFS_TEST_PG_URL` is unset or empty in the same source; the process
environment comes before `.env.test.local`, so a process `TEST_DATABASE_URL` wins over a file
`BRAINFS_TEST_PG_URL`. If that server does not answer within 60 seconds (K6), with each
attempt bounded to 5 seconds, or its URL does not parse, then the setup must fail with a message
that holds no password.

**Scope:** the two variable names, each from the process environment or `.env.test.local`, and
an empty value, which counts as unset. Out: Docker work of a test that is not Postgres (the
gateway containers of `mount-auto-save`, the benchmark scripts) (D2).

```gherkin
@AC10 @integration
Scenario: The setup uses a server it did not start
  Given BRAINFS_TEST_PG_URL names a running Postgres server
  When the setup runs with a Docker runner that records each call
  Then it creates the template and a file database on that server
  And the runner recorded no call

@AC11 @integration
Scenario Outline: A server that does not answer fails with a safe message
  Given BRAINFS_TEST_PG_URL is <url>
  When the setup runs
  Then it fails with a message that contains <shown>
  And the message does not contain "s3cret"

  Examples:
    | url                                                | shown                |
    | "postgres://postgres:s3cret@127.0.0.1:1/postgres"  | "127.0.0.1:1"        |
    | "postgres://postgres:s3cret@[bad/postgres"         | "BRAINFS_TEST_PG_URL" |

@AC12 @unit
Scenario Outline: Which variable names the server
  Given the process environment holds <process> and .env.test.local holds <file>
  When the setup resolves the server
  Then it uses <result>

  Examples:
    | process                                          | file                         | result   |
    | BRAINFS_TEST_PG_URL=postgres://a/x               | TEST_DATABASE_URL=postgres://b/x | postgres://a/x |
    | BRAINFS_TEST_PG_URL= and TEST_DATABASE_URL=postgres://c/x | nothing             | postgres://c/x |
    | nothing                                          | BRAINFS_TEST_PG_URL=postgres://d/x | postgres://d/x |
    | TEST_DATABASE_URL=postgres://e/x                 | BRAINFS_TEST_PG_URL=postgres://f/x | postgres://e/x |
    | nothing                                          | BRAINFS_TEST_PG_URL="postgres://g/x" | postgres://g/x |
    | nothing                                          | nothing                      | Docker   |
```

#### R7 Leftovers of a crashed run

When the setup runs, it must drop each database that the setup's role owns, whose name is a file
database name (`brainfs_t_<epoch seconds>_<8 hex>`), and whose epoch is more than 6 hours (K1) before the
clock of the machine that runs the setup, and it must keep every other database. If a template
exists that is not complete (R2), then the setup must build it again.

**Scope:** databases that the setup's role owns and whose whole name matches
`brainfs_t_<10 digits>_<8 lowercase hex>`. Out: a database of another role (R6) · every other database of the server; the age sweep never drops a template, and R2 rebuilds an incomplete one (D3) · a run paused for more
than 6 hours, which loses its databases (D3).

```gherkin
@AC13 @integration
Scenario Outline: Only an old file database is swept
  Given the server holds the database <name>
  When the setup runs
  Then that database is <state>

  Examples:
    | name                                          | state   |
    | a file database name 7 hours old              | dropped |
    | a file database name 1 hour old               | kept    |
    | "t_1700000000_abcdef12"                       | kept    |
    | "brainfs_t_1700000000_abcdef12_extra"         | kept    |
    | a file database name 7 hours old that another role owns | kept |

@AC14 @integration
Scenario Outline: An incomplete template is built again
  Given a template database for the current migration files that <state>
  When the setup runs
  Then the template is marked as a template and refuses connections
  And a file database from it lists every migration version

  Examples:
    | state                                       |
    | is not marked as a template                 |
    | is marked as a template and allows connections |
    | is marked, refuses connections and its comment lacks 20261207101551_blob_pins |
```

#### R8 Two runs at once

While two runs use the same server, each run must pass: the template must be built one time, and
a run must not drop a database younger than K1 that the other run uses.

**Scope:** two setups against one server, through the same URL or through URLs that name
different databases of it; both take the lock in the server's `postgres` database. Out: a run older
than K1 (R7) · a lock session that drops while its migration runs, after which the other setup
rebuilds and the first fails with the server's error (D3).

```gherkin
@AC15 @integration
Scenario: Two setups at once build one template
  Given no template exists for a new set of migration files
  When two setups for that set run at the same time, one through the database "postgres" and one through a file database of the server
  Then both return the same template name
  And the migrator ran one time
```

#### R9 The timing file runs alone

While `perf-and-battle` runs, no other integration test file of the run may use the server: the
integration project must run its files one at a time and name the shared setup.

**Scope:** the project named "integration" of the resolved config that `vitest.config.ts`
exports. Out: the "unit" project, which uses no database (D2) · a run in another worktree on the
same server, which changes no budget of `perf-and-battle`: they count wire round trips (D4).

```gherkin
@AC16 @unit
Scenario: The integration project runs files one at a time
  Given the config object that vitest.config.ts exports
  When the guard reads the project named "integration"
  Then its fileParallelism is false
  And its globalSetup is ["tests/integration/helpers/global-setup-postgres.ts"]
```

## Always

#### R10 CI runs the same setup

When the checks workflow runs on a pull request, it must run the shared-server test file against
a Postgres service named by `BRAINFS_TEST_PG_URL`, with the same setup code as a local run, on a
pull request, on a push to dev or main, and when the release workflow calls it. The scenarios
that need the container the setup owns (AC2, AC9) must skip there, and every other scenario of
the file (AC4 to AC8, AC10, AC11, AC13 to AC15, AC19) must run on the service, and each scenario that builds a template
uses its own template name, so none changes the template of the run.

**Scope:** `tests/integration/shared-postgres.test.ts` in the `verify` job. Out: the other
integration files (Q1).

```gherkin
@AC17 @integration
Scenario: CI proves the external-server path
  Given the checks workflow of the pull request
  When the verify job runs
  Then the step "integration (shared Postgres)" runs tests/integration/shared-postgres.test.ts with BRAINFS_TEST_PG_URL set to the service
  And the step passes
```

#### R11 Docker load of a check run

When the maintainer runs the integration project with no other run active on the machine, the
setup and the test files must start at most 1 container from `pgvector/pgvector:pg17`.

**Scope:** container starts of the image during the run. Out: the benchmark calls of
`blob-pins-bench.test.ts` and `cloud-sandboxes.test.ts`, which the run excludes for the count (D2).

```gherkin
@AC18 @host
Scenario: A run starts at most one Postgres container
  Given "docker events" records container starts of the image pgvector/pgvector:pg17
  And no other brainfs run is active on the machine
  When the maintainer runs the integration project without blob-pins-bench.test.ts and the cloud benchmark tests
  Then at most 1 start of a container whose name begins with "brainfs-" is recorded
  And with brainfs-test-pg already running, 0 such starts are recorded
```

## Docs and changelog

**Changelog:** none, internal.

**Docs:** no change. The header comment of `tests/integration/helpers/global-setup-postgres.ts`
says how to reuse, reset (`docker rm -f -v brainfs-test-pg`) and point the suite at another
server (`BRAINFS_TEST_PG_URL`).

## Constraints

- **K1 Stale file database:** more than 6 hours old. Source: Planner's call (the longest file,
  `blob-pins-bench`, has a 41-minute deadline; 6 hours leaves room for a slow run).
- **K2 Container name:** `brainfs-test-pg`. Source: the ask.
- **K3 Image:** `pgvector/pgvector:pg17`. Source: every existing test container.
- **K4 Test-only settings:** `fsync=off`, `synchronous_commit=off`, `full_page_writes=off`.
  Source: the ask.
- **K5 Environment variable:** `BRAINFS_TEST_PG_URL`. Source: the ask.
- **K6 Ready timeout:** 60 seconds. Source: the longest wait of the current helpers
  (`perf-and-battle`).

## Assumptions

- `pnpm test:all` runs `cargo test --workspace` (`rust-gate.mjs test`), and `pnpm
  test:integration` runs `cargo test --workspace --tests`; neither starts a container. One Rust test reads Postgres: `bfs_8_ac4_postgres_store_direct` in
  `crates/brainfs-core/src/lib.rs`, marked `#[ignore]`, which `vfs-and-gateway.test.ts` runs with
  `BRAINFS_AC4_TEST_DB_URL` set to its own database. Checked: `grep -rn
  "docker\|postgres://\|DATABASE_URL\|TEST_DB_URL" crates`.
- CI runs no integration test today; `checks.yml` runs lint, type-check, Rust check and
  `pnpm test:unit`. Checked: `.github/workflows/checks.yml`.
- Postgres 17 allows `CREATE DATABASE ... TEMPLATE` from a database with
  `ALLOW_CONNECTIONS false`; `DROP DATABASE ... WITH (FORCE)` ends open connections of a role
  that owns the database; advisory locks are local to the database of the session. Checked: the
  PostgreSQL 17 manual (CREATE DATABASE, DROP DATABASE, Advisory Locks).
- `brainfs migrate` installs the migrations that `crates/brainfs-core/src/store.rs` embeds at
  build time, not the files on disk. Checked: `migration_steps` in `store.rs`. R2 compares them.
- `vitest` 5 supports a `globalSetup` per project and `provide` / `inject` of a value from it.
  Checked: `node_modules/vitest` types (`TestProject.provide`, `inject`).
- The integration project already runs files one at a time (`fileParallelism: false`). Checked:
  `vitest.config.ts`.

## Decisions

- **D1** (made): One Postgres server for each run, a template database migrated once, and one
  database for each test file. Decided: Nico, in the task ("Per test file the helper keeps its
  name but runs CREATE DATABASE t_<uuid> TEMPLATE brainfs_template").
- **D2** (made): The benchmark scripts keep their own containers, and the `mount-auto-save`
  gateway containers stay: they are not test-file Postgres servers. Decided: planner, inside the
  ask's scope ("Each integration test file starts its own ... container").
- **D3** (made): Templates are kept until the maintainer resets the server, and a run paused for
  more than K1 loses its databases. Decided: planner (a template is about 10 MB, and a sweep that
  drops a template can break a run in another worktree on other migrations).
- **D4** (made): The suite trusts that `pnpm test:all` built the CLI from the same tree, and a
  run in another worktree may share the server while `perf-and-battle` runs. Decided: planner
  (the tests load the addon of the same build, and the battle budgets count round trips, not
  time).
- **D5** (made): Limits the suite accepts, because the server serves tests only and a failure is
  loud: an indirect container start or variable read that the AC1 guard cannot see is a review
  finding, not a guard hit; a lost answer of `docker run`, `docker start` or `CREATE DATABASE` is reconciled by the
  next inspect or by the sweep after K1, not at once; a crash between the migrate and the marker
  migrates the same files again on the next setup; a direct vitest run with a CLI older than the
  migration files is the maintainer's to rebuild (D4); a stalled handshake may pass K6 by one
  attempt bound; `release-preflight.mjs` reads the first assignment of a name where the setup
  reads the last; the reuse of a stopped container with a setting on has no scenario; the external
  server must hold `vector` and `pgcrypto`; the `pgvector/pgvector:pg16` lookups of
  `vfs-and-gateway` stay as they are (outside this goal); `.braingrid/plans/BFS-33.md` stays the
  record of that plan. Decided: planner.
- **Q1** (open): Should CI also run the other Postgres-only integration files
  (`vfs-and-gateway`, `blob-pins*`, `perf-and-battle`) on the service? Recommendation: not in
  this plan, because BFS-33 D4 keeps those suites on the local check run and they add CI minutes.
  Default: CI runs `shared-postgres.test.ts` only (R10).
- **Q2** (open): The ask says the setup "exports BRAINFS_TEST_PG_URL" and that the Rust tests
  "read the same BRAINFS_TEST_PG_URL". The plan hands the server to the files with vitest
  `provide`, keeps `BRAINFS_TEST_PG_URL` as the input that names another server, and leaves the
  one Rust Postgres probe on `BRAINFS_AC4_TEST_DB_URL`, which `vfs-and-gateway` sets to its own
  file database. Recommendation: keep this, because `package.json` runs cargo after vitest exits
  (no export reaches it), no Rust test starts a container, and a server-level URL would put the
  probe on a shared database. Default: as planned.
- **Q3** (open): The ask names the template `brainfs_template` and the file databases
  `t_<uuid>`. The plan uses `brainfs_tpl_<hash12>` and `brainfs_t_<epoch>_<hex8>`.
  Recommendation: keep the plan's names, because two worktrees on different migrations share one
  server, and the sweep needs the age and a prefix no other database has. Default: as planned.

## Technical design

### Approach

A new `globalSetup` of the vitest integration project
(`tests/integration/helpers/global-setup-postgres.ts`) resolves the server once per run:

1. It resolves the server URL (R6): `BRAINFS_TEST_PG_URL`, then `TEST_DATABASE_URL`, from the
   process environment and then `.env.test.local`. With one, it calls no Docker.
2. Otherwise it runs `docker inspect brainfs-test-pg`: a container without the label
   `brainfs.test-pg=1` fails the setup with the reset command; running → reuse; stopped → `docker start`;
   absent → `docker run -d --name brainfs-test-pg --label brainfs.test-pg=1 -e
   POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=postgres -p 127.0.0.1::5432
   pgvector/pgvector:pg17 -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c
   max_connections=500 -c track_activity_query_size=8192`. A name conflict from a parallel
   `docker run`, or a failed `docker start` after which the container runs, falls back to reuse, and it retries `docker port` until the port is published
   (K6). The admin URL is `postgres://postgres:postgres@127.0.0.1:<port>/postgres`.
3. It waits for `SELECT 1` through `pg`, each attempt bounded to 5 seconds (K6), and on a server
   it owns checks the three settings (R5).
4. It sweeps file databases older than K1 by the epoch in their name (R7).
5. On a session to the server's `postgres` database (advisory locks are local to a database), it
   takes `pg_advisory_lock` on the template name, and builds `brainfs_tpl_<sha256 of the
   migration files, 12 hex>` when no complete one exists: drop an incomplete one, `CREATE
   DATABASE`, run `target/debug/brainfs migrate --with-search --database-url <template>` (a
   subprocess, so no pool stays connected), compare `fs_schema_migrations` with the files (R2),
   then `ALTER DATABASE ... IS_TEMPLATE true ALLOW_CONNECTIONS false` and `COMMENT ON DATABASE`
   with the versions. An unmarked template from a crashed setup is dropped and migrated again.
6. It calls `project.provide("brainfsTestPg", { adminUrl, containerId, template })`. Teardown
   does nothing to the server.

`startTestPostgresContainer({ empty? })` in `tests/integration/helpers/postgres-container.ts`
keeps its name (D1) and becomes async: it reads the injected value, runs `CREATE DATABASE
brainfs_t_<epoch>_<hex8> TEMPLATE <template>` (`TEMPLATE template0` when `empty`), and returns
`{ containerId, url, dbName }`. The template itself is created from `template0`. `dropTestDatabase(db)` runs `DROP DATABASE IF EXISTS ... WITH
(FORCE)`. `runTestPsql(db, sql, args)` replaces the `docker exec ... psql -d brainfs_test` calls of
`vfs-and-gateway` and `perf-and-battle`: `docker exec` with `-d <dbName>` when the setup owns the
container, host `psql <url>` otherwise.

Each of the 7 files with a database (`vfs-and-gateway`, `blob-pins`, `blob-pins-migrate`,
`blob-pins-probes`, `perf-and-battle`, `cloud-sandboxes`, `mount-auto-save`) drops its own
`startTestPostgresContainer` copy, its `TEST_DATABASE_URL` branch and its `docker rm`, calls the
helper in `beforeAll` and `dropTestDatabase` in `afterAll`. `blob-pins-migrate` and
`blob-pins-probes` ask for `empty` (R4). `blob-pins-migrate` names its row databases with the
same generator and creates them from `template0`, so a crash leaves nothing the sweep misses. The
`migrate: true` opens and CLI `migrate` calls of the other files stay: on a clone they read
`fs_schema_migrations` and apply nothing. `vfs-and-gateway` loses its `docker
ps --filter ancestor=pgvector/pgvector:pg17` fallback.

Planner's call: the setup hands the server to the test files through vitest `provide` /
`inject`, not by exporting `BRAINFS_TEST_PG_URL` (`package.json` runs cargo after vitest exits,
so no export reaches it, and no Rust test needs it: the one Rust Postgres probe gets its file's
own database URL from `vfs-and-gateway`, which keeps isolation). `BRAINFS_TEST_PG_URL` is the
input that names another server.
Planner's call: the names are `brainfs_tpl_<hash12>` and `brainfs_t_<epoch>_<hex8>`, not the
literal `brainfs_template` and `t_<uuid>` of the ask (two worktrees on different migrations share
one server, and the sweep needs the age and a prefix no other database has).
Planner's call: `perf-and-battle` runs on its own file database on the shared server, not on its
own container (the integration project runs one file at a time, so no other file loads the server
while it measures; its budgets count wire round trips, not time).
Planner's call: keep `TEST_DATABASE_URL` as an older name of `BRAINFS_TEST_PG_URL` (a maintainer's
`.env.test.local` keeps working; `release-preflight.mjs` reads both, in the same order).
Planner's call: migrate the template through the built CLI, not `BrainFs.open` (a `BrainFs`
handle keeps its pool open until it is collected, and `CREATE DATABASE ... TEMPLATE` refuses a
template with a connection).
Planner's call: the guard of AC1 reads literal forms only; an indirect container start is a
review finding, not a guard hit (a parser of every wrapper costs more than the 7 files it guards).
Planner's call: one host and one role use an external server (two hosts disagree on the clock of
the sweep, and a second role cannot rebuild a template that the first owns).
Planner's call: a missing `fs_schema_migrations` after the migrate fails with the same rebuild
message as a missing version; a lost `docker run` answer is reconciled by the next inspect, which
starts a created container.
Planner's call: AC8 adds and removes a probe table in `template1`, which no code of the suite
clones (every create names `template0` or a brainfs template); a crash leaves only that table.
Planner's call: the messages of the setup remove the password of the URL and any `password`
query parameter.
Planner's call: CI adds a `pgvector/pgvector:pg17` service to the `verify` job and one step after
`pnpm test:unit` that runs `tests/integration/shared-postgres.test.ts` (R10, Q1). The header
comment of `checks.yml` says this step needs no Docker Desktop, so BFS-33 D4 still holds for the
other suites; the order comment of `release.yml` names the new step. `.braingrid/plans/BFS-33.md`
stays as written: it is the record of that plan.

```mermaid
sequenceDiagram
  participant V as vitest (integration project)
  participant G as global-setup-postgres
  participant D as Docker / brainfs-test-pg
  participant F as test file
  V->>G: setup(project)
  G->>D: inspect / start / run (or BRAINFS_TEST_PG_URL)
  G->>D: sweep brainfs_t_* older than 6 h
  G->>D: advisory lock, build brainfs_tpl_<hash> once (brainfs migrate)
  G-->>V: provide({adminUrl, containerId, template})
  F->>D: CREATE DATABASE brainfs_t_<epoch>_<hex> TEMPLATE brainfs_tpl_<hash>
  F->>D: tests
  F->>D: DROP DATABASE IF EXISTS brainfs_t_... WITH (FORCE)
```

### Data and state

No product schema change. Test state on the server: one template database for each set of
migration files (`brainfs_tpl_<hash12>`, kept, D3), and one database for each
running test file (`brainfs_t_<epoch>_<hex8>`, dropped at the end of its file, or by the sweep after K1).

### Contracts

No product contract changes. Test-only contract:

```ts
// tests/integration/helpers/postgres-container.ts
export interface TestDatabase { containerId: string | null; url: string; dbName: string }
export function startTestPostgresContainer(opts?: { empty?: boolean }): Promise<TestDatabase>;
export function dropTestDatabase(db: TestDatabase | null): Promise<void>; // IF EXISTS, WITH (FORCE)
export function runTestPsql(db: TestDatabase, sql: string, extraArgs?: string[]): string;
export function removeContainer(containerId: string): void; // unchanged, for non-Postgres containers
```

Environment: `BRAINFS_TEST_PG_URL` = a Postgres URL of a role that may `CREATE DATABASE`, connect
to the `postgres` database and `CREATE EXTENSION vector`, for example
`postgres://postgres:postgres@localhost:5432/postgres`, on a server with the `vector` and
`pgcrypto` extensions, used by one host and one role. `vfs-and-gateway` and `perf-and-battle`
also need a host `psql` on that path.

### Service boundaries

Test code only: `tests/integration/helpers/`, the integration test files, `vitest.config.ts`,
`scripts/release-preflight.mjs` and `.github/workflows/checks.yml`. No crate and no package source
changes.

### Replace or coexist

Replace. The 5 private `startTestPostgresContainer` copies (in `vfs-and-gateway`, `blob-pins`,
`blob-pins-migrate`, `blob-pins-probes`, `perf-and-battle`) and the per-file container of the
shared helper are removed. The benchmark scripts keep their own containers (D2).

### UI library

no UI surface.

### Events

none. No user action is added.

### Proof needs

none. Every write goes to the local `brainfs-test-pg` server or the CI service, and the tests drop
what they create.

### Rollout

none. The change ships with the merge; the first local run after it creates `brainfs-test-pg`.

### Files

modify:

- `vitest.config.ts`: `globalSetup` of the integration project.
- `tests/integration/helpers/postgres-container.ts`: per-file database, drop, psql.
- `tests/integration/vfs-and-gateway.test.ts`
- `tests/integration/blob-pins.test.ts`
- `tests/integration/blob-pins-migrate.test.ts`
- `tests/integration/blob-pins-probes.test.ts`
- `tests/integration/perf-and-battle.test.ts`
- `tests/integration/cloud-sandboxes.test.ts`
- `tests/integration/mount-auto-save.test.ts`
- `scripts/release-preflight.mjs`: accept `BRAINFS_TEST_PG_URL`, in the order of R6.
- `.github/workflows/checks.yml`: the Postgres service and the step of R10.
- `.github/workflows/release.yml`: the order comment.
- `.braingrid/actors.md`: the Maintainer actor.

create:

- `tests/integration/helpers/global-setup-postgres.ts`
- `tests/integration/shared-postgres.test.ts`: AC2, AC4 to AC11, AC13 to AC15, AC19 (AC17 in CI).
- `tests/unit/shared-postgres-guard.test.ts`: AC1, AC3, AC12, AC16.

## Record

- Agent: Claude Code. Session ID: 35179e32-2ac4-4c53-a20f-b251a8d8efe4.
- Build agent: Claude Code. Build session: 35179e32-2ac4-4c53-a20f-b251a8d8efe4.
- Baseline: `origin/dev @ af7588b8f43ae4b227672d30738b80edff2a3e08 fetched 2026-12-11T18:36Z`.
- Inputs checked: empty → AC8, AC12 · stale → AC13 · concurrent → AC15 · partial failure → AC5,
  AC14 · malformed or unreachable → AC11 · repeated drop → AC7 · another file's data → AC6 ·
  huge: not a new input (the existing `perf-and-battle` 6,000-file test runs on its file
  database).
- Plan review: P1 → Planner's call · P2 → D5 · P3 → R1 · P4 → not a problem (Biome writes every string with double quotes, and the guard reads the literal form) · P5 → Q2 · P6 → D5 · P7 → not a problem (on a clone the migrate runs IF NOT EXISTS DDL and applies no migration body) · P8 → R2 · P9 → D5 · P10 → AC7 · P11 → not a problem (BRAINFS_TEST_PG_URL names a server for tests; a foreign session, a prepared transaction or a slot fails the drop with the server's own error) · P12 → Planner's call · P13 → R3 · P14 → R5 · P15 → D5 · P16 → D5 · P17 → D5 · P18 → D5 · P19 → AC13 · P20 → not a problem (only the setup writes the comment, and only after it read every version from the ledger) · P21 → AC15 · P22 → D3 · P23 → AC16 · P24 → AC17 · P25 → D5 · P26 → not a problem (AC18 is a measurement on a quiet machine, recorded as evidence, not a guard) · P27 → R11 · P28 → Q2 · P29 → Q2 · P30 → R3 · P31 → R4 · P32 → R7 · P33 → R8 · P34 → R1 · P35 → Planner's call · P36 → Planner's call · P37 → D5 · P38 → D5 · P39 → Planner's call · P40 → R8 · P41 → R9 · P42 → not a problem (Assumptions name which command runs which cargo test) · P43 → Q3 · P44 → Planner's call · P45 → AC1 · P46 → Planner's call · P47 → not a problem (a ledger with more versions than the files needs a CLI built from a newer tree) · P48 → not a problem (32 random bits per second of a run) · P49 → Planner's call · P50 → Planner's call · P51 → R7 · P52 → Planner's call · P53 → Planner's call · P54 → not a problem (a run that overrides fileParallelism opts out of R9) · P55 → R10 · B1 → Q2 · B2 → D3 · B3 → Q3 · B4 → R6 · B5 → R11 · B6 → Q1 · B7 → Q2 · B8 → Q3 · B9 → D4 · B10 → Planner's call · B11 → R10 · B12 → Q2 · B13 → Q3 · B14 → Q1 · B15 → Planner's call · B16 → R11

## Tree

| ID | Title | Touches | Files Δ | New | Needs | Proves |
|---|---|---|---|---|---|---|
| BFS-37 | Every integration test file gets its own database on one shared Postgres server | tests/integration, scripts, .github/workflows, vitest.config.ts | 13 modify | 3 | none | AC1 to AC19 |

Scenario → child: AC1, AC2, AC3, AC4, AC5, AC6, AC7, AC8, AC9, AC10, AC11, AC12, AC13, AC14,
AC15, AC16, AC17, AC18, AC19 → BFS-37. Files, Surfaces (no change), Events (none) and the
changelog (none, internal) → BFS-37.

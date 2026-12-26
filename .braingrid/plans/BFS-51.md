# BFS-51: Fault runs, POSIX cases and a test kit prove brainfs keeps its guarantees under failure

**Type:** feature · **Size (predicted):** large (T3: computed by kit review-tier) · **Parent:** BFS-51

## Goal

A maintainer of brainfs learns of a write lost to a dropped reply, a failed object upload, a
killed connection, a POSIX difference on the Linux mount, a gap between the SQL and Rust copies of
one rule, a table or function outside the row policy, or a bad order of saves and catch-ups on a
mount, before a user does. An application developer gets `@braingrid/brainfs/testing` to run the
same model, fault wrappers and `fsck` against their own code, and one page that says what
brainfs guarantees and what it does not.

**Fails if:**

- a fault at a commit point loses an acknowledged write, or leaves a file that names a missing
  object, and the check run stays green.
- a POSIX case that the docs call supported fails on the Linux mount and the check run stays green.
- a new tenant table or `app_*` function can ship with no row policy and no probe.
- `@braingrid/brainfs` gains a runtime dependency, or the testing subpath accepts a gateway token.
- the added tests push `verify:unit` or `verify:integration` past the limits of R13.

**Prototype:** Open the prototype → https://app.radial.build/p/braingrid/BFS-51/40d538bf-8a13-4cce-b185-78b5d749822f · contracts and docs only (the
`@braingrid/brainfs/testing` API, the guarantees page, the POSIX table and the changelog card),
so no critic.

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Maintainer | none (local Docker Postgres and the FUSE3 container) | J1 Inject faults at the commit points · J2 Check the Linux mount against POSIX · J3 Keep the SQL and Rust twins in step · J4 Keep every table and function under the row policy · J5 Explore save and catch-up orders on a mount |
| Application Developer | none (their own local Postgres) | J6 Test my application against the guarantees of brainfs |

Starting state of every scenario: the shared test Postgres of the integration project
(`tests/integration/helpers/global-setup-postgres.ts`) with the real migrations, one database a
test file, and the demo workspace `kernos`. A mount scenario also has the FUSE3 container of
`tests/integration/mount-auto-save.test.ts` (alpine 3.20, `/dev/fuse`, root, the static Linux
binary). A `Given` replaces the part it names.

An agent that runs commands in a mount acts for the person who started it. It is a surface
caller, not an actor.

## Surfaces

| Job | Node SDK | Mount Gateway | CLI and Mount |
|---|---|---|---|
| J1 Inject faults at the commit points | `faultyDbAdapter`, `faultyObjectStore` of `@braingrid/brainfs/testing` · AC1 | no change | no change |
| J2 Check the Linux mount against POSIX | no change | no change | `brainfs mount` on Linux FUSE3: flush, fsync, rename flags · AC7, AC9 |
| J3 Keep the SQL and Rust twins in step | `claimPaths`, `writeSymlink`, `commit` on two stores · AC11 | no change | no change |
| J4 Keep every table and function under the row policy | no change | no change | no change |
| J5 Explore save and catch-up orders on a mount | no change | no change | `brainfs mount` background saves · AC17 |
| J6 Test my application against the guarantees | `@braingrid/brainfs/testing` · AC19, AC21 | no change | no change |

## Maintainer

### J1 Inject faults at the commit points

When I change the commit path, I want generated runs that drop a reply, fail an object upload or
kill the connection at each commit point, so a lost or half-written commit shows as a short
replayable case.

#### R1 A fault at a commit point never loses an acknowledged write

The app must run generated turns through `faultyDbAdapter` and `faultyObjectStore`, with the fault
schedule part of the generated case (so a shrink replays the same faults), inject the faults of K1
at their points on the final commit of a turn, and retry each failed commit once as the exact
replay (same session, turn, checkpoint sequence and message). The generated operations include
the delete or overwrite of a 300,000-byte file and `gc` (`gcBlobs(0)`: `app_gc_prune_and_collect` prunes the history to
the head, so change rows of older commits no longer hold a blob; the GC lease is ended as in R2), so a blob a run frees is collected in the same run and
`object:delete` occurs; `gc` changes no live file in the model. The model takes each commit outcome
as one of: ok (apply), refused with a code (no effect), or unknown (a fault hid the reply). Before
the next operation, the runner resolves an unknown outcome from the commit list of the workspace
(`commitsSince`): the commit is applied in the model if and only if the list holds it. After every
operation the state the workspace reads must equal the model state. A commit that the client saw
succeed, or that the replay returned with `idempotent: true`, must be in the state.

**Scope:** the faults of K1 on the final commit of a turn; the runs of K2; each run on its own
workspace `kernos-fault-<n>` with a quota of 1 MiB; writes of 1,024 and of 300,000 bytes, so the
inline and the object path both run; across the 60 runs, at least 3 injected faults of each point
of K1 (the test counts them and fails below 3). Out: faults on `checkpoint` (its retry picks a new
sequence, `crates/brainfs-core/src/turn.rs` lines 1820 to 1832) and faults of the `databaseUrl`
store, whose pool is inside the SDK (D6).

```gherkin
@AC1 @integration @sdk
Scenario: Generated fault runs agree with the model on the dbAdapter store
  Given the dbAdapter store wrapped by faultyDbAdapter and faultyObjectStore
  When 60 runs of up to 12 operations inject the faults of K1 at seed 20261224
  Then every run agrees with the model after every operation
  And each point of K1 was injected at least 3 times
  And a failing run prints its seed, its shrunk operations with their faults and a replay command

@AC2 @integration @sdk
Scenario Outline: One fault at one commit point, then the exact replay
  Given a turn on kernos-fault-<case> that writes "a" with <bytes> bytes
  When the fault <fault> happens at <point>
  And the client replays the commit once when the first call failed
  Then the replay returns <replay>
  And the commit list holds <commits> commit of the turn
  And fsck reports no broken invariant

  Examples:
    | case | fault             | point                     | bytes  | replay                       | commits |
    | 1    | lost reply        | after app_commit_fs_turn  | 1024   | the first commit, idempotent | 1       |
    | 2    | lost reply        | after app_commit_fs_turn  | 300000 | the first commit, idempotent | 1       |
    | 3    | failed send       | before app_commit_fs_turn | 1024   | a new commit                 | 1       |
    | 4    | killed connection | during app_commit_fs_turn | 1024   | one commit, either way       | 1       |
    | 5    | failed object put | the put of the blob       | 300000 | a new commit                 | 1       |

@AC28 @integration @sdk
Scenario: A slow object put delays the commit and does not fail it
  Given a turn on kernos-fault-6 that writes "a" with 300000 bytes
  When the put of the blob takes 2 seconds
  Then the first commit succeeds with no replay
  And fsck reports no broken invariant

@AC29 @integration @sdk
Scenario: A lost reply and a lost replay reply still leave one commit
  Given a turn on kernos-fault-7 that writes "a" with 1024 bytes
  When the reply of the commit is lost and the reply of the replay is lost
  Then the runner resolves the outcome as applied from the commit list
  And the workspace reads "a" with the written bytes and one commit of the turn
```

#### R2 A fault never leaves a file that names a missing object

After a fault run, every digest above 256 KiB that a file row or a retained change (`sha256` or
`previous_sha256`) of the workspace names must have an `fs_blobs` row, and its storage key must be
in the object store; `fsck` must report no broken invariant. When `gcBlobs` meets a failed object
delete, the app must report the failure and keep the blob row; after the GC lease ends, the next
`gcBlobs` must remove the object and the row, unless a commit or a pin names the digest again, in
which case it must keep both and the object must be readable.

**Scope:** `fs_files.sha256`, `fs_commit_changes.sha256` and `fs_commit_changes.previous_sha256` of
the workspace; `gcBlobs` with a delete that fails once; the GC lease ended by the test as the
database owner (`UPDATE fs_blobs SET gc_locked_until = now() - interval '1 second'`), because the
lease is 60 s of database time. Out: none.

```gherkin
@AC3 @integration @sdk
Scenario: Every object a file or a retained change names is in the store after the fault runs
  Given the fault runs of AC1 are done
  When the test lists the digests above 256 KiB that the files and the retained changes name
  Then each digest has a blob row and its storage key is in the object store
  And fsck reports no broken invariant on each kernos-fault workspace

@AC4 @integration @sdk
Scenario Outline: A failed object delete in gcBlobs
  Given an unreferenced blob of 300000 bytes past its retention
  And faultyObjectStore fails the next delete
  When gcBlobs runs
  And <between>
  And the GC lease ends and gcBlobs runs again
  Then the first run reports the failed delete and keeps the blob row
  And after the second run <after>

  Examples:
    | between                                   | after                                          |
    | nothing happens                           | the object and the blob row are gone           |
    | a turn writes the same 300000 bytes again | the blob row stays and the file reads its bytes |
    | a scope pins the digest again             | the blob row stays and readPinnedBlob reads its bytes |
```

### J2 Check the Linux mount against POSIX

When I change the mount, I want fsx and a pjdfstest subset to run on the Linux FUSE3 mount, so a
POSIX difference shows as a named case, and the docs list what the mount supports.

#### R3 The POSIX report keeps supported, failed and unsupported cases apart

The app must run fsx first and then the pjdfstest groups of K3, both at the pins of K3, on a Linux
FUSE3 mount in the container. fsx must keep its good copy outside the mount (`-P /tmp/fsx-good`),
and after `brainfs flush` a second reader (the SDK on the host) must read the same bytes as that
good copy. Each pjdfstest file runs under `prove`, and its TAP output gives the file one verdict:
`pass` when the plan count matches and every assertion is `ok` (a `# SKIP` assertion counts as
ok), else `fail` (a `not ok`, a missing or short plan, or a harness exit that is not 0). Against
`tests/integration/posix/expected.json`, a file is supported (listed supported, pass), failed
(listed supported, fail), unsupported (listed unsupported with a reason of K6, fail), newly
passing (listed unsupported, pass), unlisted (no entry) or stale (an entry with no file). The test
must print the 6 counts and fail when failed, newly passing, unlisted or stale is not 0.

**Scope:** the pjdfstest groups of K3; fsx with the arguments of K3; `expected.json` with one entry
per file of the groups; the reasons of K6. Out: macOS NFSv3 and `sync --watch` (D6).

```gherkin
@AC5 @integration @cli
Scenario: The pjdfstest subset gives the six counts
  Given a FUSE3 mount of kernos-posix in the container, after fsx
  When the pjdfstest groups of K3 run
  Then the report shows the counts of supported, failed, unsupported, newly passing, unlisted and stale files
  And failed, newly passing, unlisted and stale are 0
  And each unsupported file names a reason of K6

@AC6 @integration @cli
Scenario: fsx on the mount, then a second reader sees the good copy
  Given a FUSE3 mount of kernos-fsx in the container
  When fsx runs the 3 seeds of K3
  And the test runs brainfs flush
  Then fsx reports no difference for each seed
  And the SDK reads the same bytes as /tmp/fsx-good of each seed
```

#### R4 fsync, flush and rename flags give the POSIX result

On the Linux FUSE3 mount, a write that fails on the local staging file must keep its errno on the
handle. `fsync` must call `sync_all` (or `sync_data` when `datasync` is set) and reply with the
first error of the handle or of the sync; `flush` must reply with the first error of the handle;
each reports a kept error once, then clears it; an unknown handle replies `EBADF`. `rename` with
`RENAME_NOREPLACE` must reply `EEXIST` and change nothing when the destination exists, checked
atomically by `renameat2(RENAME_NOREPLACE)` on the staging directory; `RENAME_EXCHANGE`,
`RENAME_WHITEOUT`, a combination of flags or an unknown bit must reply `EINVAL` and change
nothing. Neither callback commits to Postgres: `brainfs flush` stays the barrier.

**Scope:** `flush`, `fsync`, `write` and `rename` of `crates/brainfs-mount/src/fuse_linux.rs` and
the staging rename of `crates/brainfs-mount/src/sync_watch.rs` (line 1369); the flag values 0,
`RENAME_NOREPLACE`, `RENAME_EXCHANGE`, `RENAME_WHITEOUT`, `RENAME_NOREPLACE | RENAME_EXCHANGE`,
bit 8. Out: an injected `EIO`, since the container has no failing device (ENOSPC proves the error
path); macOS NFSv3, which has no rename flags (D6).

```gherkin
@AC7 @integration @cli
Scenario Outline: rename with a flag on the Linux mount
  Given a FUSE3 mount with the files "a" ("one") and "b" ("two")
  When a process calls renameat2("a", "b", <flag>)
  Then the call returns <result>
  And "a" reads <a> and "b" reads <b>

  Examples:
    | flag                               | result | a      | b     |
    | 0                                  | 0      | absent | "one" |
    | RENAME_NOREPLACE                   | EEXIST | "one"  | "two" |
    | RENAME_EXCHANGE                    | EINVAL | "one"  | "two" |
    | RENAME_WHITEOUT                    | EINVAL | "one"  | "two" |
    | RENAME_NOREPLACE \| RENAME_EXCHANGE | EINVAL | "one"  | "two" |
    | bit 8                              | EINVAL | "one"  | "two" |

@AC33 @integration @cli
Scenario: RENAME_NOREPLACE never replaces a destination created at the same time
  Given a FUSE3 mount with the file "a" and no "b"
  When one process creates "b" with O_EXCL while another calls renameat2("a", "b", RENAME_NOREPLACE), 200 times
  Then in each round exactly one call succeeds
  And when the create succeeded, "b" holds its bytes and "a" is unchanged

@AC8 @integration @cli
Scenario: RENAME_NOREPLACE onto a free name renames
  Given a FUSE3 mount with the file "a" and no "c"
  When a process calls renameat2("a", "c", RENAME_NOREPLACE)
  Then the call returns 0 and "c" holds the content of "a"

@AC9 @integration @cli
Scenario Outline: A full staging disk reaches the caller once
  Given a FUSE3 mount whose staging directory is a 1 MiB tmpfs
  When a process opens a file, dups the descriptor, writes 2 MiB through the first one, ignores the write errors, and calls <call> on it
  Then <call> returns ENOSPC
  And <call> on the dup, which shares the same open file and FUSE handle, returns 0

  Examples:
    | call      |
    | fsync     |
    | fdatasync |
    | close     |

@AC10 @integration @cli
Scenario: fsync and flush commit nothing to Postgres
  Given a FUSE3 mount with background saves off
  When a process writes "a", calls fsync and closes it
  Then the workspace head does not move
  And brainfs flush then commits "a"
```

### J3 Keep the SQL and Rust twins in step

When I change a glob, overlap, symlink or token rule, I want generated cases to compare the SQL
copy with the Rust copy and test the Rust parsers, so the two copies cannot drift.

#### R5 The SQL and Rust twins give the same answer

The app must generate inputs and compare, for each one, the Rust function and its SQL twin called
directly: `pattern_matches_abs_path` against `app_glob_matches`, `patterns_overlap` against
`app_patterns_overlap`, the symlink check of `resolve_symlink_rel` against
`app_is_valid_rel_symlink`. The Rust side runs in a test-only example binary of `brainfs-core`
(`twin_oracle`), which reads one JSON case a line and prints the Rust result; it ships in no
package. The app must also run the same cases end to end on the in-memory and the `dbAdapter`
stores (`claimPaths` of two sessions, a commit of a claimed path, `writeSymlink` then `commit`) and
compare the outcome codes. A difference fails with the inputs.

**Scope:** 100 cases for each of the 3 pairs (K2), over the alphabet `a`, `b`, `m`, `d`, `t`, `x`,
`/`, `*`, `**`, `?`, `.`, of up to 12 characters, paths of up to 4 segments, symlink targets of up
to 4 segments of `..`, `.` and names; inputs that the Rust normalizer refuses are kept, so the SQL
twin sees them. Out: none.

```gherkin
@AC11 @integration @sdk
Scenario: Generated cases get one answer from Rust and SQL
  Given the twin_oracle binary and the migrated database
  When 100 generated cases of each pair run at seed 20261224
  Then each case gets the same answer from the Rust function and the SQL function
  And each case gets the same outcome code on the in-memory and the dbAdapter stores

@AC12 @integration @sdk
Scenario Outline: A known twin case
  Given the in-memory store and the dbAdapter store
  When session A claims <a> and session B claims <b>
  Then both stores give <result> to session B

  Examples:
    | a    | b     | result       |
    | a/*  | a/b   | path_claimed |
    | a/** | a/b/c | path_claimed |
    | a/?  | a/bc  | ok           |
    | *.md | b.txt | ok           |
```

#### R6 Property tests hold the path and token code

The Rust tests must check over generated input:

- `normalize_rel_path`: idempotent; an `Ok` value has no `..`, no `.`, no empty segment and no
  leading `/`; any input returns `Ok` or `Err` with no panic.
- `normalize_claim_pattern`: idempotent; an `Ok` value starts with `/` and has no `..` segment; no
  panic.
- `patterns_overlap`: symmetric; true for two patterns that one generated path matches
  (`pattern_matches_abs_path`).
- tokens: a token from `mint_session_tokens` verifies with `verify_access_token_stateless` at a
  fixed time to the same workspace, read roots, write rules and expiry; the same token with one
  byte changed (the index and the new byte are generated) fails verification;
  `verify_access_token_stateless` on any string returns `Ok` or `Err` with no panic, and `Ok` only
  for a minted token; `extract_bearer_token` on any header value returns `Ok(t)` only when the
  value is `Bearer t` with `t` not empty, and never panics.

**Scope:** the functions above; 256 cases a property with the fixed seed 20261224 through
`ProptestConfig`. Out: `cargo fuzz` targets (D6).

```gherkin
@AC13 @unit
Scenario: The path and token properties hold for 256 cases each
  Given the property tests of brainfs-core and brainfs-gateway
  When cargo test runs them
  Then each property passes 256 cases at seed 20261224
  And a failure prints the shrunk input
```

### J4 Keep every table and function under the row policy

When I add a table or an `app_*` function, I want a test generated from the catalog to fail until
the policy and a cross-workspace probe cover it, so a new object cannot be forgotten.

#### R7 The catalog check covers every table and function

After the migrations with RLS on, the app must read `pg_catalog` for the schema of the migrations
and give every table one verdict: a tenant table (it has a `workspace_id` column) must have row
security enabled, forced exactly when `brainfs_admin` has `BYPASSRLS` (the rule of
`app_ensure_brainfs_rls`), exactly the two policies of `fs_files` with the same command, roles,
permissive flag, `USING` and `WITH CHECK` text, and a place in the list of
`_brainfs_assert_rls_consistent()`; a host-wide table must be in the list of K4 with its rule (no
`INSERT`, `UPDATE` or `DELETE` grant to `brainfs_app`); any other table fails. Every function named
`app_` (literal prefix) must match one entry of `tests/integration/rls-probes.ts` by name and
identity arguments, and every entry must match one function.

**Scope:** every relation of kind `r` or `p` in the schema; every function of `pg_proc` whose name
starts with `app_`, by `pg_get_function_identity_arguments`; the kinds of K4. Out: none.

```gherkin
@AC14 @integration
Scenario: The catalog check passes on the migrated schema
  Given the migrated schema with RLS on
  When the catalog check runs
  Then every table has a verdict and every tenant table meets the policy rule
  And the functions and the probe entries match one to one

@AC15 @integration
Scenario Outline: The catalog check fails on a forgotten object
  Given the migrated schema with RLS on
  When the test adds <object> in a transaction it rolls back
  Then the catalog check fails and names <name>

  Examples:
    | object                                                     | name                   |
    | a table kernos_extra with a workspace_id column and no RLS | kernos_extra           |
    | a table kernos_host with no workspace_id column            | kernos_host            |
    | a function app_kernos_probe() with no probe entry          | app_kernos_probe       |
    | a second app_get_workspace with an extra text argument     | app_get_workspace      |
    | a USING (true) permissive policy on fs_files               | fs_files               |
```

#### R8 Every probe keeps another workspace out

The host selects the workspace: a function that takes `p_workspace_id` enters it, as
`docs/sdk.md` states, and that stays the trust boundary. For each entry of kind `scoped`, the app
must call the function as `brainfs_app` in the context of workspace A, with the workspace argument
(when it has one) set to A and each row argument (a path, a commit id, a claim id, a digest, a
session id) set to a row of B. The call must return the entry's refusal code or no row of B, and a
snapshot of B's rows in every tenant table (read as the database owner before and after) must not
change. The control call with A's rows must return the entry's expected success. An `admin` entry
must be refused to `brainfs_app`. A `global` entry must touch no tenant table: its definition names no tenant table and calls no
function that is not itself `global` (each function name in the definition that the catalog holds
is checked the same way).

**Scope:** every entry of `rls-probes.ts`; workspaces `kernos-a` and `kernos-b` with one row in each
tenant table each (a file, a commit and its change, a claim, a gateway session, a pin of each
workspace's scope, an indexed chunk when `pgvector` is present); each control that changes rows
runs last, in its own transaction, rolled back; an entry that needs `pgvector` without it is
counted as skipped and printed. Out: none.

```gherkin
@AC16 @integration
Scenario: Each scoped function keeps workspace B out and serves workspace A
  Given kernos-a and kernos-b with one row in each tenant table
  When each scoped probe calls its function as brainfs_app in kernos-a with the rows of kernos-b
  Then each call returns its refusal code or no row of kernos-b
  And the rows of kernos-b in every tenant table are unchanged
  And each control call with the rows of kernos-a returns its expected success

@AC31 @integration
Scenario Outline: Admin and global entries keep their kind
  Given the probe entries of kind <kind>
  When the catalog check runs them
  Then <result>

  Examples:
    | kind   | result                                                                    |
    | admin  | each call as brainfs_app is refused with permission denied                |
    | global | the definition of each function names no tenant table, and the check says so |
```

### J5 Explore save and catch-up orders on a mount

When I change the mount save or catch-up code, I want seeded orders of local edits, remote commits
and delayed replies, so a lost edit or a rollback shows as a replayable schedule.

#### R9 Seeded schedules keep every edit and never roll back

The app must generate schedules of the events of K5 from a seed (a release only after a hold, and
every held reply released before the end; a hold that sees no matching reply within 5 s is
cancelled and recorded in the schedule, and is not a failure), run each on a Linux FUSE3 mount with
`--auto-sync-ms 500` whose gateway traffic passes the pausable proxy, and after each event read the
`user.brainfs.commit_id` xattr of each path. The app must check: while a path has no pending local
edit, its commit id never decreases; at the end, the last closed local version of each path (an
earlier version of the same quiet period may be coalesced) is in the workspace or in a
`.brainfs-conflict` backup, where a later local rename moves the expected version to the
destination path and leaves no expectation at the source (a version the rename replaced at the
destination is replaced, as POSIX rename does, and needs no backup), and a remote commit of the path that
completes after that version's save replaces the expectation with the remote version; each path with no backup holds the same bytes on the mount and in the
workspace; the mount made at most one commit for each closed local version; and the commit count
does not change for 5 s (10 quiet periods), counted from the moment after the last event when
`brainfs status` reports no dirty file and no save in flight.

**Scope:** the events of K5; the schedules of K2; one or two paths a schedule; each schedule on its
own workspace `kernos-sched-<n>`. Out: macOS NFSv3 and `sync --watch` (D6).

```gherkin
@AC17 @integration @cli
Scenario: Seeded schedules of saves and catch-ups keep every edit
  Given a FUSE3 mount behind the pausable proxy
  When 20 schedules of up to 6 events run at seed 20261224
  Then no path shows a lower commit id while it has no pending local edit
  And the last closed local version of each path is in the workspace or in a conflict backup
  And each path with no backup holds the same bytes on the mount and in the workspace
  And the mount made at most one commit for each closed local version
  And the commit count is stable for 5 seconds after the last event
  And a failing schedule prints its seed and its events

@AC18 @integration @cli
Scenario: A known schedule: a late catch-up reply after a save
  Given a FUSE3 mount of "a" at version 1 behind the pausable proxy
  When the proxy holds the next catch-up reply, the mount saves "a" as version 2
  And the proxy releases the held reply
  Then the mount shows version 2 of "a" and its commit id never went down
```

## Application Developer

### J6 Test my application against the guarantees of brainfs

When I build on brainfs, I want its model runner, fault wrappers and fsck in one test subpath and a
page that states the guarantees, so my tests check the same rules and I know what I can rely on.

#### R10 The testing subpath gives the model, the history check, the faults and fsck

`@braingrid/brainfs/testing` must export `runModel`, `recordHistory`, `checkHistory`,
`faultyDbAdapter`, `faultyObjectStore` and `fsck` (contracts below).

- `runModel` reports the runs it executed and the workspace ids it used; a failure reports the
  seed, the shrunk operations, the expected and actual state, the package version and a replay
  command.
- `recordHistory` records one event per call of `readFile`, `readFiles`, `writeFile`,
  `deleteFile`, `renameFile`, `writeSymlink`, `checkpoint` and `commit` on the wrapped handle and
  its turns (opening a turn is not an event; a `readFiles` call records one `read` event per path, all with
  the same `seq` and `done`), with `seq` (invocation) and `done` (completion) taken
  from one shared counter, so both orders lie on one timeline, and its session, turn, path, digest
  and, for a commit or checkpoint, its outcome and commit id.
- `checkHistory` must report a lost write: a read that started after a write's acknowledgement
  completed, and returns an older version, while no later acknowledged write, delete or rename of
  the path completed before the read started. A write is acknowledged when the commit or
  checkpoint that holds it returned ok or `idempotent: true`. A read that overlaps the
  acknowledgement is not a lost write. An acknowledged write that no later read sees is listed as
  unread, not as a failure. A report names the events and replays as `checkHistory(events)` on the
  saved JSON.
- `faultyDbAdapter(inner, plan)` returns an adapter with `query` only (a `connectionString` of
  `inner` is dropped, so the wrapped `query` runs); the point `commit:socket` needs an `inner`
  with `connect()` (a `pg.Pool`), runs the commit on a client of its own and destroys that client's
  socket after the statement is written; with no `connect()` it refuses with `invalid_argument`.
- `fsck` takes `{ databaseUrl, workspaceId }` only, runs the fsck of `brainfs-core` through the
  native binding, and returns the report of `brainfs fsck --json`.

**Scope:** the 6 exports; the history events and rules above. Out: none.

```gherkin
@AC19 @integration @sdk
Scenario: A developer runs the model and fsck from the testing subpath
  Given an application test that imports @braingrid/brainfs/testing
  When it calls runModel on a dbAdapter store for 20 runs
  And it calls fsck on each workspace id the report lists
  Then runModel reports 20 executed runs and ok true
  And each fsck returns ok true with 8 invariants checked

@AC20 @unit @sdk
Scenario Outline: checkHistory on a recorded history
  Given a history in which <history>
  When checkHistory runs
  Then it reports <verdict>

  Examples:
    | history                                                                   | verdict                          |
    | a read after the acknowledged write of "a" returns the old bytes           | a lost write naming both events  |
    | a read that overlaps the acknowledgement of "a" returns the old bytes      | ok                               |
    | a delete of "a" is acknowledged before the read, which finds no "a"        | ok                               |
    | a write of "a" is acknowledged and never read                             | ok, with "a" listed as unread    |
    | the commit of "a" failed and a read returns the old bytes                 | ok                               |

@AC32 @integration @sdk
Scenario: recordHistory records each call of a wrapped handle and its turns
  Given a handle wrapped by recordHistory
  When a second turn reads "a" first, then a turn writes "a", checkpoints, writes "b" and commits, and the second turn then writes "a" with the expected hash it read and commits, which is refused as stale
  And a readFiles call reads "a" and "b"
  Then the history has one event per call in invocation order, each with its completion order
  And the checkpoint and the first commit carry outcome ok and their commit ids
  And the refused commit carries its refusal code and no commit id
  And the readFiles call is one read event per path with the same seq and done

@AC21 @unit @sdk
Scenario: A failing run returns everything a replay needs
  Given a store wrapper that drops the second write of a turn
  When runModel runs at seed 20261224
  Then the result has the seed, the shrunk operations, the expected and actual state, the version and a replay command
```

#### R11 The testing subpath adds no runtime dependency and no gateway path

`packages/brainfs/package.json` must keep zero runtime `dependencies`, with `fast-check` an
optional peer dependency. The testing subpath must load `fast-check` only inside `runModel`, so the
other 5 exports work when it is not installed, and `runModel` without it must refuse with
`invalid_argument` and the install command. Loading `.`, `./ai` or `./gateway` must not resolve
`fast-check`, and none of them may export `fsck`. `fsck` must refuse with `invalid_argument` any
option other than `databaseUrl` and `workspaceId`, a `databaseUrl` that does not start with
`postgres://` or `postgresql://`, and a missing `workspaceId`.

**Scope:** the dependency fields of `packages/brainfs/package.json`; the 4 entries of the export
map; the resolution of `fast-check` when each entry loads, checked by a resolve hook in a child
process. Out: none.

```gherkin
@AC22 @unit @sdk
Scenario: The testing subpath keeps the package free of runtime dependencies
  Given the built package
  When the test reads package.json and loads each entry in a child process with a resolve hook
  Then dependencies is empty and fast-check is an optional peer dependency
  And loading ".", "./ai" or "./gateway" does not resolve fast-check
  And none of them exports fsck

@AC23 @integration @sdk
Scenario Outline: fsck of the testing subpath refuses another credential
  Given the testing subpath
  When a developer calls fsck with <options>
  Then it refuses with invalid_argument

  Examples:
    | options                                        |
    | a gateway token and a workspace id             |
    | a gateway token as databaseUrl                 |
    | a database URL, a workspace id and a token     |
    | a database URL, a workspace id and a dbAdapter |
    | a database URL and no workspace id             |

@AC30 @integration @sdk
Scenario: The testing subpath works without fast-check except runModel
  Given a clean install of the packed package with no fast-check, and the test database
  When a test imports @braingrid/brainfs/testing and calls recordHistory, checkHistory, faultyDbAdapter, faultyObjectStore, fsck and runModel
  Then recordHistory, checkHistory, faultyDbAdapter and faultyObjectStore return their results, and fsck returns a report
  And runModel refuses with invalid_argument and "pnpm add -D fast-check"
```

#### R12 One page states the guarantees

`docs/guarantees.md` must hold a table with one row for each guarantee of K7, each with at least
one link `tests/<file>.test.ts` and the scenario id of a test that proves it; a list of what
brainfs does not guarantee (K7); the POSIX table of R3 with the reasons of K6; and how to run the
testing subpath.

**Scope:** the guarantees and non-guarantees of K7; a proving test is an `it` or `test` title in
the linked file that starts with the scenario id and is not a FINDING test. Out: none.

```gherkin
@AC24 @unit
Scenario: Every guarantee on the page has a proving test
  Given docs/guarantees.md
  When the guard reads its guarantee table
  Then it has a row for each guarantee of K7
  And each row links a test file that exists and has a non-FINDING test title starting with the scenario id
```

## Always

#### R13 The added tests fit the check run

The run counts of K2 must be fixed in `tests/support/fv-next-counts.ts`; every added test file that
runs a counted runner must import its count from there, and each runner reports the runs it
executed, which the test compares with the constant. The Rust property files must each hold one
`const PROPERTY_CASES: u32` that the guard compares with the TypeScript constant. A file with no
counted runner is exempt. Against the BFS-44 closing check run (23a8b2f, run `23a8b2f-20261224223631-b0d003e35f38`:
`verify:unit` 138 s in shard 1, `verify:integration` 934 s in shard 4), the closing check run of
this plan may grow `verify:integration` by at most 8 minutes and `verify:unit` by at most 1
minute, measured at a 1-minute load below half the core count. When the BFS-15 AC20 bench
(`tests/integration/blob-pins-bench.test.ts`, 105% of the baseline) fails at a higher load, it is
run again at low load, and its limit is never changed.

**Scope:** the counts of K2; the elapsed time of the two units; the AC20 bench. Out: none.

```gherkin
@AC25 @unit
Scenario: The run counts are pinned and executed
  Given tests/support/fv-next-counts.ts
  When the guard reads each added test file
  Then each file with a counted runner imports its count from fv-next-counts.ts and has no other run count literal
  And each Rust property file holds PROPERTY_CASES equal to the TypeScript constant
  And each runner test asserts that the executed runs equal the count
```

#### R14 The docs give the lock the commit takes

`docs/architecture.md` and `README.md` must give the commit lock as the installed definition takes
it: `pg_advisory_xact_lock(hashtextextended(p_workspace_id, 0))`.

**Scope:** the lock expression in `pg_get_functiondef` of the installed function that the commit
runs under (`app_commit_fs_turn_impl`); the two docs lines `docs/architecture.md:57` and
`README.md:386`. Out: none.

```gherkin
@AC26 @integration
Scenario: The docs name the lock of the installed commit function
  Given the migrated database
  When the test reads the advisory lock expression of app_commit_fs_turn_impl
  Then docs/architecture.md and README.md contain that expression
  And neither contains hashtext('brainfs')
```

#### R15 The pull request reports what the build measured

The pull request must state, for each added test file, its run count and its measured time in the
closing check run, the 6 POSIX counts of R3 from that run, and one line for each FINDING test.

**Scope:** each added test file; the POSIX counts; each test whose title starts with `FINDING`.
Out: none.

```gherkin
@AC27 @user
Scenario: The pull request body holds the report
  Given the pull request of this plan is ready
  When Nico reads its body
  Then it has a row for each added test file with its run count and measured time
  And the 6 POSIX counts of the closing check run
  And a line for each FINDING test
```

## Docs and changelog

**Changelog** (feature), the text a customer reads:

> **Test your app against brainfs with `@braingrid/brainfs/testing`.** Import the model runner,
> the history checker, fault wrappers for `dbAdapter` and `objectStore`, and `fsck` into your own
> tests. A failing run gives you its seed, the smallest failing steps and a replay command. A new
> page, `docs/guarantees.md`, lists what brainfs guarantees, what it does not, and the test that
> proves each line. On the Linux mount, `fsync` and `close` now report a local write error, and
> `rename` with `RENAME_NOREPLACE` no longer replaces an existing file.

**Docs**

- `docs/guarantees.md` (new): guarantees, non-guarantees, the POSIX table, the testing subpath.
- `docs/sdk.md`: the `@braingrid/brainfs/testing` API.
- `docs/cli.md`: the rename flags and the fsync and flush results of the Linux mount.
- `docs/architecture.md`, `README.md`: the lock line (R14); the testing subpath in the package
  layout.

## Constraints

- **K1 Faults and commit points:** `commit:before` (the commit statement fails before it is sent),
  `commit:reply` (it runs and its reply is lost), `commit:socket` (the socket closes after the
  statement is written), `object:put` (the put of a blob fails), `object:put-slow` (the put takes
  2 s, then succeeds), `object:delete` (a delete in `gcBlobs` fails). Source: the brief ("lost
  reply, failed object put, killed connection, at the commit points") and Fable step 6.
- **K2 Run counts:** fault runs 60 (dbAdapter) of up to 12 operations; twin cases 100 for each of
  3 pairs; property tests 256 a property; fsx 3 seeds; schedules 20 of up to 6 events; `runModel`
  in AC19 20 runs; seed 20261224. Source: the check run budget (R13).
- **K3 POSIX pins:** pjdfstest at commit `85a8aea9e685999ef0540392fd80535f873d7ff7`, groups `open`,
  `unlink`, `rename`, `mkdir`, `rmdir`, `symlink`, `truncate`, `ftruncate`, `chmod`, `chown`,
  `link`, `mkfifo`, `mknod`, `utimensat`; fsx from xfstests tag `v2026.12.07` (`ltp/fsx.c`), run as
  `fsx -N 2000 -l 300000 -R -W -S <seed> -P /tmp/fsx-good <mount>/fsx.dat` with the seeds 20261224,
  20261225 and 20261226 (`-R -W`: no mapped reads or writes); both built in
  `tests/integration/posix/Dockerfile` on alpine 3.20. Source: the brief ("fsx, then a pjdfstest
  subset") and Fable step 7; the pins are the heads read on 2026-12-24.
- **K4 Table and probe kinds:** host-wide tables `fs_blobs`, `fs_blob_pins`,
  `fs_schema_migrations` and any other host-wide table the build finds in the catalog, each named
  with its rule in the check; probe kinds `scoped` (it takes `p_workspace_id`, or reads or writes a
  tenant table: `app_stage_pinned_blobs` is scoped), `admin` (its `EXECUTE` grant is to
  `brainfs_admin` only), `global` (it touches no tenant table, checked by the tenant table names in
  its `pg_get_functiondef`). Source: Fable P11 and the blob pin rule RB1.
- **K5 Schedule events:** local write and close, local rename, remote commit of the same path,
  remote commit of the other path, hold the next catch-up reply, hold the next save reply, release
  the held reply, drop the SSE stream. Source: the brief ("the mount save and catch-up protocol")
  and Fable P13.
- **K6 Unsupported reasons:** no hard links; no special files (FIFO, device, socket); no owners
  (`chown`); mode bits beyond what a workspace stores; timestamps that a workspace does not store;
  `RENAME_EXCHANGE`. A file of `open`, `unlink`, `rename`, `mkdir`, `rmdir`, `symlink`, `truncate`
  or `ftruncate` that fails is a difference, not an unsupported case (Planner's call). Source: Fable
  P14.
- **K7 Guarantees:** P1 no lost update, P2 atomic commit, P3 checkpoints are commits, P4 idempotent
  retry, P5 no file names a missing object, P6 accounting, P7 namespace rules, P8 rename checks
  both ends, P9 claims, P11 isolation with RLS, P13 mount coherence, P14 the POSIX table, of the
  Fable report section 3 at `origin/research/formal-verification-fable` 3a9f0b2. Non-guarantees:
  write skew, a change and its undo (A to B to A) is no conflict for a read-derived check, what a
  checkpoint leaves after a refused final commit, local fsync is not a commit, the unsupported
  POSIX cases. Source: the brief ("a guarantees page") and Fable section 3.

## Assumptions

- `dbAdapter.query` carries each commit as one `app_commit_fs_turn` statement, so a wrapper can
  fail it before, during or after. Checked: `packages/brainfs/src/lib.rs` line 798 sends
  `SELECT app_commit_fs_turn(...)` as one statement.
- `objectStore.put` runs before the commit statement for a blob above 256 KiB. Checked:
  `crates/brainfs-core/src/store.rs` lines 2020 to 2068 reserve and put the blob at staging.
- The FUSE3 container runs as root with `/dev/fuse`, so pjdfstest can run, and docker can build an
  image with network on the Mac shard. Checked: `tests/integration/mount-auto-save.test.ts` lines
  140 to 180 and the BFS-44 check run, whose Mac shard ran it.
- `PausableTcpProxy` holds requests or responses by path prefix and drops every connection, but
  cannot hold exactly one reply or drop one stream. Checked:
  `tests/integration/helpers/pausable-tcp-proxy.ts` lines 12 to 60; the build adds
  `holdNextResponse(prefix)` and `dropStreams(prefix)`.
- The mount shows `user.brainfs.commit_id` as an xattr. Checked: `crates/brainfs-mount/src/lib.rs`
  line 29.
- `app_ensure_brainfs_rls` forces row security only when `brainfs_admin` has `BYPASSRLS`. Checked:
  `migrations/20261207145519_workspace_rls.sql` lines 285 to 289.
- A function that takes `p_workspace_id` enters that workspace. Checked: `app_get_workspace` calls
  `app_enter_workspace`, and `docs/sdk.md` makes the host the selector of the workspace.
- No Rust test reaches Postgres today. Checked: `scripts/rust-gate.mjs` runs `cargo test --tests`
  with no database URL, and no crate has a `tests/` directory.
- The TypeScript build compiles each entry by name. Checked: `scripts/rust-gate.mjs` lines 42 to
  69 build `.`, `./ai` and `./gateway`; the build adds `./testing`.

## Decisions

- **D1** (made): Nico approved both plan stops in advance: "Yes build non stop".
- **D2** (made): fix the Linux FUSE flush and fsync error drop and the rename flags in this pull
  request (R4), pinned by the FUSE3 container cases. Agent decision, sent to the coordinator.
- **D3** (made): the fault wrappers, the model runner and the history checker live in
  `packages/brainfs/src/testing/`, and the repository's own tests import them from there, so one
  copy exists. Agent decision.
- **D4** (made): `fsck` of the testing subpath runs through the native binding with a database URL
  only; the gateway and the other subpaths do not expose it, as in BFS-44. Agent decision.
- **D5** (made): the SQL and Rust twins are compared directly (the `twin_oracle` example against
  SQL calls) and end to end (in-memory against `dbAdapter`), with no new package export. Agent
  decision: no Rust test reaches Postgres today, and the shared Rust front end hides SQL-only cases
  from a store-only comparison.
- **D6** (made): out of this plan: the durable restart job, TLC for lock order, `cargo fuzz`,
  Antithesis, a Rust simulation, faults on `checkpoint`, faults of the `databaseUrl` store (its
  pool is inside the SDK, so no wrapper reaches it), an injected `EIO`, and the POSIX cases and
  schedules on macOS NFSv3 and `sync --watch`. Agent decision: the brief names the Linux FUSE3
  container and the two wrappers.
- **D7** (made): the coordinator gets the plan link and the prototype link when the parent is
  created, and the build goes on without waiting: "send me the plan link and the prototype link
  when the plan is ready, then go on without waiting".
- **D8** (made): standing approval S6 covers the ready mark and the merge into dev; no release and
  no npm publish: "S6 covers the ready mark and merge into dev; no release or npm publish".
- **D9** (made, build): the R10 contract follows the shipped API. `FaultPlan` also takes
  `{ at: null }` (a wrapper that injects nothing, for a control run) and an `injected` counter;
  `runModel` also takes `path` (the replay of a failure report) and `workspacePrefix`;
  `HistoryEvent` has `copy` for a rename with `copySource`. Each addition is optional, so every
  call of the planned contract still works (review round RR1, FND5).

## Technical design

### Approach

The commit model moves from `tests/support/commit-model.ts` to
`packages/brainfs/src/testing/model.ts` and the tests import it from the package source (D3); the
module takes a config (quota, sizes, prelude) so the fault runs use a 1 MiB quota, 1,024 and
300,000-byte writes and no prelude. The runner gains the unknown outcome and resolves it from
`commitsSince` (R1). `faultyDbAdapter(inner, plan)` matches the commit statement by its function
name; `commit:socket` takes a client from `inner.connect()` and destroys its socket after
`client.query` writes the statement. `faultyObjectStore(inner, plan)` wraps `put`, `get` and
`delete`. The fault runs live in `tests/integration/fault-runs.test.ts`.

POSIX: `tests/integration/posix/Dockerfile` builds pjdfstest and fsx at the pins of K3;
`tests/integration/posix.test.ts` builds the image once, mounts, runs fsx then pjdfstest, and
classifies each file against `expected.json`. The first build run writes the first
`expected.json`; each unsupported entry needs a reason of K6, and a failing file of a supported
group is a difference (Planner's call of K6). The R4 fixes are in `fuse_linux.rs` (a kept error per
open handle, `sync_all`/`sync_data`, `EBADF`, the flag check) and `sync_watch.rs` (the staging
rename through `renameat2`), pinned by `tests/integration/mount-posix-flags.test.ts`, which builds
`tests/integration/posix/renameat2.c` in the image.

Twins: `crates/brainfs-core/examples/twin_oracle.rs` and `tests/integration/sql-twins.test.ts` with
fast-check; `scripts/rust-gate.mjs` builds the example with the test binaries. Properties: the
`proptest` dev dependency in `brainfs-core` and `brainfs-gateway`, tests in `claims.rs`, `vfs.rs`
and `token.rs`.

RLS: `tests/integration/rls-catalog.test.ts` reads the catalog and runs the probes of
`tests/integration/rls-probes.ts`; the file takes the RLS suite lock and joins the guard's list.

Schedules: `tests/integration/mount-schedules.test.ts` with the FUSE3 container class moved to
`tests/integration/helpers/fuse-container.ts` and the two new proxy methods.

Testing subpath: `packages/brainfs/src/testing/index.ts`; `fsck` calls a new native function
`fsckWorkspace(url, workspaceId)` that runs `brainfs_core::fsck::check_workspace`.

Planner's call: a difference that a new test finds outside the asks is fixed in this pull request
when the fix is under 30 lines; else a FINDING test pins today's behaviour and the pull request
lists it. The cutoff never applies to R4 or to any rule of this plan.

### Data and state

No schema change and no migration, unless a fix of the Planner's call changes a SQL function:
then one timestamped migration replaces that function.

### Contracts

```ts
// @braingrid/brainfs/testing  (fast-check: optional peer dependency, loaded by runModel only)
export function runModel(opts: {
  open: (workspaceId: string) => Promise<BrainFs>;
  runs?: number; seed?: number; maxOps?: number;
  path?: string; workspacePrefix?: string; // D9
}): Promise<ModelReport>;
export interface ModelReport {
  ok: boolean; runs: number; seed: number; workspaceIds: string[];
  failure?: { ops: string[]; expected: unknown; actual: unknown; version: string; replay: string };
}
export interface HistoryEvent {
  seq: number; done: number; kind: "read" | "write" | "delete" | "rename" | "symlink" | "checkpoint" | "commit";
  session: string; turn: string; path?: string; to?: string; copy?: boolean; sha256?: string | null;
  outcome?: "ok" | "idempotent" | string; commitId?: number;
}
export function recordHistory(fs: BrainFs): { fs: BrainFs; history(): HistoryEvent[] };
export function checkHistory(events: HistoryEvent[]): {
  ok: boolean; lost: { write: HistoryEvent; read: HistoryEvent }[]; unread: HistoryEvent[];
  replay: string;
};
export function faultyDbAdapter(
  inner: BrainFsDbAdapter & { connect?: () => Promise<unknown> }, plan: FaultPlan,
): BrainFsDbAdapter;
export function faultyObjectStore(inner: BrainFsObjectStore, plan: FaultPlan): BrainFsObjectStore;
export type FaultPlan = // D9: `at: null` and `injected`
  | { seed: number; injected?: Partial<Record<FaultPoint, number>> }
  | { at: FaultPoint | null; times?: number; injected?: Partial<Record<FaultPoint, number>> };
export type FaultPoint = "commit:before" | "commit:reply" | "commit:socket"
  | "object:put" | "object:put-slow" | "object:delete";
export function fsck(opts: { databaseUrl: string; workspaceId: string }): Promise<FsckReport>;
```

CLI and mount: no new command. Linux FUSE3 `rename` flags and `fsync`/`flush` results as R4.

### Service boundaries

Fault injection, the model and the history check: the testing subpath, test-only code. fsck logic
stays in `brainfs-core`. Mount fixes: `brainfs-mount` only. The twin oracle: a `brainfs-core`
example, built for tests only.

### Replace or coexist

`tests/support/commit-model.ts` is replaced by the package module (D3); its importers and the
guard of `tests/unit/fv-contracts.test.ts` move to the new path, and
`tests/unit/commit-model.test.ts` changes its fast-check assertion to "optional peer only". The
FUSE3 container class leaves `mount-auto-save.test.ts` for a shared helper.

### UI library

no UI surface.

### Events

none: no new user action emits an event.

### Proof needs

none: every test runs on the local Docker Postgres and the local FUSE3 container. No live write,
no credential, no unmerged pull request. The POSIX image needs network once to build.

### Rollout

none: no production step. No release and no npm publish in this goal (D8).

### Files

modify:

- `package.json`, `pnpm-lock.yaml`, `Cargo.lock`: dev dependencies (`proptest`).
- `packages/brainfs/package.json`: the `./testing` export, `fast-check` optional peer.
- `packages/brainfs/src/lib.rs`: `fsckWorkspace` binding.
- `scripts/rust-gate.mjs`: the `./testing` entry and the `twin_oracle` example.
- `crates/brainfs-core/Cargo.toml`, `crates/brainfs-gateway/Cargo.toml`: `proptest` dev dependency.
- `crates/brainfs-core/src/claims.rs`, `crates/brainfs-core/src/vfs.rs`,
  `crates/brainfs-gateway/src/token.rs`: property tests.
- `crates/brainfs-mount/src/fuse_linux.rs`, `crates/brainfs-mount/src/sync_watch.rs`: R4.
- `tests/integration/helpers/pausable-tcp-proxy.ts`: `holdNextResponse`, `dropStreams`.
- `tests/integration/mount-auto-save.test.ts`: the container class moves to a helper.
- `tests/unit/commit-model.test.ts`, `tests/integration/commit-model.test.ts`,
  `tests/integration/commit-model-rls.test.ts`, `tests/integration/seeded-bugs.test.ts`,
  `tests/integration/turn-orders.test.ts`,
  `tests/unit/fv-contracts.test.ts`: the model's new path.
- `tests/unit/rls-suite-guards.test.ts`: the RLS catalog file in the list.
- `docs/sdk.md`, `docs/cli.md`, `docs/architecture.md`, `README.md`.

create:

- `packages/brainfs/src/testing/index.ts`, `packages/brainfs/src/testing/model.ts`,
  `packages/brainfs/src/testing/faults.ts`, `packages/brainfs/src/testing/history.ts`
- `crates/brainfs-core/examples/twin_oracle.rs`
- `tests/support/fv-next-counts.ts`
- `tests/integration/helpers/fuse-container.ts`
- `tests/integration/fault-runs.test.ts`
- `tests/integration/posix/Dockerfile`, `tests/integration/posix/expected.json`,
  `tests/integration/posix/renameat2.c`
- `tests/integration/posix.test.ts`, `tests/integration/mount-posix-flags.test.ts`
- `tests/integration/sql-twins.test.ts`
- `tests/integration/rls-catalog.test.ts`, `tests/integration/rls-probes.ts`
- `tests/integration/mount-schedules.test.ts`
- `tests/integration/testing-subpath.test.ts`, `tests/unit/testing-subpath.test.ts`
- `tests/unit/fv-next-contracts.test.ts`
- `docs/guarantees.md`
- `changelog/entries/2026-12-24-02-brainfs-testing.ts`

## Record

- Agent: Claude Code. Session ID: 5c5f9302-a142-4319-86ac-fa7db7fa94d9.
- Build agent: Claude Code (claude-opus-5-5).
- Build session: 5c5f9302-a142-4319-86ac-fa7db7fa94d9.
- Baseline: origin/dev @ 64c395891891548fdc53a7c5b27add1cd04c3bc8 fetched 2026-12-24T23:01Z.
- Inputs checked: empty (a run that reaches no fault) → AC1 · huge (a 300000-byte blob) → AC2,
  AC6 · malformed (patterns, targets and tokens) → AC11, AC13 · concurrent → AC17 · retried → AC2,
  AC29 · partial failure → AC2, AC4, AC9 · stale → AC18 · another tenant → AC16, AC31 · a forgotten
  object → AC15.
- Plan review: P1 → AC29 · P2 → D6 · P3 → R10 · P4 → R10 · P5 → R1 · P6 → AC28 · P7 → R1 · P8 → R2 · P9 → AC4 · P10 → R2 · P11 → K3 · P12 → R3 · P13 → R3 · P14 → R3 · P15 → R4 · P16 → R4 · P17 → R4 · P18 → AC7 · P19 → Planner's call · P20 → R5 · P21 → D5 · P22 → R5 · P23 → R6 · P24 → R6 · P25 → R6 · P26 → R7 · P27 → K4 · P28 → R7 · P29 → R7 · P30 → R8 · P31 → R8 · P32 → R8 · P33 → K4 · P34 → R9 · P35 → R9 · P36 → R9 · P37 → R9 · P38 → AC17 · P39 → R10 · P40 → R10 · P41 → R10 · P42 → R10 · P43 → R10 · P44 → R11 · P45 → AC30 · P46 → AC23 · P47 → K7 · P48 → R12 · P49 → R13 · P50 → AC25 · P51 → R14 · P52 → AC27 · P53 → AC27 · P54 → D7 · P55 → D8 · P56 → R13 · B1 → R10 · B2 → R1 · B3 → K3 · B4 → R4 · B5 → D5 · B6 → R8 · B7 → R7 · B8 → R9 · B9 → R10 · B10 → K7 · B11 → R13 · B12 → Planner's call

## Tree

| ID | Title | Proves | Blocked by |
|---|---|---|---|
| BFS-52 | A developer imports the model, the history check and fsck from @braingrid/brainfs/testing | AC19, AC20, AC21, AC22, AC23, AC30, AC32 | none |
| BFS-53 | A fault at a commit point never loses an acknowledged write | AC1, AC2, AC3, AC4, AC28, AC29 | BFS-52 |
| BFS-54 | The Linux mount passes fsx and its POSIX cases, and fsync, flush and rename give POSIX results | AC5, AC6, AC7, AC8, AC9, AC10, AC33 | BFS-52 |
| BFS-55 | The SQL and Rust copies of each rule agree, and every table and function stays under the row policy | AC11, AC12, AC13, AC14, AC15, AC16, AC31 | BFS-52, BFS-53 |
| BFS-56 | Seeded orders of saves and catch-ups on a mount keep every edit | AC17, AC18 | BFS-52, BFS-54 |
| BFS-57 | One page states the guarantees, the docs name the right lock, and the counts are pinned | AC24, AC25, AC26, AC27 | BFS-52, BFS-53, BFS-54, BFS-55, BFS-56 |

Coverage, scenario → child: AC1 to AC4, AC28, AC29 → BFS-53 · AC5 to AC10, AC33 → BFS-54 · AC11 to AC16, AC31 → BFS-55 · AC17, AC18 → BFS-56 · AC19 to AC23, AC30, AC32 → BFS-52 · AC24 to AC27 → BFS-57. Changelog entry → BFS-52. Docs: `docs/sdk.md` → BFS-52; `docs/cli.md` → BFS-54; `docs/guarantees.md`, `docs/architecture.md`, `README.md` → BFS-57. Surfaces: Node SDK → BFS-52, BFS-53, BFS-55; CLI and Mount → BFS-54, BFS-56.

# BFS-44: A model test and seeded bugs prove that brainfs keeps every acknowledged write

**Type:** feature · **Size (predicted):** large (T3: escalator: **/rls*, **/*-rls*) · **Parent:** BFS-44

## Goal

A maintainer of brainfs learns of a lost update, a broken quota, a half-applied rename or a
broken history before a user does: one executable model of the turn and commit protocol runs
against all three stores, seeded bugs in the commit SQL prove that the tests can fail, and the
invariant queries run as `brainfs fsck` after the heaviest tests. An application developer gets
`brainfs fsck` to check a workspace after their own load test, and the same error code from the
in-memory store that Postgres gives.

**Fails if:**

- a seeded bug in the commit SQL survives every test and the check run stays green.
- `brainfs fsck` reports a clean workspace while its `used_bytes`, a blob or its history is broken.
- the added tests push `verify:unit` or `verify:integration` past the check run budget.

**Prototype:** Open the prototype → https://app.radial.build/p/braingrid/BFS-44/31e8feab-6168-4060-943a-7110d0860c40 · contracts only (the `brainfs fsck` CLI contract, the SDK error code, the docs and the changelog card), so no critic.

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Maintainer | none (local Docker Postgres) | J1 Find a protocol bug with the model · J2 Prove that the tests can fail |
| Application Developer | none (local Docker Postgres) | J3 Check a workspace with `brainfs fsck` · J4 Get the Postgres error code from the in-memory store |

Starting state of every scenario: the shared test Postgres of the integration project
(`tests/integration/helpers/global-setup-postgres.ts`) with the real migrations, one database a
test file, and the demo workspace `kernos`. A `Given` replaces the part it names.

An agent that runs commands in a mount acts for the person who started it. It is a surface
caller, not an actor.

## Surfaces

| Job | Node SDK | Mount Gateway | CLI and Mount |
|---|---|---|---|
| J1 Find a protocol bug with the model | the model drives `BrainFs` and `BrainFsTurn` on 3 stores · AC1 | no change | no change |
| J2 Prove that the tests can fail | no change | no change | no change |
| J3 Check a workspace with `brainfs fsck` | not exposed (D4) · AC15 | not exposed (D4) · AC21 | `brainfs fsck` · AC12 |
| J4 Get the Postgres error code from the in-memory store | in-memory `commit()` · AC17 | no change | no change |

## Maintainer

### J1 Find a protocol bug with the model

When I change the turn or commit code, I want one model of the protocol to run random
interleavings of turns against every store, so a difference shows as a short replayable case.

#### R1 One model, three stores

The app must drive the same random operations through the SDK and through one executable model,
compare the result of every operation (its code, the bytes of a read, the claims of a
`claimPaths`, the boolean of a `releaseClaim`, the outcome of a commit or a checkpoint), and after
every operation compare the committed state that the workspace handle reads outside any turn (the
file list with hashes, the content of each regular file, the target of each symlink, and
`usedBytes`), for each store kind (K1). The app must fail at the first operation where they
differ.
Where a FINDING test pins a store difference (R2), the app must accept that store's pinned result
only for that store and only for the shape the FINDING names.
When a run fails, the app must print the seed, the shrunk operations up to the failing one, the
model's result and the store's result.

**Scope:** the operations `read`; `write`; `write` with `expectedHash` null; `write` with
`expectedHash` of a hash; `delete`; `rename` plain, with `copySource`, with `expectedTargetHash`
null, with `expectedTargetHash` of a hash, and with both `copySource` and `expectedTargetHash`;
`writeSymlink` to an existing path, to a missing path and to a path outside the workspace;
`checkpoint(true)`; `claimPaths` with a TTL of 3600 s and the patterns `a*`, `a/b`, `c`, `*`;
`releaseClaim` by the owning session, by another session and with no session; `commit`; source and
destination drawn from the 5 paths `a`, `a/b`, `c`, `d`, `e`, so a same-path rename can occur, and
symlink targets drawn from the same paths and `../x`, so a link to a link, a cycle and a target
outside the workspace can occur. Store kinds: in-memory,
`databaseUrl`, `dbAdapter`, and `databaseUrl` with RLS on. A symlink is compared by its target; a
read follows it, and a read of a missing path or of a dangling link is `not_found`. Out: blobs above 256 KiB, the object store, gateway commits, `checkpoint(false)`
and claim expiry (D6) · parallel SQL calls beyond the counter, two-writer and identical submission cases (D6).

```gherkin
@AC1 @unit @sdk
Scenario: The in-memory store agrees with the model
  Given the model test with seed 20261224 and the in-memory store
  When the model test runs 150 random runs of up to 40 operations
  Then every operation leaves the same committed files, hashes, content, symlink targets and usedBytes as the model
  And the test file finishes in less than 30 s

@AC2 @integration @sdk
Scenario Outline: A Postgres store agrees with the model
  Given the model test with seed 20261224 and the <store> store
  When the model test runs <runs> random runs of up to 40 operations
  Then every operation leaves the same committed state and every commit the same code as the model
  And brainfs fsck of each run's workspace exits 0

  Examples:
    | store                | runs |
    | dbAdapter            | 150  |
    | databaseUrl          | 40   |
    | databaseUrl, RLS on  | 40   |
```

#### R2 The model states the protocol rules

The model must state, in its own code, the rule of each operation of R1's scope, with the
Postgres store's behaviour as the rule.
The model must refuse a commit for the first rule it breaks, in the order the Postgres store
checks: the claims of the paths a commit changes (`path_claimed`; a `copySource` source is not
checked); then each mutation in order, with the checks of that mutation in the order of the SQL
(destination hash, source, source hash, symlink target); then the quota (`quota_exceeded`); then
a path that is a file and a directory (`invalid_argument`).
If a store differs from the Postgres store, then the app must pin the difference as a named
FINDING test that passes on today's behaviour, and the build report must list it.

**Scope:** for each turn: a repeated write of one path, a read of a path the turn wrote, a rename
of a path the turn wrote or renamed before (overlay renames), a delete after a rename, the
coalescing of checkpoints into the final commit, a refused commit (nothing applies), and a claim
held by the turn's own session (it does not refuse), and two claims whose patterns overlap. Out: claim expiry (D6) · the mount's save
protocol (D3).

```gherkin
@AC3 @integration @sdk
Scenario: A checkpoint stays visible after a refused final commit
  Given turn t1 of session s0 wrote "a" with 4 bytes and ran checkpoint(true)
  And turn t2 of session s1 read "a", wrote "a" with 5 bytes and committed
  When turn t1 writes "a" again and commits
  Then the commit is refused with cas_conflict
  And a second reader sees the 5 bytes that t2 committed
  And the model gives the same result

@AC4 @integration @sdk
Scenario Outline: A claim refuses before a stale hash
  Given "a" holds "one"
  And turn t1 of session <session> read "a"
  And a turn of session s1 then wrote "a" = "two" and committed, and s1 claimed "a*" with a TTL of 3600 s
  When turn t1 writes "a" and commits
  Then the commit is refused with <code>
  And the model gives the same result

  Examples:
    | session | code         |
    | s0      | path_claimed |
    | s1      | cas_conflict |
```

#### R3 Two writers, every order

When two writers each read `count` and then commit an increment with `expectedHash` of what they
read and a receipt file with `expectedHash` null, the app must accept only the commits whose read
is still current, for each of the 6 orders of the 4 steps, and keep each accepted writer's receipt.
When both commits run at the same time on separate handles, the app must give one of the two
serial results.
When 8 agents increment one counter in parallel, the app must acknowledge at least one commit in
each round, refuse the others with `cas_conflict` only, and end with a counter equal to the
number of acknowledged commits.

```gherkin
@AC5 @integration @sdk
Scenario Outline: Two writers in each order
  Given "count" holds "0"
  When writers A and B read and commit in the order <order>
  Then the outcomes, the final count, the receipt files and the revision count equal the serial model of <order>
  And brainfs fsck of the workspace exits 0

  Examples:
    | order |
    | AABB  |
    | ABAB  |
    | ABBA  |
    | BAAB  |
    | BABA  |
    | BBAA  |

@AC6 @integration @sdk
Scenario: Two parallel commits give one serial result
  Given "count" holds "0" and writers A and B each have their own handle
  When writers A and B read, then commit at the same time
  Then the result equals the model of ABAB or the model of ABBA

@AC7 @integration @sdk
Scenario: Eight parallel agents lose no acknowledged increment
  Given "counter.txt" holds "0"
  When 8 agents run 6 rounds of read, increment and commit in parallel on one handle
  Then each of the 6 rounds acknowledges at least 1 commit and every other commit is refused with cas_conflict
  And at least 1 commit is refused with cas_conflict, which proves that two reads came before a commit
  And the final counter equals the number of acknowledged commits
  And brainfs fsck exits 0
```

#### R4 Rename checks both ends

When a turn that read `x` renames `x` to `y`, the app must refuse the commit if another turn
changed the content of `x` after the read (`cas_conflict`), deleted `x` (`not_found`), changed
`y` when the rename gave `expectedTargetHash` of a hash (`cas_conflict`), or created `y` when the
rename gave `expectedTargetHash` null (`cas_conflict`), and leave both paths as the other turn
left them.
A change of `x` that restores its earlier content is no change: the check compares content
hashes.

**Scope:** a plain rename and a `copySource` rename, each with the four changes of the other turn
above. Out: a same-path rename and the other combinations of options (R1).

```gherkin
@AC8 @integration @sdk
Scenario Outline: A rename conflicts on its source and on its destination
  Given "x" holds "one" and "y" holds "two"
  And turn t1 read "x" and renamed "x" to "y" with expectedTargetHash of "two" and copySource <copy>
  When turn t2 commits <change> first, then turn t1 commits
  Then turn t1 is refused with <code>
  And "x" and "y" hold <state>

  Examples:
    | copy  | change           | code         | state               |
    | false | "x" = "changed"  | cas_conflict | "changed" and "two" |
    | false | "y" = "changed"  | cas_conflict | "one" and "changed" |
    | false | a delete of "x"  | not_found    | nothing and "two"   |
    | true  | "x" = "changed"  | cas_conflict | "changed" and "two" |
    | true  | "y" = "changed"  | cas_conflict | "one" and "changed" |
    | true  | a delete of "x"  | not_found    | nothing and "two"   |
    | false | a delete of "y"  | cas_conflict | "one" and nothing   |
    | true  | a delete of "y"  | cas_conflict | "one" and nothing   |

@AC28 @integration @sdk
Scenario: A source changed and restored is no conflict
  Given "x" holds "one" and "y" does not exist
  And turn t1 read "x" and renamed "x" to "y"
  When turn t2 commits "x" = "two", turn t3 commits "x" = "one", then turn t1 commits
  Then turn t1 commits
  And "y" holds "one" and "x" does not exist

@AC25 @integration @sdk
Scenario Outline: A rename to a path that must be absent
  Given "x" holds "one" and "y" does not exist
  And turn t1 read "x" and renamed "x" to "y" with expectedTargetHash null and copySource <copy>
  When turn t2 creates "y" = "new" and commits first, then turn t1 commits
  Then turn t1 is refused with cas_conflict
  And "x" holds "one" and "y" holds "new"

  Examples:
    | copy  |
    | false |
    | true  |
```

#### R5 A dropped reply, then the exact replay

If a commit lands and its reply is lost, then the app must return the first commit's `commitId`
with `idempotent: true` for the same workspace, session, turn, checkpoint sequence, message and
mutations, and apply no second effect; `headCommitId` and `usedBytes` of the reply are the live
values.
When two identical submissions run at the same time, the app must apply one and return the same
`commitId` to both, one with `idempotent: false` and one with `idempotent: true`.
If a retry has the same identity and another message or other mutations, then the app must
refuse it with `invalid_argument` and apply nothing.
If the commit fails in SQL after its writes, then the app must leave each table that the commit
writes as it was before the commit.

**Scope:** each scenario on its own workspace (`kernos-<scenario>`), so no earlier scenario turns a
first submission into a replay; inline content (at most 256 KiB); the tables `fs_workspaces`, `fs_files`, `fs_commits`,
`fs_commit_changes`, `fs_workspace_blobs` and `fs_blobs`; a failure raised at the head update of
the commit transaction. Out: a staged blob above 256 KiB (D6).

```gherkin
@AC9 @integration @sdk
Scenario: A late SQL error rolls back, and the replay applies once
  Given "left" holds "before" in workspace kernos-fault
  And a trigger raises an error at the head update of workspace kernos-fault
  When turn "pair" of session A in workspace kernos-fault writes "left" and "right" and commits
  Then the commit fails with the trigger's error
  And every row of the 6 tables of R5 is as before
  And after the trigger is dropped, the same turn commits with idempotent false
  And a third submission of the same turn, rebuilt on a new handle, returns the same commitId with idempotent true and changes no row

@AC10 @integration @sdk
Scenario: The commit lands and the reply is lost
  Given a dbAdapter that runs the commit query and then throws instead of returning its rows
  And turn "pair" of session A wrote "left" = "after" and its commit through that adapter failed with the thrown error
  And another turn then commits "other" = "x"
  When the same turn is submitted again on a new handle
  Then the result has idempotent true and the commitId of the landed commit
  And its headCommitId and usedBytes equal the live values after the other turn
  And fileHistory of each written path has exactly one new revision

@AC26 @integration @sdk
Scenario Outline: A changed retry is refused
  Given turn "pair" of session A committed "left" = "after" with the message "publish pair"
  When the same turn is rebuilt on a new handle with <change> and submitted
  Then it is refused with invalid_argument
  And every row of the 6 tables of R5 is as before

  Examples:
    | change                               |
    | the message "publish again"          |
    | "left" = "other" and the same message |

@AC22 @integration @sdk
Scenario: Two identical submissions at the same time
  Given two handles of workspace kernos
  When both submit turn "pair" of session A with the same message and mutations at the same time
  Then both results have the same commitId
  And exactly one result has idempotent false and the other has idempotent true
  And fileHistory of each written path has exactly one new revision
```

### J2 Prove that the tests can fail

When I trust the green check run, I want each seeded bug in the commit SQL to be found, so a
test that finds nothing names a missing test.

#### R6 Every seeded bug is found

The app must load each seeded bug (K2), one text edit of the SQL, into its own test database, run
the model property on it with the `dbAdapter` store, and fail if any seeded bug is not found.
A seeded bug is found only when the property fails with a model difference and the shrunk
counterexample, replayed on the pristine SQL, passes; any other error fails the test as an error
of the harness.
The app must fail when a seeded bug's edit site does not occur exactly once in the function's
active definition outside `--` comments, or when the function has more than one overload.
The app must treat only an SDK error code or a model difference as a result; any other thrown
error is a harness error.

**Scope:** the functions `app_commit_fs_turn_impl`, `app_acquire_fs_claims`,
`app_patterns_overlap`, `app_glob_matches`, `app_is_valid_rel_symlink` and
`app_ancestor_prefixes`. The active definition of a function is the text from
`CREATE OR REPLACE FUNCTION <name>(` to the next line `$$;` in the last migration file, by file
name, that defines it. Out: functions that only RLS on or blob pins reach, and mutations of the
RLS policies (D6).

```gherkin
@AC11 @integration
Scenario: Each seeded bug is found and shrunk
  Given the list of seeded bugs has between 15 and 20 entries
  When the seeded bug test runs each one on its own database with seed 20261224
  Then each one is found by a model difference within 400 runs
  And each counterexample that fast-check shrinks has at most 8 operations up to the failing one
  And the test prints one FOUND line for each seeded bug
```

## Application Developer

### J3 Check a workspace with `brainfs fsck`

When I finish a load test or an incident, I want one command to check the stored invariants of a
workspace, so I know that the accounting, the blobs and the history agree with the files.

#### R7 fsck reports each broken invariant

When a developer runs `brainfs fsck` with a database URL and a workspace, the app must run each
invariant (K3) on that workspace in one read-only transaction at repeatable-read isolation, and
print each broken one with its id, its rule and up to 3 sample rows.
The app must exit 0 when no invariant is broken, and 1 when one or more are broken.
If the URL or the workspace is missing, the workspace does not exist, or the database cannot be
read, then the app must print the reason on stderr and exit 2.
While RLS is on, the app must run fsck as `brainfs_admin`, as `gcBlobs` does, and exit 2 with the
grant hint when the login cannot assume it.

**Scope:** the invariants of K3. I7 and I8 follow the physical history of each path after the
workspace's `pruned_through_commit_id`: writes, deletes, renames as source (`previous_path`) and as
destination, and checkpoints, superseded ones included, coalesced rows skipped. A step the history
cannot prove (a pruned row, a `copySource` copy that looks like a move) is skipped, never reported.
The oracle of a clean history is every workspace of AC2, AC5, AC7 and AC13. Out: the object store's bytes and search chunks (D6) · a workspace other than the one named (R8).

```gherkin
@AC12 @integration @cli
Scenario Outline: fsck finds each broken invariant
  Given workspace kernos with 3 committed files and a history of 4 commits
  And the test database has <damage>
  When the developer runs "brainfs fsck --workspace kernos --json"
  Then the exit code is 1
  And the JSON lists the broken invariant <id>

  Examples:
    | damage                                               | id                      |
    | used_bytes raised by 1                               | I1-used-bytes           |
    | max_bytes set below used_bytes                       | I2-quota                |
    | head_commit_id set to 0                              | I3-head                 |
    | one blob row whose byte_size differs from its file   | I4-blob-present         |
    | one blob ref_count raised by 1                       | I5-ref-count            |
    | a file row below another file                        | I6-file-or-directory    |
    | a file row whose newest change is a delete           | I7-state-equals-history |
    | a write row with a wrong previous digest             | I8-hash-chain           |
    | a rename row with a wrong previous digest            | I8-hash-chain           |
    | inline bytes of one blob replaced, same length       | I4-blob-present         |

@AC13 @integration @cli
Scenario Outline: fsck of a clean workspace
  Given workspace kernos after <history>
  When the developer runs "brainfs fsck --workspace kernos"
  Then the exit code is 0
  And the output reads "kernos: 8 invariants checked, 0 broken"

  Examples:
    | history                                                       |
    | the 32-agent chaos test                                       |
    | a write of A, a checkpoint of B and a final commit of C       |
    | a rename of x to y, a new x, and gcBlobs with retainCommits 1 |
    | a copySource rename of x to y, then a write of y              |
    | gcBlobs with retainCommits 0                                  |

@AC23 @integration @cli
Scenario Outline: fsck stops with exit 2 when it cannot check
  Given <state>
  When the developer runs "brainfs fsck <args>"
  Then the exit code is 2
  And stderr names <reason>

  Examples:
    | state                                       | args                   | reason                     |
    | no BRAINFS_DATABASE_URL, no DATABASE_URL, no --database-url | --workspace kernos | the missing Postgres URL |
    | a database URL and no BRAINFS_WORKSPACE     |                        | the missing workspace      |
    | a database URL                              | --workspace nobody     | workspace nobody not found |
    | RLS on, a login without brainfs_admin       | --workspace kernos     | the brainfs_admin grant    |
    | a database URL to a closed port             | --workspace kernos     | the connection failure     |
    | a database with no brainfs tables           | --workspace kernos     | the missing schema         |
```

#### R8 fsck reads one workspace only

The app must read the rows of the named workspace, and of the blobs that its rows name only their
digest, size, reference count, the number of rows that refer to them across the host, and a
digest of their inline bytes computed in the database; it must
print no workspace id, path or content of another workspace, and never write a row.

**Scope:** `fs_workspaces`, `fs_files`, `fs_commits` and `fs_commit_changes` filtered by
`workspace_id`; `fs_blobs` and `fs_blob_pins` (host-wide, by digest) counted only for digests the
workspace names. Out: none.

```gherkin
@AC14 @integration @cli
Scenario: A broken workspace of another tenant does not show
  Given workspace rival shares one digest with kernos and has used_bytes raised by 1, and kernos is clean
  When the developer runs "brainfs fsck --workspace kernos --json"
  Then the exit code is 0
  And the output contains no "rival"
  And the database has the same rows as before the command
```

#### R9 fsck stays off the SDK and the gateway

The app must offer fsck on the CLI and in the `brainfs-core` Rust crate only; the npm package and
the gateway must not expose it.

**Scope:** the exports of `@braingrid/brainfs`, `@braingrid/brainfs/ai` and
`@braingrid/brainfs/gateway` and the methods of `BrainFs` and `BrainFsTurn`, compared
case-insensitively; the gateway answer to the 2 fsck URLs of AC21. Out: any other gateway route
(D4).

```gherkin
@AC15 @unit @sdk
Scenario: The npm package has no fsck
  Given the built @braingrid/brainfs package
  When a test reads the exports of its 3 entry points and the methods of BrainFs and BrainFsTurn
  Then no name contains "fsck" in any case

@AC21 @integration @gateway
Scenario: The gateway has no fsck route
  Given a running Mount Gateway with a valid token for workspace kernos
  When the token holder sends GET and POST to /v1/fsck and to /v1/workspaces/kernos/fsck
  Then each answer is 404
```

#### R10 The heavy tests end with fsck

When the 32-agent chaos test, the blob pin tests and the mount save tests end, the app must run
`brainfs fsck` on each workspace of the file's database that exists at that time, and fail the
test on any exit code but 0, when the CLI binary is missing, or when a workspace the file names as
kept does not exist.

**Scope:** `perf-and-battle.test.ts`, `blob-pins.test.ts`, `mount-auto-save.test.ts`, every
workspace that exists in the file's database at its end. Out: workspaces a test deletes on
purpose (D5) · other integration files (D5).

```gherkin
@AC16 @integration @cli
Scenario Outline: A heavy test checks its workspaces
  Given the test file <file>
  When its last test finishes
  Then brainfs fsck ran on each workspace that exists in the file's database
  And each run exited 0

  Examples:
    | file                     |
    | perf-and-battle.test.ts  |
    | blob-pins.test.ts        |
    | mount-auto-save.test.ts  |
```

### J4 Get the Postgres error code from the in-memory store

When I take the in-memory store in my unit tests, I want the same error code as Postgres for one
refused commit, so my error handling works the same in tests and in production.

#### R11 Quota before the path rule

If a commit that no claim, source, hash or symlink check refuses both exceeds the workspace quota and makes a
path a file and a directory, then the in-memory store must refuse it with `quota_exceeded`, as
Postgres does.
If such a commit only makes a path a file and a directory, then both stores must refuse it with
`invalid_argument`.

```gherkin
@AC17 @unit @sdk
Scenario Outline: The in-memory store names the Postgres code
  Given an in-memory workspace with max_bytes 64
  When one turn writes <writes> and commits
  Then the commit is refused with <code>

  Examples:
    | writes                                       | code             |
    | "a/b" 9 bytes, "a" 26 bytes, "d" 30 bytes    | quota_exceeded   |
    | "a/b" 9 bytes, "a" 26 bytes                  | invalid_argument |
    | "d" 65 bytes                                 | quota_exceeded   |

@AC18 @integration @sdk
Scenario Outline: Both stores give one code for one refused commit
  Given a dbAdapter workspace and an in-memory workspace, each with max_bytes 64
  When the same turn writes <writes> and commits on each
  Then both refuse with <code>

  Examples:
    | writes                                       | code             |
    | "a/b" 9 bytes, "a" 26 bytes, "d" 30 bytes    | quota_exceeded   |
    | "a/b" 9 bytes, "a" 26 bytes                  | invalid_argument |
```

## Always

#### R12 The added tests fit the check run

The app must add less than 30 s to the `verify:unit` unit (a sandbox) and less than 240 s to the
`verify:integration` unit (the Mac, at a load average below 40), with a test timeout set in each
new file, fixed seeds and no test retry.
When `FV_SEED` is set, the app must use it as the seed of every model property; when `FV_RUNS`
is set, the app must use it as the run count of every model property on a store; the seeded bug
test keeps its limit of 400 runs and ignores `FV_RUNS`. If either is set to a value that is not a positive integer, then the app must fail
the test file with the name of the variable.

**Scope:** the elapsed time of the `verify:unit` and `verify:integration` units in the check run
of this branch against the last check run of `dev`, and the sum of the test durations of each new
file and of the 3 heavy files from the verbose log; the forms `retry:` in a vitest config or a
test's options and `.retry(`. Out: none.

```gherkin
@AC19 @unit
Scenario Outline: The model test reads its seed and runs from the environment
  Given FV_SEED is <seed> and FV_RUNS is <runs>
  When the model test file loads
  Then it <result>

  Examples:
    | seed     | runs  | result                                          |
    | unset    | unset | uses seed 20261224 and the K1 run counts        |
    | 7        | 12    | uses seed 7 and 12 runs on every store kind     |
    | 0x10     | unset | fails with "FV_SEED must be a positive integer" |
    | unset    | -3    | fails with "FV_RUNS must be a positive integer" |

@AC24 @unit
Scenario: No added test retries
  Given vitest.config.ts and the new test files other than fv-contracts.test.ts
  When fv-contracts.test.ts reads them
  Then none matches the pattern "retry\s*:" or ".retry("
  And each new model test file takes its seed and runs from the one reader in tests/support/commit-model.ts
```

#### R13 fast-check is a root dev dependency only

The app must add `fast-check` with an exact version to the root `devDependencies` only.

**Scope:** every dependency field (`dependencies`, `devDependencies`, `peerDependencies`,
`optionalDependencies`) of the root `package.json` and of `packages/brainfs/package.json`. Out: none.

```gherkin
@AC20 @unit
Scenario: The npm package gains no dependency
  Given the root package.json and packages/brainfs/package.json
  When a test reads them
  Then the root devDependencies has fast-check with an exact version
  And no other dependency field of the root package.json names fast-check
  And no dependency field of packages/brainfs/package.json names fast-check
  And packages/brainfs/package.json has no dependencies field with entries
```

#### R14 The pull request reports what the build measured and what it left out

When the pull request is ready, its body must state: the run count and the measured time of each
added test file and of the 3 heavy files (D7); the answer on Linux FUSE `flush`, `fsync` and
rename flags, with what the docs promise (D2); one `outside this goal` line for each item of D3;
and each FINDING test with its store difference (R2).

**Scope:** each new test file and each of the 3 heavy files, with its run count (for the seeded
bugs, the runs each one used up to its find) and its time; the Linux FUSE answer; the 6 items of
D3; each FINDING test. Out: none.

```gherkin
@AC27 @user
Scenario: The pull request body holds the report
  Given the pull request of this plan is ready
  When Nico reads its body
  Then it has a table of each added test file and of the 3 heavy files with its run count and measured time
  And a section on Linux FUSE flush, fsync and rename flags that quotes what docs/cli.md and README.md promise
  And one "outside this goal" line for each of the 6 items of D3
  And a line for each FINDING test
```

## Docs and changelog

**Changelog** (feature), the text a customer reads:

> **Check a workspace with `brainfs fsck`.** Run `brainfs fsck --workspace <id>` after a load test
> or an incident. It checks that the stored byte count, the blobs and the history agree with the
> files, prints each broken rule with sample rows, and exits 1 when it finds one. The in-memory
> store now refuses a commit that breaks both the quota and a path rule with `quota_exceeded`,
> as Postgres does.

**Docs**

- `docs/cli.md`: the `brainfs fsck` command, its options, its output, its exit codes and the
  `brainfs_admin` note for RLS.
- `docs/sdk.md`: the refusal order of a commit (R2, R11), rename checks (R4), replay (R5), and
  what another turn sees after a checkpoint and after a refused final commit (R2).
- `README.md`: `fsck` in the CLI command list.
- `docs/architecture.md`: `fsck` in the CLI crate's command list.

## Constraints

- **K1 Store kinds and runs:** in-memory 150 runs, `dbAdapter` 150 runs, `databaseUrl` 40 runs,
  `databaseUrl` with RLS on 40 runs, up to 40 operations a run, seed 20261224. Source: the Fable
  report, section 5.1, and the brief ("Keep the run counts").
- **K2 Seeded bugs:** 15 to 20 distinct text edits of the functions in R6's scope, at least 10 of
  them in `app_commit_fs_turn_impl`. Source: the brief ("15 to 20 mutants of
  app_commit_fs_turn_impl and nearby SQL").
- **K3 Invariants:** I1-used-bytes, I2-quota, I3-head, I4-blob-present, I5-ref-count,
  I6-file-or-directory, I7-state-equals-history, I8-hash-chain, with the rules of
  `prototype/fsck.ts` of the Fable report and the corrections of R7's Scope; I4 also checks that
  inline bytes hash to their digest. Source: the Fable
  report, section 5 and `prototype/fsck.ts` at 3a9f0b2.

## Assumptions

- Postgres checks the quota before the file-or-directory rule, and the in-memory store checks the
  path rule first. Checked: `crates/brainfs-core/src/store.rs` memory `commit_turn` and the Fable
  F1 run.
- Postgres refuses `path_claimed` before `cas_conflict`, and `quota_exceeded` before the
  file-or-directory `invalid_argument`. Checked: `migrations/20261207145518_workspace_rpcs.sql`
  lines 2337, 2480, 3061, 3074.
- A rename whose source another turn deleted is refused with `not_found`. Checked: the plan
  review read of the SQL rename branch and `turn.rs`.
- `fs_files.sha256` is a foreign key to `fs_blobs`, and `fs_workspaces.pruned_through_commit_id`
  marks pruned history. Checked: `migrations/20261206060000_brainfs_core.sql`.
- With RLS on, `brainfs_admin` reads every tenant table and `fs_blobs`. Checked:
  `migrations/20261207145519_workspace_rls.sql` (FORCE with admin bypass) and `_brainfs_enter_admin`.
- The tests that turn RLS on take the suite lock, and a guard test lists them. Checked:
  `tests/unit/rls-suite-guards.test.ts`.
- The SDK exposes `renameFile`, `writeSymlink`, `checkpoint`, `claimPaths` and `releaseClaim`.
  Checked: `packages/brainfs/src/index.ts`.

## Decisions

- **D1** (made): Nico approved both plan stops in advance: "Yes build non stop".
- **D2** (made): Linux FUSE `flush`, `fsync` and rename flags are a report in the pull request,
  with no code change, and the report says whether the docs promise otherwise: "Check one Astra
  observation and report it, do not fix it in this PR".
- **D3** (made): out of this goal, listed in the pull request as `outside this goal` lines: fault
  wrappers, fsx and pjdfstest, the RLS catalog check, seeded schedules for the mount save and
  catch-up protocol, the user test kit, and one line on the docs drift of `hashtext` against
  `hashtextextended`.
- **D4** (made): `fsck` is a CLI command and a `brainfs-core` function only; the npm package and
  the gateway do not expose it. Agent decision: the brief names a CLI command, and a gateway token
  must not reach workspace accounting. A gateway route other than the 2 URLs of AC21 is held by
  review, not by a test.
- **D5** (made): fsck runs at the end of the three files the brief names (chaos, pins, mount) on
  each workspace that exists then; a workspace a test deletes on purpose is not checked; another
  integration file adds fsck when it writes a new kind of row. Agent decision.
- **D6** (made): the model has no blob above 256 KiB, no object store, no gateway commit, no
  `checkpoint(false)`, no claim expiry and no mutation of the RLS policies; fsck does not check
  object-store bytes or search chunks; parallel SQL runs in the counter, two-writer and identical
  submission (AC22) cases only.
  Agent decision: these belong to the Next list (fault wrappers, seeded schedules, RLS catalog
  check), and a fixed seed cannot reproduce a clock boundary.
- **D7** (made): the pull request states the run counts and the measured times of every added
  test: "state counts and times in the PR".

## Technical design

### Approach

The prototype of the Fable report moves into the repository. The model and the runner live in
`tests/support/commit-model.ts` with no database import, so the unit project can import them.
The in-memory half runs in `tests/unit/commit-model.test.ts`. The Postgres half runs in
`tests/integration/commit-model.test.ts`, the Astra cases and the history check in
`tests/integration/turn-orders.test.ts`, and the seeded bugs in
`tests/integration/seeded-bugs.test.ts`. The RLS-on store kind runs in its own file,
`tests/integration/commit-model-rls.test.ts`, which takes the RLS suite lock and joins the guard's
list; the RLS example of AC23 runs in that file too.

The model grows by one operation at a time: rename, then symlink, then claims, then checkpoints.
Each one first runs on the `dbAdapter` store, and the Postgres behaviour becomes the model's rule
(R2).

The invariants move to Rust: `crates/brainfs-core/src/fsck.rs` holds the 8 queries and runs them on
a plain `tokio-postgres` connection in `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`, never
through the handle builder (which calls `ensure_workspace` and would create a missing workspace).
The I1 and I3 subqueries filter by `workspace_id` inside; I5 counts the host-wide rows of the
digests the workspace names. The CLI command calls it and maps a
failure to exit 2 itself. The tests call the CLI binary through
`tests/integration/helpers/fsck.ts`, so one copy of the queries exists.

F1: the memory store's file-or-directory loop moves below its quota check.

AC12 makes its damage with direct SQL as the test's database owner; I4 is damaged by a blob row
whose `byte_size` differs from its file, because the foreign key forbids a missing blob.

Planner's call: the seeded bugs run on the `dbAdapter` store only (the store does not change the
SQL, and one store keeps the run inside the budget).
Planner's call: a model difference that is a real product bug is fixed in this pull request when
the fix is under 30 lines; else the model states today's behaviour, a FINDING test pins it, and
the build report lists it as an `outside this goal` line (a finding is not an ask, so no cut).

Planner's calls from the plan review:

- The runner opens a new workspace `kernos-model-<n>` for each run and each shrink attempt.
- The runner compares claims by pattern and session, and commits by outcome code, `idempotent`
  and `usedBytes`; it maps a store's claim ids and commit ids to the model's by order.
- After any commit attempt, refused or not, the runner starts a new turn, as an agent does; a
  retry of a refused turn object is out of the model.
- A link chain and a cycle take the Postgres result as the rule.
- `codeOf` maps only `BrainFsSdkError` codes; any other error is rethrown as a harness error.
- I8 reads `physical_op` where the SQL writes it, and orders rows of one commit by the SQL's
  mutation order; the clean workspaces of AC2, AC5, AC7 and AC13 are its oracle.
- The fsck helper takes the list of workspaces each heavy file keeps and fails when one is gone.

### Data and state

No schema change. No migration, unless a product fix that the model finds (the Planner's call of
the Approach) changes a SQL function: then one new timestamped migration replaces that function.
fsck reads `fs_workspaces`, `fs_files`, `fs_commits` and
`fs_commit_changes` filtered by `workspace_id`, and `fs_blobs` and `fs_blob_pins` (host-wide pins
keyed by scope and digest) only for the digests the workspace names.

### Contracts

CLI:

```
brainfs fsck [--json]      (needs --database-url and --workspace, or their env vars)

kernos: 8 invariants checked, 0 broken                              exit 0

kernos: 8 invariants checked, 1 broken                              exit 1
  I1-used-bytes: fs_workspaces.used_bytes equals the sum of the file sizes
    {"used_bytes":43,"sum_of_files":42}

--json:
{ "workspaceId": "kernos", "ok": false, "checked": ["I1-used-bytes", ...],
  "broken": [{ "id": "I1-used-bytes", "rule": "...", "rows": [{ ... }] }] }

missing URL or workspace, unknown workspace, no brainfs_admin with RLS on, or the
database cannot be read: the reason on stderr, exit 2
```

Rust: `brainfs_core::fsck::check_workspace(url, workspace_id) -> Result<FsckReport, FsckError>`.

SDK: no new API. `commit()` on the in-memory store changes one error code (R11).

### Service boundaries

fsck logic: `brainfs-core` (`fsck.rs`), scoped to one `workspace_id`. CLI: argument parsing,
output and exit codes only.

### Replace or coexist

The research prototype stays on its research branch; nothing of it merges except what moves
into `tests/` and `crates/`. No old path overlaps.

### UI library

no UI surface.

### Events

none: no new user action emits an event.

### Proof needs

none: every test runs on the local Docker Postgres. No live write, no credential, no unmerged
pull request.

### Rollout

none: no production step. No release and no npm publish in this goal.

### Files

modify:

- `package.json`, `pnpm-lock.yaml`: `fast-check` dev dependency.
- `crates/brainfs-core/src/lib.rs`: export of the fsck module.
- `crates/brainfs-core/src/store.rs`: F1 order in the memory store.
- `crates/brainfs-cli/src/main.rs`: the `fsck` command.
- `tests/integration/perf-and-battle.test.ts`, `tests/integration/blob-pins.test.ts`,
  `tests/integration/mount-auto-save.test.ts`: fsck at the end.
- `tests/unit/rls-suite-guards.test.ts`: the new RLS-on file in the list.
- `docs/cli.md`, `docs/sdk.md`, `docs/architecture.md`, `README.md`.

create:

- `crates/brainfs-core/src/fsck.rs`
- `tests/support/commit-model.ts`
- `tests/unit/commit-model.test.ts`
- `tests/unit/fv-contracts.test.ts`
- `tests/integration/helpers/fsck.ts`
- `tests/integration/helpers/model-bench.ts`
- `tests/integration/helpers/sql-mutants.ts`
- `tests/integration/commit-model.test.ts`
- `tests/integration/commit-model-rls.test.ts`
- `tests/integration/turn-orders.test.ts`
- `tests/integration/seeded-bugs.test.ts`
- `tests/integration/fsck.test.ts`
- `changelog/entries/2026-12-24-01-brainfs-fsck.ts`

## Record

- Agent: Claude Code. Session ID: 5c5f9302-a142-4319-86ac-fa7db7fa94d9.
- Build agent: Claude Code (claude-opus-5-5).
- Build session: 5c5f9302-a142-4319-86ac-fa7db7fa94d9.
- Baseline: origin/dev @ 95afebe6150a38db1b3b4b70e7d6b11536877f54 fetched 2026-12-24T17:39Z.
- Inputs checked: empty (a run of 1 operation) → AC1 · huge (40 operations, quota of 64 bytes) →
  AC1, AC2 · malformed (a file below a file) → AC17 · concurrent → AC6, AC7, AC22 · retried → AC10, AC26 · partial
  failure → AC9, AC10 · stale → AC5, AC8 · another tenant → AC14 · unknown workspace → AC23 · a
  seeded bug → AC11.
- Plan review: P1 → Planner's call · P2 → R1 · P3 → R1 · P4 → R1 · P5 → D6 · P6 → R2 · P7 → R2 · P8 → D6 · P9 → D3 · P10 → AC7 · P11 → not a problem (a cas_conflict refusal in AC7 is only possible when two turns read before either committed, so refusals prove overlap) · P12 → AC8 · P13 → R4 · P14 → AC8 · P15 → R5 · P16 → R5 · P17 → R5 · P18 → AC22 · P19 → R5 · P20 → R6 · P21 → R6 · P22 → not a problem (an edit with no effect is not found, so AC11 fails loudly; each edit is reviewed text) · P23 → AC11 · P24 → D6 · P25 → AC12 · P26 → R7 · P27 → R7 · P28 → R7 · P29 → AC12 · P30 → R7 · P31 → AC23 · P32 → AC23 · P33 → D6 · P34 → Planner's call · P35 → R8 · P36 → not a problem (the design puts the filter inside each subquery and the review reads the SQL; AC14 proves the output) · P37 → Planner's call · P38 → D4 · P39 → D4 · P40 → R10 · P41 → R10 · P42 → R10 · P43 → not a problem (R11 now names the source check, so a deleted rename source is outside its condition) · P44 → R12 · P45 → not a problem (R12 now measures the elapsed time of the whole units against the last dev check run, builds and Rust tests included) · P46 → AC19 · P47 → AC24 · P48 → AC20 · P49 → R14 · P50 → R14 · P51 → R14 · P52 → R4 · P53 → R5 · P54 → R8 · P55 → R9 · P56 → R12 · B1 → R8 · B2 → AC8 · B3 → K3 · B4 → AC23 · B5 → D4 · B6 → Planner's call · P57 → R1 · P58 → R1 · P59 → AC4 · P60 → not a problem (R2 now orders the checks of one mutation as the SQL does: destination hash before source) · P61 → AC25 · P62 → AC8 · P63 → AC10 · P64 → AC26 · P65 → R7 · P66 → Planner's call · P67 → R7 · P68 → Planner's call · P69 → D5 · P70 → AC24 · B7 → R1 · B8 → R7 · B9 → R7 · P71 → R1 · P72 → Planner's call · P73 → Planner's call · P74 → R2 · P75 → Planner's call · P76 → AC26 · P77 → AC26 · P78 → Planner's call · P79 → K2 · P80 → Planner's call · P81 → Planner's call · P82 → K3 · P83 → AC23 · P84 → R10 · P85 → R12 · P86 → R14 · B10 → AC26 · B11 → K3 · B12 → R1 · B13 → Planner's call

## Tree

| ID | Title | Proves | Blocked by |
|---|---|---|---|
| BFS-45 | A developer checks a workspace with brainfs fsck | AC12, AC13, AC14, AC15, AC16, AC21, AC23 | none |
| BFS-46 | The in-memory store gives the Postgres error code for a commit that breaks two rules | AC17, AC18 | none |
| BFS-47 | One model of the turn protocol runs against every store | AC1, AC2, AC3, AC4, AC19, AC20 | BFS-45, BFS-46 |
| BFS-48 | Two writers, renames and replays keep every acknowledged write | AC5, AC6, AC7, AC8, AC9, AC10, AC22, AC25, AC26, AC28 | BFS-45, BFS-47 |
| BFS-49 | Every seeded bug in the commit SQL is found | AC11, AC24, AC27 | BFS-47, BFS-48 |

Coverage, scenario → child: AC1 to AC4, AC19, AC20 → BFS-47 · AC5 to AC10, AC22, AC25, AC26, AC28 → BFS-48 · AC11, AC24, AC27 → BFS-49 · AC12 to AC16, AC21, AC23 → BFS-45 · AC17, AC18 → BFS-46. Changelog entry → BFS-45. Docs: `docs/cli.md`, `docs/architecture.md`, `README.md` → BFS-45; `docs/sdk.md` → BFS-46 and BFS-47. Surfaces: Node SDK → BFS-46, BFS-47; Mount Gateway (absence) → BFS-45; CLI and Mount → BFS-45.

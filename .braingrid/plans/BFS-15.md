# Layers built on brainfs keep shared blobs through garbage collection

**Type:** feature · **Size (predicted):** large (T3: escalator: **/*.sql) · **Parent:** BFS-15

## Goal

A host service that stores its own content-addressed history on top of brainfs (first user:
braingit) reuses the bytes brainfs already holds in `fs_blobs` and the object store, and pins
the digests it references under its own scope. `gcBlobs`, history pruning and workspace deletion
then never delete a pinned blob, and a blob becomes collectable again when its last pin goes.
After the workspace that wrote a blob is deleted, the scope that pins it can still read it and
stage it into a new workspace without copying a byte. Today `ref_count` counts only `fs_files` and `fs_commit_changes`, so pruning a workspace's
history deletes bytes that a braingit commit still references.

**Fails if:**

- a blob that a scope still pins is missing from `fs_blobs` or from the object store after any
  `gcBlobs` run.
- a 100-file commit in `pnpm bench:ab` takes more than 5% longer than at the baseline.
- a pin lets a workspace learn of, keep or read a blob that it could not read before the pin,
  except through the scope that pins it.
- restoring a pinned 50 MiB object-store file into a new workspace uploads or downloads its bytes.

**Prototype:** Open the prototype → https://app.radial.build/p/braingrid/BFS-15/ed29042a-c570-4d8c-90ce-ee5c2b6eb086 · contracts only, no UI surface: no critic.

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Application Developer | none: a host process with a Postgres URL or a `dbAdapter` | J1 Keep shared blobs alive · J2 Release shared blobs · J3 Read a scope's pins · J4 Restore pinned contents into a new workspace · J5 Read pinned contents |

Starting state of every scenario: a Postgres database migrated to this plan's schema, the
workspaces `kernos` and `rival`, a `MemoryObjectStore` for blobs above the inline tier (K1), and
a host process that opened an unrestricted `kernos` handle through the Node SDK. A scenario
with a `store` column runs on the stores it names: `databaseUrl` (PostgresStore) or `dbAdapter`
(JsDbAdapterStore over the async test adapter of Proof needs). "Past the staging window" means
the test set `fs_blobs.pending_until`, `fs_workspace_blobs.pending_until` and
`fs_workspace_blobs.staged_at` 16 minutes into the past in SQL. A `Given` of a scenario
replaces the part of the starting state that it names.

braingit is a host service that holds the database credentials. It acts as the Application
Developer. An AI agent inside a sandbox is a caller on a surface, never an actor.

## Surfaces

| Job | Node SDK | Mount Gateway | CLI and Mount |
|---|---|---|---|
| J1 Keep shared blobs alive | `BrainFs.pinBlobs` · AC2 | not exposed (D1) · AC14 | not exposed (D1) · AC15 |
| J2 Release shared blobs | `BrainFs.unpinBlobs`, `BrainFs.unpinScope` · AC7 | not exposed (D1) · AC14 | not exposed (D1) · AC15 |
| J3 Read a scope's pins | `BrainFs.listPinnedBlobs` · AC9 | not exposed (D1) · AC14 | not exposed (D1) · AC15 |
| J4 Restore pinned contents into a new workspace | `BrainFs.stagePinnedBlobs` · AC26 | not exposed (D7) · AC14 | not exposed (D7) · AC15 |
| J5 Read pinned contents | `BrainFs.readPinnedBlob` · AC31 | not exposed (D7) · AC14 | not exposed (D7) · AC15 |

The Rust API (`BrainFsStore` and `BrainFsHandle`) sits below every surface. The `@unit`
scenarios prove it for `MemoryStore`.

## Application Developer

### J1 Keep shared blobs alive

When my layer records a commit that references file contents brainfs already stores, I want to
pin those digests under my scope, so brainfs garbage collection never deletes bytes my layer
still needs.

#### R1 A pinned blob survives every collection path

While a scope pins a digest, the app must keep its `fs_blobs` row and its bytes (inline, or the
object at its `storage_key`) through `gcBlobs` at any `retainCommits`, history pruning, expiry of
a staging authorization, and deletion of every workspace that referenced it.
When a host stages a digest that `fs_blobs` already holds, the app must extend its staging
window (K3) whatever its `ref_count`, on every store.
When the last pin, file and change that name a digest are gone, the app must let the next
`gcBlobs` that reconciles it delete the blob, as it does today.

**Scope:** the collection paths `gcBlobs` history pruning, the expiry of a staging authorization
(K3), and a deleted workspace row (`DELETE FROM fs_workspaces`, which cascades files, commits and
changes), on the stores PostgresStore, JsDbAdapterStore and MemoryStore, for both blob tiers
(K1), and the re-stage of a held digest. Out: none

```gherkin
@AC1 @unit
Scenario Outline: MemoryStore keeps a pinned blob through each collection path
  Given MemoryStore workspace "kernos" committed "src/a.bin" holding <tier> blob X
  And scope "braingit:kernos-repo" pins X through the "kernos" handle
  When <event> and then "kernos" runs gcBlobs with retainCommits 0
  Then gcBlobs does not report X as deleted
  And the store's blob table holds X with its <tier> bytes
  And read_blob_authorized("kernos", X) <read>

  Examples:
    | tier                        | event                                           | read                     |
    | an inline 1024-byte         | a commit deletes "src/a.bin"                    | fails with not_found     |
    | an object-store 300000-byte | a commit deletes "src/a.bin"                    | fails with not_found     |
    | an inline 1024-byte         | the test helper removes "kernos" with its rows  | fails with not_found     |
    | an object-store 300000-byte | the test helper removes "kernos" with its rows  | fails with not_found     |

@AC2 @integration @sdk
Scenario Outline: Postgres stores keep a pinned blob through each collection path
  Given the host opened "kernos" with <store>
  And "kernos" committed "src/a.bin" holding <tier> blob X
  And the host called pinBlobs("braingit:kernos-repo", [X])
  When <event> and then the host runs gcBlobs with retainCommits 0 on "kernos" and on "rival"
  Then neither gcBlobs result lists X
  And fs_blobs holds X with ref_count <refs>
  And <bytes check>

  Examples:
    | store       | tier                        | event                                          | refs       | bytes check                                  |
    | databaseUrl | an inline 1024-byte         | a commit deletes "src/a.bin"                   | 1          | fs_blobs.content of X is the 1024 bytes      |
    | databaseUrl | an object-store 300000-byte | a commit deletes "src/a.bin"                   | 1          | the object store still holds X's storage_key |
    | databaseUrl | an inline 1024-byte         | the row "kernos" is deleted from fs_workspaces | at least 1 | fs_blobs.content of X is the 1024 bytes      |
    | databaseUrl | an object-store 300000-byte | the row "kernos" is deleted from fs_workspaces | at least 1 | the object store still holds X's storage_key |
    | dbAdapter   | an inline 1024-byte         | a commit deletes "src/a.bin"                   | 1          | fs_blobs.content of X is the 1024 bytes      |
    | dbAdapter   | an object-store 300000-byte | the row "kernos" is deleted from fs_workspaces | at least 1 | the object store still holds X's storage_key |

@AC3 @integration @sdk
Scenario: A blob staged and pinned inside the staging window outlives the window
  Given a "kernos" gateway token staged the 300000-byte blob Y with PUT /v1/blobs/Y and committed nothing
  And the host called pinBlobs("braingit:kernos-repo", [Y]) through the "kernos" handle
  When Y is past the staging window and the host runs gcBlobs with retainCommits 0
  Then the staging authorization of Y in "kernos" is gone
  And fs_blobs holds Y with ref_count 1
  And the object store still holds Y's storage_key

@AC21 @integration @sdk
Scenario Outline: Re-staging a pinned-only blob protects it until its commit
  Given the host opened "kernos" with <store>
  And the 300000-byte blob X is pinned only by "braingit:a" and has no staging window
  When "kernos" stages X again, then the host calls unpinBlobs("braingit:a", [X]) and gcBlobs with retainCommits 0 on "rival"
  Then fs_blobs.pending_until of X is at least 14 minutes in the future
  And gcBlobs does not list X
  And a "kernos" commit of "src/x.bin" with digest X succeeds

  Examples:
    | store       |
    | databaseUrl |
    | dbAdapter   |
```

#### R2 ref_count counts pins at every recompute

When the app recomputes `fs_blobs.ref_count` for a digest, the app must first hold the row lock
of every digest it recomputes, in ascending `sha256` order, and then set it to the count of
`fs_files` rows that name it, plus the distinct `(commit_id, path)` change rows that name it as
`sha256` or `previous_sha256`, plus the `fs_blob_pins` rows that name it, read after the locks
are held.
AC1 and AC8 prove the `MemoryStore` site.

**Scope:** the 8 recompute sites: the main path of `app_commit_fs_turn_impl`, its checkpoint
collapse, `PostgresStore::gc_blobs`, `JsDbAdapterStore::gc_blobs`, the reachability set of
`MemoryStore::gc_blobs`, pin, unpin, and unpin of a scope. Out: none.

```gherkin
@AC4 @integration @sdk
Scenario Outline: Each recompute site counts pins
  Given the host opened "kernos" with <store>
  And blob X is pinned by scopes "braingit:a" and "braingit:b"
  And <setup>
  When <act>
  Then ref_count of X equals <pins> plus the fs_files rows and distinct fs_commit_changes rows that name X

  Examples:
    | store       | setup                                                  | act                                                | pins |
    | databaseUrl | "kernos" committed "src/a.bin" = X                     | a commit deletes "src/a.bin"                       | 2    |
    | databaseUrl | turn "t1" wrote "src/a.bin" = X in checkpoints 1 and 2 | the final commit of "t1" collapses its checkpoints | 2    |
    | databaseUrl | "kernos" committed then deleted "src/a.bin" = X        | gcBlobs runs with retainCommits 0                  | 2    |
    | dbAdapter   | "kernos" committed then deleted "src/a.bin" = X        | gcBlobs runs with retainCommits 0                  | 2    |
    | databaseUrl | X is staged in "kernos" only                           | pinBlobs("braingit:c", [X]) runs                   | 3    |
    | databaseUrl | X is staged in "kernos" only                           | unpinBlobs("braingit:a", [X]) runs                 | 1    |
    | databaseUrl | X is staged in "kernos" only                           | unpinScope("braingit:b") runs                      | 1    |
```

#### R3 A pin batch is all or nothing

When every digest of a pin batch names a blob in `fs_blobs` with no GC claim that the handle's
workspace may pin (R9), the app must pin each of them under the scope.
If any digest is not a valid digest (K2), then the app must refuse the whole batch with
`invalid_argument` and write no pin.
If any digest names no blob in `fs_blobs`, a blob that a GC run has claimed
(`gc_locked_until` set, expired or not), or a blob the handle's workspace may not pin (R9), then
the app must refuse the whole batch with `blob_not_found`, list every such digest once in
ascending order in the error, and write no pin.
If the scope id is not a valid scope (K5), or the batch holds more than 10,000 digests counted
before duplicates are removed, then the app must refuse it with `invalid_argument` and write no
pin.

**Scope:** the inputs: valid present digests, malformed digests, absent digests, GC-claimed
digests, digests the workspace may not pin, a blank or whitespace scope, a 513-character scope,
a batch of 10,000 and of 10,001 digests, distinct or repeated. Out: none.

```gherkin
@AC5 @integration @sdk
Scenario Outline: A pin batch is accepted or refused whole
  Given "kernos" holds blobs P1 and P2 with no GC claim, and Z1 < Z2 are 64-hex digests fs_blobs does not hold
  When the host calls pinBlobs(<scope>, <digests>) through the "kernos" handle
  Then the call <result>
  And scope "braingit:kernos-repo" pins <pins after>

  Examples:
    | scope                  | digests                                 | result                                                   | pins after |
    | "braingit:kernos-repo" | [P1, P2]                                | returns pinned 2, alreadyPinned 0                        | P1, P2     |
    | "braingit:kernos-repo" | [P1, "ABC"]                             | fails with invalid_argument                              | nothing    |
    | "braingit:kernos-repo" | [P1, Z2, Z1]                            | fails with blob_not_found and sha256s [Z1, Z2]           | nothing    |
    | "braingit:kernos-repo" | [P1, a digest whose GC claim is active] | fails with blob_not_found listing that digest            | nothing    |
    | "braingit:kernos-repo" | [P1, a digest whose GC claim expired]   | fails with blob_not_found listing that digest            | nothing    |
    | "   "                  | [P1]                                    | fails with invalid_argument                              | nothing    |
    | "\t\n"                 | [P1]                                    | fails with invalid_argument                              | nothing    |
    | a 513-character scope  | [P1]                                    | fails with invalid_argument                              | nothing    |
    | "braingit:kernos-repo" | 10,000 distinct staged digests          | returns pinned 10000, alreadyPinned 0                    | the 10,000 |
    | "braingit:kernos-repo" | 10,001 distinct staged digests          | fails with invalid_argument naming the limit 10000       | nothing    |
    | "braingit:kernos-repo" | 10,001 copies of P1                     | fails with invalid_argument naming the limit 10000       | nothing    |

@AC23 @unit
Scenario Outline: MemoryStore applies the same pin batch rules
  Given MemoryStore workspace "kernos" holds P1, and Z1 is a digest the store does not hold
  When the host calls pin_blobs("kernos", <scope>, <digests>)
  Then the call <result>
  And the store holds <pins after> for "braingit:a"

  Examples:
    | scope        | digests                               | result                                 | pins after |
    | "braingit:a" | [P1]                                  | returns pinned 1, already_pinned 0     | P1         |
    | "braingit:a" | [P1, Z1]                              | fails with blob_not_found [Z1]         | nothing    |
    | "braingit:a" | [P1, a digest with an active GC claim]| fails with blob_not_found              | nothing    |
    | "\t"         | [P1]                                  | fails with invalid_argument            | nothing    |
    | "braingit:a" | 10,001 copies of P1                   | fails with invalid_argument            | nothing    |
```

#### R4 Pinning again changes nothing

When a scope pins a digest it already pins, the app must keep the existing pin and its
`created_at`, count it as already pinned, and leave `ref_count` unchanged.
When a batch names a digest more than once, the app must pin it once.
When a batch is empty, the app must return 0 pinned and write nothing.

```gherkin
@AC6 @integration @sdk
Scenario Outline: Repeated and empty pins are no-ops
  Given the host opened "kernos" with <store>
  And scope "braingit:kernos-repo" pinned P1 at time T
  When the host calls pinBlobs("braingit:kernos-repo", <digests>)
  Then the call returns pinned <new>, alreadyPinned <again>
  And the pin of P1 still has created_at T
  And ref_count of P1 is unchanged

  Examples:
    | store       | digests      | new | again |
    | databaseUrl | [P1]         | 0   | 1     |
    | databaseUrl | [P1, P1, P2] | 1   | 1     |
    | databaseUrl | []           | 0   | 0     |
    | dbAdapter   | [P1, P1, P2] | 1   | 1     |

@AC24 @unit
Scenario Outline: MemoryStore treats repeated and empty pins as no-ops
  Given MemoryStore scope "braingit:a" pinned P1 at time T
  When the host calls pin_blobs("kernos", "braingit:a", <digests>)
  Then the call returns pinned <new>, already_pinned <again>
  And the pin of P1 still has created_at T

  Examples:
    | digests      | new | again |
    | [P1, P1, P2] | 1   | 1     |
    | []           | 0   | 0     |
```

### J2 Release shared blobs

When my layer drops a commit or a whole repository, I want to unpin its digests, so brainfs can
reclaim bytes that nothing else uses.

#### R5 Unpin makes a blob collectable again

When a host unpins digests from a scope, or unpins a whole scope, the app must remove exactly
those pins of that scope, recompute `ref_count` for each released digest, and return the count
of pins removed.
When a host unpins a whole scope, the app must remove every pin the scope held when the call
started, whatever their number.
When a released digest has no other pin, file or change and is past its staging window, the app
must let the next `gcBlobs` delete its row and its object.
While another scope still pins a released digest, the app must keep it.
When a host unpins a digest the scope does not pin, or an empty batch, the app must return 0 for
it and change nothing.
If the scope id is not a valid scope (K5), a digest is not a valid digest (K2), or an unpin batch
holds more than 10,000 digests counted before duplicates are removed, then the app must refuse
the call with `invalid_argument` and remove no pin.

**Scope:** the release calls `unpinBlobs` and `unpinScope`, and the inputs: a pinned digest, a
digest pinned by another scope too, a digest the scope does not pin, an empty batch, a repeated
digest, a malformed digest, an invalid scope, 10,001 digests, and a scope of 10,001 pins. Out:
none.

```gherkin
@AC7 @integration @sdk
Scenario Outline: Unpinning releases only the named pins
  Given the host opened "kernos" with <store>
  And the row "kernos" was deleted from fs_workspaces after "src/a.bin" held the 300000-byte blob X
  And <pins>
  When the host calls <release> and then gcBlobs with retainCommits 0 on "rival"
  Then the release <removed>
  And gcBlobs <outcome>

  Examples:
    | store       | pins                                                           | release                           | removed                       | outcome                                                |
    | databaseUrl | "braingit:a" pins X                                            | unpinBlobs("braingit:a", [X])     | returns 1                     | lists X, and the object store no longer holds X's key  |
    | dbAdapter   | "braingit:a" pins X                                            | unpinBlobs("braingit:a", [X])     | returns 1                     | lists X, and the object store no longer holds X's key  |
    | databaseUrl | "braingit:a" and "braingit:b" pin X                            | unpinBlobs("braingit:a", [X])     | returns 1                     | does not list X, and fs_blobs holds X with ref_count 1 |
    | databaseUrl | "braingit:a" pins X and 2 other blobs past the staging window  | unpinScope("braingit:a")          | returns 3                     | lists X and the 2 other blobs                          |
    | databaseUrl | "braingit:b" pins X                                            | unpinBlobs("braingit:a", [X])     | returns 0                     | does not list X                                        |
    | databaseUrl | "braingit:a" pins X                                            | unpinScope("braingit:empty")      | returns 0                     | does not list X                                        |
    | databaseUrl | "braingit:a" pins X                                            | unpinBlobs("braingit:a", [X, X])  | returns 1                     | lists X                                                |
    | databaseUrl | "braingit:a" pins X                                            | unpinBlobs("braingit:a", [])      | returns 0                     | does not list X                                        |
    | databaseUrl | "braingit:a" pins X                                            | unpinBlobs("braingit:a", ["ABC"]) | fails with invalid_argument   | does not list X                                        |
    | databaseUrl | "braingit:a" pins X                                            | unpinBlobs(" ", [X])              | fails with invalid_argument   | does not list X                                        |
    | databaseUrl | "braingit:a" pins X and 10,000 other staged blobs              | unpinScope("braingit:a")          | returns 10001                 | lists X                                                |

@AC8 @unit
Scenario Outline: MemoryStore releases pins to GC
  Given MemoryStore holds the inline 1024-byte blob X that no file or change names
  And <pins>
  When the host calls <release> and runs gcBlobs with retainCommits 0
  Then the release returns <removed>
  And gcBlobs <outcome>

  Examples:
    | pins                                | release                       | removed | outcome         |
    | "braingit:a" pins X                 | unpin_blobs("braingit:a", [X])| 1       | lists X         |
    | "braingit:a" and "braingit:b" pin X | unpin_blobs("braingit:a", [X])| 1       | does not list X |
    | "braingit:a" pins X and Y           | unpin_scope("braingit:a")     | 2       | lists X and Y   |
```

### J3 Read a scope's pins

When my layer reconciles its references with brainfs, I want to list what my scope pins, so I
can find and release pins I no longer need.

#### R6 List a scope's pins in pages

When a host lists the pins of a scope, the app must return only that scope's pins, sorted by
`sha256` ascending, each with `sha256`, `byteSize` and `createdAt` (RFC 3339 UTC), at most
`limit` entries (default 1,000) after the `after` digest.
If the scope id is not a valid scope (K5), `limit` is not an integer from 1 to 10,000, or `after`
is not a valid digest (K2), then the app must refuse with `invalid_argument`.

**Scope:** the inputs: no options, `limit`, `after`, an empty scope, `limit` values 0, -1, 1.5,
10,000 and 10,001, a malformed `after`, and an invalid scope, on PostgresStore, JsDbAdapterStore
and MemoryStore. Out: none.

```gherkin
@AC9 @integration @sdk
Scenario Outline: A scope lists its own pins in pages
  Given the host opened "kernos" with <store>
  And scope "braingit:a" pins the 3 blobs D1 < D2 < D3 and scope "braingit:b" pins D4
  When the host calls listPinnedBlobs(<scope>, <options>)
  Then the call returns <result>

  Examples:
    | store       | scope           | options          | result                           |
    | databaseUrl | "braingit:a"    | {}               | D1, D2, D3 with their byte sizes |
    | databaseUrl | "braingit:a"    | { limit: 2 }     | D1, D2                           |
    | databaseUrl | "braingit:a"    | { after: D2 }    | D3                               |
    | databaseUrl | "braingit:a"    | { after: D3 }    | an empty list                    |
    | databaseUrl | "braingit:none" | {}               | an empty list                    |
    | dbAdapter   | "braingit:a"    | { limit: 2 }     | D1, D2                           |
    | databaseUrl | "braingit:a"    | { limit: 0 }     | an invalid_argument error        |
    | databaseUrl | "braingit:a"    | { limit: -1 }    | an invalid_argument error        |
    | databaseUrl | "braingit:a"    | { limit: 1.5 }   | an invalid_argument error        |
    | databaseUrl | "braingit:a"    | { limit: 10001 } | an invalid_argument error        |
    | databaseUrl | "braingit:a"    | { after: "zz" }  | an invalid_argument error        |
    | databaseUrl | " "             | {}               | an invalid_argument error        |

@AC25 @unit
Scenario: MemoryStore lists a scope's pins in pages
  Given MemoryStore scope "braingit:a" pins D1 < D2 < D3 and scope "braingit:b" pins D4
  When the host lists "braingit:a" with after D1 and limit 1
  Then the call returns D2 only
```

### J4 Restore pinned contents into a new workspace

When the workspace that wrote my files is gone and I check out a pinned commit into a new
workspace, I want to stage the pinned digests into that workspace in one call, so the checkout
commits them without uploading or downloading a byte.

#### R14 Stage pinned blobs into a workspace by scope

When an unrestricted handle stages a batch of digests that its scope pins, and no GC run has
claimed any of them, the app must, in one transaction, create the handle's workspace if it is
absent, give the workspace a staging authorization for each digest for the staging window (K3),
extend each blob's `pending_until` to at least the end of that window, and return the count
staged.
When the batch is empty, the app must return 0 staged and write nothing.
If any digest is not pinned by the scope, or has a GC claim (`gc_locked_until` set, expired or
not), then the app must refuse the whole batch with `blob_not_found`, list every such digest once
in ascending order, and write nothing.
If the handle has restricted `readRoots` or `writeRules`, the scope is not a valid scope (K5), a
digest is not a valid digest (K2), or the batch holds more than 10,000 digests counted before
duplicates are removed, then the app must refuse the call with `invalid_argument` and write
nothing.
The app must count staged bytes toward `max_bytes` only when a commit names them, as for any
staged blob (RB5).

**Scope:** the inputs: digests the scope pins (inline and object-store), a digest another scope
pins, a digest nobody pins, a GC-claimed pinned digest, a mixed batch, an empty batch, 10,001
digests, a malformed digest, an invalid scope, a restricted handle, and a target workspace that
is absent or present, on PostgresStore, JsDbAdapterStore and MemoryStore. Out: none.

```gherkin
@AC26 @integration @sdk
Scenario Outline: A new workspace restores pinned files with no byte copy
  Given the host opened "ws_1" with <store>
  And "ws_1" committed "src/big.bin" = B of 52428800 bytes and "src/a.txt" = A of 1024 bytes
  And the host called pinBlobs("braingit:t1:repo1", [A, B]) through the "ws_1" handle
  And the row "ws_1" was deleted from fs_workspaces
  And the test object store counts its put and get calls from here on
  When the host opens a "ws_2" handle and calls stagePinnedBlobs("braingit:t1:repo1", [B, A])
  And a "ws_2" gateway token commits "src/big.bin" = B and "src/a.txt" = A by digest with POST /v1/commits
  Then stagePinnedBlobs returns staged 2
  And the commit succeeds and the "ws_2" handle lists "src/big.bin" and "src/a.txt"
  And fs_blobs holds 1 row for B and 1 row for A
  And the object store received 0 put calls and 0 get calls

  Examples:
    | store       |
    | databaseUrl |
    | dbAdapter   |

@AC27 @integration @sdk
Scenario Outline: Staging by scope is refused whole unless the scope pins every digest
  Given "braingit:t1:repo1" pins A and B, "braingit:t2:repo9" pins C, and Z is a digest fs_blobs does not hold
  When <caller> calls stagePinnedBlobs(<scope>, <digests>)
  Then the call <result>
  And "ws_2" holds <staged after>

  Examples:
    | caller                                    | scope                 | digests                                 | result                                          | staged after               |
    | an unrestricted "ws_2" handle             | "braingit:t1:repo1"   | [A, B]                                  | returns staged 2                                | staging rows for A and B   |
    | an unrestricted "ws_2" handle             | "braingit:t1:repo1"   | []                                      | returns staged 0                                | no staging row             |
    | an unrestricted "ws_2" handle             | "braingit:t1:repo1"   | [A, C]                                  | fails with blob_not_found and sha256s [C]       | no staging row             |
    | an unrestricted "ws_2" handle             | "braingit:t1:repo1"   | [Z, A]                                  | fails with blob_not_found and sha256s [Z]       | no staging row             |
    | an unrestricted "ws_2" handle             | "braingit:t1:repo1"   | [A, B with an active GC claim]          | fails with blob_not_found and sha256s [B]       | no staging row             |
    | an unrestricted "ws_2" handle             | "braingit:t2:repo9"   | [A]                                     | fails with blob_not_found and sha256s [A]       | no staging row             |
    | a "ws_2" handle with readRoots ["/src"]   | "braingit:t1:repo1"   | [A]                                     | fails with invalid_argument                     | no staging row             |
    | an unrestricted "ws_2" handle             | " "                   | [A]                                     | fails with invalid_argument                     | no staging row             |
    | an unrestricted "ws_2" handle             | "braingit:t1:repo1"   | [A, "ABC"]                              | fails with invalid_argument                     | no staging row             |
    | an unrestricted "ws_2" handle             | "braingit:t1:repo1"   | 10,001 copies of A                      | fails with invalid_argument                     | no staging row             |

@AC28 @integration @sdk
Scenario Outline: A staged pinned blob survives its unpin until the window ends
  Given the host opened "ws_2" with <store>
  And "braingit:t1:repo1" pins the 300000-byte blob B that no file or change names
  And the host called stagePinnedBlobs("braingit:t1:repo1", [B]) through the "ws_2" handle
  When the host calls unpinScope("braingit:t1:repo1") and gcBlobs with retainCommits 0 on "rival" and on "ws_2"
  Then fs_blobs.pending_until of B is at least 14 minutes in the future
  And neither gcBlobs result lists B
  And after B is past the staging window, the next gcBlobs on "ws_2" lists B

  Examples:
    | store       |
    | databaseUrl |
    | dbAdapter   |

@AC29 @integration @sdk
Scenario: A staged pinned blob counts toward quota only when committed
  Given "ws_2" has max_bytes 1048576 and "braingit:t1:repo1" pins B of 52428800 bytes
  When the host calls stagePinnedBlobs("braingit:t1:repo1", [B]) and a "ws_2" gateway token commits "src/big.bin" = B by digest
  Then stagePinnedBlobs returns staged 1 and used_bytes of "ws_2" is 0 after it
  And the commit fails with quota_exceeded

@AC30 @unit
Scenario Outline: MemoryStore stages pinned blobs by scope
  Given MemoryStore scope "braingit:a" pins A, scope "braingit:b" pins C, and the workspace of A was removed
  When the host calls stage_pinned_blobs("ws_2", <scope>, <digests>)
  Then the call <result>

  Examples:
    | scope        | digests | result                                                                 |
    | "braingit:a" | [A]     | returns staged 1, and a "ws_2" commit naming A by digest succeeds      |
    | "braingit:a" | [A, C]  | fails with blob_not_found [C], and "ws_2" has no staging row           |
```

### J5 Read pinned contents

When the workspace that wrote a blob is gone and my layer serves a clone or a blob read, I want
to read the pinned bytes by scope, so large object-store files stay readable through brainfs.

#### R15 Read a pinned blob by scope

When an unrestricted handle reads a digest that its scope pins and no GC run has claimed, the
app must return the blob's full bytes: the inline content for a blob of at most 262,144 bytes
(K1), or the object at its `storage_key` through the object store for a larger one.
If the scope does not pin the digest, `fs_blobs` does not hold it, a GC run has claimed it
(`gc_locked_until` set, expired or not), or its object is missing from the object store, then the
app must fail with `blob_not_found` and `sha256s` [the digest], and return no bytes.
If the handle has restricted `readRoots` or `writeRules`, the scope is not a valid scope (K5), or
the digest is not a valid digest (K2), then the app must refuse with `invalid_argument`.

**Scope:** the inputs: a pinned inline digest, a pinned object-store digest, a digest another
scope pins, an absent digest, a GC-claimed digest, a pinned digest whose object is gone, a
malformed digest, an invalid scope, and a restricted handle, on PostgresStore, JsDbAdapterStore
and MemoryStore. Out: none.

```gherkin
@AC31 @integration @sdk
Scenario Outline: A scope reads its pinned blobs after the writing workspace is gone
  Given the host opened "ws_1" with <store>
  And "ws_1" committed "src/f.bin" = X holding <size> bytes, the host pinned X under "braingit:t1:repo1", and the row "ws_1" was deleted
  When an unrestricted "ws_2" handle calls readPinnedBlob("braingit:t1:repo1", X)
  Then the call returns the <size> bytes of X byte for byte

  Examples:
    | store       | size     |
    | databaseUrl | 1024     |
    | databaseUrl | 52428800 |
    | dbAdapter   | 1024     |
    | dbAdapter   | 52428800 |

@AC32 @integration @sdk
Scenario Outline: A pinned read is refused outside its scope
  Given "braingit:t1:repo1" pins X of 300000 bytes and "braingit:t2:repo9" pins Y
  When <caller> calls readPinnedBlob(<scope>, <digest>)
  Then the call <result>

  Examples:
    | caller                                  | scope               | digest                                        | result                                       |
    | an unrestricted "rival" handle          | "braingit:t2:repo9" | X                                             | fails with blob_not_found and sha256s [X]    |
    | an unrestricted "rival" handle          | "braingit:t1:repo1" | a 64-hex digest fs_blobs does not hold        | fails with blob_not_found                    |
    | an unrestricted "rival" handle          | "braingit:t1:repo1" | X while a GC claim on X is active             | fails with blob_not_found and sha256s [X]    |
    | an unrestricted "rival" handle          | "braingit:t1:repo1" | X after the test deleted X's object           | fails with blob_not_found and sha256s [X]    |
    | a "rival" handle with readRoots ["/src"]| "braingit:t1:repo1" | X                                             | fails with invalid_argument                  |
    | an unrestricted "rival" handle          | "braingit:t1:repo1" | "ABC"                                         | fails with invalid_argument                  |
    | an unrestricted "rival" handle          | "\t"               | X                                             | fails with invalid_argument                  |

@AC33 @unit
Scenario Outline: MemoryStore reads pinned blobs by scope
  Given MemoryStore scope "braingit:a" pins X of <size> bytes and the workspace of X was removed
  When the host calls read_pinned_blob(<scope>, X)
  Then the call <result>

  Examples:
    | size   | scope        | result                         |
    | 1024   | "braingit:a" | returns the 1024 bytes of X    |
    | 300000 | "braingit:a" | returns the 300000 bytes of X  |
    | 1024   | "braingit:b" | fails with blob_not_found [X]  |
```

## Always

#### R7 A pin and a GC run never lose bytes between them

When `pinBlobs` and `gcBlobs` race on the same digest, the app must end in one of two states:
the pin exists and the blob's row and bytes exist, or the pin call failed with `blob_not_found`
and no pin row names the digest.
If a GC run claimed a blob before the pin locked its row, then the app must refuse the pin.
If the pin committed first, then the app must not claim or delete the blob, and no GC
reconciliation may set its `ref_count` below its pin count.

```gherkin
@AC10 @integration @sdk
Scenario Outline: 200 pin and GC races leave no pin without its bytes
  Given the host opened "kernos" with <store>
  And 200 object-store blobs of 300000 bytes staged in "kernos", that no file or change names, past the staging window
  When for each blob, one connection calls pinBlobs("braingit:race", [blob]) while another runs gcBlobs with retainCommits 0
  Then every pin call either succeeded or failed with blob_not_found
  And every digest that "braingit:race" pins has an fs_blobs row, ref_count at least 1, and an object in the object store
  And no fs_blob_pins row names a digest that fs_blobs does not hold

  Examples:
    | store       |
    | databaseUrl |
    | dbAdapter   |

@AC22 @unit
Scenario: MemoryStore refuses a pin while a GC run deletes the object
  Given MemoryStore holds the 300000-byte blob X that nothing names, and an object store whose delete waits on a test latch
  When gcBlobs claims X and waits in the object delete, and the host calls pin_blobs("kernos", "braingit:a", [X])
  Then the pin fails with blob_not_found [X]
  And after the latch opens, gcBlobs lists X and no pin names X
```

#### R8 Concurrent pins, unpins, commits and GC do not deadlock

When pin, unpin, unpin of a scope, stage of pinned blobs, commits from two workspaces and
`gcBlobs` run at once over overlapping digests, the app must take its advisory locks in the order
workspace, then scope, before any row lock, lock `fs_blobs` rows in ascending `sha256` order
before any `fs_workspace_blobs` row, and finish every call without a deadlock error (`40P01`).

```gherkin
@AC11 @integration @sdk
Scenario Outline: Overlapping writers finish without a deadlock
  Given the host opened "kernos" and "rival" with <store>
  And 50 inline blobs shared by "kernos" and "rival"
  When 8 workers run 25 rounds each of pinBlobs, unpinBlobs, unpinScope and stagePinnedBlobs into "kernos" and "rival" over the 50 digests in reverse order, commits in "kernos" and "rival" that write and delete files holding them, and gcBlobs on both
  Then no call fails with SQLSTATE 40P01
  And every ref_count of the 50 digests equals its fs_files, distinct fs_commit_changes and fs_blob_pins rows

  Examples:
    | store       |
    | databaseUrl |
    | dbAdapter   |
```

#### R9 A pin neither reveals nor grants a blob outside its scope

When a handle pins a digest, the app must accept it only if the handle's workspace may read the
digest (a file, a change or a live staging authorization of that workspace names it) or the scope
already pins it (D5).
If the handle's workspace may not pin a digest, then the app must refuse it with the same
`blob_not_found` error it returns for a digest `fs_blobs` does not hold.
If the handle has restricted `readRoots` or `writeRules`, then the app must refuse every pin call
(`pinBlobs`, `unpinBlobs`, `unpinScope`, `listPinnedBlobs`, `stagePinnedBlobs`,
`readPinnedBlob`) with `invalid_argument`.
The app must authorize a workspace read or a commit reference only from that workspace's files,
changes and staging authorizations. A pin must authorize a read only through `readPinnedBlob`
with the scope that holds it (R15), and a staging authorization only through `stagePinnedBlobs`
with that scope (R14).

**Scope:** the callers: an unrestricted handle of the workspace that holds the digest, an
unrestricted handle of another workspace, a handle with restricted `readRoots`, a re-pin into a
scope that already pins the digest after the holding workspace was deleted, and the reads
`inspectBlob`, `read_blob_authorized`, gateway `GET /v1/blobs/{sha256}` and a commit that names a
digest it did not stage. Out: `unpinScope` and `listPinnedBlobs` on any scope (D5) · `stagePinnedBlobs`
(R14) · `readPinnedBlob` (R15)

```gherkin
@AC12 @integration @sdk
Scenario Outline: Only a workspace that can read a digest pins it, and a pin grants nothing
  Given "kernos" committed "/private/secret.key" = H of 1679 bytes and scope "braingit:kernos-repo" pins H
  When <caller> <act>
  Then <result>

  Examples:
    | caller                                            | act                                                     | result                                               |
    | an unrestricted "rival" handle                    | calls pinBlobs("probe:1", [H])                          | the call fails with blob_not_found [H]               |
    | an unrestricted "rival" handle                    | calls inspectBlob(H)                                    | the call returns null                                |
    | an unrestricted "rival" handle                    | commits "steal.bin" with digest H without staging H     | the commit fails with not_found                      |
    | a "kernos" handle with readRoots ["/public"]      | calls pinBlobs("probe:1", [H])                          | the call fails with invalid_argument                 |
    | an unrestricted "kernos" handle                   | calls pinBlobs("braingit:kernos-repo-2", [H])           | the call returns pinned 1                            |
    | an unrestricted "rival" handle, after "kernos" is deleted | calls pinBlobs("braingit:kernos-repo", [H])     | the call returns pinned 0, alreadyPinned 1           |

@AC13 @integration @gateway
Scenario: A rival gateway token cannot read a pinned blob
  Given "kernos" committed "src/a.bin" = X and scope "braingit:kernos-repo" pins X
  And a gateway token for "rival" with read root "/"
  When the sandbox requests GET /v1/blobs/X with the "rival" token
  Then the gateway answers 404
```

#### R10 Pins stay off the gateway and the CLI

The Mount Gateway must offer no route that pins, unpins, lists, stages by scope or reads by
scope (D1, D7).
The CLI must offer no command that pins, unpins, lists, stages by scope or reads by scope (D1,
D7).

```gherkin
@AC14 @integration @gateway
Scenario Outline: The gateway has no pin route
  Given a gateway token for "kernos" with read root "/"
  When the sandbox sends <request> with the token
  Then the gateway answers 404

  Examples:
    | request         |
    | POST /v1/pins   |
    | DELETE /v1/pins |
    | GET /v1/pins    |
    | POST /v1/pins/stage |
    | GET /v1/pins/blob   |

@AC15 @integration @cli
Scenario: The CLI has no pin command
  When the operator runs "brainfs --help"
  Then the output lists no command whose name contains "pin"
```

#### R11 The schema change applies once on every migrate path

When `migrate` runs on a database at the 0.1.0 schema, the app must create `fs_blob_pins` and its
`sha256` index and re-create `app_commit_fs_turn_impl` with pin counting, and change no existing
`ref_count`, file or commit.
When `migrate` runs again, through PostgresStore or through a `dbAdapter`, the app must record
each applied migration and run none of them again, so no call ever re-creates the 0.1.0
`app_commit_fs_turn_impl` over the pin-counting one.

```gherkin
@AC16 @integration @sdk
Scenario Outline: Migrate upgrades a 0.1.0 database once and stays put
  Given a database migrated by brainfs 0.1.0 holding 3 committed blobs with ref_counts 2, 1 and 1
  When the host opens it with <store> and calls migrate <times>
  Then fs_blob_pins exists with an index on sha256
  And the definition of app_commit_fs_turn_impl names fs_blob_pins
  And fs_schema_migrations lists the core, perf and blob_pins versions
  And the 3 blobs keep ref_counts 2, 1 and 1
  And the adapter received the perf migration SQL <perf runs>

  Examples:
    | store       | times | perf runs                   |
    | databaseUrl | 1     | 0 times (not an adapter)    |
    | databaseUrl | 2     | 0 times (not an adapter)    |
    | dbAdapter   | 2     | at most 1 time across both  |

@AC17 @unit
Scenario: The re-created commit function differs from 0.1.0 only by pin counting
  Given the app_commit_fs_turn_impl bodies of migration 20261206221023_perf_bulk_ops and of this plan's migration
  When the test removes the term "+ (SELECT count(*) FROM fs_blob_pins p WHERE p.sha256 = b.sha256)" once and "+ (SELECT count(*) FROM fs_blob_pins p WHERE p.sha256 = s)" once from the new body
  Then the two bodies are equal after whitespace normalization
```

#### R12 Commits keep Compare-And-Set, quota and speed

When a commit runs on the re-created commit function, the app must still refuse a stale
`expected_hash` with `cas_conflict` and a write over `max_bytes` with `quota_exceeded`.
When a scope pins blobs, the app must leave every workspace's `used_bytes` unchanged.
The app must commit 100 files in at most 105% of the baseline median time of `pnpm bench:ab`,
with 10,000 pins in the database.

```gherkin
@AC18 @integration @sdk
Scenario Outline: Pins leave CAS and quota as they were
  Given "kernos" has max_bytes 2048 and "src/a.txt" committed with hash H1
  And scope "braingit:kernos-repo" pins the blob of "src/a.txt"
  When <act>
  Then <result>

  Examples:
    | act                                             | result                               |
    | a turn writes "src/a.txt" with expected_hash H0 | the commit fails with cas_conflict   |
    | a turn writes a 4096-byte "src/b.txt"           | the commit fails with quota_exceeded |
    | the host pins 5 more staged blobs               | used_bytes of "kernos" is unchanged  |

@AC20 @host
Scenario: A 100-file commit stays within 5% of the baseline
  Given a database with 10,000 pins in 10 scopes
  When the check run runs "pnpm bench:ab" against origin/dev @ 0799dfc
  Then the median 100-file commit time of this tree is at most 105% of the baseline median
```

#### R13 The build keeps the review bar

The Rust crates must use `rustls` only, and `packages/brainfs/package.json` must declare zero
runtime `dependencies`.

```gherkin
@AC19 @unit
Scenario: The package and crates keep the bar
  Given the tree of this plan
  When the unit test reads packages/brainfs/package.json and Cargo.lock
  Then packages/brainfs/package.json declares no "dependencies"
  And Cargo.lock names no native-tls or openssl-sys crate
```

Clippy with `-D warnings` runs in `pnpm validate` of the check run; no scenario repeats it.

## Docs and changelog

**Changelog** (feature), the text a customer reads:

> **Keep shared file contents alive across workspaces.** Build your own versioned layer on top
> of brainfs, such as a Git history or a snapshot store, and reuse the file contents brainfs
> already stores instead of copying them. Pin the contents you reference under your own scope,
> and `gcBlobs` keeps them through history pruning and workspace deletion until you release
> them.
>
> - **Pin and release in batches.** `fs.pinBlobs("snapshots:kernos", digests)` keeps up to
>   10,000 contents per call. `unpinBlobs` and `unpinScope` release them, and the next
>   `gcBlobs` reclaims what nothing else uses.
> - **Small and large files alike.** Pins hold contents stored in Postgres and contents in your
>   S3, R2 or GCS bucket.
> - **Pins respect workspace boundaries.** A workspace pins only contents it can read, and a pin
>   never lets another workspace read them. A pin of anything else fails with `blob_not_found`
>   and names each digest.
> - **Restore into a new workspace without copying.** After the original workspace is gone,
>   `fs.stagePinnedBlobs("snapshots:kernos", digests)` makes pinned contents ready to commit in a
>   new workspace in one call, with no upload and no download, even for 50 MiB files.
> - **Read what you pinned.** `fs.readPinnedBlob("snapshots:kernos", digest)` returns the bytes
>   of any pinned content, small or stored in your bucket, for as long as your scope pins it.
> - **See what you hold.** `fs.listPinnedBlobs("snapshots:kernos")` lists a scope's pins in
>   pages of up to 10,000.

Image: none. `docs/changelog.md` has no image slot, and the 0.1.0 entry has none.

**Docs**

- `docs/sdk.md`: a new section "Pinning blobs for layers built on brainfs" with the 6 calls, the
  return shapes, `err.sha256s` on `blob_not_found`, the staging window (K3) for bytes staged
  before a pin, who may pin (R9), that a scope id works as a capability (`stagePinnedBlobs` and
  `readPinnedBlob` trust whoever names the scope, and `unpinScope` and `listPinnedBlobs` act on
  any scope), that multi-tenant callers name scopes `<service>:<tenantId>:<resourceId>` (for
  example `braingit:<tenantId>:<repoId>`) (D6), the restore flow (stage by scope, then commit by
  digest), and that a `dbAdapter` host runs `migrate` once before it serves traffic.
- `docs/architecture.md`: the garbage-collection paragraph names pins as a fourth reference
  source and the scope lock, row lock and GC claim order.
- `docs/changelog.md`: the entry above, under the next release.
- `CLAUDE.md`: RB1 gains one line: a pin is stored host-wide and authorized by the workspace of
  the handle that writes it.

## Constraints

- **K1 Inline tier:** a blob of at most 262,144 bytes is inline in `fs_blobs.content`; a larger
  one is in the object store at `storage_key`. Source: `fs_blobs_tier_check` in
  `migrations/20261206060000_brainfs_core.sql`.
- **K2 Valid digest:** 64 lowercase hexadecimal characters (`^[0-9a-f]{64}$`). Source: the
  `sha256` check of `fs_blobs` in `migrations/20261206060000_brainfs_core.sql`.
- **K3 Staging window:** a staged blob and its staging authorization hold for 15 minutes. Source:
  `pending_until = now() + interval '15 minutes'` in `stage_blob` and
  `migrations/20261206221023_perf_bulk_ops.sql`.
- **K4 GC claim lease:** 60 seconds. Source: the claim statement of `PostgresStore::gc_blobs`.
- **K5 Valid scope:** 1 to 512 Unicode code points with at least one character that is not
  white space. Source: Planner's call in this plan (Approach).

## Assumptions

- No workspace-deletion API exists at the baseline; deletion is a `DELETE FROM fs_workspaces`
  that cascades `fs_files`, `fs_commits` and `fs_commit_changes` and leaves `ref_count` stale.
  Checked: grep for `delete_workspace`, `deleteWorkspace` and `DELETE FROM fs_workspaces` finds
  none; FK `ON DELETE CASCADE` in the core migration.
- `JsDbAdapterStore::migrate` re-runs every migration on each call with no version table today.
  Checked: `packages/brainfs/src/lib.rs:431`.
- `JsDbAdapterStore` sends one statement per adapter call with no transaction, so a multi-step
  write on it is atomic only inside one SQL function. Checked: `query_rows` in
  `packages/brainfs/src/lib.rs:296`.
- `JsDbAdapterStore::stage_blob` extends `pending_until` on a held digest only when
  `ref_count = 0`, while `PostgresStore::stage_blob` extends it always. Checked:
  `packages/brainfs/src/lib.rs:520` and `:550`, `crates/brainfs-core/src/store.rs:864`.
- `to_napi_err` forwards only `code` and `message` to TypeScript. Checked:
  `packages/brainfs/src/lib.rs:36`.
- Postgres integration tests run in a Docker Postgres container that the test starts and removes.
  The existing `dbAdapter` test helper runs `psql` with `execFileSync` and wraps `RETURNING` SQL,
  so it can neither run concurrently nor run a migration. Checked:
  `tests/integration/vfs-and-gateway.test.ts:1656`; Docker 29.2.1 answers on this machine.
- braingit (BrainGridAI/braingit) calls this seam through an unrestricted handle of the
  workspace that holds the bytes, with database credentials, never through the gateway. Checked:
  the request names "BrainFsStore / BrainFs" and the Node SDK; see Q1.

## Decisions

- **D1** (made): the pin calls ship on the Rust `BrainFsStore` and `BrainFsHandle` and on the
  Node SDK only; the Mount Gateway and the CLI do not expose them. Decided: the user ("First-class
  Rust (BrainFsStore / BrainFs) and TypeScript SDK (packages/brainfs N-API + docs/sdk.md) batch
  APIs").
- **D2** (made): `fs_blob_pins(scope_id, sha256 REFERENCES fs_blobs, created_at, PRIMARY KEY
  (scope_id, sha256))` with an index on `sha256`, in a new timestamped migration. Decided: the
  user.
- **D3** (made): every `ref_count` recompute counts `fs_blob_pins`, and the GC claim refuses a
  pinned blob, with sorted-`sha256` `FOR NO KEY UPDATE` lock order. Decided: the user.
- **D4** (made): a pin is idempotent and refuses missing digests, so a pin never references a
  non-existent or GC-claimed blob. Decided: the user.
- **D5** (made): workspace-authorized pins in the host-wide `fs_blob_pins` table: an
  unrestricted handle pins only digests its workspace can read or digests its scope already
  pins; a handle with restricted `readRoots` or `writeRules` is refused with `invalid_argument`.
  Decided: the user (answer A to the revised Q1, which closed Q1).
- **D6** (made): `docs/sdk.md` tells multi-tenant callers to name scopes
  `<service>:<tenantId>:<resourceId>`, for example `braingit:<tenantId>:<repoId>`. Decided: the
  user.
- **D7** (made): BFS-15 adds `stagePinnedBlobs(scopeId, sha256s)` and `readPinnedBlob(scopeId,
  sha256)`, authorized by the scope that pins each digest, refused on restricted handles, on all
  three stores, on the Rust store and handle and the Node SDK only (not the Mount Gateway, not
  the CLI), so a checkout into a new workspace and a clone work after the writing workspace
  is deleted. Decided: the user ("fold 2 small scope-authorized companion methods into BFS-15 so
  the post-workspace-deletion round-trip works end-to-end for braingit while keeping RB1
  airtight").

## Technical design

### Approach

One SQL seam, three stores. The new migration adds `fs_blob_pins` and 6 SQL functions:

- `app_pin_blobs(p_workspace_id text, p_scope_id text, p_shas text[]) RETURNS jsonb`
- `app_unpin_blobs(p_scope_id text, p_shas text[]) RETURNS jsonb`
- `app_unpin_scope(p_scope_id text, p_batch int, p_before text) RETURNS jsonb` (D20)
- `app_list_pinned_blobs(p_scope_id text, p_after text, p_limit int) RETURNS jsonb` (D10)
- `app_stage_pinned_blobs(p_workspace_id text, p_scope_id text, p_shas text[]) RETURNS jsonb`
- `app_reconcile_blob_refs(p_shas text[]) RETURNS void`

PostgresStore and JsDbAdapterStore call the same functions, so the lock order, the
all-or-nothing check and the reconciliation live in one place, and the `dbAdapter` path is
atomic without a client transaction. Each function is `VOLATILE` PL/pgSQL, so in READ COMMITTED
each statement inside it reads a fresh snapshot.

`app_reconcile_blob_refs` deduplicates and sorts `p_shas`, locks the rows with `PERFORM 1 FROM
fs_blobs WHERE sha256 = ANY(v_sorted) ORDER BY sha256 FOR NO KEY UPDATE`, and then, in a second
statement that sees every commit made before the locks were granted, sets `ref_count` with the
R2 formula. Both `gc_blobs` reconciliations call it in place of their inline `UPDATE`. This
fixes the `JsDbAdapterStore::gc_blobs` reconciliation, which today is one `UPDATE ... WHERE
sha256 IN (subquery)`: a waiting `UPDATE` re-reads only its target row, its `SET` subqueries
keep the old snapshot (it would write `ref_count = 0` over a pin committed while it waited), and
its hashed `IN` locks rows out of `sha256` order.

Each write function:

1. validates the scope (K5) and each digest (K2), and refuses more than 10,000 digests counted
   before deduplication; then deduplicates and sorts;
2. takes `pg_advisory_xact_lock(hashtextextended('brainfs_pin_scope:' || p_scope_id, 0))`, the
   one scope lock of the call, before any row lock (commits and GC never take it);
3. locks the `fs_blobs` rows of the digests in ascending `sha256` order with `FOR NO KEY UPDATE`
   (unpin of a scope first reads up to `p_batch` of the scope's digests, sorted, under the scope
   lock);
4. pin only: refuses with `blob_not_found` and the sorted list when a row is absent, has
   `gc_locked_until IS NOT NULL`, or is neither readable by `p_workspace_id` (an `fs_files`, an
   `fs_commit_changes` or an unexpired `fs_workspace_blobs` row of that workspace) nor already
   pinned by `p_scope_id`;
5. inserts with `ON CONFLICT (scope_id, sha256) DO NOTHING`, or deletes the pins with `WHERE
   scope_id = p_scope_id AND sha256 = ANY(v_sorted)`;
6. recomputes `ref_count` for the locked digests with the R2 formula.

Why step 6 closes the race with GC: the GC claim is an `UPDATE ... WHERE ref_count <= 0 AND NOT
EXISTS (pins)`. When a pin commits first, the claim waits on the row lock, and Postgres re-checks
the claim's row condition on the new row version: `ref_count` is now at least 1, so the claim
skips the row. A `NOT EXISTS` subquery alone is not re-read with a new snapshot on that re-check,
so the pin must change the `fs_blobs` row itself. When the claim commits first, the pin's locking
statement re-checks `gc_locked_until` on the new version and refuses. The claim and the final
delete of both Postgres `gc_blobs` add `AND NOT EXISTS (SELECT 1 FROM fs_blob_pins bp WHERE
bp.sha256 = b.sha256)`.

The migration re-creates `app_commit_fs_turn_impl` from `20261206221023_perf_bulk_ops.sql` with
one term added at each recompute site: `+ (SELECT count(*) FROM fs_blob_pins p WHERE p.sha256 =
b.sha256)` at the checkpoint collapse (line 247, where the alias is `b`) and `+ (SELECT count(*)
FROM fs_blob_pins p WHERE p.sha256 = s)` at the main path (line 1011, where the alias is `s`).
AC17 pins the copy to the original.

`app_stage_pinned_blobs` takes `pg_advisory_xact_lock(hashtextextended(p_workspace_id, 0))`, the
lock every commit and `gc_blobs` of that workspace already takes, then the scope lock, then the
`fs_blobs` row locks in ascending `sha256` order. It refuses with `blob_not_found` and the sorted
list when a digest has no `fs_blob_pins` row for the scope or has `gc_locked_until IS NOT NULL`.
It then inserts the workspace with `ON CONFLICT DO NOTHING`, upserts `(p_workspace_id, sha256,
now(), now() + interval '15 minutes')` into `fs_workspace_blobs` in ascending `sha256` order, and
sets `pending_until = GREATEST(COALESCE(pending_until, '-infinity'), now() + interval '15
minutes')` on the blob rows. Taking the workspace lock first matters: `gc_blobs` deletes a
workspace's staging rows before it locks `fs_blobs` rows, and the stage locks in the other order,
so without the shared workspace lock the two could deadlock.

`read_pinned_blob` is one statement, `SELECT b.byte_size, b.content, b.storage_key FROM fs_blobs
b JOIN fs_blob_pins p ON p.sha256 = b.sha256 WHERE p.scope_id = $1 AND b.sha256 = $2 AND
b.gc_locked_until IS NULL`, followed for an object-store blob by `ObjectStoreBackend::get` on the
`storage_key` outside any transaction. No row means `blob_not_found`; a missing object means
`blob_not_found`; a returned object whose length differs from `byte_size` is a `storage_error`.

`JsDbAdapterStore::stage_blob` sets `pending_until = GREATEST(COALESCE(fs_blobs.pending_until,
'-infinity'), now() + interval '15 minutes')` on conflict at both tiers, as `PostgresStore` does
(R1, AC21).

`JsDbAdapterStore::migrate` keeps `fs_schema_migrations` as `PostgresStore::migrate` does: it
creates the table, reads the applied versions, and runs and records only the missing ones, in
the order core, search, perf, blob_pins. A 0.1.0 `dbAdapter` database has no version table, so
its first upgrade runs every migration once; the docs tell a `dbAdapter` host to run `migrate`
once before it serves traffic.

`MemoryStore` gains `pins: BTreeMap<(String, String), DateTime<Utc>>`. `pin_blobs` checks every
digest under the state lock before it writes any pin, and refuses an absent blob, one with
`gc_locked_until` set, or one the workspace may not pin. `gc_blobs` adds pinned digests to its
`referenced` set and to both `still_ref` checks.

`BrainFsHandle` refuses the 6 calls with `invalid_argument` when its policy has restricted
`read_roots` or `write_rules`, passes its `workspace_id` to `pin_blobs` and `stage_pinned_blobs`,
and passes its object store to `read_pinned_blob`.

Planner's call: `stagePinnedBlobs` creates the target workspace when it is absent, with the
default quota, as `stage_blob` does (a checkout into a brand-new workspace needs no second
call).

Planner's call: `readPinnedBlob` returns the whole blob, with no byte range (the request names
no range, and a 50 MiB `Buffer` fits one N-API call).

Planner's call: SQL functions for the writes, not Rust statements per store (JsDbAdapterStore
has no transaction, and one implementation of the lock order serves both Postgres stores).

Planner's call: a per-scope advisory lock in every write function, taken after the workspace
lock where the function takes one (without it, `unpinScope` can
delete a pin that a concurrent `pinBlobs` committed after it read the scope, and never recompute
that digest's `ref_count`).

Planner's call: `unpinScope` has no count limit; the store calls `app_unpin_scope(scope, 10000,
before)` in a loop, one transaction per batch, and returns the sum (bounds one transaction's lock
set; a scope of 10,001 pins releases in 2 calls). Changed in the build (D20): the first call
passes `before = NULL` and gets back its cutoff, the clock time once it holds the scope lock;
every later call passes that cutoff and removes only pins created at or before it, and the loop
ends on a call that removes fewer than 10,000 pins. A pin added during the loop stays (R5).

Planner's call: a new error variant `BrainFsError::BlobNotFound { sha256s: Vec<String> }` with
code `blob_not_found`, `sha256s` deduplicated and sorted ascending; `to_napi_err` adds a
`sha256s` field to its JSON, and `unwrapNativeError` copies it to `BrainFsSdkError.sha256s`.

Planner's call: limits of 10,000 digests per batch counted before deduplication, list page
default 1,000 and at most 10,000; K5 for scopes, checked in Rust with `trim().is_empty()` and
`chars().count()` and in SQL with `CHECK (scope_id !~ '^[[:space:]]*$' AND char_length(scope_id)
<= 512)` (one-argument `btrim` strips only spaces).

Planner's call: the TypeScript `listPinnedBlobs` checks `Number.isInteger(limit) && limit >= 1 &&
limit <= 10000` before the N-API call, so a negative or fractional `limit` is `invalid_argument`,
not a failed `u32` conversion.

Planner's call: refuse a pin on any `gc_locked_until IS NOT NULL`, expired or not, like the
commit path (an expired claim can mean a crash after the object delete).

Planner's call: a caller detects the last page of `listPinnedBlobs` when it returns fewer than
`limit` entries, and pages with `after: page.at(-1).sha256`.

### Data and state

```sql
CREATE TABLE IF NOT EXISTS fs_blob_pins (
  scope_id text NOT NULL CHECK (scope_id !~ '^[[:space:]]*$' AND char_length(scope_id) <= 512),
  sha256 text NOT NULL REFERENCES fs_blobs(sha256),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope_id, sha256)
);
CREATE INDEX IF NOT EXISTS idx_fs_blob_pins_sha256 ON fs_blob_pins (sha256);
```

The foreign key has no `ON DELETE` action, so a blob delete that races past every check fails
instead of leaving a pin without its row. No `search_path` is pinned on any function. Every
statement is idempotent (`IF NOT EXISTS`, `CREATE OR REPLACE`). The migration file is
`migrations/<date +%Y%m%d%H%M%S>_blob_pins.sql`, generated at build time, and is registered as
`PINS_MIGRATION_SQL` after `PERF_MIGRATION_SQL` in both `migrate` paths.

Each write function returns `{"ok": true, ...}` on success (`pinned`, `alreadyPinned`,
`unpinned` or `staged`) and `{"ok": false, "code": "invalid_argument" | "blob_not_found",
"message": "...", "sha256s": [...]}` on a refusal; `crates/brainfs-core/src/pins.rs` holds the
one parser both Postgres stores use.

```mermaid
sequenceDiagram
    participant Host as braingit host
    participant Pin as app_pin_blobs
    participant Blobs as fs_blobs row X
    participant GC as gc_blobs claim
    Host->>Pin: pin("braingit:r", [X]) via "kernos" handle
    Pin->>Pin: scope lock "braingit:r"
    Pin->>Blobs: FOR NO KEY UPDATE (sorted)
    GC->>Blobs: UPDATE ... WHERE ref_count <= 0 (waits)
    Pin->>Blobs: check kernos may read X, insert pin, ref_count = 1
    Pin-->>Host: pinned 1
    Blobs-->>GC: re-check row: ref_count 1, skip
```

### Contracts

Rust, `BrainFsStore` (each store implements it):

```rust
async fn pin_blobs(&self, workspace_id: &str, scope_id: &str, sha256s: &[String])
    -> Result<PinResult, BrainFsError>;
async fn unpin_blobs(&self, scope_id: &str, sha256s: &[String]) -> Result<u64, BrainFsError>;
async fn unpin_scope(&self, scope_id: &str) -> Result<u64, BrainFsError>;
async fn list_pinned_blobs(&self, scope_id: &str, after: Option<&str>, limit: Option<u32>)
    -> Result<Vec<PinnedBlob>, BrainFsError>;
async fn stage_pinned_blobs(&self, workspace_id: &str, scope_id: &str, sha256s: &[String])
    -> Result<u64, BrainFsError>;
async fn read_pinned_blob(&self, scope_id: &str, sha256: &str,
    object_store: Option<&dyn ObjectStoreBackend>) -> Result<Vec<u8>, BrainFsError>;

pub struct PinResult { pub pinned: u64, pub already_pinned: u64 }
pub struct PinnedBlob { pub sha256: String, pub byte_size: u64, pub created_at: DateTime<Utc> }
```

`BrainFsHandle` exposes `pin_blobs(scope_id, sha256s)`, `unpin_blobs`, `unpin_scope`,
`list_pinned_blobs`, `stage_pinned_blobs(scope_id, sha256s)` and `read_pinned_blob(scope_id,
sha256)`, passing its own `workspace_id` and object store.

TypeScript, `BrainFs`:

```ts
pinBlobs(scopeId: string, sha256s: string[]): Promise<{ pinned: number; alreadyPinned: number }>;
unpinBlobs(scopeId: string, sha256s: string[]): Promise<{ unpinned: number }>;
unpinScope(scopeId: string): Promise<{ unpinned: number }>;
listPinnedBlobs(scopeId: string, opts?: { after?: string; limit?: number }):
  Promise<Array<{ sha256: string; byteSize: number; createdAt: string }>>;
stagePinnedBlobs(scopeId: string, sha256s: string[]): Promise<{ staged: number }>;
readPinnedBlob(scopeId: string, sha256: string): Promise<Buffer>;

class BrainFsSdkError extends Error {
  readonly code: string;
  readonly sha256s?: string[]; // set on blob_not_found, sorted ascending
}
```

Errors reach TypeScript as `BrainFsSdkError` with `code`:

- `invalid_argument`: a malformed digest, an invalid scope (K5), a batch above 10,000, a bad
  `limit` or `after`, any of the 6 calls on a restricted handle.
- `blob_not_found`: every digest absent, GC-claimed, not pinnable by the handle's workspace, or
  (for `stagePinnedBlobs` and `readPinnedBlob`) not pinned by the scope or missing its object, in
  `err.sha256s`.
- `storage_error`: Postgres or adapter failure.

No Mount Gateway route and no CLI command changes (D1).

### Service boundaries

`brainfs-core` owns the rules: validation, the SQL functions, the parser and the GC changes.
The N-API layer translates arguments and errors only. `read_blob_authorized`,
`read_gateway_blob`, `inspect_blob` and the commit authorization (`is_auth`) do not read
`fs_blob_pins` (R9). Only `app_pin_blobs`, `app_stage_pinned_blobs` and `read_pinned_blob` turn a
pin into an authorization, each for its own scope.

### Replace or coexist

The `ref_count` formulas are replaced in place: two in the re-created commit function, and the
inline reconciliation `UPDATE` of both Postgres `gc_blobs`, which `app_reconcile_blob_refs`
replaces; no old formula stays. The 0.1.0 `app_commit_fs_turn_impl` stays in its migration file
and is superseded at migrate time. `JsDbAdapterStore::migrate` replaces its run-everything loop
with the version-tracked one.

### UI library

No UI surface.

### Events

None: brainfs has no analytics or telemetry.

### Proof needs

- `@integration` scenarios start a Docker Postgres container and a `MemoryObjectStore`, and
  remove both. Tried at plan time: Docker 29.2.1 answers. No credential.
- The `dbAdapter` rows use a new async test adapter in `tests/integration/blob-pins.test.ts`
  over the `pg` client, added to the root `devDependencies` only (RB2 holds:
  `packages/brainfs/package.json` gains no dependency). It runs queries concurrently and passes
  DDL through unwrapped.
- AC3, AC13 and AC14 start the gateway in process (`NativeGatewayServer`) as the existing gateway
  tests do. No credential.
- AC26, AC29 and AC31 write 52,428,800-byte blobs to the in-memory test object store, which
  counts its `put` and `get` calls. No credential.
- AC20 runs `pnpm bench:ab` against a worktree at `origin/dev` @ 0799dfc on the local Docker
  Postgres. No credential.
- No unmerged pull request: the plan builds on `origin/dev`.

### Rollout

none. brainfs is a library: the change ships in the next release, and a consumer's next
`migrate` applies the migration (R11).

### Files

modify:

- `crates/brainfs-core/src/store.rs`: trait methods, PostgresStore and MemoryStore pins, both
  `gc_blobs` calls to `app_reconcile_blob_refs`, `PINS_MIGRATION_SQL`, `migrate`, and the
  `MemoryStore` test module (AC1, AC8, AC22 to AC25, AC30, AC33) with its workspace-removal and raw-blob test
  helpers.
- `crates/brainfs-core/src/lib.rs`: `BlobNotFound`, the `BrainFsHandle` methods and the
  restricted-handle refusal, exports.
- `packages/brainfs/src/lib.rs`: JsDbAdapterStore pins, its `gc_blobs`, `stage_blob` and
  version-tracked `migrate`, `to_napi_err` with `sha256s`, the `NativeBrainFs` N-API methods.
- `packages/brainfs/src/index.ts`: `BrainFs` methods, types, `BrainFsSdkError.sha256s`,
  `unwrapNativeError`, the `limit` check, the native binding interface.
- `crates/brainfs-gateway/src/lib.rs`: the restricted `GET /v1/blobs` answer of D12 (404 when
  the workspace cannot read the digest, so AC13 holds for read root `/`) and the error map
  (added in the build, D23).
- `package.json`: `pg` in `devDependencies` for the test adapter.
- `docs/sdk.md`, `docs/architecture.md`, `docs/changelog.md`, `CLAUDE.md`.

create:

- `migrations/<date +%Y%m%d%H%M%S>_blob_pins.sql`: the table, the index, the 6 functions, the
  re-created `app_commit_fs_turn_impl`.
- `crates/brainfs-core/src/pins.rs`: scope and digest validation, `PinResult`, `PinnedBlob`, and
  the SQL result parser.
- `tests/integration/blob-pins.test.ts`: the `@integration` scenarios and the async test adapter.
- `tests/unit/blob-pins-migration.test.ts`: AC17 and AC19.
- `tests/integration/blob-pins-migrate.test.ts`: AC16, the migrate paths, apart so they run
  alone (added in the build, D23).
- `tests/integration/blob-pins-probes.test.ts`: the plans of the `app_pin_blobs` authorization
  probes and the SQL blank-scope rule (added in the build, D23).

## Record

- Agent: Claude Code. Session ID: 3573154f-7bf9-4c1a-b7c6-a912b2a4df02.
- Build agent: Claude Code (claude-opus-5-5).
- Build session: 3573154f-7bf9-4c1a-b7c6-a912b2a4df02.
- Baseline: origin/dev @ 0799dfc44acd8daaca3cd565222aeb598664442f fetched 2026-12-07T15:44:55Z.
- Proof: a test proves a scenario by its name (`BFS-15 AC5: A pin batch is accepted or refused
  whole`), and an example of an outline by its number (`AC5.3`).
- Inputs checked: empty batch, empty unpin and empty scope list → AC6, AC7, AC9 · huge batch
  (10,000 and 10,001, distinct and repeated), a 10,001-pin scope and page limits → AC5, AC7, AC9
  · malformed digest, blank, whitespace and long scope, bad `limit` → AC5, AC7, AC9, AC23 · absent
  and GC-claimed (active and expired) digests → AC5, AC23 · repeated pin and duplicate digests →
  AC6, AC24 · concurrent pin vs GC → AC10, AC22 · concurrent pin, unpin, unpin of a scope, commit
  and GC deadlock → AC11 · stale staging authorization and re-stage of a pinned blob → AC3, AC21 ·
  deleted workspace → AC2, AC7 · another workspace, a restricted handle and a rival gateway token
  → AC12, AC13 · repeated migrate on both paths → AC16 · CAS, quota and commit speed (RB5) →
  AC18, AC20 · rustls and zero runtime dependencies (RB2, RB3) → AC19 · restore and read after
  workspace deletion, inline and 50 MiB → AC26, AC31 · stage and read by a scope that does not pin,
  a mixed batch, GC-claimed, missing object, restricted handle → AC27, AC32 · staged pinned blob
  after unpin, and quota of staged bytes → AC28, AC29 · MemoryStore stage and read → AC30, AC33.
- Plan review: Codex unavailable
- External review: grok CLI, model gemini-4-carbon, effort high (xhigh is not offered), run 1 at
  2026-12-07 · P1 → R2 · P2 → R5 · P3 → R1 · P4 → R11 · P5 → AC1, AC2, AC3, AC7, AC12 · P6 → Q1 ·
  P7 → AC17 · P8 → R6 · P9 → R5 · P10 → AC20 · B1 → Planner's call · B2 → Planner's call · B3 →
  Planner's call · B4 → R5 · B5 → Q1 · B6 → Planner's call · B7 → Planner's call.

## Tree

| ID | Title | Touches | Files Δ | New | Needs | Proves |
|---|---|---|---|---|---|---|
| BFS-23 | Pinned blobs survive garbage collection in the Rust stores | migrations, brainfs-core, packages/brainfs (Rust), brainfs-gateway (error map) | 7 | 3 | - | AC1, AC8, AC17, AC19, AC22, AC23, AC24, AC25, AC30, AC33 |
| BFS-24 | Node hosts pin, release and list shared blobs on both Postgres stores | packages/brainfs (N-API, TS), root package, tests | 5 | 1 | BFS-23 | AC2, AC3, AC4, AC5, AC6, AC7, AC9, AC10, AC12, AC13, AC16, AC18, AC21 |
| BFS-25 | Node hosts restore and read pinned blobs after the writing workspace is gone | packages/brainfs (N-API, TS), tests | 3 | 0 | BFS-24 | AC11, AC26, AC27, AC28, AC29, AC31, AC32 |
| BFS-26 | Developers find the pin contract documented, kept off the gateway and CLI, and as fast as before | docs, CLAUDE.md, scripts, tests | 6 | 0 | BFS-25 | AC14, AC15, AC20 |

Scenario → child:

| Scenario | Child |
|---|---|
| AC1 | BFS-23 |
| AC2 | BFS-24 |
| AC3 | BFS-24 |
| AC4 | BFS-24 |
| AC5 | BFS-24 |
| AC6 | BFS-24 |
| AC7 | BFS-24 |
| AC8 | BFS-23 |
| AC9 | BFS-24 |
| AC10 | BFS-24 |
| AC11 | BFS-25 |
| AC12 | BFS-24 |
| AC13 | BFS-24 |
| AC14 | BFS-26 |
| AC15 | BFS-26 |
| AC16 | BFS-24 |
| AC17 | BFS-23 |
| AC18 | BFS-24 |
| AC19 | BFS-23 |
| AC20 | BFS-26 |
| AC21 | BFS-24 |
| AC22 | BFS-23 |
| AC23 | BFS-23 |
| AC24 | BFS-23 |
| AC25 | BFS-23 |
| AC26 | BFS-25 |
| AC27 | BFS-25 |
| AC28 | BFS-25 |
| AC29 | BFS-25 |
| AC30 | BFS-23 |
| AC31 | BFS-25 |
| AC32 | BFS-25 |
| AC33 | BFS-23 |

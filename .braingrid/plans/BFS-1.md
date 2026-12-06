# BFS-1: Applications and sandboxes share one tenant-isolated Postgres workspace with atomic turns, virtual shell, and OS mounts

**Type:** feature · **Size (predicted):** large (T3: escalator: **/*.sql) · **Parent:** BFS-1

## Goal

An application developer and a sandbox operator share one workspace backed by Postgres: AI turns read, edit, and run virtual Bash against it with zero runtime npm dependencies, while cloud sandboxes and local machines mount or sync that same workspace for real OS compilers and Git. Today our virtual filesystem is coupled inside one product codebase (`62` TypeScript files plus `just-bash` and `bash-tool`), has no standalone npm package or CLI mount binary, and cannot mount into cloud VMs.

**Fails if:**

- a caller or sandbox bound to one workspace reads, overwrites, claims, or searches any file, blob metadata, commit, or chunk of another workspace.
- a mounted workspace changes an unchanged file's modification time during background resyncs, blocks directory listings while one uncached blob downloads, or exhausts sandbox memory on a deep tree scan.
- a live Vercel Sandbox or Modal Sandbox running the static Linux `brainfs` binary fails to mount or bidirectionally sync a workspace over the Mount Gateway without holding database credentials.
- installing the `brainfs` npm package pulls any runtime JavaScript dependency, compiling the Linux CLI requires OpenSSL headers on the host, or `README.md` omits concrete setup guides for the top 5 Postgres providers, the top 5 sandbox providers, and a deep architectural comparison against existing alternatives.

**Prototype:** Open the prototype → https://app.radial.build/p/braingrid/BFS-1/ec616877-dab9-4be6-a85f-c2e4fcb38d04 · contracts only (no UI surface).

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Application Developer | `developer` (test fixture tenant `kernos`) | J1 Persist and version workspace files across turns · J2 Run bounded virtual shell commands and host projections · J3 Serve scoped gateway sessions for sandboxes |
| Sandbox Operator | `operator` (sandbox token for `kernos`) | J4 Mount or sync a workspace for OS tools and Git · J5 Survive multi-hour sessions, disconnects, and resource limits |

Starting state of every scenario: Postgres holds the applied `brainfs` schema migrations, two isolated workspaces `kernos` and `rival` exist, and an object storage adapter is configured for blobs larger than K1. An AI agent calling `brainfs/ai` tools or executing inside a sandbox acts through a surface (`@sdk` or `@cli`), never as an actor.

## Surfaces

The columns are the surfaces of the project ([surfaces.md](../surfaces.md)), all of them.

| Job | Node SDK | Mount Gateway | CLI and Mount |
|---|---|---|---|
| J1 Persist and version workspace files across turns | `BrainFs` + `brainfs/ai` (`read_file`, `write_file`, `edit_file`) · AC1 | Commit, blob, and tree endpoints · AC23 | `migrate`, `push`, `pull`, `ls`, `tree`, `cat`, `log`, `diff`, `restore` · AC5 |
| J2 Run bounded virtual shell commands and host projections | `brainfs/ai` (`bash`) + `ProjectionProvider` · AC7 | `POST /v1/projections/invoke` forwarding · AC24 | `shell`, `exec`, and mounted executable projections · AC10 |
| J3 Serve scoped gateway sessions for sandboxes | `mintGatewayToken` + `createGatewayHandler` · AC11 | Short-lived bearer auth, rolling refresh, and SSE stream · AC12 | `serve` and `token mint` · AC13 |
| J4 Mount or sync a workspace for OS tools and Git | no change | Tree snapshot, range blob hydration, and batch commit upload · AC23 | `mount` (Linux FUSE3 direct/unshare, macOS NFSv3, `--auto`), `sync --watch`, and live Vercel + Modal sandboxes · AC16, AC25, AC26 |
| J5 Survive multi-hour sessions, disconnects, and resource limits | no change | SSE `Last-Event-ID` replay and rolling token endpoint · AC14 | Local cache budgets, `user.brainfs.*` xattrs, `flush`, `status`, `unmount` · AC20 |

A rule is proven one time, at the Rust service or on one surface. Each surface proves the main path of every job exposed on it.

## Application Developer

### J1 Persist and version workspace files across turns

When my application runs concurrent AI turns against a workspace, I want atomic Compare-And-Set commits, content-addressed deduplication, path leases, history across renames, and hybrid search, so turns never corrupt each other or exceed workspace quotas.

#### R1 Store blobs by SHA-256 across inline and object tiers with quota enforcement

When a caller writes or renames files in a workspace whose resulting byte total is at most the workspace `max_bytes` quota, the app must store blobs of at most K1 bytes inline in Postgres, store blobs larger than K1 bytes in object storage keyed by their lowercase 64-character `SHA-256` hex digest, preserve POSIX file mode (`0644` or `0755`) and `symlink_target`, and deduplicate identical content within the store.
If a write, mid-turn checkpoint, or rename would push the workspace byte total above `max_bytes`, then the app must refuse the operation with a quota error and leave every persisted file and commit unchanged.
When the last live and retained reference to an object-storage blob is removed and garbage collection runs, the app must delete the unreferenced object while keeping any blob still referenced by another path or retained commit.

**Scope:** regular files (`0644`, `0755`), symbolic links (`symlink_target`), inline blobs (`0` to K1 bytes), object-storage blobs (`> K1` bytes), writes, checkpoints, renames, and reference-counted garbage collection. Out: local-only ignored paths in a sandbox mount (R9).

```gherkin
@AC1 @integration @sdk
Scenario Outline: Workspace writes and renames enforce blob tiering, modes, symlinks, and max_bytes quota
  Given workspace "kernos" has a max_bytes quota of 1048576 bytes and holds "seed.txt" of 1024 bytes
  When the developer commits <operation> through the Node SDK
  Then the commit is <outcome>
  And workspace "kernos" reports <after>

  Examples:
    | operation                                                                 | outcome  | after                                                                                  |
    | "bin/run.sh" of 120 bytes with mode 0755 and symlink "run" -> "bin/run.sh" | accepted | inline blob stored, mode 0755 on "bin/run.sh", symlink target "bin/run.sh" on "run"    |
    | "bundle.bin" of 300000 bytes with mode 0644                               | accepted | object-storage blob keyed by its sha256 digest and 0 inline bytes on that blob row     |
    | "oversize.bin" of 1048000 bytes                                           | refused  | error code "quota_exceeded" and only "seed.txt" persisted                              |
    | copying "bundle.bin" (600000 bytes) via rename over a 10-byte path after another 500000-byte file exists | refused | error code "quota_exceeded" and total workspace bytes unchanged |

@AC2 @integration
Scenario: Reference-counted garbage collection removes only unreferenced object-storage blobs
  Given workspace "kernos" stored a 300000-byte blob at "a.bin" and "b.bin" sharing one sha256 digest and another 300000-byte blob at "temp.bin"
  And "temp.bin" and "b.bin" are deleted and fall outside the retained history window
  When garbage collection runs for workspace "kernos"
  Then the object for "temp.bin" is deleted from object storage
  And the shared object for "a.bin" remains readable with identical bytes

@AC23 @integration @gateway
Scenario: Mount Gateway tree, ranged blob, and CAS commit endpoints persist and hydrate workspace files
  Given workspace "kernos" holds "asset.bin" of 300000 bytes and a valid gateway bearer token
  When a gateway client requests `GET /v1/tree`, `GET /v1/blobs/{sha256}` with `Range: bytes=0-1023`, and `POST /v1/commits` adding "notes.txt"
  Then `GET /v1/tree` returns "asset.bin" with its sha256, `GET /v1/blobs/{sha256}` returns `206` with the first 1024 bytes, and `POST /v1/commits` returns `200` with the new head commit id
```

#### R2 Commit turns atomically with idempotency, Compare-And-Set hashes, and mid-turn checkpoints

When a turn commits a batch of file mutations with `(workspace_id, session_id, turn_id)` and each mutated path matches its `expected_hash`, the app must serialize writers for that `workspace_id`, apply every mutation in one commit record, and advance the workspace head commit.
While a turn is still running and dirty paths exist for at least K2 milliseconds, the app must flush throttled mid-turn checkpoints and coalesce intermediate edits into one final turn commit on completion.
If the same `(workspace_id, session_id, turn_id)` is submitted again after succeeding, then the app must return the original commit record without re-applying mutations or creating a second commit.
If any mutated path's current content hash differs from `expected_hash`, then the app must abort the entire commit with conflict code `cas_conflict`, name the conflicting path and current hash, and write no partial file change.

**Scope:** turn final commits, throttled mid-turn checkpoints, duplicate `(workspace_id, session_id, turn_id)` retries, and concurrent turns touching disjoint or overlapping paths. Out: advisory path claims before editing (R3).

```gherkin
@AC3 @integration @sdk
Scenario Outline: Concurrent and retried turn commits obey Compare-And-Set and idempotency
  Given workspace "kernos" holds "src/index.ts" at hash "h1" and "README.md" at hash "h2"
  When <submission> runs against workspace "kernos"
  Then the result is <result>
  And the commit log and file hashes of "kernos" hold <state>

  Examples:
    | submission                                                                                      | result                | state                                                              |
    | turn ("s1", "t1") updating "src/index.ts" (expected "h1") and "README.md" (expected "h2")      | commit c1 created     | 1 new commit and both files updated                                |
    | a retry of ("s1", "t1") with the same payload after c1 succeeded                               | commit c1 returned    | still 1 commit for ("s1", "t1") and no duplicate change rows       |
    | two concurrent turns ("s1", "t2") on "src/index.ts" and ("s2", "t3") on "README.md"            | 2 commits serialized  | both files updated in deterministic commit order                   |
    | turn ("s2", "t4") updating "src/index.ts" with stale expected_hash "h0" and "README.md" ("h2") | refused: cas_conflict | neither "src/index.ts" nor "README.md" changed from its prior hash |
```

#### R3 Enforce path claims, read roots, write rules, and rename-aware history

When a session acquires a path claim with a TTL on an unclaimed or expired pattern in its workspace, the app must grant the claim and refuse conflicting writes or claims from other sessions in that workspace until the claim is released or expires.
Where a handle or token configures `read_roots` or write rules, the app must allow reads and writes inside those rules, refuse reads outside `read_roots` and writes outside write rules (including path traversal segments `..` and symlink escapes), and keep `.history/` revisions readable across file renames.
When hybrid search is enabled (`--with-search`), the app must rank matching chunks in that workspace using Reciprocal Rank Fusion (K3) over full-text and vector similarity.

**Scope:** glob and prefix path claims with TTL expiry, `read_roots`, allow/deny write rules, `.history/` lookups across renames, CLI workspace inspection (`ls`, `tree`, `cat`, `log`, `diff`, `restore`), and optional hybrid RRF search. Out: cross-workspace isolation (R12).

```gherkin
@AC4 @integration
Scenario Outline: Path claims, read roots, and write rules allow authorized operations and refuse escapes
  Given workspace "kernos" holds "/src/app.ts", "/docs/spec.md", and "/secrets/env.txt"
  And session "s1" holds an active 60-second claim on "/src/**"
  When session "s2" scoped to read_roots ["/src", "/docs"] and write_allow ["/docs/**"] attempts <action>
  Then the attempt is <decision>

  Examples:
    | action                                                   | decision                    |
    | reading "/docs/spec.md"                                  | allowed with file bytes     |
    | writing "/docs/notes.md"                                 | allowed and committed       |
    | reading "/secrets/env.txt"                               | refused: outside_read_roots |
    | reading "/docs/../secrets/env.txt"                       | refused: outside_read_roots |
    | writing "/src/app.ts"                                    | refused: outside_write_rule |
    | claiming "/src/app.ts" while session "s1" claim is live  | refused: path_claimed       |
    | claiming "/src/app.ts" after session "s1" claim expired  | allowed with new claim id   |

@AC5 @integration @cli
Scenario: Rename-aware history and CLI inspection preserve revisions and hybrid search ranks workspace chunks
  Given workspace "kernos" committed "draft.md" in commit 1, renamed it to "final.md" with edited text in commit 2, and indexed chunks with "--with-search"
  When the developer runs "brainfs log final.md", checks ".history/final.md", runs "brainfs diff", and queries hybrid search for the text in "final.md"
  Then both commit 1 ("draft.md") and commit 2 ("final.md") appear in the file's history
  And "brainfs restore" to commit 1 restores the original bytes in a new commit
  And hybrid search returns "final.md" ranked by RRF (K3) with zero chunks from workspace "rival"
```

### J2 Run bounded virtual shell commands and host projections

When an AI turn inspects, searches, or transforms workspace files without booting a VM, I want an in-memory Rust virtual Bash shell and host-backed projections that enforce execution limits and keep host secrets out of the shell environment.

#### R4 Execute virtual Bash pipelines in Rust memory with fuel, loop, and memory caps

When a caller runs a command in the virtual shell (`brainfs-shell` or `brainfs/ai` `bash`), the app must execute pipelines (`grep`, `rg`, `sed`, `awk`, `jq`, `yq`, `find`, `xargs`, `sqlite3`, `tar`, `gzip`, `diff`, `xan`, `html-to-markdown`, `changes`) directly in Rust memory against the workspace VFS without spawning OS child processes (`fork`/`exec`).
If a command exceeds its configured fuel, loop-iteration, output-byte, or memory ceiling (K5), then the app must terminate that command cleanly, return a non-zero exit code naming the limit hit, and leave the host process and previously committed workspace state intact.

**Scope:** built-in virtual shell pipelines, `brainfs/ai` ranged `read_file` / `write_file` / `edit_file` + `bash` tools, and resource limit enforcement (K5). Out: real OS processes running over a FUSE or NFS mount (R8).

```gherkin
@AC6 @unit
Scenario Outline: Virtual shell executes pipelines without OS fork and stops cleanly at configured caps
  Given an in-memory workspace containing "data.csv" (50 rows) and "src/main.ts"
  When the virtual shell runs <command> under limits (K5)
  Then exit code is <code> and output matches <expected>

  Examples:
    | command                                                       | code | expected                                          |
    | rg -n "export" src/ \| awk -F':' '{print $1}'                 | 0    | "src/main.ts"                                     |
    | jq -c '.items \| length' <<< '{"items":[1,2,3]}'              | 0    | "3"                                               |
    | while true; do :; done                                        | 124  | stderr names loop or fuel limit exceeded          |
    | yes "x" \| head -c 20000000                                   | 124  | stderr names output or memory limit exceeded      |

@AC7 @integration @sdk
Scenario: The Vercel AI SDK ToolSet runs virtual Bash and ranged file edits in one turn commit
  Given workspace "kernos" holds a 200-line "src/server.ts"
  When an AI turn calls `read_file` (lines 10 to 25), `edit_file`, and `bash` ("rg -c 'listen' src/server.ts") through `brainfs/ai`, then finishes the turn
  Then `read_file` returns lines 10 to 25, `bash` sees the uncommitted in-turn edit immediately, and finishing the turn writes 1 atomic commit to Postgres
```

#### R5 Project synthetic files and host-invoked executable tools with zero guest secrets

Where a `ProjectionProvider` is registered at a virtual prefix, the app must serve projected read-only or writable files at that prefix and, for an executable projected tool (`0555` with `ProjectionProvider::invoke`), render `--help` usage from its schema and dispatch invocations (`--name value` or JSON stdin) to the host callback.
The app must never copy host credentials used by a `ProjectionProvider` into the virtual shell environment, mounted file contents, or sandbox environment variables.

**Scope:** read-only projections, writable domain projections, and executable `ProjectionProvider::invoke` tools across virtual Bash (`@sdk`, `brainfs exec`) and mounted sandboxes (`@gateway`, `@cli`). Out: full MCP server catalog discovery and multi-server merging (D4).

```gherkin
@AC8 @unit
Scenario: Projected domain files read and write through their provider without writing raw fs_blobs rows
  Given a ProjectionProvider mounted at "/.domain/tasks" backed by an in-memory host map holding "task-1.md"
  When the caller reads "/.domain/tasks/task-1.md" and writes updated text to "/.domain/tasks/task-1.md"
  Then the provider receives the write callback and subsequent reads return the updated text
  And `fs_files` holds 0 rows under "/.domain/tasks"

@AC9 @unit
Scenario: Executable projected tool prints --help locally and runs on the host with zero secret leakage
  Given an executable tool projected at "/.tools/search_docs" whose host callback uses secret "HOST_ONLY_TOKEN_99"
  When the virtual shell runs "env", "/.tools/search_docs --help", and "/.tools/search_docs --query 'streaming' --limit=1"
  Then "env" and reading "/.tools/search_docs" contain no occurrence of "HOST_ONLY_TOKEN_99"
  And "--help" prints usage and options without invoking the host callback
  And "--query 'streaming' --limit=1" invokes the host callback with `{"query":"streaming","limit":1}` and prints the result on stdout

@AC24 @integration @gateway
Scenario: Mount Gateway POST /v1/projections/invoke dispatches projected tool calls on the host
  Given workspace "kernos" registers executable tool "/.tools/lookup_ticket" on the gateway host
  When an authorized gateway client posts `{"path":"/.tools/lookup_ticket","arguments":{"id":"BFS-1"}}` to `POST /v1/projections/invoke`
  Then the gateway returns `200` with `status: "json"` and the host callback payload without exposing host environment variables

@AC10 @integration @cli
Scenario: Sandbox CLI executes a projected host tool through the Mount Gateway without holding host credentials
  Given the Mount Gateway serves workspace "kernos" with projected tool "/.tools/lookup_ticket" using host secret "SECRET_API_KEY"
  When the operator runs "/workspace/.tools/lookup_ticket --id 'BFS-1'" inside a mounted workspace whose environment holds only the gateway token
  Then the gateway invokes the host callback and stdout prints the ticket JSON with exit code 0
  And neither the sandbox environment nor local mount cache contains "SECRET_API_KEY"
```

### J3 Serve scoped gateway sessions for sandboxes

When I attach a cloud sandbox to a workspace, I want to mint short-lived, workspace-scoped tokens and serve file metadata, blobs, commits, and live SSE change events over stateless HTTPS, so sandboxes never receive database credentials.

#### R6 Authenticate gateway requests with scoped tokens and rolling refresh

When a developer mints a gateway session for `(workspace_id, session_id, read_roots, write_rules, ttl_secs, max_session_secs)`, the Mount Gateway must issue a short-lived `accessToken` (`ttl_secs`) plus a session `refreshToken` (`max_session_secs`), enforce `workspace_id`, `read_roots`, and `write_rules` on every HTTP and SSE endpoint, and issue a fresh `accessToken` on `POST /v1/token/refresh` while the session is not revoked and `max_session_secs` has not elapsed (including after a VM suspend that outlasted `ttl_secs`).
If an `accessToken` is expired on a data endpoint, or a token is tampered, bound to another workspace, or refreshed past revocation or `max_session_secs`, then the gateway must refuse the request with `401` or `403` and serve no workspace data.

**Scope:** HMAC-signed `accessToken` and `refreshToken`, `POST /v1/token/refresh`, `brainfs/gateway` Fetch handler, and standalone `brainfs serve` / `brainfs token mint`. Out: none

```gherkin
@AC11 @integration @sdk
Scenario: Next.js Fetch handler from brainfs/gateway serves tree, blob, and commit requests for a minted token
  Given workspace "kernos" holds "hello.txt" ("world") and `createGatewayHandler` is mounted on an HTTP test server
  When a client with a session minted by `mintGatewayToken` for "kernos" fetches the tree, reads "hello.txt", and commits "added.txt"
  Then the handler returns 200 for the tree and blob and 200 with the new commit id for "added.txt"

@AC12 @integration @gateway
Scenario Outline: Rolling token refresh succeeds within session bounds and refuses expired access tokens, revoked sessions, or cross-workspace calls
  Given session "s1" has a 60-second accessToken and 28800-second (8h) refreshToken for workspace "kernos"
  When the client sends <request> to the Mount Gateway
  Then the gateway responds with <status> and <effect>

  Examples:
    | request                                                              | status | effect                                              |
    | POST /v1/token/refresh with the refreshToken at t = 120s             | 200    | a new 60-second accessToken for "kernos"            |
    | GET /v1/tree with the refreshed accessToken at t = 150s              | 200    | workspace "kernos" tree returned                    |
    | GET /v1/tree with the initial expired accessToken at t = 75s         | 401    | refused: token_expired                              |
    | POST /v1/token/refresh after session "s1" is revoked                 | 401    | refused: session_revoked                            |
    | POST /v1/token/refresh at t = 28801s past max_session_secs           | 401    | refused: session_max_exceeded                       |
    | GET /v1/tree?workspace_id=rival using a valid "kernos" accessToken   | 403    | refused: workspace_mismatch                         |

@AC13 @integration @cli
Scenario: Standalone brainfs serve and brainfs token mint interoperate with CLI workspace commands
  Given `brainfs serve` is running against Postgres and `brainfs token mint --workspace kernos` minted a token
  When the developer runs `brainfs ls` and `brainfs push` against that gateway URL using the minted token
  Then `brainfs push` uploads local files into workspace "kernos" and `brainfs ls` lists them
```

#### R7 Stream ordered workspace commit events over SSE with gapless replay

When a commit lands on a workspace, the Mount Gateway must publish an SSE event carrying monotonic `commit_id`, changed paths, new `sha256` digests, modes, and deletion markers to connected subscribers of that workspace.
When a subscriber reconnects with `Last-Event-ID`, the gateway must replay every missed commit of that workspace since `Last-Event-ID` from `fs_commits` and `fs_commit_changes` before streaming live events.

**Scope:** SSE stream `GET /v1/events`, live commit fan-out, and `Last-Event-ID` catch-up from Postgres commit history. Out: unpushed `.brainfsignore` local sandbox files (R9).

```gherkin
@AC14 @integration @gateway
Scenario: Reconnecting SSE client with Last-Event-ID receives every missed commit in order
  Given a sandbox mount read workspace "kernos" up to commit 5 and disconnected
  And turns committed commits 6 and 7 modifying "a.ts" and deleting "old.ts" while disconnected
  When the client reconnects to `GET /v1/events` with `Last-Event-ID: 5`
  Then the stream delivers commits 6 and 7 in order with exact path digests and deletions before live events
```

## Sandbox Operator

### J4 Mount or sync a workspace for OS tools and Git

When I start a sandbox VM, unprivileged container, or macOS workstation, I want the workspace mounted as a real POSIX directory that supports `.git` working trees, `mmap`, atomic lockfiles, and `.brainfsignore`, or synced automatically when kernel mounts are unavailable.

#### R8 Mount workspaces via Linux FUSE3 or macOS loopback NFSv3 with non-blocking open and stable mtime

When the operator runs `brainfs mount <dir>`, the CLI must mount the workspace over FUSE3 on Linux (opening `/dev/fuse` and calling `mount(2)` directly when `geteuid() == 0` so microVMs without `fusermount3` need zero OS package installs, and unsharing `CLONE_NEWUSER | CLONE_NEWNS` when invoked as `brainfs mount <dir> -- <cmd...>` in unprivileged user-namespace runtimes) or loopback NFSv3 on macOS without kernel extensions, become ready from directory metadata without eagerly downloading uncached file blobs, and dispatch uncached `open()` hydration asynchronously so directory listings and cached reads never block on an in-flight blob fetch.
On `open()`, the mount must return `FOPEN_KEEP_CACHE` for immutable content-addressed blobs, return `FOPEN_DIRECT_IO` for dynamic projections, pin an immutable snapshot to each open file descriptor until `release()`, coalesce concurrent opens of the same uncached `sha256` into a single fetch, and advance a file's `mtime` only when its `SHA-256` digest changes (monotonic, never rolling backward on out-of-order fetch completion).

**Scope:** Linux FUSE3 (`fuser`, direct `uid == 0` `/dev/fuse` mount, and `-- <cmd...>` user+mount namespace mode), macOS loopback NFSv3, open-fd snapshot isolation, singleflight blob hydration, `FOPEN_KEEP_CACHE` vs `FOPEN_DIRECT_IO`, and digest-gated monotonic `mtime`. Out: `virtio-fs` host `vhost-user` sockets (D4).

```gherkin
@AC15 @unit
Scenario: Concurrent opens coalesce to one fetch, open handles keep their snapshot across remote updates, and unchanged digests preserve mtime
  Given file "/src/lib.rs" has digest "d1" and mtime "t1" in the mount VFS
  When 16 readers concurrently open "/src/lib.rs", a remote SSE update replaces "/src/lib.rs" with digest "d2" while reader 1 holds fd 1 open, and a later resync re-observes digest "d2"
  Then the blob fetcher executes exactly 1 network download for "d1"
  And reading fd 1 still returns the complete bytes of "d1" until fd 1 is released
  And a new open sees "d2" with mtime > "t1", while the subsequent resync of unchanged digest "d2" leaves mtime unchanged
```

#### R9 Support real Git working trees, local mmap cache, .brainfsignore, and sync --watch fallback

When OS processes run inside a mounted workspace, the mount must back open files with local cache files supporting `mmap` (`MAP_SHARED` and `MAP_PRIVATE`), `O_CREAT | O_EXCL` lockfiles, and atomic `rename` so `git init`, `git add`, `git commit`, `git status`, and `git checkout -b` succeed directly on the mount, while keeping directories matching `.brainfsignore` (defaulting to `node_modules`, `.next`, `target`, and `.git/objects/pack/tmp_*`) local-only without uploading them to Postgres.
Where `/dev/fuse` is absent or FUSE `mount(2)` fails with `EPERM` or `ENOSYS` (such as gVisor's init namespace where `/dev/fuse` exists without `CAP_SYS_ADMIN`) and `--auto` is passed, or when `brainfs sync <dir> --watch` is invoked directly, the CLI must materialize the workspace onto local disk and bidirectionally sync mutations with Compare-And-Set commits and SSE updates without requiring elevated privileges.

**Scope:** POSIX `mmap`, `O_CREAT | O_EXCL`, atomic `rename`, `.brainfsignore` local-only rules, `brainfs mount --auto` (`ENOENT`, `EPERM`, and `ENOSYS` detection), and `brainfs sync --watch`. Out: Git Smart-HTTP packfile server hosting (D2).

```gherkin
@AC16 @integration @cli
Scenario: Real Git working tree operations and .brainfsignore work over a mounted workspace
  Given workspace "kernos" is mounted at a temporary directory with default `.brainfsignore`
  When the operator runs `git init`, writes `src/app.ts` and `node_modules/pkg/index.js`, runs `git add src/app.ts && git commit -m "init"`, and runs `brainfs flush`
  Then `git status` exits 0 with a clean tracked tree
  And Postgres `fs_files` for "kernos" contains `src/app.ts` and `.git/HEAD` and contains 0 rows under `node_modules/`

@AC17 @integration @cli
Scenario Outline: Unprivileged sync --watch and mount --auto fall back cleanly when FUSE mount is unavailable or EPERM
  Given FUSE mount probe fails with <probe_failure> in the test environment and workspace "kernos" holds "config.json"
  When the operator runs `brainfs mount --auto <dir>`, edits "config.json" locally, and a remote turn creates "remote.txt"
  Then `brainfs mount --auto` falls back to `sync --watch`, "config.json" commits to Postgres, and "remote.txt" materializes on local disk

  Examples:
    | probe_failure                           |
    | ENOENT because /dev/fuse is absent      |
    | EPERM because CAP_SYS_ADMIN is dropped  |
```

#### R14 Verify workspace mounts and bidirectional commits inside live Vercel and Modal cloud sandboxes

When the static Linux `brainfs` CLI binary runs inside a live Vercel Sandbox microVM or a live Modal Sandbox container connected to the Mount Gateway using only a scoped gateway session token, the CLI must mount or sync the workspace, persist in-sandbox edits and Git commits back to Postgres on `brainfs flush`, deliver host AI turn commits into the sandbox over SSE, and terminate the cloud sandbox cleanly on completion.

**Scope:** live end-to-end execution of the compiled `x86_64-unknown-linux-musl` `brainfs` binary inside Vercel Sandbox (`@vercel/sandbox`, Firecracker Amazon Linux 2023 kernel FUSE) and Modal Sandbox (`modal` `^0.9.0`, gVisor `-- <cmd>` unshared FUSE3 plus `--auto` `sync --watch` across independent `sb.exec` calls) against local Postgres over an HTTPS gateway tunnel (D5). Out: pre-baking `brainfs` into downstream app base images outside this repository (D5).

```gherkin
@AC25 @integration @cli
Scenario: Live Vercel Sandbox mounts a workspace over kernel FUSE, commits Git and file changes, and receives host turn updates
  Given workspace "kernos" holds "src/index.ts" in Postgres, the Mount Gateway is reachable over an HTTPS tunnel with a minted "kernos" token, and the static Linux `brainfs` binary is uploaded to a fresh Vercel Sandbox
  When the Vercel Sandbox mounts `/workspace` over kernel FUSE (`sudo: true`), runs `git init && git add . && git commit -m "vercel"`, writes "src/from-vercel.ts", runs `brainfs flush /workspace`, and a host turn commits "README.md"
  Then Postgres `fs_files` for "kernos" contains "src/from-vercel.ts" and ".git/HEAD", `/workspace/README.md` inside the Vercel Sandbox matches the host turn's bytes, and the Vercel Sandbox stops cleanly with zero database credentials in its environment

@AC26 @integration @cli
Scenario: Live Modal Sandbox runs unshared FUSE subshell mounts and --auto sync across independent exec calls
  Given workspace "kernos" holds "app.py" in Postgres, the Mount Gateway is reachable over an HTTPS tunnel with a minted "kernos" token, and the static Linux `brainfs` binary is uploaded to a fresh Modal Sandbox
  When the Modal Sandbox runs `brainfs mount /mnt/ws -- sh -lc 'echo "# fuse" >> /mnt/ws/app.py && brainfs flush /mnt/ws'` and runs `brainfs mount --auto /workspace` across separate `sb.exec` calls writing "modal-sync.txt" while a host turn commits "from-host.txt"
  Then Postgres `fs_files` for "kernos" contains the updated "app.py" and "modal-sync.txt", `/workspace/from-host.txt` materializes in a subsequent `sb.exec` call, and the Modal Sandbox terminates cleanly
```

### J5 Survive multi-hour sessions, disconnects, and resource limits safely

When a sandbox runs heavy builds, hibernates across a VM snapshot, or scans tens of thousands of files, I want bounded local RAM and disk budgets, clear POSIX error codes on exhaustion, automatic reconnect/refresh, and kernel-visible file metadata.

#### R10 Bound mount handles, RAM snapshots, local cache, and inflight fetches with POSIX errnos

While a workspace is mounted, the daemon must enforce semaphore-backed limits on open file handles (`--max-open-files`), in-memory snapshot bytes (`--max-ram-mb`), local disk cache bytes (`--max-cache-mb`, evicting clean LRU blobs while pinning dirty and open blobs), and concurrent remote fetches (`--max-inflight-fetches`).
If a caller exceeds open file handles, non-evictable byte budgets, or deferred fetch slots, then the mount must return `EMFILE`, `ENOSPC`, or `EAGAIN` respectively without crashing or starving the sandbox OS.

**Scope:** `--max-open-files`, `--max-ram-mb`, `--max-cache-mb`, `--max-inflight-fetches`, clean LRU eviction, and deterministic `EMFILE` / `ENOSPC` / `EAGAIN` error mapping. Out: none

```gherkin
@AC18 @unit
Scenario Outline: Exhausting mount handle, byte, or fetch budgets returns deterministic POSIX errnos and recovers on release
  Given a mount VFS configured with max_open_files = 4, max_ram_bytes = 65536, max_cache_bytes = 131072, and max_inflight_fetches = 2
  When a workload triggers <exhaustion>
  Then the mount returns POSIX errno <errno>
  And after releasing the held handles or completing the in-flight fetch, a subsequent open succeeds

  Examples:
    | exhaustion                                                      | errno  |
    | opening a 5th file while 4 handles remain open                  | EMFILE |
    | pinning dirty or open snapshots exceeding 65536 RAM bytes       | ENOSPC |
    | starting a 3rd uncached non-blocking open while 2 are in flight | EAGAIN |
```

#### R11 Expose user.brainfs.* extended attributes and flush/status lifecycle controls

When a caller queries extended attributes on a mounted path, the mount must expose read-only `user.brainfs.sha256`, `user.brainfs.commit_id`, `user.brainfs.dirty`, `user.brainfs.tier`, and `user.brainfs.claim` (enforcing `ERANGE` on undersized caller buffers and `E2BIG` above K4 bytes), and `brainfs flush` must block until every dirty local mutation is committed to the gateway or return non-zero on conflict.
When a VM resumes after clock jump or network pause while within `max_session_secs`, the mount daemon must refresh its gateway token, reconnect SSE with `Last-Event-ID`, and reconcile missed remote commits without unmounting open file descriptors.

**Scope:** `getxattr` / `listxattr` for `user.brainfs.*` (up to K4), `brainfs status`, `brainfs flush`, `brainfs unmount`, and VM suspend/resume recovery. Out: none

```gherkin
@AC19 @unit
Scenario Outline: Extended attributes report workspace metadata and enforce buffer and K4 size bounds
  Given mounted file "/src/app.ts" has sha256 "abc123...", commit_id "7", dirty "false", and tier "inline"
  When a caller invokes `getxattr` or `listxattr` with <call>
  Then the mount replies with <reply>

  Examples:
    | call                                                          | reply                                                                                          |
    | listxattr with size 0                                         | byte count of the five `user.brainfs.*` attribute names                                        |
    | getxattr("user.brainfs.sha256", size = 64)                    | the 64-byte hex digest                                                                         |
    | getxattr("user.brainfs.sha256", size = 8)                     | errno ERANGE                                                                                   |
    | getxattr on a synthetic attribute exceeding 65536 bytes (K4)  | errno E2BIG                                                                                    |

@AC20 @integration @cli
Scenario: Flush durability and token/SSE recovery survive simulated VM suspend and resume
  Given a mounted workspace edited "build/output.txt" locally while the network was paused past the initial short token TTL (within max_session_secs) and a remote turn committed "README.md"
  When connectivity resumes and the operator runs `brainfs flush` and `brainfs status --json`
  Then the daemon refreshes its bearer token, replays the missed SSE commit for "README.md", commits "build/output.txt", and `brainfs status --json` reports 0 dirty files
```

## Always

Rules that no one job owns. They hold on every surface.

#### R12 Isolate every query, blob metadata lookup, commit, claim, cache entry, and stream to its workspace

The app must scope every SQL query, commit lock, path claim, history lookup, hybrid search query, gateway route, and mount session to one `workspace_id`, and refuse any attempt by one workspace to read, mutate, claim, replay events for, or infer metadata of another workspace.

**Scope:** `fs_files`, `fs_blobs` metadata access, `fs_commits`, `fs_commit_changes`, `fs_path_claims`, `fs_chunks`, gateway endpoints, SSE streams, and SDK/CLI handles. Out: internal storage deduplication of identical `sha256` bytes when authorized through a workspace's own `fs_files` or `fs_commit_changes` row (R1).

```gherkin
@AC21 @integration
Scenario Outline: Cross-workspace reads, writes, claims, history, search, and SSE replay are refused
  Given workspace "kernos" holds "/private/plan.md" (commit 10, claim c1, indexed search chunk) and workspace "rival" holds its own session and gateway token
  When caller "rival" attempts <probe>
  Then the attempt is <refused> and workspace "kernos" remains unchanged

  Examples:
    | probe                                                                 | refused                                    |
    | reading "/private/plan.md" through SDK handle for "rival"             | not_found (0 bytes of "kernos" returned)   |
    | committing "/private/plan.md" with expected_hash from "kernos"        | cas_conflict or workspace_mismatch         |
    | releasing or overriding claim c1 belonging to "kernos"                | not_found                                  |
    | querying hybrid search for unique phrase in "kernos" "/private/plan.md" | 0 results returned                       |
    | connecting to `GET /v1/events?Last-Event-ID=9` with "rival" token     | 0 events from "kernos" delivered           |
```

#### R13 Keep the npm package at zero runtime dependencies and Rust crates on pure-Rust TLS

`packages/brainfs/package.json` must declare zero `dependencies` at runtime (using only optional platform binary packages and optional `peerDependencies` for AI SDK types), and every Rust crate in the workspace must compile with pure-Rust `rustls` (zero `openssl-sys` or `native-tls` dependencies in `Cargo.lock`).

**Scope:** `packages/brainfs/package.json` runtime manifest and `Cargo.lock` dependency graph across the workspace. Out: root repository `devDependencies` used only by the test suite (D5).

```gherkin
@AC22 @unit @sdk
Scenario: Package manifest and Cargo lockfile contain zero runtime npm dependencies and zero OpenSSL crates
  Given the built `brainfs` workspace repository
  When the contract test inspects `packages/brainfs/package.json` and `Cargo.lock`
  Then `dependencies` in `packages/brainfs/package.json` is absent or `{}`
  And `Cargo.lock` contains 0 occurrences of `openssl-sys` or `native-tls`
```

#### R15 Document the top 5 Postgres providers, top 5 sandbox providers, and deep architecture comparison in README.md

`README.md` must include working integration guides (connection URLs, pooler vs session mode notes for `pg_advisory_xact_lock` and `LISTEN/NOTIFY`, serverless `dbAdapter` pool sharing, `pgvector`, and `> 256 KiB` object-storage pairing) for the top 5 Postgres providers (Supabase, Neon, AWS Aurora/RDS for PostgreSQL, Google Cloud SQL/AlloyDB, and Railway/Self-Hosted PostgreSQL), working host + sandbox recipes (including kernel FUSE vs `--auto` / `-- <cmd>` mount modes) for the top 5 sandbox providers (Modal Sandboxes, Vercel Sandbox, E2B, Daytona, and Fly Machines/Sprites), and a deep architectural comparison matrix and trade-off analysis (including when not to use `brainfs`) against `turso/agentfs`, `vercel-labs/just-bash` + `bash-tool`, `everruns/bashkit`, `openai/mcpfs`, and provider-native sandbox/S3 volumes, with every relative documentation link resolving on disk.

**Scope:** `README.md` sections, runnable configuration/code blocks for all 5 Postgres providers and all 5 sandbox providers, architectural comparison table + prose trade-offs, and relative link integrity across `README.md` and `docs/*.md` (D6). Out: hosted documentation website outside GitHub markdown (D6).

```gherkin
@AC27 @unit @sdk
Scenario Outline: README.md covers all five Postgres providers, all five sandbox providers, deep comparisons, and valid doc links
  Given the repository `README.md` and `docs/` directory
  When the documentation contract check inspects `README.md` for <requirement>
  Then the check passes with <verified>

  Examples:
    | requirement                                                                                         | verified                                                                                      |
    | top 5 Postgres providers (Supabase, Neon, AWS Aurora/RDS, Google Cloud SQL/AlloyDB, Railway/Docker) | dedicated section, pooling/LISTEN notes, object-store pairing, and runnable config per provider |
    | top 5 sandbox providers (Modal, Vercel Sandbox, E2B, Daytona, Fly Machines/Sprites)                 | dedicated section, kernel FUSE vs `--auto` / unshare notes, and host + sandbox code per provider |
    | deep comparison (`turso/agentfs`, `just-bash`, `bashkit`, `openai/mcpfs`, native/S3 volumes)        | comparison matrix across storage, tenancy, shell, POSIX/Git, secrets, plus when-not-to-use guide |
    | relative markdown links from `README.md` to `docs/architecture.md`, `docs/sdk.md`, `docs/cli.md`, and `docs/changelog.md` | every linked file and heading anchor exists on disk                                           |
```

## Docs and changelog

**Changelog** (feature), the text a customer reads:

> **Share one persistent workspace across AI turns and cloud sandboxes with `brainfs`.** Install `brainfs` from npm (`0` runtime dependencies) to give your AI agents atomic file tools and an in-memory virtual Bash shell backed by Postgres, then run `brainfs mount /workspace` inside Linux or macOS sandboxes so `git`, `node`, `cargo`, and `python` work against those exact files in real time.
>
> - **Atomic turns without sandbox boot wait.** Run `rg`, `jq`, `awk`, `sed`, and ranged file edits in Rust memory and commit the whole turn atomically with Compare-And-Set conflict checks and `.history/` across renames.
> - **Real OS mounts and unprivileged sync.** Mount over Linux FUSE3 or macOS loopback NFSv3 with local `mmap` caching and `.brainfsignore`, or pass `--auto` to fall back to `brainfs sync --watch` in unprivileged containers.
> - **Zero database or tool secrets inside sandboxes.** Sandboxes connect over HTTPS + SSE with auto-refreshing short-lived tokens, and projected executable tools under `/.tools/` run on your host so API keys never enter the VM.

**Docs**

- `README.md`: complete guide covering architecture, 60-second quickstart, `brainfs` + `brainfs/ai` + `brainfs/gateway`, top 5 Postgres providers (Supabase, Neon, AWS Aurora/RDS, Google Cloud SQL/AlloyDB, Railway/Self-Hosted), top 5 sandbox providers (Modal Sandboxes, Vercel Sandbox, E2B, Daytona, Fly Machines/Sprites), secret-zero `ProjectionProvider::invoke`, and a deep architectural comparison against `turso/agentfs`, `just-bash`, `bashkit`, `openai/mcpfs`, and native sandbox/S3 volumes.
- `docs/architecture.md`: Rust crate boundaries, Postgres schema, FUSE/NFS cache + budget model, and Mount Gateway protocol.
- `docs/sdk.md`: Node N-API SDK, JS DB pool adapter, `ProjectionProvider` (including `invoke`), and Vercel AI SDK v6/v7 integration.
- `docs/cli.md`: every `brainfs` CLI subcommand, `.brainfsignore`, `user.brainfs.*` extended attributes, and full CLI flags for Linux FUSE3, unshare mode, macOS NFSv3, and `sync --watch`.
- `docs/changelog.md`: initial v0.1.0 Feature changelog entry.

## Constraints

- **K1 Inline blob threshold:** `262,144` bytes (`256 KiB`). Blobs `<= 262,144` bytes store inline in `fs_blobs.content`; blobs `> 262,144` bytes store in object storage with `fs_blobs.storage_key`. Source: proven threshold from Plansmith's production `agent-fs` schema.
- **K2 Mid-turn checkpoint cadence:** `3,000` milliseconds minimum interval between background mid-turn checkpoints while dirty paths exist. Source: proven turn-checkpoint throttle from Plansmith's `agent-fs-turn.ts`.
- **K3 Hybrid search RRF constant:** `k = 60` for Reciprocal Rank Fusion combining Postgres full-text `tsvector` rank and `pgvector` cosine distance. Source: standard RRF constant used in Plansmith `agent_fs_search.sql`.
- **K4 Extended attribute value limit:** `65,536` bytes (`64 KiB`), the Linux VFS `XATTR_SIZE_MAX` ceiling; values larger return `E2BIG` and caller buffers smaller than attribute length return `ERANGE`. Source: Linux kernel `limits.h` and `openai/mcpfs` `fusefs/src/fs.rs`.
- **K5 Default virtual shell execution caps:** `100,000` loop iterations, `1,000,000` fuel steps, `16 MiB` stdout/stderr capture cap, and `64 MiB` shell memory cap per command (configurable per `BrainFs` instance). Source: `bashkit` execution limiter defaults.

## Assumptions

- `everruns/bashkit` (`MIT`) and `ripgrep` crates (`grep-regex`, `grep-searcher`, `MIT`) compile cleanly on stable Rust with zero C/OpenSSL dependencies when `rustls` is selected. Checked: inspected upstream `Cargo.toml` manifests and license metadata during architecture discovery.
- `fuser` (`0.16`, `MIT`) supports non-blocking `open()` replies via `tokio::runtime::Handle::spawn` plus `FOPEN_KEEP_CACHE`, `FOPEN_DIRECT_IO`, `getxattr`, and `listxattr` on Linux FUSE ABI `7.31`. Checked: read `openai/mcpfs` `fusefs/src/fs.rs` lines 113 to 198.
- Vercel Sandbox microVMs (`Amazon Linux 2023`, `Linux 6.18.56 x86_64`) grant `CAP_SYS_ADMIN` under `sudo: true` and mount `/dev/fuse` directly via `mount(2)` without `fusermount3`, while Modal Sandboxes (`4.19.0-gvisor x86_64`) drop `CAP_SYS_ADMIN` in the init namespace (`mount(2)` -> `EPERM` despite `/dev/fuse` existing) and allow real FUSE3 mounts inside `CLONE_NEWUSER | CLONE_NEWNS` (`unshare -Urm`). Checked: booted and probed live sandboxes `sbx_VttY1Qc3du1ezTwkzNnbdhS2FVom` (Vercel) and `sb-lvHLCS0jRV1SsWkSqgvHUC` (Modal) on 2026-12-06.
- Unscoped `brainfs` is available on npm, crates.io, and PyPI, and `BrainGridAI/brainfs` + Radial team `BFS` + Orca project `brainfs` are provisioned. Checked: live registry queries, `gh repo view BrainGridAI/brainfs`, `radial repo list --team BFS --json`, and `orca repo show`.
- Local Docker (`29.2.1`), `pnpm` (`12.6.0`), and `ngrok` are installed on this machine, while `rustc`/`cargo` and `zig`/`cargo-zigbuild` (for cross-compiling `x86_64-unknown-linux-musl` static binaries on macOS) are installed during Child 1 setup. Checked: live shell probes in `/Users/nico/orca/workspaces/brainfs/v1-plan` on 2026-12-06.

## Decisions

- **D1** (made): Name the repository, unscoped npm package, Rust crates, and CLI binary `brainfs`, tracked under Radial team `BFS` and `BrainGridAI/brainfs`. Decided: Nico ("Let’s go with brainfs let’s also create a radial project with the key BFS and an orca project").
- **D2** (made): Keep Git Smart-HTTP packfile server hosting outside `brainfs` in a separate future `braingit` project, while supporting real `.git` working trees over `brainfs mount` in v1. Decided: Nico ("Let’s go with brainfs").
- **D3** (made): Build one unified Rust workspace (`brainfs-core`, `brainfs-shell`, `brainfs-gateway`, `brainfs-mount`, `brainfs-cli`) producing both the zero-runtime-dependency `napi-rs` npm package and the static `brainfs` CLI binary. Decided: Nico ("Yes go go go").
- **D4** (made): Fold four `openai/mcpfs` mechanics into v1 (non-blocking `open()` with `FOPEN_KEEP_CACHE` vs `FOPEN_DIRECT_IO`, open-fd snapshot isolation + singleflight hydration + digest-gated monotonic `mtime`, semaphore-bounded handle/RAM/cache/fetch budgets mapped to POSIX errnos, and `user.brainfs.*` xattrs) plus the `ProjectionProvider::invoke` secret-zero host tool hook, while skipping `virtio-fs`, OpenSSL, and eager startup discovery (full MCP server catalog adapter deferred to v1.1). Decided: Nico ("Yes go go go").
- **D5** (made): Verify `brainfs` live inside both Modal Sandboxes (`modal` `^0.9.0`) and Vercel Sandboxes (`@vercel/sandbox` `^1.8.0`) as part of the v1 integration check run, keeping downstream app base-image rollouts in their own repos. Decided: Nico ("Part of the plan we need to test with modal and Vercel sandboxes").
- **D6** (made): Ship a deep, thorough `README.md` covering the top 5 Postgres providers (Supabase, Neon, AWS Aurora/RDS, Google Cloud SQL/AlloyDB, Railway/Self-Hosted), the top 5 sandbox providers (Modal, Vercel Sandbox, E2B, Daytona, Fly Machines/Sprites), and an architectural comparison against `turso/agentfs`, `just-bash`, `bashkit`, `openai/mcpfs`, and native sandbox/S3 volumes. Decided: Nico ("It also needs a world class readme on how to use with the top 5 Postgres providers and the top 5 sandbox providers as well as a comparison with other options out there , thorough and deep").

## Technical design

### Approach

Build a five-crate Rust 2024 workspace (`crates/brainfs-core`, `crates/brainfs-shell`, `crates/brainfs-gateway`, `crates/brainfs-mount`, `crates/brainfs-cli`) plus one `napi-rs` v3 package (`packages/brainfs`) sharing one Postgres schema (`migrations/`).

1. **`brainfs-core`** owns the storage trait (`BrainFsStore`), implemented both by native Rust `tokio-postgres` / `deadpool-postgres` (for `brainfs` CLI and `brainfs serve`) and by a thin batched JS callback adapter over N-API (so Vercel Serverless / Next.js callers can share an existing Prisma, `pg`, or Supabase connection pool without opening extra TCP connections). It implements `app_commit_fs_turn` with `pg_advisory_xact_lock(hashtext(workspace_id))`, `(workspace_id, session_id, turn_id)` idempotency, `expected_hash` Compare-And-Set, `mode` + `symlink_target`, `max_bytes` quota checks on both writes and renames, `fs_path_claims`, `.history/` across renames, optional `pgvector` + FTS RRF search, and `ProjectionProvider` (read, write, and `invoke`).
2. **`brainfs-shell`** wraps `bashkit` (`everruns/bashkit`) behind our `VirtualShell` trait, mounting `brainfs-core`'s turn-local overlay directly in Rust memory and registering native Rust `rg` (`grep-regex` + `grep-searcher`), `xan`-style CSV ops, `html-to-markdown`, `changes`, and `ProjectionProvider::invoke` shims (`--help`, `--field val`, JSON stdin) with fuel, loop, output, and memory ceilings (K5).
3. **`brainfs-gateway`** implements the stateless Fetch/Axum HTTP + SSE Mount Gateway: HMAC-SHA256 / Ed25519 bearer tokens carrying `(workspace_id, session_id, read_roots, write_rules, exp, session_deadline)`, `POST /v1/token/refresh`, `GET /v1/tree`, `GET /v1/blobs/{sha256}`, `POST /v1/commits`, `POST /v1/projections/invoke`, and `GET /v1/events` (`Last-Event-ID` catch-up from `fs_commits` + live Postgres `LISTEN/NOTIFY` or poll fan-out).
4. **`brainfs-mount` & `brainfs-cli`** separate the portable mount VFS state machine (`cache.rs`, `budget.rs`, open-fd snapshots, singleflight `OnceCell` blob fetcher, digest-gated monotonic `mtime`, `.brainfsignore` matcher, `user.brainfs.*` xattr encoder, background writeback queue) from the thin OS adapters: `fuse_linux.rs` (`fuser` on Linux, opening `/dev/fuse` + calling `mount(2)` directly when `geteuid() == 0` so microVMs like Vercel Sandbox need zero OS packages, and supporting `CLONE_NEWUSER | CLONE_NEWNS` unshare when invoked as `brainfs mount <dir> -- <cmd...>` on gVisor runtimes like Modal), `nfs_macos.rs` (userspace loopback NFSv3 server on macOS), and `sync_watch.rs` (`notify` watcher + CAS sync when `--auto` catches `ENOENT`, `EPERM`, or `ENOSYS`). Because the mount VFS core is OS-agnostic, all snapshot, singleflight, `mtime`, xattr, and `EMFILE`/`ENOSPC`/`EAGAIN` budget rules run in fast unit tests on both macOS and Linux, while live integration tests exercise macOS loopback NFSv3 locally and Linux FUSE3 + `--auto` inside real Vercel Sandboxes and Modal Sandboxes.
5. **`packages/brainfs`** exposes `BrainFs` (`brainfs`), `createBrainFsTools` (`brainfs/ai`), and `createGatewayHandler` + `mintGatewayToken` (`brainfs/gateway`) with zero runtime npm `dependencies`.

Planner's call: separate the OS-independent mount VFS engine (`crates/brainfs-mount/src/{lib,cache,budget}.rs`) from the thin `#[cfg(target_os = "linux")]` FUSE3 adapter and macOS loopback NFSv3 adapter so macOS development workspaces prove every cache, snapshot, xattr, and POSIX errno scenario locally while Linux sandboxes compile the `fuser` backend from the exact same VFS methods.

Planner's call: mount `/dev/fuse` directly via `libc::mount` when `geteuid() == 0` on Linux (instead of shelling out to `fusermount3`) and support `brainfs mount <dir> -- <cmd...>` via `CLONE_NEWUSER | CLONE_NEWNS`, while making `--auto` probe actual `mount(2)` capability (`ENOENT`, `EPERM`, `ENOSYS`) so Vercel Sandbox mounts kernel FUSE with zero `dnf` installs and Modal Sandbox supports both subshell FUSE and multi-`exec` `sync --watch`.

Planner's call: sign gateway tokens with HMAC-SHA256 (`BRAINFS_GATEWAY_SECRET`) plus a Postgres `fs_gateway_sessions` row holding `revoked_at` and `max_expires_at` so `GET /v1/tree` and `GET /v1/blobs/*` verify signatures statelessly while `POST /v1/token/refresh` and write commits check session revocation in one indexed lookup.

Planner's call: install stable Rust via `rustup` plus `zig` and `cargo-zigbuild` (`x86_64-unknown-linux-musl` target) during Child 1 setup so the macOS host cross-compiles the static Linux `brainfs` CLI binary uploaded into live Vercel and Modal sandboxes (`AC25`, `AC26`).

### Data and state

Core tables in `migrations/20261206060000_brainfs_core.sql` and optional search table in `migrations/20261206060001_brainfs_search.sql`:

- `fs_blobs(sha256 primary key, byte_size, content bytea null, storage_key text null, ref_count bigint, pending_until timestamptz null, created_at)`: `byte_size <= 262144` stores bytes in `content`; `> 262144` reserves a `pending_until` lease before uploading to `storage_key`, increments `ref_count` inside `app_commit_fs_turn`, and is garbage-collected only under `FOR UPDATE SKIP LOCKED` when `ref_count = 0` and `pending_until` is null or expired.
- `fs_workspaces(workspace_id primary key, max_bytes bigint, used_bytes bigint, head_commit_id bigint, updated_at)`.
- `fs_files(workspace_id, path, sha256, byte_size, mode int, symlink_target text null, commit_id bigint, updated_at, primary key (workspace_id, path))`.
- `fs_commits(commit_id bigserial primary key, workspace_id, parent_commit_id, session_id, turn_id, checkpoint_seq int not null default 0, is_checkpoint boolean, superseded_by bigint null, message text, created_at, unique (workspace_id, session_id, turn_id, checkpoint_seq))`: final turn commits use `checkpoint_seq = 0` (`is_checkpoint = false`) for idempotency while mid-turn checkpoints increment `checkpoint_seq >= 1` (`is_checkpoint = true`) and are marked `superseded_by` on turn completion.
- `fs_commit_changes(commit_id, workspace_id, path, previous_path text null, op text, sha256 text null, previous_sha256 text null, mode int, symlink_target text null, primary key (commit_id, path))`.
- `fs_path_claims(claim_id uuid primary key, workspace_id, session_id, pattern text, expires_at timestamptz, created_at)`.
- `fs_gateway_sessions(session_id text, workspace_id text, max_expires_at timestamptz, revoked_at timestamptz null, created_at, primary key (workspace_id, session_id))`.
- `fs_chunks(workspace_id, path, chunk_index, sha256, content text, tsv tsvector, embedding vector(1536), primary key (workspace_id, path, chunk_index))` (applied when `--with-search` is enabled).

```mermaid
erDiagram
    fs_workspaces ||--o{ fs_files : scopes
    fs_workspaces ||--o{ fs_commits : orders
    fs_workspaces ||--o{ fs_path_claims : leases
    fs_workspaces ||--o{ fs_gateway_sessions : authorizes
    fs_commits ||--o{ fs_commit_changes : records
    fs_blobs ||--o{ fs_files : backs
    fs_blobs ||--o{ fs_commit_changes : versions
```

Mount file handle and cache lifecycle:

```mermaid
stateDiagram-v2
    [*] --> MetadataOnly: tree or SSE listing
    MetadataOnly --> Hydrating: open() acquires fetch permit
    Hydrating --> CleanCached: singleflight blob write + SHA-256 verify
    CleanCached --> OpenPinned: fh holds immutable Arc/fd snapshot
    OpenPinned --> DirtyLocal: write / truncate / rename
    DirtyLocal --> Flushing: debounced writeback or brainfs flush
    Flushing --> CleanCached: gateway commit accepted (CAS ok)
    CleanCached --> MetadataOnly: LRU disk eviction when clean and closed
```

### Contracts

**Node SDK (`brainfs`, `brainfs/ai`, `brainfs/gateway`)**

```ts
// brainfs
export interface BrainFsOptions {
  workspaceId: string;
  databaseUrl?: string;
  dbAdapter?: BrainFsDbAdapter;
  objectStore?: BrainFsObjectStore;
  maxBytes?: number;
  readRoots?: string[];
  writeRules?: { allow?: string[]; deny?: string[] };
  projections?: ProjectionRegistration[];
  shellLimits?: ShellLimits;
}

export class BrainFs {
  static open(options: BrainFsOptions): Promise<BrainFs>;
  beginTurn(meta: { sessionId: string; turnId: string }): BrainFsTurn;
  claimPaths(sessionId: string, patterns: string[], ttlSecs: number): Promise<PathClaim[]>;
  search(query: string, opts?: { embedding?: number[]; limit?: number }): Promise<SearchHit[]>;
}

// brainfs/ai
export function createBrainFsTools(turn: BrainFsTurn): {
  bash: Tool;
  read_file: Tool;
  write_file: Tool;
  edit_file: Tool;
};

// brainfs/gateway
export function mintGatewayToken(opts: MintGatewayTokenOptions): Promise<{
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
}>;
export function createGatewayHandler(opts: GatewayHandlerOptions): (req: Request) => Promise<Response>;
```

**Mount Gateway HTTP + SSE (`crates/brainfs-gateway`)**

- `POST /v1/token/refresh` -> `200 {"accessToken","expiresAt"}` | `401 {"error":{"code":"session_revoked"|"session_max_exceeded"|"invalid_refresh_token"}}`
- `GET /v1/tree?since_commit=<n>` -> `200 {"workspaceId","headCommitId","entries":[...]}`
- `GET /v1/blobs/{sha256}` (supports `Range`) -> `200`/`206` raw blob stream verified against `{sha256}`
- `POST /v1/commits` -> `200 {"commitId","headCommitId"}` | `409 {"error":{"code":"cas_conflict","path","actualSha256"}}` | `422 {"error":{"code":"quota_exceeded"}}`
- `POST /v1/projections/invoke` -> `200 {"status":"json"|"text"|"error","output":...}`
- `GET /v1/events` (`Accept: text/event-stream`, optional `Last-Event-ID`) -> ordered commit events

**CLI (`brainfs`)**

- Sandbox: `brainfs mount <dir> [--gateway <url>] [--token-env <var>] [--auto] [--max-cache-mb <n>] [--max-ram-mb <n>] [--max-open-files <n>] [--max-inflight-fetches <n>] [-- <cmd...>]`, `brainfs sync <dir> [--watch]`, `brainfs flush <dir>`, `brainfs status <dir> [--json]`, `brainfs unmount <dir>`
- Workspace & Ops: `brainfs migrate --database-url <url> [--with-search]`, `brainfs serve`, `brainfs token mint`, `brainfs shell`, `brainfs exec -- <cmd>`, `brainfs push`, `brainfs pull`, `brainfs ls`, `brainfs tree`, `brainfs cat`, `brainfs log`, `brainfs diff`, `brainfs restore`

**Extended attributes (`user.brainfs.*`)**

- `user.brainfs.sha256`, `user.brainfs.commit_id`, `user.brainfs.dirty`, `user.brainfs.tier` (`inline` | `storage` | `local-ignored` | `projection`), `user.brainfs.claim`

### Service boundaries

`brainfs-core` is the sole authority for workspace tenancy, quota enforcement, Compare-And-Set commits, path claims, history, and projections. Neither `brainfs-shell`, `brainfs-gateway`, `brainfs-mount`, nor `packages/brainfs` writes SQL directly or bypasses `brainfs-core` validation.

```mermaid
sequenceDiagram
    participant Turn as AI Turn (brainfs/ai)
    participant Core as brainfs-core (Postgres)
    participant GW as brainfs-gateway (HTTPS + SSE)
    participant Mount as brainfs mount (Sandbox)
    Turn->>Core: beginTurn + bash / edit_file + commit (CAS + idempotency)
    Core-->>GW: commit_id + changed path digests
    GW-->>Mount: SSE commit event (Last-Event-ID = commit_id)
    Mount->>Mount: invalidate clean entry, preserve mtime if sha256 unchanged, keep open fds pinned
    Mount->>GW: lazy GET /v1/blobs/{sha256} on next open() (singleflight)
```

### Replace or coexist

`brainfs` is a new standalone repository (`BrainGridAI/brainfs`) with no legacy code inside this repo to remove. Downstream repositories (`braingrid-app`, Plansmith) remain untouched in this plan and will adopt `brainfs` in their own follow-up PRs once v0.1.0 is tagged.

### UI library

no UI surface.

### Events

none: `brainfs` is an open-source library and CLI and sends no analytics or telemetry events.

### Proof needs

- Local Postgres database for `@integration` scenarios: provided by the workspace kit's Docker `local-stack` (`KIT_DB=local-stack` in `.kit/kit.env`), zero cloud database spend required. Checked: Docker `29.2.1` is installed on this machine.
- Live Vercel Sandbox (`@AC25`): `@vercel/sandbox` `^1.8.0` (root `devDependencies`) using local Vercel CLI auth (`~/Library/Application Support/com.vercel.cli/auth.json` or `VERCEL_TOKEN`) under team `braingrid-ai` (`team_Rr64yA9mQGjnUajori90Qzed`) and sandbox host project `prj_Hn01BnVNCoIjatp0MmhRj7mevw9d`. Tried live now: created Firecracker microVM `sbx_VttY1Qc3du1ezTwkzNnbdhS2FVom` (`Linux 6.18.56 x86_64`), verified `sudo: true` kernel `/dev/fuse` `mount(2)` (`rc = 0`), and stopped cleanly.
- Live Modal Sandbox (`@AC26`): `modal` `^0.9.0` (root `devDependencies`, never legacy squatted `modal@1.x`) using `~/.modal.toml` active profile `[braingrid]` (or `MODAL_TOKEN_ID` / `MODAL_TOKEN_SECRET`). Tried live now: created ephemeral sandbox `sb-lvHLCS0jRV1SsWkSqgvHUC` (`4.19.0-gvisor x86_64`), verified `CLONE_NEWUSER | CLONE_NEWNS` FUSE3 mount (`exit 0`) and init-namespace `EPERM` fallback, and terminated cleanly.
- Ephemeral HTTPS tunnel so cloud sandboxes reach the local test runner's Mount Gateway: `ngrok` (`/opt/homebrew/bin/ngrok` with `~/Library/Application Support/ngrok/ngrok.yml`). Tried live now: spawned `ngrok http` against local loopback HTTP server and verified `200 OK` round-trip.
- Rust toolchain and Linux musl cross-compiler: `rustup` (`rustc`, `cargo`, target `x86_64-unknown-linux-musl`) plus `zig` and `cargo-zigbuild` installed locally via Homebrew during Child 1 setup; no external account or secret is needed.
- No unmerged pull requests block this plan.

### Rollout

none. `BrainGridAI/brainfs` has no deployed production service of its own; flipping the GitHub repository visibility to public and publishing `brainfs` v0.1.0 to npm and crates.io happen only on Nico's explicit release approval after `BFS-1` merges to `dev`.

### Files

modify:

- `.kit/kit.env`
- `package.json`
- `CLAUDE.md`
- `README.md`
- `CHANGELOG.md`

create:

- `Cargo.toml`
- `migrations/20261206060000_brainfs_core.sql`
- `migrations/20261206060001_brainfs_search.sql`
- `crates/brainfs-core/Cargo.toml`
- `crates/brainfs-core/src/lib.rs`
- `crates/brainfs-core/src/store.rs`
- `crates/brainfs-core/src/vfs.rs`
- `crates/brainfs-core/src/turn.rs`
- `crates/brainfs-core/src/claims.rs`
- `crates/brainfs-core/src/history.rs`
- `crates/brainfs-core/src/search.rs`
- `crates/brainfs-core/src/projection.rs`
- `crates/brainfs-shell/Cargo.toml`
- `crates/brainfs-shell/src/lib.rs`
- `crates/brainfs-shell/src/builtins.rs`
- `crates/brainfs-gateway/Cargo.toml`
- `crates/brainfs-gateway/src/lib.rs`
- `crates/brainfs-gateway/src/token.rs`
- `crates/brainfs-gateway/src/sse.rs`
- `crates/brainfs-mount/Cargo.toml`
- `crates/brainfs-mount/src/lib.rs`
- `crates/brainfs-mount/src/cache.rs`
- `crates/brainfs-mount/src/budget.rs`
- `crates/brainfs-mount/src/fuse_linux.rs`
- `crates/brainfs-mount/src/nfs_macos.rs`
- `crates/brainfs-mount/src/sync_watch.rs`
- `crates/brainfs-cli/Cargo.toml`
- `crates/brainfs-cli/src/main.rs`
- `packages/brainfs/package.json`
- `packages/brainfs/Cargo.toml`
- `packages/brainfs/build.rs`
- `packages/brainfs/src/lib.rs`
- `packages/brainfs/src/index.ts`
- `packages/brainfs/src/ai/index.ts`
- `packages/brainfs/src/gateway/index.ts`
- `tests/unit/sdk-contracts.test.ts`
- `tests/unit/readme-completeness.test.ts`
- `tests/integration/vfs-and-gateway.test.ts`
- `tests/integration/cloud-sandboxes.test.ts`
- `docs/changelog.md`
- `docs/architecture.md`
- `docs/cli.md`
- `docs/sdk.md`

## Record

- Agent: Claude Code. Session ID: grok-brainfs-v1-plan.
- Build agent: Claude Code. Build session: grok-brainfs-v1-build.
- Baseline: origin/dev @ 89afb2843b744688e3b3f9b8c53dfedb9f7565eb fetched 2026-12-06T05:44:49Z.
- Proof: a test proves a scenario by its name (`BFS-1 AC3: Concurrent and retried turn commits obey Compare-And-Set and idempotency`), and an example of an outline by its number (`AC3.4`).
- Inputs checked: empty and zero-byte files → AC1 · blobs > 256 KiB and workspace quota overflow on write and rename → AC1 · duplicate `(workspace_id, session_id, turn_id)` retries and concurrent stale `expected_hash` turns → AC3 · path traversal `..` and active vs expired path claims → AC4 · infinite shell loops and multi-megabyte stdout floods → AC6 · host tool credentials in env/files → AC9, AC10 · expired, tampered, revoked, and past-8h gateway tokens → AC12 · SSE disconnect and `Last-Event-ID` gap replay → AC14, AC20 · 16 concurrent opens, mid-read remote overwrite, and unchanged-digest resync → AC15 · missing `/dev/fuse` (`ENOENT`) and dropped `CAP_SYS_ADMIN` (`EPERM`) fallback → AC17 · live Firecracker kernel FUSE in Vercel Sandbox and live gVisor unshare FUSE + `--auto` sync in Modal Sandbox → AC25, AC26 · handle/RAM/fetch exhaustion (`EMFILE`, `ENOSPC`, `EAGAIN`) and oversized xattrs (`ERANGE`, `E2BIG`) → AC18, AC19 · cross-workspace (`rival` vs `kernos`) access across every table and stream → AC21 · top 5 Postgres guides, top 5 sandbox guides, deep competitor comparison, and link integrity in `README.md` → AC27.
- Plan review: Codex unavailable


## Tree

| Child | Title | Blocked by | Proves | Tags |
| :--- | :--- | :--- | :--- | :--- |
| BFS-2 | Developers persist, lease, and version workspace files safely across concurrent turns | none | AC1, AC2, AC3, AC4, AC8 | `[db, auth]` |
| BFS-3 | Application turns run bounded virtual shell pipelines and secret-free host actions in memory | BFS-2 | AC6, AC7, AC9 | `[auth]` |
| BFS-4 | Applications serve scoped sandbox sessions with rolling authentication and ordered change streams | BFS-3 | AC11, AC12, AC14, AC21, AC23, AC24 | `[auth, db]` |
| BFS-5 | Operators attach local directories and live cloud sandboxes to shared workspaces within resource budgets | BFS-4 | AC5, AC10, AC13, AC15, AC16, AC17, AC18, AC19, AC20, AC25, AC26 | `[e2e, auth]` |
| BFS-6 | Evaluators adopt zero-dependency packages with complete database, sandbox, and architecture guides | BFS-5 | AC22, AC27 | `[]` |

### Coverage matrix

| Scenario | Child |
| :--- | :--- |
| AC1 | BFS-2 |
| AC2 | BFS-2 |
| AC3 | BFS-2 |
| AC4 | BFS-2 |
| AC5 | BFS-5 |
| AC6 | BFS-3 |
| AC7 | BFS-3 |
| AC8 | BFS-2 |
| AC9 | BFS-3 |
| AC10 | BFS-5 |
| AC11 | BFS-4 |
| AC12 | BFS-4 |
| AC13 | BFS-5 |
| AC14 | BFS-4 |
| AC15 | BFS-5 |
| AC16 | BFS-5 |
| AC17 | BFS-5 |
| AC18 | BFS-5 |
| AC19 | BFS-5 |
| AC20 | BFS-5 |
| AC21 | BFS-4 |
| AC22 | BFS-6 |
| AC23 | BFS-4 |
| AC24 | BFS-4 |
| AC25 | BFS-5 |
| AC26 | BFS-5 |
| AC27 | BFS-6 |

- **Surfaces:** J1 `@sdk` -> BFS-2 · J1 `@gateway` -> BFS-4 · J1 `@cli` -> BFS-5 · J2 `@sdk` -> BFS-3 · J2 `@gateway` -> BFS-4 · J2 `@cli` -> BFS-5 · J3 `@sdk` -> BFS-4 · J3 `@gateway` -> BFS-4 · J3 `@cli` -> BFS-5 · J4 `@sdk` -> no change · J4 `@gateway` -> BFS-4 · J4 `@cli` -> BFS-5 · J5 `@sdk` -> no change · J5 `@gateway` -> BFS-4 · J5 `@cli` -> BFS-5.
- **Docs and changelog:** `CHANGELOG.md`, `docs/changelog.md`, `README.md`, `docs/architecture.md`, `docs/sdk.md`, `docs/cli.md` -> BFS-6.
- **UI library / components:** no UI surface.
- **Events:** none.
- **Proof needs:** Docker `local-stack` Postgres -> BFS-2, BFS-3, BFS-4 · live Vercel Sandbox (`@AC25`), live Modal Sandbox (`@AC26`), `ngrok` HTTPS tunnel -> BFS-5.

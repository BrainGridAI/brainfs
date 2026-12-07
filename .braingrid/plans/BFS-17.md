# BFS-17: Mounted sandboxes save closed file edits to the shared workspace within seconds

**Type:** improvement · **Size (predicted):** medium (T2: ≤12 files, lines unknown at plan time, 5 subsystems (>6 planned paths ⇒ at least T2)) · **Parent:** BFS-17

## Goal

A sandbox operator who edits files on a kernel mount (Linux FUSE3 or macOS NFSv3) gets each
closed file saved to the Postgres workspace about 1 second after the writes settle, as
`brainfs sync --watch` already does. Today a kernel mount keeps every edit on the local staging
disk of the VM until `brainfs flush`, an unmount, or a clean `SIGTERM`. A VM that is killed
(`SIGKILL`, out of memory) loses that work, and the host application cannot read the edits while
the mount runs.

**Fails if:**

- an idle mount sends a save request to the Mount Gateway or scans its staging directory.
- a file that a Linux process still holds open for writing reaches Postgres half-written.
- an existing manual-flush or race-window test of the mount starts to fail or flake.
- a local edit is lost when a background save meets a conflicting remote commit.

**Prototype:** Open the prototype → https://app.radial.build/p/braingrid/BFS-17/88109e1c-3f17-4add-90f4-ed46ac6c0dc7 · contracts only (no UI surface), so no critic.

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Sandbox Operator | `operator` (sandbox token for `kernos`) | J1 Keep mount edits saved without a manual flush · J2 Tune or turn off background saves |
| Application Developer | `developer` (test fixture tenant `kernos`) | J3 Read sandbox edits from the host while the mount runs |

Starting state of every scenario: Postgres holds the applied `brainfs` schema migrations, two
isolated workspaces `kernos` and `rival` exist, a Mount Gateway serves them through a test TCP
proxy that counts requests, and the operator mounts `kernos` with
`brainfs mount --daemon <dir>` and a token for `kernos`. The mount is Linux FUSE3 when the
scenario runs in the Linux container, and macOS NFSv3 when it runs on a macOS host. A `Given`
of a scenario replaces the part of the starting state that it names.

An AI agent that runs commands inside the mounted sandbox acts for the operator. It is a caller
on `@cli`, not an actor.

## Surfaces

The columns are the surfaces of the project ([surfaces.md](../surfaces.md)), all of them.

| Job | Node SDK | Mount Gateway | CLI and Mount |
|---|---|---|---|
| J1 Keep mount edits saved without a manual flush | no change | no change (the existing commit and blob routes carry the saves) | `brainfs mount` saves in the background · AC1 |
| J2 Tune or turn off background saves | no change | no change | `brainfs mount --auto-sync-ms`, `brainfs status` · AC8 |
| J3 Read sandbox edits from the host while the mount runs | `BrainFs.readText` reads the saved edit · AC2 | no change | no change |

A cell names what the job uses on that surface, and the scenario that proves the main path of
the job there. `no change` means that this plan changes nothing a person sees or calls on that
surface.

## Sandbox Operator

### J1 Keep mount edits saved without a manual flush

When my agent edits files on a mounted workspace, I want each closed file saved to Postgres
within seconds, so a killed VM or a host read never misses finished work.

No UI surface. The flow is the command line: the operator mounts, the agent writes and closes
files, and the mount saves them with no further command.

#### R1 Save a closed edit after the quiet period

When a file on a kernel mount changes and no writer holds it open, the app must commit the change
to the workspace after the quiet period (K1) has passed with no further local change, with no
`brainfs flush`.
If the mount process is killed after that commit, then the app must keep the saved content in
the workspace.

```gherkin
@AC1 @boot @cli
Scenario: A closed edit survives a killed mount
  Given the operator mounted "kernos" with no --auto-sync-ms flag
  And a process wrote "saved-before-crash\n" to "notes/today.md" through the mount and closed it
  And 2000 ms passed with no other local change
  When the mount daemon receives SIGKILL
  Then the workspace "kernos" reads "saved-before-crash\n" at "notes/today.md"
  And the newest commit of "kernos" has the message "auto-sync"
```

#### R2 Save a burst as one commit

When local changes keep arriving with gaps shorter than the quiet period (K1), the app must
wait, and then save every closed changed file of the burst in one commit.

```gherkin
@AC3 @integration @cli
Scenario: Fifty quick writes make one commit
  Given the head commit of "kernos" is H
  When a process writes 50 files "burst/f01.txt" to "burst/f50.txt" through the mount, 20 ms apart, and closes each one
  Then within 3000 ms the head commit of "kernos" is H + 1
  And that commit holds all 50 paths
  And 3000 ms later the head commit is still H + 1
```

#### R3 Never save a file while it is open for writing

While a Linux process holds a file open for writing on a FUSE3 mount, the app must not save that
file, and must save the other closed changed files.
When the last writer closes the file, the app must save it after the quiet period (K1).

**Scope:** a regular file opened with write access through the FUSE3 mount, by one or more
processes, including a file that is renamed, or whose directory is renamed, while it is open.
Out: a file written over NFSv3, which has no open or close; the quiet period guards it (D2)

```gherkin
@AC4 @integration @cli
Scenario: A file open for writing is not saved
  Given the mount is Linux FUSE3
  And a process holds "logs/run.log" open for writing and wrote "part-1\n"
  And a second process wrote and closed "src/done.ts"
  When 2500 ms pass with no other local change
  Then the workspace "kernos" reads the new "src/done.ts"
  And the workspace "kernos" has no "logs/run.log"

@AC15 @integration @cli
Scenario: The file saves after its last writer closes
  Given the mount is Linux FUSE3
  And two processes hold "logs/run.log" open for writing, and the file holds "part-1\npart-2\n"
  And the first process closed it 3000 ms ago
  When the second process closes "logs/run.log"
  Then within 2500 ms the workspace "kernos" reads "part-1\npart-2\n" at "logs/run.log"
  And before that close the workspace "kernos" had no "logs/run.log"

@AC17 @integration @cli
Scenario Outline: A rename does not expose a file that is still open
  Given the mount is Linux FUSE3
  And a process holds "<from>" open for writing and wrote "half\n"
  And the operator renamed <renamed>
  When 2500 ms pass with no other local change
  Then the workspace "kernos" has no "<to>"
  And after the process writes "done\n" and closes the file, within 2500 ms the workspace reads "half\ndone\n" at "<to>"

  Examples:
    | from              | renamed                          | to                |
    | out/app.js.tmp    | "out/app.js.tmp" to "out/app.js" | out/app.js        |
    | build/run/log.txt | the directory "build" to "dist"  | dist/run/log.txt  |
```

#### R4 Do nothing while idle

While no local change is pending, the app must make 0 save requests to the Mount Gateway and
0 scans of the staging directory.
If a save left a file unsaved because a writer held it open, then the app must not try again
until a new local change happens or that writer closes the file.
When a process opens a file for writing and closes it without a write, or changes only its access
or modification time, the app must not start a save.
When a remote commit is applied to the mount, the app must not start a save and must not move the
quiet deadline.

**Scope:** the requests and directory scans of the save path: tree fetches, commit requests and
blob uploads. Out: none.

```gherkin
@AC5 @integration @cli
Scenario Outline: An idle mount makes no save request
  Given <state>
  And the proxy request counter is reset
  When 5000 ms pass with no local change
  Then the proxy counted 0 requests to "/v1/tree", "/v1/commits" and "/v1/blobs"

  Examples:
    | state                                                                      |
    | the operator mounted "kernos" and changed nothing                          |
    | a background save committed "a.txt" 2000 ms ago                            |
    | a process holds "logs/run.log" open for writing and the other files saved  |
    | a process opened "src/app.ts" read-write and closed it with no write      |

@AC20 @unit
Scenario: Only local activity starts a save
  Given the save scheduler is idle on a paused clock
  When a remote commit is applied, a save skips a raced file, and a flush keeps a file dirty
  Then the scheduler starts no save
  And its quiet deadline is unset
```

#### R5 Save at least every 30 seconds during long activity

While local changes keep arriving with gaps shorter than the quiet period (K1), the app must
still save the closed changed files at least once every 30 seconds.

```gherkin
@AC6 @unit
Scenario: A chatty writer cannot starve the saves
  Given the save scheduler runs on a paused clock with a quiet period of 1000 ms
  When one local change arrives every 200 ms from 0 s to 65 s
  Then the scheduler starts a save at 30 s and at 60 s
  And it starts one more save 1000 ms after the last change
```

#### R6 Keep both edits on a conflict

If a background save meets a newer remote version of the same path, then the app must keep the
local content at `<path>.brainfs-conflict` (or at `<path>.<8 hex>.brainfs-conflict` when that
name exists) on the mount, and show the remote content at `<path>` when read through the mount.
The backup must stay local to the mount, as it does for `sync --watch` today.
While a writer holds `<path>` open, the app must wait for the close before it replaces the file.
If the local content changed after the backup was taken, then the app must keep the local file,
make no replacement, and try again at the next save.

**Scope:** a local change of a tracked file, a new local file, and a local delete, each against a
remote commit to the same path, with or without an open writer on that path. Out: none.

```gherkin
@AC7 @integration @cli
Scenario Outline: A conflicting remote commit keeps the local edit
  Given <local> through the mount
  And within 200 ms a remote turn commits <remote> at "other/x.txt"
  When 3000 ms pass with no other local change
  Then reading "other/x.txt" through the mount gives <mount view>
  And reading "other/x.txt.brainfs-conflict" through the mount gives <backup>
  And the workspace "kernos" has no "other/x.txt.brainfs-conflict"

  Examples:
    | local                                         | remote                   | mount view | backup  |
    | the operator changed "other/x.txt" to "local" | the content "remote"     | "remote"   | "local" |
    | the operator created "other/x.txt" as "local" | a new file with "remote" | "remote"   | "local" |
    | the operator deleted "other/x.txt"            | the content "remote"     | "remote"   | no file |

@AC18 @integration @cli
Scenario: A conflict waits for the open writer
  Given the mount is Linux FUSE3
  And a process holds "other/x.txt" open for writing and wrote "local-1\n"
  And a remote turn committed "remote\n" at "other/x.txt"
  When the process writes "local-2\n" and closes the file, and 3000 ms pass
  Then reading "other/x.txt.brainfs-conflict" through the mount gives "local-1\nlocal-2\n"
  And reading "other/x.txt" through the mount gives "remote\n"
```

### J2 Tune or turn off background saves

When I run tests or a workflow that needs manual control, I want to set the quiet period or turn
background saves off, and see whether the last background save failed, so I keep control of
when commits happen.

#### R7 Set the quiet period, or turn it off

Where `--auto-sync-ms <N>` is given with 1 ≤ N ≤ 3,600,000, the app must use N ms as the quiet
period. Where `--auto-sync-ms 0` is given, the app must save only on `brainfs flush`, unmount,
or the exit of a `-- <command>` subshell.
If the value is not a whole number from 0 to 3,600,000, then the app must refuse to mount, print
an error that names the range, exit with code 2, and leave the mountpoint unmounted.
Where the mount falls back to `sync --watch` (with `--auto`, or on Linux with a `-- <command>`
subshell), the app must use a given value as the scan interval (0 turns the background scan off),
and keep the 300 ms scan when the flag is absent.

```gherkin
@AC8 @integration @cli
Scenario Outline: The flag sets when a closed edit is saved
  Given the operator mounted "kernos" with <flags>
  When a process writes and closes "tune/a.txt" through the mount
  Then after <wait> ms the workspace "kernos" <result> "tune/a.txt"

  Examples:
    | flags                                                       | wait | result      |
    | no --auto-sync-ms flag                                      | 2500 | has         |
    | --auto-sync-ms 250                                          | 1200 | has         |
    | --auto-sync-ms 0                                            | 4000 | does not have |
    | --auto --fuse-probe-override enoent --auto-sync-ms 0        | 4000 | does not have |
    | --auto --fuse-probe-override enoent                         | 2500 | has         |

@AC9 @integration @cli
Scenario Outline: A value out of range is refused
  When the operator runs "brainfs mount --auto-sync-ms <value> <dir>"
  Then the command exits with code 2
  And stderr names the range "0" to "3600000"
  And "<dir>" is not a mountpoint

  Examples:
    | value    |
    | 3600001  |
    | -1       |
    | abc      |
    | 1.5      |
```

#### R8 Flush stays an immediate barrier

When the operator runs `brainfs flush`, the app must commit every closed changed file before the
command returns, with no wait for the quiet period.
If a background save runs at the same time, then the app must create no second commit for the
same change.

```gherkin
@AC10 @integration @cli
Scenario: Flush right after a write saves at once and only once
  Given the head commit of "kernos" is H
  When a process writes and closes "now.txt" through the mount and "brainfs flush" runs within 100 ms
  Then "brainfs flush" returns the head commit H + 1
  And the workspace "kernos" reads the new "now.txt"
  And 3000 ms later the head commit is still H + 1
```

#### R9 Report the background save state

When the operator runs `brainfs status --json`, the app must report `autoSyncMs` (the quiet
period in use, 0 when off) and `lastAutoSyncError` (null when the last save succeeded, else its
message).
If a background save fails, then the app must keep the file dirty, try again after 1 s, 2 s,
4 s, 8 s, 16 s and then every 30 s, and clear `lastAutoSyncError` after the next successful save.
If a save stops because a rename or a lazy download changed the tree during its scan, then the
app must try again after one quiet period, with no longer wait and no error in status.

```gherkin
@AC11 @integration @cli
Scenario: A failed background save shows in status
  Given the operator mounted "kernos" with no --auto-sync-ms flag
  And the proxy answers 503 to every request
  When a process writes and closes "offline.txt" through the mount and 3000 ms pass
  Then "brainfs status --json" reports autoSyncMs 1000, dirtyFiles 1 and a lastAutoSyncError that is not null

@AC16 @integration @cli
Scenario: A failed background save recovers on its own
  Given a background save of "offline.txt" failed because the proxy answers 503 to every request
  When the proxy accepts requests again 1500 ms after that first failure
  Then within 20000 ms the workspace "kernos" reads "offline.txt"
  And "brainfs status --json" reports dirtyFiles 0 and lastAutoSyncError null

@AC12 @unit
Scenario: The retry delays grow and then stay at 30 seconds
  Given the save scheduler runs on a paused clock
  When 8 saves fail in a row
  Then the scheduler waits 1, 2, 4, 8, 16, 30 and 30 seconds between them

@AC21 @unit
Scenario: A save that meets a busy tree retries without backoff
  Given the save scheduler runs on a paused clock with a quiet period of 1000 ms
  When a save stops because a rename changed the tree during its scan
  Then the scheduler starts the next save 1000 ms later
  And lastAutoSyncError is null
```

## Application Developer

### J3 Read sandbox edits from the host while the mount runs

When an agent works inside a mounted sandbox, I want my host application to read its finished
files from Postgres while the sandbox still runs, so the next AI turn sees current work.

No UI surface. The host reads through the existing `BrainFs` SDK.

#### R10 The host reads saved edits during the mount

When a background save commits, the app must make the content readable by a host `BrainFs`
handle of the same workspace while the mount stays up.

```gherkin
@AC2 @integration @sdk
Scenario: The host reads an edit with no flush
  Given the operator mounted "kernos"
  When a process writes "export const ready = true;\n" to "src/app.ts" through the mount and closes it
  Then within 2500 ms a host BrainFs handle for "kernos" reads "export const ready = true;\n" at "src/app.ts"
  And the mount is still mounted
```

## Always

#### R11 A save stays in the workspace of the mount token

The app must commit a background save only into the workspace that the mount token binds. A
handle of another workspace must not read the saved file, and its head commit must not change.

**Scope:** the commit, the blob uploads and the conflict backup of a background save. Out: none.

```gherkin
@AC13 @integration @cli
Scenario Outline: Only the token's workspace receives the save
  Given the head commit of "rival" is R
  When a process writes and closes "secret/plan.md" through the "kernos" mount and 2500 ms pass
  Then a host handle for <workspace> <read>
  And the head commit of "rival" is still R

  Examples:
    | workspace | read                                   |
    | "kernos"  | reads the new "secret/plan.md"         |
    | "rival"   | gets "not found" for "secret/plan.md"  |
```

#### R12 Manual-only callers keep their exact behaviour

Where a caller mounts with `--auto-sync-ms 0`, the app must keep every unflushed local edit
local until a flush, an unmount, or a subshell exit, including when a remote commit renames,
writes or deletes the same path in the meantime.

```gherkin
@AC14 @integration @cli
Scenario: The race-window checks hold with background saves off
  Given the operator mounted "kernos" with --auto-sync-ms 0
  And the operator wrote "local-unflushed-edit-keep-me\n" to "other/untouched.txt"
  And a remote turn renamed "other/untouched.txt" to "other/moved.txt"
  When "brainfs flush" runs
  Then the mount and the workspace read "local-unflushed-edit-keep-me\n" at "other/untouched.txt"
  And the workspace reads "never-opened-at-all\n" at "other/moved.txt"
```

#### R13 Write a projection only when it changed

When a background save runs, the app must send a writable projection to the host only if its
content changed since the last write of that projection.

```gherkin
@AC22 @integration @cli
Scenario: Unchanged projections are not written again
  Given the "kernos" mount exposes the writable projection "/.tools/notes.md"
  And the proxy request counter is reset
  When 3 background saves of other files commit
  Then the proxy counted 0 requests to "/v1/projections/write"
```

#### R14 Stop background saves before the final flush

When the mount receives SIGTERM or SIGINT, an unmount, or the exit of its subshell, the app must
start no new background save, wait up to 10 s for a save in progress, and then run the final
flush.

```gherkin
@AC19 @integration @cli
Scenario: SIGTERM during a background save keeps one copy and no stale state
  Given a background save of a 2200000-byte file "big.bin" is uploading
  When the mount daemon receives SIGTERM
  Then the workspace "kernos" holds "big.bin" with 2200000 bytes in exactly 1 new commit
  And the next mount of the same directory creates no "preserved-dirty-" directory
```

## Docs and changelog

**Changelog** (improvement), the text a customer reads:

> **Mounts save your work automatically.** `brainfs mount` on Linux and macOS now saves each
> closed file to your workspace 1 second after writes stop, so your host app reads sandbox edits
> without `brainfs flush`, and a killed sandbox keeps the files it already saved. Pass
> `--auto-sync-ms <ms>` to change the wait, or `--auto-sync-ms 0` to save only on
> `brainfs flush`.

**Docs**

- `docs/cli.md`: the mount flag table gains `--auto-sync-ms`; `brainfs flush` says it saves at
  once and that background saves also run; `brainfs status` lists `autoSyncMs` and
  `lastAutoSyncError`; the conflict backup name `<path>.brainfs-conflict`.
- `README.md`: the mount quick start says that closed files save in about 1 second and that
  `brainfs flush` is a barrier for "save now".
- `docs/changelog.md` and `CHANGELOG.md`: the entry above, under a new version heading.

## Constraints

- **K1 Quiet period:** 1000 ms with no local change, and no open writer for the file on FUSE3.
  Configurable with `--auto-sync-ms`; 0 turns background saves off. Source: D2, D3.

## Assumptions

- A1: Every mutation on a FUSE3 or NFSv3 mount passes through a kernel handler that marks the
  workspace dirty, and FUSE3 `open`/`release` track open writers. Checked:
  `crates/brainfs-mount/src/fuse_linux.rs` (`write`, `create`, `open`, `release`) and
  `crates/brainfs-mount/src/nfs_macos.rs` (`write`, `create`, `setattr`, `remove`, `rename`).
- A2: `flush_dirty` already skips a file with an open writer and serializes on the baseline lock,
  so a flush and a background save cannot commit the same change twice. Checked:
  `crates/brainfs-mount/src/sync_watch.rs` `flush_dirty`.
- A3: NFSv3 has no open or close. The NFS handler marks a writer only for the time of one `WRITE`
  call, so on macOS the quiet period is the only guard against a partial file. The macOS NFS
  client sends buffered writes before `close(2)` returns (close-to-open consistency). Checked:
  `nfs_macos.rs` `write`; the client behaviour is documented NFS client behaviour.
- A4: The conflict path of `auto_sync_tick` writes the remote content into the staging directory
  but does not call the remote update hook, so a kernel mount could serve stale cached pages.
  Checked: `sync_watch.rs` `auto_sync_tick`; R6 covers it.
- A6: `DEFAULT_IGNORE_PATTERNS` ignores `*.brainfs-conflict`, so a conflict backup never
  uploads, on `sync --watch` today too. Checked: `crates/brainfs-mount/src/cache.rs`.
- A7: The mount HTTP client sets only a 10 s connect timeout, and `flush_dirty` holds the
  baseline lock through blob uploads and the commit, so lazy reads and remote applies wait for a
  save in progress. Checked: `cache.rs` client builder; `sync_watch.rs` `flush_dirty`.
- A5: A Linux container on this machine can open `/dev/fuse` with
  `--device /dev/fuse --cap-add SYS_ADMIN`. Checked: a `docker run` of `alpine:3.20` at plan time.

## Decisions

- **D1** (made): Kernel mounts (Linux FUSE3, macOS NFSv3) save closed modified files to Postgres
  in the background, like `sync --watch`. Decided: the user.
- **D2** (made): A background save runs only while local changes are pending and 1000 ms have
  passed since the latest change or since the last open writer of a file closed. An idle mount
  scans nothing and calls nothing. Decided: the user.
- **D3** (made): `brainfs mount` gains `--auto-sync-ms <u64>`: default 1000 on FUSE3 and NFSv3,
  0 turns background saves off. Decided: the user.
- **D4** (made): `brainfs flush` stays an immediate synchronous barrier with no wait. Decided:
  the user.
- **D5** (made): The race-window integration test (`cloud-sandboxes.test.ts` lines 1124 to 1156)
  keeps its meaning and stays deterministic. Decided: the user.
- **D6** (made): No em dashes in prose, plans, comments or docs; Simplified Technical English.
  Decided: the user.
- **D7** (made): The plan is approved as `952f6c256e37` with prototype attachment
  `88109e1c-3f17-4add-90f4-ed46ac6c0dc7`. Decided: the user, by running `/kit-materialize`.

## Technical design

### Approach

Add an event-driven save scheduler to `WorkspaceStagingDaemon`. The kernel handlers already call
`mark_local_dirty()` on each change and `dec_open_write()` on each close. Both now also record
the activity time, bump an activity generation, and wake the scheduler through a
`tokio::sync::Notify`. The scheduler task sleeps on that `Notify` while nothing is pending, so an
idle mount has no timer, no scan and no request (R4). After a wake it sleeps until the quiet
deadline, re-checks the generation, and calls the existing `auto_sync_tick()` once the quiet
period passed. It records the generation it saved, so a save that skipped an open file does not
repeat until a new change or a close (R4).

`spawn_background_loops(auto_sync_local_writes, …)` becomes `spawn_background_loops(AutoSync, …)`
with three modes: `Scan(interval)` for `sync --watch` (today's loop), `Quiet(period)` for kernel
mounts, and `Off`.

Planner's call: a save also starts 30 s after the first unsaved change even while changes keep
arriving (R5). Without it, one process that appends to a log every 200 ms stops every save, and
a killed VM loses everything again.

Planner's call: a failed save retries after 1, 2, 4, 8, 16 and then 30 s (R9), and a new local
change does not skip the wait. A gateway outage then costs at most 1 request each 30 s.

Planner's call: the flag range is 0 to 3,600,000 ms (R7). A larger value has no use and risks an
`Instant` overflow.

Planner's call: on `--auto` fallback to `sync --watch`, a given `--auto-sync-ms` sets the scan
interval and 0 turns it off (R7). A caller who asks for manual-only saves gets them on every
backend. `brainfs sync --watch` itself does not change.

Planner's call: the existing kernel-mount tests that check unflushed state
(`cloud-sandboxes.test.ts` lines 1058 to 1208, the lazy hydration and race-window test) mount
with `--auto-sync-ms 0` (D5, R12). Their assertions stay the same.

Planner's call: split today's `mark_local_dirty()` in two (R4, AC20). `note_local_activity()` is
called only by the FUSE3 and NFSv3 handlers for a real change and by the close of a handle that
wrote; it bumps the activity generation, moves the quiet deadline and wakes the scheduler.
`keep_dirty()` is called by the save path, the remote apply and the final flush; it only keeps
the dirty marker. The scheduler takes `saved_gen` from the snapshot at save start, so a change
during a save starts the next one. A FUSE3 handle records whether it wrote; NFSv3 `setattr` counts
as activity only when it changes the size or the mode.

Planner's call: the conflict branch runs under the remote-apply guard of the path and of the
backup, defers while the path has an open writer, and re-reads the local file just before the
replacement and stops if it differs from the backed-up bytes (R6, AC18). It then calls
`notify_remote_path_updated` for both paths, so the FUSE3 inode map and the NFS inode table
rotate and the kernel stops serving cached local pages (A4).

Planner's call: the backup fallback name changes from `<path>.brainfs-conflict.<8 hex>` to
`<path>.<8 hex>.brainfs-conflict`, so both names match the existing ignore rule and stay local
(R6, A6). The backup stays local, as on `sync --watch`.

Planner's call: `auto_sync_tick` returns an outcome (`Committed`, `Nothing`, `SkippedOpen`,
`Busy`, `ConflictResolved`, `Failed(err)`) that the scheduler reads for backoff and status
(R9, AC21).

Planner's call: FUSE3 `rename` moves the open-writer counts (by prefix for a directory) and each
handle's `writable_rel` to the new path, so `has_open_write` follows the file (R3, AC17).
`flush_dirty` checks `has_open_write` before it reads a file, so a large open log is not read
and thrown away on each save.

Planner's call: `flush_dirty` writes a writable projection only when its SHA-256 changed since
its last write (R13).

Planner's call: the mount HTTP client gains a 30 s no-progress read timeout, so a gateway that
accepts and never answers ends a save with an error instead of holding the baseline lock (A7).
The save keeps the baseline lock as `brainfs flush` does today. `outside this goal: release the
baseline lock during blob upload and commit, so lazy reads never wait for a save`.

Planner's call: shutdown sets a `stopping` flag that the scheduler reads before each save, and
awaits the save in progress for up to 10 s before the final flush (R14).

Planner's call: the `--auto-sync-ms` value parser accepts negative input text so it can refuse it
with the range message (clap `allow_negative_numbers`), and the mode reaches all four
`run_sync_mode` call sites and a new mode parameter of `mount_fuse_linux` and `mount_nfs_macos`
(R7).

Planner's call: the test proxy gains a fail mode that answers HTTP 503 and counts requests by
route (AC5, AC11, AC16, AC22). New tests use async APIs only, because the in-process gateway and
proxy share the test's event loop. The existing kernel-mount tests that call `runCli` or
`execFileSync` while a mount is up switch to the async calls. AC1 runs in the Linux container
only: it finds the daemon with `pgrep -f`, and cleans up with `umount -l`. On macOS the NFS mount
is a hard mount and a killed daemon would hang the test host.

### Data and state

No database change and no migration. The scheduler state is in memory, in one struct guarded by
the existing `dirty_state` mutex: `activity_gen`, `last_activity`, `first_unsaved_at`,
`saved_gen`, `retry_at`, `retry_step`, `last_error`. It is lost with the process, which is
correct: the staging directory and its `dirty_marker` are the durable record.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Waiting: local change or last writer closed
    Waiting --> Waiting: another change (quiet deadline moves, 30 s cap stays)
    Waiting --> Saving: quiet period passed or 30 s cap reached
    Saving --> Idle: commit or nothing to save
    Saving --> Backoff: gateway or commit error
    Backoff --> Saving: retry delay passed
    Saving --> Waiting: a change arrived during the save
```

The transitions are a pure function `next_wake(state, now) -> Option<Instant>` in
`sync_watch.rs`, unit-tested on a paused Tokio clock (AC6, AC12). The repository has no state
machine library for Rust; the plan adds none.

### Contracts

CLI:

```text
brainfs mount [OPTIONS] <MOUNTPOINT> [-- <SUBCOMMAND>...]
  --auto-sync-ms <MS>   Save closed changed files after MS ms with no local change
                        [default: 1000 on FUSE3 and NFSv3; 300 ms scan on --auto fallback]
                        0 saves only on flush, unmount or subcommand exit. Range: 0 to 3600000.
```

Refusal: `error: --auto-sync-ms must be a whole number from 0 to 3600000` and exit code 2
(clap usage error).

`brainfs status --json` gains two fields:

```json
{
  "ok": true,
  "backend": "fuse3-linux",
  "workspaceId": "kernos",
  "mountpoint": "/workspace",
  "headCommitId": 42,
  "dirtyFiles": 0,
  "openFiles": 3,
  "pinnedRamBytes": 0,
  "cachedBytes": 18432,
  "autoSyncMs": 1000,
  "lastAutoSyncError": null
}
```

A background save commits with the message `auto-sync` (unchanged from `sync --watch`).
`brainfs flush` keeps its output `{ ok, headCommitId, dirtyFiles }`.

No change to the Mount Gateway routes or to the Node SDK.

### Service boundaries

All logic is in `brainfs-mount` (`sync_watch.rs`). The FUSE3 and NFSv3 handlers only report
activity. The CLI parses and validates the flag and passes `AutoSync` to the daemon. Every save
goes through the existing `flush_dirty`, which uses the gateway client bound to the token's
`workspace_id` (R11, RB1) and the existing Compare-And-Set `expected_sha256` and quota checks
(RB5).

```mermaid
sequenceDiagram
    participant P as Process in sandbox
    participant K as FUSE3 or NFSv3 handler
    participant S as Save scheduler
    participant F as flush_dirty
    participant G as Mount Gateway
    P->>K: write, close
    K->>S: mark_local_dirty / last writer closed (Notify)
    S->>S: sleep until quiet deadline (K1), re-check generation
    S->>F: auto_sync_tick
    F->>G: catch up tree, upload blobs, commit with expected_sha256
    G-->>F: commit id or CAS conflict
    F-->>S: ok, conflict backup, or error (backoff)
```

### Replace or coexist

The 300 ms loop of `sync --watch` stays as the `Scan` mode. The `bool` argument of
`spawn_background_loops` is removed and replaced by the `AutoSync` mode. `brainfs flush`,
unmount, `SIGTERM` and subshell-exit flushes stay as they are, after the scheduler stops (R14).
On `sync --watch` the fallback backup name changes to `<path>.<8 hex>.brainfs-conflict`, and a
conflict resolution now waits for an open writer.

### UI library

No UI surface.

### Events

None. The CLI sends no analytics event, and this plan adds no user action that would.

### Proof needs

- The FUSE3 scenarios (AC1, AC3, AC4, AC15, AC17, AC18, AC5, AC7, AC8, AC10, AC11, AC16, AC13, AC14, AC19, AC22) run in a local
  Linux container with `--device /dev/fuse --cap-add SYS_ADMIN`, using the static
  `aarch64-unknown-linux-musl` binary from `cargo zigbuild`. Tried at plan time: a container
  opened `/dev/fuse`. The build removes every container it starts.
- The same scenarios run on the macOS host over NFSv3, except AC1, AC4, AC15, AC17 and AC18, which are Linux only (A3).
- Postgres runs in the Docker container the suite already starts. No live cloud credential is
  needed: the live Vercel and Modal tests are not part of this plan's proof.
- No unmerged pull request.

### Rollout

none. The change ships in the next `brainfs` release of the CLI binary and the npm package.

### Files

modify:

- `crates/brainfs-mount/src/sync_watch.rs`: the save scheduler, the `AutoSync` mode, the status
  fields, the conflict-path inode rotation, and the unit tests AC6, AC12, AC20 and AC21.
- `crates/brainfs-mount/src/fuse_linux.rs`: the mode parameter, activity only on a real write
  or a close after a write, and open-writer counts that follow a rename.
- `crates/brainfs-mount/src/nfs_macos.rs`: the mode parameter, and `setattr` activity only on a
  size or mode change.
- `crates/brainfs-mount/src/cache.rs`: the 30 s no-progress read timeout of the HTTP client.
- `crates/brainfs-cli/src/main.rs`: the `--auto-sync-ms` flag, its range check, and the mode for
  each backend.
- `tests/integration/cloud-sandboxes.test.ts`: `--auto-sync-ms 0` on the manual-flush mounts
  (AC14).
- `docs/cli.md`, `README.md`, `docs/changelog.md`, `CHANGELOG.md`.

create:

- `tests/integration/mount-auto-save.test.ts`: the `@boot`, `@integration` and `@sdk` scenarios.
- `tests/integration/helpers/pausable-tcp-proxy.ts`: the test proxy, moved out of
  `cloud-sandboxes.test.ts` and given a counter of requests by route, so both test files use one
  copy.

## Record

- Agent: Claude Code. Session ID: f1c8f168-24f1-48d5-af26-250219997cb1.
- Build agent: Claude Code.
- Build session: f1c8f168-24f1-48d5-af26-250219997cb1.
- Baseline: `origin/main @ 89afb2843b744688e3b3f9b8c53dfedb9f7565eb fetched 2026-12-07T16:38:27Z`.
- Inputs checked: empty (idle mount) → AC5 · huge (flag 3600001) → AC9 · malformed (flag -1, abc,
  1.5) → AC9 · concurrent (flush during a background save) → AC10 · concurrent (remote commit on
  the same path) → AC7 · partial (file open for writing) → AC4, AC15 · partial failure (gateway down)
  → AC11, AC16 · stale (remote rename of an unflushed file) → AC14 · another workspace → AC13 ·
  burst → AC3 · continuous writes → AC6 · rename while open → AC17 · conflict with an open
  writer → AC18 · shutdown during a save → AC19 · remote apply and self-marks → AC20 · busy tree
  → AC21 · unchanged projection → AC22.
- Plan review: Codex unavailable
- Fresh-context Claude review (one run, in place of Codex): P1 → AC20 · P2 → Planner's call ·
  P3 → R6 · P4 → AC18 · P5 → AC21 · P6 → AC17 · P7 → AC5 · P8 → AC22 · P9 → AC19 ·
  P10 → Planner's call · P11 → R7 · P12 → Planner's call · B1 → D2 · B2 → R6 · B3 → Planner's call

## Tree

One pull request to `dev` lands the whole tree.

| Child | Title | Proves | Blocked by | Tags |
|---|---|---|---|---|
| BFS-20 | A kernel mount saves closed files in the background and stays quiet when idle | AC1, AC2, AC3, AC5, AC6, AC8, AC9, AC10, AC11, AC12, AC13, AC14, AC16, AC19, AC20, AC21, AC22 | none | e2e |
| BFS-21 | A file that is still being written never reaches the workspace, even after a rename | AC4, AC15, AC17 | BFS-20 | e2e |
| BFS-22 | A remote edit that conflicts with a background save never loses the local edit | AC7, AC18 | BFS-20 | e2e |

Scenario → child: AC1 BFS-20 · AC2 BFS-20 · AC3 BFS-20 · AC4 BFS-21 · AC5 BFS-20 · AC6 BFS-20 ·
AC7 BFS-22 · AC8 BFS-20 · AC9 BFS-20 · AC10 BFS-20 · AC11 BFS-20 · AC12 BFS-20 · AC13 BFS-20 ·
AC14 BFS-20 · AC15 BFS-21 · AC16 BFS-20 · AC17 BFS-21 · AC18 BFS-22 · AC19 BFS-20 · AC20 BFS-20 ·
AC21 BFS-20 · AC22 BFS-20.

Other plan items: Surfaces cells (CLI and Mount, Node SDK) → BFS-20 · changelog entry and README,
`docs/changelog.md`, `CHANGELOG.md` → BFS-20 · `docs/cli.md` → BFS-20 (flag, flush, status) and
BFS-22 (backup names) · Events: none · `new:` components: none · every `Files` path lands on at
least one child's `Files:` line.

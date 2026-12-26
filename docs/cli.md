# CLI reference

The `brainfs` binary operates in two modes:

1. Direct database mode (`--database-url` / `BRAINFS_DATABASE_URL` + `--workspace` / `BRAINFS_WORKSPACE`) for migrations, gateway hosting, token administration, virtual Bash execution, and search indexing.
2. Gateway mode (`--gateway-url` / `BRAINFS_GATEWAY_URL` + `--token` / `BRAINFS_TOKEN` + `--refresh-token` / `BRAINFS_REFRESH_TOKEN`) for zero-secret cloud sandboxes and developer machines.

## Install

Each GitHub release of `brainfs` attaches the CLI for three machines, and a `SHA256SUMS` file:

| Machine | Asset |
|---|---|
| Linux x64 (static, any distribution) | `brainfs-linux-x86_64-musl` |
| macOS on Apple Silicon | `brainfs-darwin-arm64` |
| macOS on Intel | `brainfs-darwin-x86_64` |

Download the binary of your machine and the checksums from the latest release, check the binary,
and put it on your `PATH`:

```sh
gh release download --repo BrainGridAI/brainfs --pattern brainfs-linux-x86_64-musl --pattern SHA256SUMS
grep ' brainfs-linux-x86_64-musl$' SHA256SUMS | sha256sum -c -
install -m 0755 brainfs-linux-x86_64-musl /usr/local/bin/brainfs
```

The check works with GNU and BusyBox `sha256sum`. On macOS, use `shasum -a 256 -c -` in its place.
Add a tag such as `v0.1.0` after `download` for a given release.

Linux arm64 has no CLI asset yet: build it with
`cargo zigbuild --release --locked -p brainfs-cli --target aarch64-unknown-linux-musl`.

## Global options

| Flag | Environment variable | Default | Purpose |
|---|---|---|---|
| `--database-url <URL>` | `BRAINFS_DATABASE_URL` | none | Postgres connection string (direct mode). |
| `-w, --workspace <ID>` | `BRAINFS_WORKSPACE` | none | Target `workspace_id`. |
| `--gateway-url <URL>` | `BRAINFS_GATEWAY_URL` | none | Mount Gateway base URL (sandbox mode). |
| `--token <TOKEN>` | `BRAINFS_TOKEN` | none | Short-lived gateway bearer access token. |
| `--refresh-token <TOKEN>` | `BRAINFS_REFRESH_TOKEN` | none | Rolling session refresh token. |
| `--object-store-dir <DIR>` | `BRAINFS_OBJECT_STORE_DIR` | none | Local directory store for blobs `> 256 KiB` when running standalone. |

## Subcommands

### Database and gateway administration

- `brainfs migrate [--with-search] [--with-rls]`: applies embedded SQL migrations idempotently (`20261206060000_brainfs_core.sql` and the always-applied migrations, plus `20261206060001_brainfs_search.sql` when `--with-search` is passed) and prints `{"ok":true,"withSearch":true,"withRls":true,"rlsEnabled":true}`. `--with-rls` (Postgres 16+) creates the roles `brainfs_app` and `brainfs_admin` and the row-level security policy `brainfs_workspace_isolation` on the 8 workspace tables; `rlsEnabled` stays `true` on every later `migrate`. With RLS on, inspect tenant rows by hand with `BEGIN; SET LOCAL ROLE brainfs_admin; ... COMMIT;`.
- `brainfs serve [--listen 127.0.0.1:7480] --secret <SECRET> [--max-workspace-bytes 10737418240]`: runs the standalone Axum HTTP + SSE Mount Gateway (`BRAINFS_LISTEN` and `BRAINFS_SECRET` also accepted).
- `brainfs token mint --secret <SECRET> --workspace <ID> [--session <SID>] [--read-root /] [--allow-write /] [--deny-write /.locked] [--ttl-secs 900] [--max-session-secs 28800] [--json]`: registers a gateway session and prints its token bundle.
- `brainfs token revoke --workspace <ID> --session <SID>`: revokes an active gateway session immediately.

### Workspace inspection, history, search, and virtual Bash

- `brainfs ls [PATH] [--json]`: lists live files under `PATH`.
- `brainfs tree [PATH] [--json]`: prints recursive paths and byte sizes.
- `brainfs cat <PATH>`: writes exact file bytes to `stdout`.
- `brainfs push <LOCAL_PATH> <WORKSPACE_PATH> [-m <MSG>] [--with-search]`: commits a local file into the workspace.
- `brainfs pull <WORKSPACE_PATH> <LOCAL_PATH>`: downloads a workspace file to local disk.
- `brainfs mv <FROM_PATH> <TO_PATH> [--from-local <FILE>] [-m <MSG>] [--with-search]`: renames a workspace file atomically while preserving its `file_lineage_id`.
- `brainfs log <PATH> [--limit 50] [--json]`: prints rename-aware `.history/` revisions for a path.
- `brainfs diff <FROM_COMMIT> <TO_COMMIT> [--json]`: shows changed paths between two workspace commits.
- `brainfs restore <PATH> --commit <ID> [--json]`: restores `<PATH>` to its bytes at `--commit` as a new atomic commit.
- `brainfs index <PATH>`: indexes a workspace file for hybrid full-text + vector search.
- `brainfs search <QUERY> [--limit 10] [--hybrid] [--json]`: runs Reciprocal Rank Fusion (`k = 60`) over full-text `tsvector` and `pgvector` chunks.
- `brainfs exec <COMMAND> [--commit] [-m <MSG>]`: executes a command inside the pure-Rust virtual Bash shell (`rg`, `jq`, `awk`, `sed`, `sqlite3`, `xan`, `html-to-markdown`, `changes`).

### Check a workspace

`brainfs fsck [--json]` checks the stored invariants of one workspace. It needs `--database-url`
and `--workspace` (or `BRAINFS_DATABASE_URL` and `BRAINFS_WORKSPACE`). It runs one read-only
transaction, reads only the named workspace and the blobs its rows name, and writes nothing.

| Invariant | Rule |
|---|---|
| `I1-used-bytes` | `used_bytes` equals the sum of the file sizes |
| `I2-quota` | `used_bytes` never exceeds `max_bytes` |
| `I3-head` | `head_commit_id` is the newest commit of the workspace |
| `I4-blob-present` | every file names a blob that exists, has the same size, and whose inline bytes hash to its digest |
| `I5-ref-count` | a blob's `ref_count` equals its file rows plus change rows plus pin rows |
| `I6-file-or-directory` | no path is a file and a directory at the same time |
| `I7-state-equals-history` | each file equals the newest change of its path, and a path whose newest change is not a delete has a file |
| `I8-hash-chain` | each change names, as previous content, the content its path held before (for a rename onto an empty path, the content of its source) |

I7 and I8 read the history after the last `gcBlobs` prune only, and skip a step the history
cannot prove (a rename row can be a move or a copy).

```
$ brainfs fsck --workspace kernos
kernos: 8 invariants checked, 1 broken
  I1-used-bytes: fs_workspaces.used_bytes equals the sum of the file sizes
```

`--json` prints `workspaceId`, `ok`, `checked` and `broken` (each with `id`, `rule` and up to 3
sample `rows`). Exit codes: `0` no invariant is broken, `1` one or more are broken, `2` fsck
cannot check (no database URL, no workspace, an unknown workspace, no brainfs schema, or a failed
connection). With row-level security on, the login must be able to assume `brainfs_admin`
(`GRANT brainfs_admin TO <login> WITH INHERIT FALSE, SET TRUE;`), as for `gcBlobs`.

### OS mounts and unprivileged directory sync

```sh
brainfs mount [OPTIONS] <MOUNTPOINT> [-- <SUBCOMMAND>...]
```

| Flag | Default | Behavior |
|---|---|---|
| `--daemon` | `false` | Detaches the mount or sync supervisor in the background and waits until `<MOUNTPOINT>` and its control socket are ready. |
| `--auto` | `false` | Probes kernel mount support first; on `ENOENT`, `EPERM`, or `ENOSYS`, falls back automatically to `brainfs sync --watch` on the same directory. |
| `--auto-sync-ms <MS>` | `1000` | On a kernel mount (Linux FUSE3, macOS NFSv3), saves each closed changed file to the workspace in one commit after `<MS>` ms with no local change, and at least every 30 s while changes continue. `0` turns background saves off: changes then save only on `brainfs flush`, `brainfs unmount`, or the exit of `-- <SUBCOMMAND>...`. On the `sync --watch` fallback, `<MS>` is the scan interval (default `300`). Accepts `0` to `3600000`; any other value exits with code `2`. |
| `--max-open-files <N>` | `1024` | Maximum concurrent open file descriptors before returning `EMFILE`. |
| `--max-ram-mb <MB>` | `256` | Maximum pinned RAM snapshot bytes before returning `ENOSPC`. |
| `--max-cache-mb <MB>` | `2048` | Local on-disk content-addressed blob cache ceiling with cold LRU eviction. |
| `--max-inflight-fetches <N>` | `64` | Maximum concurrent gateway blob downloads. |
| `-- <SUBCOMMAND>...` | none | Runs `<SUBCOMMAND>...`, flushes dirty writes, and unmounts on exit. On Linux when `geteuid() != 0`, attempts an unprivileged user and mount namespace (`CLONE_NEWUSER \| CLONE_NEWNS`) FUSE3 mount first, falling back automatically to `sync --watch` if the container sentry denies FUSE `mount(2)`. |

Companion lifecycle commands:

- `brainfs sync <DIR> [--watch] [--daemon]`: runs unprivileged two-way directory sync (`notify` file watcher + CAS commit + SSE `Last-Event-ID` apply) without `/dev/fuse`.
- `brainfs flush [MOUNTPOINT] [--json]`: commits all dirty local writes at once, with no wait for the quiet period, and prints `{ ok, commitId, headCommitId, dirtyFiles }`. Background saves also run while the mount is up; use `flush` as a barrier when the next step must see the files now. A change that `flush` saved is not committed again by a background save.
- `brainfs status [MOUNTPOINT] [--json]`: reports `{ ok, backend, workspaceId, mountpoint, headCommitId, dirtyFiles, openFiles, pinnedRamBytes, cachedBytes, autoSyncMs, lastAutoSyncError }` over the local Unix control socket. `autoSyncMs` is the quiet period in use on a kernel mount, or the scan interval on the `sync --watch` fallback (`0` when background saves are off). `lastAutoSyncError` is `null` after a successful save, else the message of the last failed background save. A failed save keeps the files dirty and tries again after 1, 2, 4, 8 and 16 s, then every 30 s.
- `brainfs unmount [--force] <MOUNTPOINT>`: flushes pending writes (unless `--force` is passed, which skips the flush and preserves uncommitted staging data plus `dirty_marker` on disk), unmounts `<MOUNTPOINT>`, and stops the background daemon.

On a kernel mount, `fsync`, `fdatasync` and `close` write the file to the local staging disk and commit nothing: a commit happens only at a background save, `brainfs flush`, `brainfs unmount` or the exit of `-- <SUBCOMMAND>...`. On Linux FUSE3, when a write to the staging disk fails (for example `ENOSPC` on a full disk), the next `fsync`, `fdatasync` or `close` of that open file returns the error once; a later call on a duplicate of the same descriptor returns `0`. On macOS NFSv3, the mount returns a staging write error in its reply to the NFS `WRITE` call. On Linux FUSE3, `rename` accepts flag `0` and `RENAME_NOREPLACE` (`EEXIST` when the destination exists, also when another process creates it at the same moment); any other flag, `RENAME_EXCHANGE` and `RENAME_WHITEOUT` included, returns `EINVAL` and changes nothing. macOS NFSv3 has no rename flags.

When a background save meets a newer remote version of the same path, the mount shows the remote content at `<path>` and keeps your local content at `<path>.brainfs-conflict`, or at `<path>.<8 hex>.brainfs-conflict` when that name exists. The backup stays on the mount and is never uploaded. A local delete that meets a remote change keeps no backup. While a process holds `<path>` open for writing, the mount waits for the close before it replaces the file. While a backup is on the mount, a later `brainfs mount` of the same directory keeps the local files, the backup too, in a `preserved-dirty-<ms>` directory and prints its path.

## `.brainfsignore` rules

When `.brainfsignore` is present at the workspace root, matching paths stay writable on local scratch disk (`mmap` and `rename` work at native filesystem speed for `git`, `cargo`, and package managers) without uploading ephemeral build or index files to Postgres. Built-in defaults always ignore `node_modules`, `.next`, `target`, `.git/objects/pack/tmp_*`, `.brainfs.tmp.*`, `*.brainfs-conflict`, and macOS `._*` AppleDouble sidecars, while `.git` refs, `HEAD`, and committed packfiles remain part of the versioned workspace.

## Extended attributes (`user.brainfs.*`)

On mounted filesystems, `listxattr` and `getxattr` expose five live metadata attributes per file:

- `user.brainfs.sha256`: 64-character hex `SHA-256` digest of the file's committed or staged content.
- `user.brainfs.commit_id`: integer `commit_id` that last wrote the file.
- `user.brainfs.dirty`: `"true"` when local uncommitted writes exist, else `"false"`.
- `user.brainfs.tier`: `"inline"`, `"object"`, `"projection"`, or `"local-ignored"`.
- `user.brainfs.claim`: active `session_id` holding a path claim, or empty string.

Caller buffers smaller than an attribute's byte length receive `ERANGE`; attribute values larger than `65,536` bytes (`K4`) fail with `E2BIG`.

# CLI reference

The `brainfs` binary operates in two modes:

1. Direct database mode (`--database-url` / `BRAINFS_DATABASE_URL` + `--workspace` / `BRAINFS_WORKSPACE`) for migrations, gateway hosting, token administration, virtual Bash execution, and search indexing.
2. Gateway mode (`--gateway-url` / `BRAINFS_GATEWAY_URL` + `--token` / `BRAINFS_TOKEN` + `--refresh-token` / `BRAINFS_REFRESH_TOKEN`) for zero-secret cloud sandboxes and developer machines.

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

- `brainfs migrate [--with-search]`: applies embedded SQL migrations idempotently (`20261206060000_brainfs_core.sql`, plus `20261206060001_brainfs_search.sql` when `--with-search` is passed).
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

### OS mounts and unprivileged directory sync

```sh
brainfs mount [OPTIONS] <MOUNTPOINT> [-- <SUBCOMMAND>...]
```

| Flag | Default | Behavior |
|---|---|---|
| `--daemon` | `false` | Detaches the mount or sync supervisor in the background and waits until `<MOUNTPOINT>` and its control socket are ready. |
| `--auto` | `false` | Probes kernel mount support first; on `ENOENT`, `EPERM`, or `ENOSYS`, falls back automatically to `brainfs sync --watch` on the same directory. |
| `--max-open-files <N>` | `1024` | Maximum concurrent open file descriptors before returning `EMFILE`. |
| `--max-ram-mb <MB>` | `256` | Maximum pinned RAM snapshot bytes before returning `ENOSPC`. |
| `--max-cache-mb <MB>` | `2048` | Local on-disk content-addressed blob cache ceiling with cold LRU eviction. |
| `--max-inflight-fetches <N>` | `64` | Maximum concurrent gateway blob downloads. |
| `-- <SUBCOMMAND>...` | none | Runs `<SUBCOMMAND>...`, flushes dirty writes, and unmounts on exit. On Linux when `geteuid() != 0`, attempts an unprivileged user and mount namespace (`CLONE_NEWUSER \| CLONE_NEWNS`) FUSE3 mount first, falling back automatically to `sync --watch` if the container sentry denies FUSE `mount(2)`. |

Companion lifecycle commands:

- `brainfs sync <DIR> [--watch] [--daemon]`: runs unprivileged two-way directory sync (`notify` file watcher + CAS commit + SSE `Last-Event-ID` apply) without `/dev/fuse`.
- `brainfs flush [MOUNTPOINT] [--json]`: forces an immediate atomic commit of all dirty local writes and prints `{ ok, headCommitId, dirtyFiles }`.
- `brainfs status [MOUNTPOINT] [--json]`: reports `{ ok, backend, workspaceId, mountpoint, headCommitId, dirtyFiles, openFiles, pinnedRamBytes, cachedBytes }` over the local Unix control socket.
- `brainfs unmount [--force] <MOUNTPOINT>`: flushes pending writes (unless `--force` is passed, which skips the flush and preserves uncommitted staging data plus `dirty_marker` on disk), unmounts `<MOUNTPOINT>`, and stops the background daemon.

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

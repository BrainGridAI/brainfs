# Changelog

## Unreleased

### Feature

**Keep shared file contents alive across workspaces.** Build your own versioned layer on top
of brainfs, such as a Git history or a snapshot store, and reuse the file contents brainfs
already stores instead of copying them. Pin the contents you reference under your own scope,
and `gcBlobs` keeps them through history pruning and workspace deletion until you release
them.

- **Pin and release in batches.** `fs.pinBlobs("snapshots:kernos", digests)` keeps up to
  10,000 contents per call. `unpinBlobs` and `unpinScope` release them, and the next
  `gcBlobs` reclaims what nothing else uses.
- **Small and large files alike.** Pins hold contents stored in Postgres and contents in your
  S3, R2 or GCS bucket.
- **Pins respect workspace boundaries.** A workspace pins only contents it can read, and a pin
  never lets another workspace read them. A pin of anything else fails with `blob_not_found`
  and names each digest.
- **Restore into a new workspace without copying.** After the original workspace is gone,
  `fs.stagePinnedBlobs("snapshots:kernos", digests)` makes pinned contents ready to commit in a
  new workspace in one call, with no upload and no download, even for 50 MiB files.
- **Read what you pinned.** `fs.readPinnedBlob("snapshots:kernos", digest)` returns the bytes
  of any pinned content, small or stored in your bucket, for as long as your scope pins it.
- **See what you hold.** `fs.listPinnedBlobs("snapshots:kernos")` lists a scope's pins in
  pages of up to 10,000.

### Improvement

**Opt-in database-enforced workspace isolation.** Pass `withRls: true` to `BrainFs.open({ migrate: true, withRls: true })` or `--with-rls` to `brainfs migrate` on Postgres 16+ to lock every workspace table to the active `workspaceId` inside each database transaction, so a custom query that leaves out a workspace filter returns zero rows instead of another tenant's files. Default `migrate` keeps direct table access unchanged for single-role and managed Postgres setups without role-creation privileges. This release moves every store call to new `app_*` SQL functions: if you open with `migrate: false`, run `brainfs migrate` before you deploy the new package.

**Mounts save your work automatically.** `brainfs mount` on Linux and macOS now saves each
closed file to your workspace 1 second after writes stop, so your host app reads sandbox edits
without `brainfs flush`, and a killed sandbox keeps the files it already saved. Pass
`--auto-sync-ms <ms>` to change the wait, or `--auto-sync-ms 0` to save only on
`brainfs flush`.

### Fix

- **Scoped search returns your full result count.** Search on a handle opened with `readRoots` now returns up to `limit` matches from the files that handle can read, and ranks count only those files. A file reached through a symlink is found under its real path, and only by handles that can read it; re-index existing symlinks so chunks move to the target path. If you implement `BrainFsStore` in Rust, `search_hybrid` now takes a `scope` argument (`brainfs_core::search::SearchScope`).

## 0.1.0 (2026-12-06)

### Feature

Share one persistent workspace across AI turns and cloud sandboxes with `brainfs`. Install `brainfs` from npm (`0` runtime dependencies) to give your AI agents atomic file tools and an in-memory virtual Bash shell backed by Postgres, then run `brainfs mount /workspace` inside Linux or macOS sandboxes so `git`, `node`, `cargo`, and `python` work against those exact files in real time.

- Atomic turns without sandbox boot wait: run `rg`, `jq`, `awk`, `sed`, and ranged file edits in Rust memory and commit the whole turn atomically with Compare-And-Set conflict checks and `.history/` across renames.
- Real OS mounts and unprivileged sync: mount over Linux FUSE3 or macOS loopback NFSv3 with local `mmap` caching and `.brainfsignore`, or pass `--auto` to fall back to `brainfs sync --watch` in unprivileged containers.
- Zero database or tool secrets inside sandboxes: sandboxes connect over HTTPS + SSE with auto-refreshing short-lived tokens, and projected executable tools under `/.tools/` run on your host so API keys never enter the VM.

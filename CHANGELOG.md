# Changelog

All notable changes to `brainfs` are documented in this file and in [docs/changelog.md](docs/changelog.md).

## 0.2.0 (2026-12-31)

### Feature

**Test your app against brainfs with `@braingrid/brainfs/testing`.** Import the model runner, the history checker, fault wrappers for `dbAdapter` and `objectStore`, and `fsck` into your own tests. A failing run gives you its seed, the smallest failing steps and a replay command. A new page, `docs/guarantees.md`, lists what brainfs guarantees, what it does not, and the test that proves each line. On the Linux mount, `fsync` and `close` now report a local write error, and `rename` with `RENAME_NOREPLACE` no longer replaces an existing file.

**Check a workspace with `brainfs fsck`.** Run `brainfs fsck --workspace <id>` after a load test or an incident. It checks that the stored byte count, the blobs and the history agree with the files, prints each broken rule with sample rows, and exits 1 when it finds one. It only reads, and it reads one workspace. The in-memory store now refuses a commit that breaks both the quota and a path rule with `quota_exceeded`, as Postgres does.

**Install brainfs from npm.** Run `npm install @braingrid/brainfs` on Linux (x64 and arm64 with
glibc, and x64 with musl) or macOS (Apple Silicon and Intel). npm installs the prebuilt native
addon of your machine, so you need no Rust toolchain. Each release also attaches the static
`brainfs` CLI for Linux x64 and macOS, with SHA-256 checksums.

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

**Opt-in database-enforced workspace isolation.** Pass `withRls: true` to `BrainFs.open({ migrate: true, withRls: true })` or `--with-rls` to `brainfs migrate` on Postgres 16+ to lock every workspace table to the active `workspaceId` inside each database transaction, so a custom query that leaves out a workspace filter returns zero rows instead of another tenant's files. Default `migrate` keeps direct table access unchanged for single-role and managed Postgres setups without role-creation privileges. With RLS on, every store call runs an `app_*` SQL function: in our benchmark, this cost 0.1 to 0.25 ms per read round trip and about 1 ms per commit, and search queries stayed within 5%. With RLS off, the store keeps its previous inline SQL for most calls. If you open with `migrate: false`, run `brainfs migrate` before you deploy the new package.

**Install from the `@braingrid` scope.** The npm package is `@braingrid/brainfs`. Run
`pnpm add @braingrid/brainfs` and import from `@braingrid/brainfs`, `@braingrid/brainfs/ai`
and `@braingrid/brainfs/gateway`. The CLI binary and the Rust crates keep their names.

**Mounts save your work automatically.** `brainfs mount` on Linux and macOS now saves each
closed file to your workspace 1 second after writes stop, so your host app reads sandbox edits
without `brainfs flush`, and a killed sandbox keeps the files it already saved. Pass
`--auto-sync-ms <ms>` to change the wait, or `--auto-sync-ms 0` to save only on
`brainfs flush`.

### Fix

**A claim pattern with a `..` segment is refused.** `claimPaths` now refuses a pattern that holds a `..` segment anywhere, for example `/src/*/../billing`, with `invalid_argument`. Before this fix, a `..` after a wildcard was accepted, and the claim did not cover the paths that the pattern seemed to name.

**A rename no longer removes a newer commit of its source.** When a turn writes a file without reading it and then renames it, the commit now fails with `cas_conflict` if another turn committed that file after the turn started. Before this fix, the commit was accepted and the other turn's version of the file was lost. The fix applies to the Postgres store and to the in-memory store.

**The mount reports the commit of a saved file.** After `brainfs mount` saves a file that you changed, the `user.brainfs.commit_id` extended attribute of that file now gives the commit of that save, also for a file that you created on the mount. Before this fix, it kept the commit id of the earlier version until a remote change of the file or a new mount, and a new file gave no commit id. The other attributes of a saved file (`user.brainfs.sha256`, `user.brainfs.tier`) now match the saved content too. A file that no save has written yet answers `ENODATA` for `user.brainfs.commit_id`, as for any attribute it does not have.

**Claims and symlinks give the same result on Postgres and in memory.** On a Postgres workspace, a claim pattern with `**` inside a path segment, such as `/src/a**.ts`, now matches only within that segment, as it does on the in-memory store. Before this fix, it also matched paths in subdirectories, so a commit could be refused for a claim that did not cover the path. A `**` that is a whole segment, such as `/src/**`, is unchanged. A commit that writes a symlink whose target ends in two or more slashes, such as `a//`, is now refused on Postgres, as it is in memory. In memory, a claim such as `/*/**` no longer matches a file whose name is a literal `*`, such as `/*`, as it does not on Postgres.

**The Linux mount reports fsync errors and honours rename flags.** On a Linux FUSE3 mount, a write that fails on the local staging disk (for example `ENOSPC`) is now returned once by the next `fsync`, `fdatasync` or `close` of that file. Before this fix, those calls returned `0`. `rename` with `RENAME_NOREPLACE` now returns `EEXIST` when the destination exists, also when another process creates it at the same moment. Any other rename flag returns `EINVAL` and changes nothing; before, the flags were ignored and the destination was replaced. A name longer than 255 bytes now gives `ENAMETOOLONG` instead of `ENOENT`.

**A turn that began before `gcBlobs` no longer overwrites newer changes.** `gcBlobs` removes old history. Before this fix, a turn that began before it could commit a path that another turn created or deleted after the turn began, and the commit succeeded. Now that commit is refused with `cas_conflict`, as it is when `gcBlobs` has not run. The fix adds one table and one column, which `migrate` creates. History that `gcBlobs` removed before you upgrade is covered too: a turn that began before that removal cannot write a path that has no file, and gets `cas_conflict`. Begin a new turn and commit again.

- **Scoped search returns your full result count.** Search on a handle opened with `readRoots` now returns up to `limit` matches from the files that handle can read, and ranks count only those files. A file reached through a symlink is found under its real path, and only by handles that can read it; re-index existing symlinks so chunks move to the target path. If you implement `BrainFsStore` in Rust, `search_hybrid` now takes a `scope` argument (`brainfs_core::search::SearchScope`).

## 0.1.0 (2026-12-06)

### Feature

Share one persistent workspace across AI turns and cloud sandboxes with `brainfs`. Install `@braingrid/brainfs` from npm (`0` runtime dependencies) to give your AI agents atomic file tools and an in-memory virtual Bash shell backed by Postgres, then run `brainfs mount /workspace` inside Linux or macOS sandboxes so `git`, `node`, `cargo`, and `python` work against those exact files in real time.

- Atomic turns without sandbox boot wait: run `rg`, `jq`, `awk`, `sed`, and ranged file edits in Rust memory and commit the whole turn atomically with Compare-And-Set conflict checks and `.history/` across renames.
- Real OS mounts and unprivileged sync: mount over Linux FUSE3 or macOS loopback NFSv3 with local `mmap` caching and `.brainfsignore`, or pass `--auto` to fall back to `brainfs sync --watch` in unprivileged containers.
- Zero database or tool secrets inside sandboxes: sandboxes connect over HTTPS + SSE with auto-refreshing short-lived tokens, and projected executable tools under `/.tools/` run on your host so API keys never enter the VM.

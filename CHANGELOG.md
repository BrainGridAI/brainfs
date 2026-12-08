# Changelog

All notable changes to `brainfs` are documented in this file and in [docs/changelog.md](docs/changelog.md).

## 0.2.0 (unreleased)

### Improvement

**Opt-in database-enforced workspace isolation.** Pass `withRls: true` to `BrainFs.open({ migrate: true, withRls: true })` or `--with-rls` to `brainfs migrate` on Postgres 16+ to lock every workspace table to the active `workspaceId` inside each database transaction, so a custom query that leaves out a workspace filter returns zero rows instead of another tenant's files. Default `migrate` keeps direct table access unchanged for single-role and managed Postgres setups without role-creation privileges. This release moves every store call to new `app_*` SQL functions: if you open with `migrate: false`, run `brainfs migrate` before you deploy the new package.

**Mounts save your work automatically.** `brainfs mount` on Linux and macOS now saves each
closed file to your workspace 1 second after writes stop, so your host app reads sandbox edits
without `brainfs flush`, and a killed sandbox keeps the files it already saved. Pass
`--auto-sync-ms <ms>` to change the wait, or `--auto-sync-ms 0` to save only on
`brainfs flush`.

## 0.1.0 (2026-12-06)

### Feature

Share one persistent workspace across AI turns and cloud sandboxes with `brainfs`. Install `brainfs` from npm (`0` runtime dependencies) to give your AI agents atomic file tools and an in-memory virtual Bash shell backed by Postgres, then run `brainfs mount /workspace` inside Linux or macOS sandboxes so `git`, `node`, `cargo`, and `python` work against those exact files in real time.

- Atomic turns without sandbox boot wait: run `rg`, `jq`, `awk`, `sed`, and ranged file edits in Rust memory and commit the whole turn atomically with Compare-And-Set conflict checks and `.history/` across renames.
- Real OS mounts and unprivileged sync: mount over Linux FUSE3 or macOS loopback NFSv3 with local `mmap` caching and `.brainfsignore`, or pass `--auto` to fall back to `brainfs sync --watch` in unprivileged containers.
- Zero database or tool secrets inside sandboxes: sandboxes connect over HTTPS + SSE with auto-refreshing short-lived tokens, and projected executable tools under `/.tools/` run on your host so API keys never enter the VM.

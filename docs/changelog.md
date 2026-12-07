# Changelog

## Unreleased

### Fix

- **Scoped search returns your full result count.** Search on a handle opened with `readRoots` now returns up to `limit` matches from the files that handle can read, and ranks count only those files across full-text, vector, and hybrid modes. Passing `readRoots: []` returns no hits without querying the database. Indexing a symlink stores chunks under its resolved target path when every hop is readable, and search ignores chunks recorded under symlink paths; re-index existing symlinks so their chunks move to the target path.

## 0.1.0 (2026-12-06)

### Feature

Share one persistent workspace across AI turns and cloud sandboxes with `brainfs`. Install `brainfs` from npm (`0` runtime dependencies) to give your AI agents atomic file tools and an in-memory virtual Bash shell backed by Postgres, then run `brainfs mount /workspace` inside Linux or macOS sandboxes so `git`, `node`, `cargo`, and `python` work against those exact files in real time.

- Atomic turns without sandbox boot wait: run `rg`, `jq`, `awk`, `sed`, and ranged file edits in Rust memory and commit the whole turn atomically with Compare-And-Set conflict checks and `.history/` across renames.
- Real OS mounts and unprivileged sync: mount over Linux FUSE3 or macOS loopback NFSv3 with local `mmap` caching and `.brainfsignore`, or pass `--auto` to fall back to `brainfs sync --watch` in unprivileged containers.
- Zero database or tool secrets inside sandboxes: sandboxes connect over HTTPS + SSE with auto-refreshing short-lived tokens, and projected executable tools under `/.tools/` run on your host so API keys never enter the VM.

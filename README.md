# brainfs

Postgres-backed, content-addressed POSIX virtual filesystem, pure-Rust virtual Bash, and FUSE3/NFSv3 mount for AI agents and cloud sandboxes.

## Architecture

- **`crates/brainfs-core`**: Content-addressed VFS (`SHA-256` inline `<= 256 KiB` + object storage `> 256 KiB`), atomic per-turn Compare-And-Set commits, `.history/` time-travel across renames, path claims, hybrid RRF search, and `ProjectionProvider` hooks.
- **`crates/brainfs-shell`**: Zero-JS-dependency virtual Bash powered by pure-Rust `bashkit` + `ripgrep` crates with fuel, loop, and memory caps.
- **`crates/brainfs-gateway`**: Stateless HTTPS + SSE Mount Gateway with rolling short-lived token refresh.
- **`crates/brainfs-mount` & `crates/brainfs-cli`**: Static `brainfs` binary supporting Linux FUSE3, macOS loopback NFSv3, `.git` working trees with local `mmap` cache and `.brainfsignore`, and unprivileged `brainfs sync --watch` fallback.
- **`packages/brainfs`**: Zero-runtime-dependency `napi-rs` package (`brainfs`, `brainfs/ai`, `brainfs/gateway`).

## License

[MIT](LICENSE)

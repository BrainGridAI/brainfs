# AGENTS.md: BrainFS (BrainGridAI/brainfs)

**This file is an index and a list of expensive mistakes, not a manual.** It carries where a
subsystem starts and the rules whose violation is green in every test and wrong in production.
Everything else is the code's job. If the code contradicts something here, the code wins. Fix
this file with it. `CLAUDE.md` holds only `@AGENTS.md` and the kit note: write every rule here.

## Coordinates

| | |
|---|---|
| Repo | `BrainGridAI/brainfs` |
| Tracker | radial.build, workspace `braingrid`, team **`BFS`** |
| Packages | npm `@braingrid/brainfs` · crates `brainfs-core`, `brainfs-shell`, `brainfs-gateway`, `brainfs-mount`, `brainfs-cli` (binary `brainfs`) |

Root `orca.yaml` calls the shared kit for setup/archive and waits for setup before agent startup.
Provisioning runs through `.kit/kit.sh` and `.kit/kit.env`; read failures in `.kit/state/kit-errors.log`, or in `.context/kit-errors.log` when the checkout
has `.context/` and no `.kit/state/`.

## The product

BrainFS (`brainfs`) is an open-source (`MIT`), Postgres-backed, content-addressed POSIX virtual
filesystem, pure-Rust virtual Bash shell, and FUSE3/NFSv3 sandbox mount for AI agents and cloud
sandboxes. One Rust engine powers two artifacts: the zero-runtime-dependency `@braingrid/brainfs` npm package
(`napi-rs`) and the static `brainfs` CLI binary.

Ontology: a tenant workspace is a `workspace` (`workspace_id`), content is a `blob` (`sha256` hex,
inline `<= 256 KiB`, object storage `> 256 KiB`), an atomic turn write is a `commit` (`fs_commits`),
a path lease is a `claim` (`fs_path_claims`), and a synthetic host-backed subtree is a `projection`
(`ProjectionProvider`). Full Git Smart-HTTP server hosting belongs to a separate future project
(`braingit`), never `brainfs`; `brainfs` supports real `.git` working trees over `brainfs mount`.

## Stack

Rust 2024 workspace (`crates/*`) + TypeScript/Node 22 monorepo (`packages/brainfs`), `pnpm` 12
(`savePrefix: ""`), Biome, Vitest (`unit` + `integration`), Cargo (`clippy -D warnings`), and
Postgres (`pgvector` optional for hybrid RRF search).

## Where things live

| Area | Start at |
|---|---|
| Core VFS, CAS commit RPC, claims, history, projections | `crates/brainfs-core/` |
| Virtual Bash (`bashkit` + `ripgrep` crates + builtins) | `crates/brainfs-shell/` |
| Stateless HTTPS + SSE Mount Gateway & rolling tokens | `crates/brainfs-gateway/` |
| FUSE3 (Linux), NFSv3 (macOS), `sync --watch` fallback | `crates/brainfs-mount/` |
| Standalone `brainfs` CLI binary | `crates/brainfs-cli/` |
| Node N-API bindings, `@braingrid/brainfs/ai` tools, `@braingrid/brainfs/gateway` | `packages/brainfs/` |
| Postgres schema migrations | `migrations/` |
| Changelog entries, one file each; `CHANGELOG.md` and `docs/changelog.md` are rendered | `changelog/` ([README](changelog/README.md)) |

## Non-negotiables

### Tenancy and isolation
- Every SQL query, blob lookup, commit, claim, and gateway request is scoped to `workspace_id`.
- A gateway token binds `workspace_id`, allowed `read_roots`, write rules, and expiry; rolling
  refresh issues a new short-lived token only before revocation or hard session max.
- Projected executable tools (`ProjectionProvider::invoke`) execute on the host; host secrets
  never enter sandbox environment variables or virtual Bash env.

### Data, FUSE, and migrations
- Migrations in `migrations/` use `YYYYMMDDHHMMSS_<snake>.sql` timestamps via `date +%Y%m%d%H%M%S`,
  never hand-typed, and never pin `search_path = public` on SQL functions.
- Never link OpenSSL (`native-tls`) in Rust crates: use `rustls` so Linux `musl` binaries stay
  statically linked.
- FUSE `open()` never blocks the dispatcher thread on remote network I/O; immutable content blobs
  use `FOPEN_KEEP_CACHE`, dynamic projections use `FOPEN_DIRECT_IO`, and `mtime` advances only when
  the `SHA-256` digest changes.

### Logging
- No `console.*` in `packages/brainfs/src`; return structured diagnostics or route through an
  injected logger hook.

### Changelog
- A change a customer sees adds ONE new file in `changelog/entries/`, named
  `<YYYY-MM-DD>-<nn>-<slug>.ts`, that default-exports one entry and ends
  `} satisfies ChangelogEntry;` (fields `slug`, `kind`, `title`, `date`, `body`; `kind` is
  `feature`, `improvement` or `fix`). Never edit `CHANGELOG.md`, `docs/changelog.md` or
  `changelog/index.generated.ts` by hand: run `pnpm changelog generate`. The rendered files list
  released versions only; `pnpm changelog preview` shows the unreleased entries, and the version
  pull request runs `pnpm changelog release <version>`. `tests/unit/changelog.test.ts` fails a
  hand edit. Entries are customer text for npm users: no tracker ids, no internal jargon; an
  internal-only change gets no entry.

## The guards: a rule and the test that pins it

The first four are kit guards, listed in `KIT_GUARDS` in `.kit/kit.env`; `pnpm validate` runs them
(`sh .kit/kit.sh guards`). The last one is a repository test.

| Guard | What it refuses | Pinned by |
|---|---|---|
| migration-timestamps | Non-`YYYYMMDDHHMMSS_<snake>.sql` files or `search_path = public` in `migrations/` | kit guard |
| console-in-server | `console.*` calls inside `packages/brainfs/src/` | kit guard |
| no-test-retry | `retry` in `vitest.config.ts` | kit guard |
| test-workers | A vitest config that does not take its workers from `KIT_TEST_WORKERS` | kit guard |
| agent-rules-files | A `CLAUDE.md` that holds more than `@AGENTS.md` and the kit note, or an `AGENTS.md` without the rule sections | `tests/unit/agent-rules-files.test.ts` |

## Copy rules

- say "workspace", never "sandbox" for the persisted `workspace_id` tenant
- say "check run", never "battery"
- lowercase plan/spec in prose

Customer material is banned everywhere; the demo tenant for examples is `kernos`.

## Review bar

- RB1: every query, mutation, cache key, and gateway route enforces `workspace_id` isolation
  - a blob pin (`fs_blob_pins`) is stored host-wide and authorized by the workspace of the
    handle that writes it; it is staged or read only through its own scope
    (`stagePinnedBlobs`, `readPinnedBlob`), never through the gateway or the CLI
- RB2: `packages/brainfs/package.json` declares zero runtime `dependencies` (only optional platform binary packages and peer dependencies)
- RB3: Rust crates use `rustls` only and pass `cargo clippy --workspace --all-targets --locked -- -D warnings`
- RB4: FUSE/NFS mount operations bound open handles, RAM snapshots, local disk cache, and concurrent fetches with explicit semaphores mapped to POSIX errnos
- RB5: every rename, write, and checkpoint enforces `max_bytes` workspace quota and Compare-And-Set `expected_hash`

## Verification gates

- `kit check run` (`sh .kit/kit.sh check run`) is the binding check; a VERIFIED verdict requires
  it passed at the named tree. `pnpm verify` (`pnpm validate && pnpm test:all`) is a local run.
- A push runs no test (`.husky/pre-push` exits 0); `git push --no-verify` is banned. A merge goes
  through `sh .kit/kit.sh merge <n>`.

## Conventions

Conventional commits under 100 chars · `pnpm` + `cargo` only · TS files kebab-case, Rust modules
snake_case, DB columns snake_case · `MIT` license · no AI attribution.

## Issue tracking: radial, team BFS

`https://app.radial.build/braingrid/issue/BFS-<n>`. Always `--team BFS`.

<!-- kit:note start -->
## The kit
This repository is on the kit. `kit --help` lists what the kit does. Start a piece of work with
`/kit-plan`. A merge goes through `kit merge` and needs the user's approval. `kit status` says
when the kit is off here. The kit's config is `.kit/kit.env`.
<!-- kit:note end -->

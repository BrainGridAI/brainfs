# Actors

Project: BrainFS (`BrainGridAI/brainfs`).

Actors describe responsibilities in a workflow. One person can hold several roles. Plans
reference these definitions and group jobs under the relevant actor.

An AI agent that calls `@braingrid/brainfs/ai` tools or runs commands inside a mounted sandbox acts for the
application or person who started the turn. It is a caller on a surface (`@sdk`, `@cli`), never an
actor.

## Application Developer

ID: `developer`

Embeds `brainfs` in a host application or agent runtime (Next.js, Vercel Serverless, Node worker),
migrates Postgres, configures workspace roots, write rules, quotas and projections, equips AI turns
with `@braingrid/brainfs/ai` virtual Bash and file tools, and mints scoped Mount Gateway tokens.

Can:

- Apply `brainfs` schema migrations to Postgres (`migrations/` or `brainfs migrate`).
- Open a `BrainFs` workspace handle scoped to one `workspace_id` via a shared JS DB pool adapter or direct `databaseUrl`.
- Run atomic per-turn virtual Bash (`brainfs-shell`) and ranged file operations (`read_file`, `write_file`, `edit_file`) with Compare-And-Set commits, path claims, `.history/` time-travel, hybrid search, and host-executed `ProjectionProvider` hooks.
- Expose `@braingrid/brainfs/gateway` over HTTPS/SSE and mint short-lived scoped tokens for sandboxes.

Cannot:

- Read or mutate blobs metadata, commits, claims, or chunks belonging to another `workspace_id`.
- Leak host credentials into virtual Bash or sandbox environment variables through projected tools.

## Sandbox Operator

ID: `operator`

Mounts or syncs a `brainfs` workspace inside a cloud sandbox (Modal `runtime: "vm"`, AWS Lambda
MicroVM, Vercel Sandbox, Daytona, E2B, Docker) or local macOS/Linux machine using the `brainfs`
CLI so standard OS processes (`git`, `node`, `cargo`, `python`) work against the shared workspace.

Can:

- Mount a workspace via `brainfs mount` (Linux FUSE3 or macOS loopback NFSv3) or `brainfs sync --watch` (`--auto` fallback when `/dev/fuse` is absent).
- Run real `.git` working trees, compilers, and lockfile-heavy tools with local `mmap` cache and `.brainfsignore` local-only directories, plus inspect `user.brainfs.*` extended attributes and `brainfs status` / `flush` / `unmount`.
- Refresh short-lived gateway tokens automatically across multi-hour sessions and VM snapshot suspend/resume.

Cannot:

- Write outside the token's allowed write rules or read outside its `read_roots`.
- Access another `workspace_id` or exceed the mount's configured handle, RAM snapshot, or local disk cache budgets without receiving deterministic POSIX errnos (`EMFILE`, `ENOSPC`, `EAGAIN`).

## Maintainer

ID: `maintainer`

Works on the `brainfs` repository itself: runs the check run (`pnpm verify`, `pnpm test:all`)
and the release cut on a development machine with Docker, and reads the CI checks of a pull
request.

Can:

- Run the unit and integration suites locally against Docker or against a Postgres server named
  by `BRAINFS_TEST_PG_URL`.
- Reset the local test Postgres server (`docker rm -f -v brainfs-test-pg`).

Cannot:

- Change a kit guard or hook to make a check pass.

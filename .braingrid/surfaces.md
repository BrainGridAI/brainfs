# Surfaces

Project: BrainFS (`BrainGridAI/brainfs`).

A surface is a place where a person, or an agent that acts for a person, does a job. This file
lists every surface of the project. A plan gives each job a cell for every surface here, and it
never leaves a surface out. A cell holds one of three values:

- what the job uses on that surface, with the scenario that proves the main path of the job there.
- `no change`: the plan changes nothing a person sees or calls on that surface.
- `not exposed`: the job stays off that surface, with the decision that says so and the scenario
  that proves the absence.

A new surface is added here first, in the change that creates it.

| Surface | Tag | What it is | Code | A scenario on it runs as |
|---|---|---|---|---|
| Node SDK | `@sdk` | The scoped `@braingrid/brainfs` npm package (`@braingrid/brainfs` core SDK and `@braingrid/brainfs/ai` Vercel AI SDK ToolSet) backed by `napi-rs` | `packages/brainfs/` | `@unit` or `@integration` |
| Mount Gateway | `@gateway` | Stateless HTTPS + SSE Mount Gateway (`@braingrid/brainfs/gateway` Fetch handler and `crates/brainfs-gateway/`) | `crates/brainfs-gateway/`, `packages/brainfs/src/gateway/` | `@integration` |
| CLI and Mount | `@cli` | The static `brainfs` CLI binary (`mount`, `sync`, `migrate`, `serve`, `token`, `shell`, `exec`, `push`, `pull`, `ls`, `tree`, `cat`, `log`, `diff`, `restore`, `flush`, `status`, `unmount`) | `crates/brainfs-cli/`, `crates/brainfs-mount/` | `@integration` |

The project has no web app, no mobile app, no browser extension and no hosted MCP server in v1.

A scenario with no surface tag runs against the Rust service crates (`crates/brainfs-core/` and
`crates/brainfs-shell/`), below every surface.

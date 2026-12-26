<p align="center">
  <img src="https://cdn.jsdelivr.net/npm/@braingrid/brainfs/docs/assets/logo.png" width="120" alt="brainfs logo">
</p>

# brainfs

`brainfs` is a Postgres-backed, content-addressed virtual filesystem, pure-Rust virtual Bash shell, and real OS mount (`FUSE3` on Linux, loopback `NFSv3` on macOS, and unprivileged `sync --watch` fallback) for AI agents and cloud sandboxes.

One five-crate Rust workspace compiles into two deliverables:

1. `@braingrid/brainfs` on npm (`0` runtime npm dependencies): native `napi-rs` bindings for atomic turns, in-memory virtual Bash (`@braingrid/brainfs`), Vercel AI SDK tools (`@braingrid/brainfs/ai`), a stateless HTTP + SSE Mount Gateway (`@braingrid/brainfs/gateway`), and test helpers that check your application against the guarantees of brainfs (`@braingrid/brainfs/testing`).
2. `brainfs` CLI binary (`0` OpenSSL dependencies, statically linked `x86_64-unknown-linux-musl` on Linux): mounts any tenant workspace inside Firecracker microVMs, gVisor containers, or local developer laptops without placing database URLs or API keys inside the VM.

---

## Why brainfs exists

Most AI applications split into two disconnected execution tiers. Fast chat and tool turns run inside serverless functions (Next.js, Vercel Functions, Cloudflare Workers) where booting a VM adds seconds of cold-start latency and per-minute compute cost. Heavy builds, `git` workflows, test suites, and native compilers run inside cloud sandboxes (Modal, Vercel Sandbox, E2B, Daytona, Fly Machines).

Without a shared storage layer, teams end up zipping tarballs between Postgres and ephemeral VMs, losing file history on rename, clobbering concurrent agent edits, and injecting raw database or third-party API secrets into untrusted sandbox environments.

`brainfs` solves that split in one Postgres schema:

- Serverless turns read, edit, grep, and run virtual Bash pipelines (`rg`, `jq`, `awk`, `sed`, `sqlite3`, `xan`, `html-to-markdown`, `changes`) in Rust memory with sub-millisecond startup, then commit the entire turn atomically via Compare-And-Set (`expected_sha256`).
- When a task needs `git`, `cargo`, `pnpm`, or `pytest`, your host mints a short-lived workspace token and boots any cloud sandbox. Inside the sandbox, `brainfs mount /workspace` exposes those exact files over kernel FUSE3 (or `--auto` directory sync) and streams commits both ways over HTTPS + Server-Sent Events (`Last-Event-ID`).
- Host-backed tools mounted under `/.tools/` execute on your host through `ProjectionProvider::invoke`, keeping `DATABASE_URL` and API keys out of sandbox memory and environment variables.

---

## Quickstart in 60 seconds

### 1. Start Postgres and install `@braingrid/brainfs`

```sh
docker run -d --name brainfs-pg \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=brainfs \
  -p 5432:5432 \
  pgvector/pgvector:pg17

pnpm add @braingrid/brainfs
```

npm installs the prebuilt native addon of your machine from its own optional package: Linux x64
and arm64 with glibc 2.17 or later, Linux x64 with musl (Alpine), and macOS on Apple Silicon or
Intel. You need no Rust toolchain. On any other machine (Windows, or Linux arm64 with musl),
loading the SDK fails with `native_binary_missing` and the list of supported machines. In a
bundled app (Next.js, webpack), keep `@braingrid/brainfs` external, for example in Next.js
`serverExternalPackages`, so the native package is not dropped from the build. Each GitHub
release attaches the static `brainfs` CLI for Linux x64 and macOS, with a `SHA256SUMS` file: see
[CLI reference](docs/cli.md#install).
After a load test, `brainfs fsck --workspace <id>` checks that the byte count, the blobs
and the history of a workspace agree with its files ([CLI reference](docs/cli.md#check-a-workspace)).

### 2. Commit an atomic turn and run virtual Bash on the host

```ts
import { BrainFs } from "@braingrid/brainfs";

const fs = await BrainFs.open({
  workspaceId: "kernos",
  databaseUrl: "postgresql://postgres:postgres@127.0.0.1:5432/brainfs",
  maxBytes: 256 * 1024 * 1024, // 256 MiB workspace quota
  migrate: true,
});

const turn = fs.beginTurn({ sessionId: "chat-01", turnId: "turn-01" });
await turn.writeFile(
  "src/ledger.csv",
  "account,amount_cents\noperating,125000\nreserve,480000\n",
);

// Runs inside pure-Rust virtual Bash against uncommitted turn state (no VM boot)
const sum = await turn.exec("xan select amount_cents src/ledger.csv | awk 'NR>1 {s+=$1} END {print s}'");
await turn.writeFile("reports/total.txt", `${sum.stdout.trim()}\n`);

const commit = await turn.commit("seed ledger and compute total");
// commit.commitId === 1
```

### 3. Mount the same workspace on macOS or inside a Linux sandbox

Start the stateless Mount Gateway (standalone via `brainfs serve` or embedded in Next.js via `@braingrid/brainfs/gateway`), mint a scoped token, and mount:

```sh
export BRAINFS_SECRET="replace-with-32-byte-hmac-secret"

# Host: start gateway and mint a 15-minute rolling token for workspace "kernos"
brainfs serve --database-url "postgresql://postgres:postgres@127.0.0.1:5432/brainfs" \
  --listen 127.0.0.1:7480 &

eval "$(brainfs token mint \
  --database-url "postgresql://postgres:postgres@127.0.0.1:5432/brainfs" \
  --workspace kernos \
  --session dev-shell-1 \
  --json | jq -r '"export BRAINFS_TOKEN=\(.accessToken)\nexport BRAINFS_REFRESH_TOKEN=\(.refreshToken)"')"

# Sandbox or laptop: mount with zero database credentials
export BRAINFS_GATEWAY_URL="http://127.0.0.1:7480"
mkdir -p /tmp/kernos-ws
brainfs mount --auto --daemon /tmp/kernos-ws

cat /tmp/kernos-ws/reports/total.txt   # 605000
cd /tmp/kernos-ws && git init && git add . && git commit -m "initial snapshot"
brainfs flush /tmp/kernos-ws   # optional: closed files also save about 1 s after writes stop
brainfs unmount /tmp/kernos-ws
```

A kernel mount saves each closed changed file to the workspace about 1 second after writes stop, so
your host reads sandbox edits with no extra command. Run `brainfs flush` when the next step must
see the files now: it saves at once and returns the new head commit. Pass `--auto-sync-ms <ms>` to
change the wait, or `--auto-sync-ms 0` to save only on `brainfs flush` and `brainfs unmount`.

---

## Architecture at a glance

```mermaid
flowchart TB
  subgraph App["Host application (Node / Next.js / Workers)"]
    SDK["BrainFs + BrainFsTurn\n(N-API Rust core)"]
    SHELL["VirtualShell\n(bashkit + rg + xan + sqlite3)"]
    GW["Mount Gateway\n(@braingrid/brainfs/gateway or brainfs serve)"]
  end

  subgraph Storage["Tenant-isolated storage"]
    PG[("PostgreSQL\ninline blobs <= 256 KiB\nCAS commits + claims + RRF search")]
    S3[("S3 / R2 / GCS\nblobs > 256 KiB")]
  end

  subgraph Clients["Sandboxes and developer hosts"]
    FUSE["Linux FUSE3\n(/dev/fuse direct or CLONE_NEWUSER)"]
    NFS["macOS loopback NFSv3\n(userspace, no kext/sudo)"]
    SYNC["brainfs sync --watch\n(unprivileged fallback)"]
  end

  SDK --- SHELL
  SDK -->|"pg_advisory_xact_lock\napp_commit_fs_turn"| PG
  SDK -->|"pending_until lease"| S3
  GW -->|"workspace_id scoped"| PG
  FUSE <-->|"HTTPS + SSE + rolling HMAC token"| GW
  NFS <-->|"HTTPS + SSE + rolling HMAC token"| GW
  SYNC <-->|"HTTPS + SSE + rolling HMAC token"| GW
```

Key design numbers enforced in code:

- `256 KiB` (`262,144` bytes): inline blob cutoff (`K1`). Files at or below `256 KiB` sit in `fs_blobs.content` (`BYTEA`); larger files stream to `objectStore` under a `pending_until` lease and garbage-collect safely with `FOR UPDATE SKIP LOCKED`.
- `3,000 ms`: minimum interval between mid-turn background checkpoints (`K2`) when saving long-running streaming edits.
- `k = 60`: Reciprocal Rank Fusion constant (`K3`) combining Postgres full-text `tsvector` rank and `pgvector` HNSW cosine distance.
- `64 KiB` (`65,536` bytes): extended attribute ceiling (`K4`) on `user.brainfs.*` (`sha256`, `commit_id`, `dirty`, `tier`, `claim`), returning `ERANGE` on short caller buffers and `E2BIG` above `65,536` bytes.
- `100,000` loop iterations, `1,000,000` fuel steps, `16 MiB` output, and `64 MiB` RAM (`K5`): default virtual Bash execution limits per command, returning exit code `124` on violation without crashing the host process.

Read [docs/architecture.md](docs/architecture.md#mount-vfs-cache-snapshot-and-budget-model) for the full table schema, singleflight `OnceCell` hydration, open-fd snapshot isolation, and digest-gated `mtime` rules.

---

## Performance and scale benchmarks

The local-Postgres figures below come from `scripts/bench-postgres.mjs` running against `pgvector/pgvector:pg17` in Docker over loopback TCP with the `--release` `napi-rs` native addon. An in-process PostgreSQL wire-protocol proxy sits between the client pool and Postgres to count exact frontend `'Q'` (`SimpleQuery`) + `'S'` (`Sync`) network round trips, `'P'` (`Parse`) messages, and wire KiB per operation. Content `SHA-256` verification, workspace `max_bytes` quotas, path claims, and Compare-And-Set (`expected_sha256`) validation stay active on every read and commit.

The two A/B tables alternate rounds in the same window between the `v0.1.0` baseline (`7317cd4`) and the current engine (`0799dfc`):

- Seeding a monorepo workspace drops from `180,728.3 ms -> 3,295.1 ms` on `25,000` files (`54.8x` faster, `7,587 files/s` in the A/B run; `3,303.0 ms` and `7,569 files/s` in standalone `pnpm bench:scale`), from `12,426.3 ms -> 1,007.5 ms` on `5,000` files (`12.3x` faster, `4,963 files/s`), and finishes in `250.8 ms` on `1,000` files (`3,987 files/s`).
- Running a 10-command virtual Bash agent pipeline (`W5`) drops from `1,245.49 ms -> 10.89 ms` on `25,000` files (`114.4x` faster, `189 -> 17` SQL RTTs) and from `576.25 ms -> 10.04 ms` on `5,000` files (`57.4x` faster, `996.4 cmds/s`).
- Reading `100` files in one batch with `fs.readFiles` (`B1` vs `W3`, documented alongside `turn.writeFiles` in [docs/sdk.md](docs/sdk.md#batch-reads-and-writes-readfiles-and-writefiles)) runs in `2.43 ms` on `5,000` files (`84.9x` faster, `41,152.3 reads/s`, `600 -> 1` SQL RTT) and `2.66 ms` on `25,000` files (`75.5x` faster, `37,594.0 reads/s`), while a `100`-file turn write + CAS commit (`W1`) takes `48.45 ms` on `25,000` files (`35.1x` faster, `1,503 -> 2` SQL RTTs) and a single-file read + edit + CAS commit (`W2`) takes `1.80 ms` on `5,000` files and `2.86 ms` on `25,000` files (`10.5x` faster, `27 -> 2` SQL RTTs).
- Total PostgreSQL wire traffic across `W1` through `W9` falls from `7,379 -> 238` SQL round trips on the `5,000`-file suite (`31.0x` fewer network round trips) and from `7,379 -> 240` on `25,000` files (`30.7x` fewer), which compounds over cross-AZ or serverless Postgres links where each round trip adds `0.5` to `3 ms`.

### 25,000-file workspace (same-window alternating A/B, 2 rounds)

Comparing `Base` (`v0.1.0` at `7317cd4`) against `Now` (`0799dfc`), seeding `25,000` workspace files drops from `180,728.3 ms -> 3,295.1 ms` (`54.8x` faster, `7,587 files/s`).

| ID | Workload | Base p50 (ms) | Now p50 (ms) | Speedup | Now p95 (ms) | Throughput | SQL RTTs (Base -> Now) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| W1 | 100-File Turn Write + Commit (25,000 files) | 1698.89 | 48.45 | **35.1x** | 49.11 | 2063.8 files/s | 1503 -> 2 |
| W2 | Single-File Read + Edit + CAS (25,000 files) | 30.18 | 2.86 | **10.5x** | 4.12 | 349.5 turns/s | 27 -> 2 |
| W3 | 100-File Point Read Burst (25,000 files) | 200.71 | 50.59 | **4.0x** | 56.03 | 1976.5 reads/s | 600 -> 100 |
| W4 | 25x Subtree listFiles (25,000 files) | 108.70 | 20.92 | **5.2x** | 32.80 | 1195.3 lists/s | 75 -> 25 |
| W5 | VirtualShell 10-Cmd Turn (25,000 files) | 1245.49 | 10.89 | **114.4x** | 11.40 | 918.3 cmds/s | 189 -> 17 |
| W6 | Hybrid Search Index (100 Chunks) + 5 Queries | 148.18 | 49.06 | **3.0x** | 55.63 | 2140.1 ops/s | 359 -> 9 |
| W7 | Gateway Delta Tree + 50 Blob GETs (25,000 files) | 187.64 | 83.86 | **2.2x** | 91.50 | 608.1 reqs/s | 480 -> 55 |
| W8 | Gateway 25-File Commit + 120-Commit SSE Replay | 725.57 | 105.85 | **6.9x** | 114.66 | 1369.8 events/s | 1122 -> 14 |
| W9 | 8-Agent Concurrent Burst 8x25 (25,000 files) | 2533.47 | 161.11 | **15.7x** | 166.21 | 1241.4 files/s | 3024 -> 16 |
| B1 | 100-File Batch Read `fs.readFiles` (vs W3 Base) | 200.71 | 2.66 | **75.5x** | 2.91 | 37594.0 reads/s | 600 -> 1 |

### 5,000-file workspace (same-window alternating A/B, 2 rounds)

Comparing `Base` (`v0.1.0` at `7317cd4`) against `Now` (`0799dfc`), seeding `5,000` workspace files drops from `12,426.3 ms -> 1,007.5 ms` (`12.3x` faster, `4,963 files/s`).

| ID | Workload | Base p50 (ms) | Now p50 (ms) | Speedup | Now p95 (ms) | Throughput | SQL RTTs (Base -> Now) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| W1 | 100-File Turn Write + Commit (5,000 files) | 786.93 | 52.36 | **15.0x** | 68.46 | 1909.9 files/s | 1503 -> 2 |
| W2 | Single-File Read + Edit + CAS (5,000 files) | 15.03 | 1.80 | **8.4x** | 2.00 | 555.6 turns/s | 27 -> 2 |
| W3 | 100-File Point Read Burst (5,000 files) | 206.39 | 45.12 | **4.6x** | 61.45 | 2216.4 reads/s | 600 -> 100 |
| W4 | 25x Subtree listFiles (5,000 files) | 58.95 | 20.54 | **2.9x** | 21.23 | 1217.3 lists/s | 75 -> 25 |
| W5 | VirtualShell 10-Cmd Turn (5,000 files) | 576.25 | 10.04 | **57.4x** | 11.14 | 996.4 cmds/s | 189 -> 17 |
| W6 | Hybrid Search Index (100 Chunks) + 5 Queries | 149.82 | 52.02 | **2.9x** | 55.45 | 2018.4 ops/s | 359 -> 9 |
| W7 | Gateway Delta Tree + 50 Blob GETs (5,000 files) | 179.76 | 36.47 | **4.9x** | 42.91 | 1398.4 reqs/s | 480 -> 55 |
| W8 | Gateway 25-File Commit + 120-Commit SSE Replay | 437.65 | 32.92 | **13.3x** | 35.12 | 4404.9 events/s | 1122 -> 12 |
| W9 | 8-Agent Concurrent Burst 8x25 (5,000 files) | 783.29 | 75.34 | **10.4x** | 86.83 | 2654.6 files/s | 3024 -> 16 |
| B1 | 100-File Batch Read `fs.readFiles` (vs W3 Base) | 206.39 | 2.43 | **84.9x** | 2.71 | 41152.3 reads/s | 600 -> 1 |

`W1` through `W9` execute in alternating same-window A/B order (`--ab --ab-ref 7317cd4`); `B1` pairs `7317cd4`'s `W3` `100`-file point-read baseline with `HEAD`'s `fs.readFiles` from `pnpm bench:scale` (`p95 2.91 ms` at `25,000` files, `2.71 ms` at `5,000` files) because `7317cd4` predates `fs.readFiles`.

### Scaling from 1,000 to 25,000 files

In a standalone multi-scale run (`pnpm bench:scale`), workspace seeding completes in `250.8 ms` on `1,000` files (`3,987 files/s`), `981.6 ms` on `5,000` files (`5,094 files/s`), and `3,303.0 ms` on `25,000` files (`7,569 files/s`).

| ID | Workload | 1,000 Files p50 (ms) | 5,000 Files p50 (ms) | 25,000 Files p50 (ms) | 25,000 SQL RTTs | 25x Tree Drift |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| W1 | 100-File Turn Write + Commit | 23.24 | 51.20 | 48.33 | 2 | 2.08x |
| W2 | Single-File Read + Edit + CAS | 1.62 | 1.79 | 2.48 | 2 | 1.53x |
| W3 | 100-File Point Read Burst | 42.42 | 41.31 | 49.89 | 100 | 1.18x |
| W4 | 25x Subtree listFiles | 13.63 | 25.59 | 28.44 | 25 | 2.09x |
| W5 | VirtualShell 10-Cmd Turn | 12.81 | 10.14 | 11.12 | 17 | 0.87x |
| W6 | Hybrid Search Index (100 Chunks) + 5 Queries | 47.36 | 52.82 | 50.76 | 9 | 1.07x |
| W7 | Gateway Delta Tree + 50 Blob GETs | 27.52 | 38.00 | 76.27 | 55 | 2.77x |
| W8 | Gateway 25-File Commit + 120-Commit SSE Replay | 23.63 | 39.24 | 103.62 | 14 | 4.39x |
| W9 | 8-Agent Concurrent Burst 8x25 | 79.09 | 74.53 | 164.46 | 16 | 2.08x |
| B1 | 100-File Batch Read `fs.readFiles` | 2.27 | 2.43 | 2.66 | 1 | 1.17x |
| B2 | 100-File Batch Write `turn.writeFiles` + Commit | 29.68 | 56.76 | 49.75 | 2 | 1.68x |
| B3 | VirtualShell Root & Package Skip-Scan `ls` | 3.16 | 3.36 | 4.22 | 5 | 1.34x |

Across a `25x` larger workspace (`1,000 -> 25,000` files), non-gateway workloads (`W1` through `W6`, `W9`, and `B1` through `B3`) move by `0.87x` to `2.09x`: virtual Bash, hybrid search, and single-RPC or prepared reads stay within `0.87x` to `1.53x`, while `100`-file commits, `8`-agent bursts, and `25x` subtree listings move by `1.68x` to `2.09x`. Directory traversal uses recursive `O(log N)` B-tree skip-scans (`list_dir_entries`) instead of full-workspace scans, point and batch reads execute over connection-local prepared statements, and multi-file commits stage and lock digests in one `UNNEST` RPC (`app_stage_and_commit_fs_turn`). `W7` (`2.77x`) and `W8` (`4.39x`) grow with the larger Mount Gateway delta tree and paginated SSE `Last-Event-ID` catch-up payloads.

### Cloud sandbox filesystems: brainfs vs Modal and Vercel Sandbox

Agent workflows run file I/O in two places: on the host orchestrator (AI SDK tool turns reading files, editing code, and committing workspace changes without booting a VM) and inside a live cloud sandbox (compilers, test runners, and POSIX tools reading and writing `/workspace`). Repeated read/write cells report `p50` (`p95`) across `5` timed runs after `1` warmup (`3` timed runs on `100`-file batch calls); sandbox boot, mount attach, cold first-open read, SSE delivery, `snapshot()`, and Volume handoff cells report single-run end-to-end wall time (including `runCommand`/`exec` control-plane round trips):

- Host store (`us-west`): Apple Silicon macOS + Docker `pgvector/pgvector:pg17` over loopback TCP + `--release` `napi-rs` native addon (`SHA-256` verification, workspace quotas, path claims, and `expected_sha256` CAS checks active).
- Co-located Mount Gateway baseline: Apple Silicon macOS `NFSv3` mount (`brainfs mount --daemon --auto-sync-ms 0`, `118.82 ms` attach) against a local loopback HTTP gateway (`< 0.2 ms` HTTP RTT), modeling a Mount Gateway deployed in the same region as your sandboxes.
- Live Vercel Sandbox (`iad1`): `@vercel/sandbox@1.10.2` (`Amazon Linux 2023` Firecracker microVM; measured in-VM HTTPS `/healthz` tunnel RTT = `76.96 ms` p50).
- Live Modal Sandbox + Modal Volume (`us-east`): `modal@0.12.0` on Modal's new sandbox backend (`python:3.12-slim` on `4.19.0-gvisor` + `modal.volumes.ephemeral()` mounted at `/mnt/vol`; measured in-sandbox HTTPS `/healthz` tunnel RTT = `154.02 ms` p50).

#### 1. Host orchestrator / AI turn read and write

When your AI agent reads context, searches code, or writes a multi-file patch from your Node.js backend, `brainfs` executes over loopback TCP (or same-VPC TCP in production) to Postgres (`< 0.2 ms` loopback RTT, `0 ms` VM boot), whereas `sandbox.fs` and `sb.filesystem` cross the WAN (`~77 ms` to `~154 ms` RTT here) into a booted cloud sandbox VM on every SDK call. The observed ratio below reflects eliminating per-call WAN control-plane round trips and VM boot:

| Operation | `brainfs` Host SDK (Postgres CAS) | Vercel Sandbox SDK (`sandbox.fs` / `writeFiles`) | Modal Sandbox SDK (`sb.filesystem` on `/mnt/vol`) | Observed Ratio (local PG vs WAN API) |
| --- | ---: | ---: | ---: | --- |
| Workspace attach + `beginTurn` | **4.54 ms** (`p95 5.02 ms`, `BrainFs.open` + `beginTurn`, `0 ms` VM boot) | `345.62 ms` (`Sandbox.create`) | `302.65 ms` (`sandboxes.create` + Volume) | **76.1x** vs Vercel · **66.7x** vs Modal |
| Read 1 file (`4 KiB`) | **0.39 ms** (`p95 1.13 ms`) | `158.29 ms` (`p95 198.32 ms`) | `210.72 ms` (`p95 212.62 ms`) | **405.9x** vs Vercel · **540.3x** vs Modal |
| Read 1 file (`256 KiB`) | **3.38 ms** (`p95 4.41 ms`) | `155.42 ms` (`p95 191.63 ms`) | `213.70 ms` (`p95 277.39 ms`) | **46.0x** vs Vercel · **63.2x** vs Modal |
| Read 100 files (`100 x 4 KiB`) | **4.01 ms** (`p95 7.71 ms`, `24,938 files/s`) | `1,166.44 ms` (`p95 1,283.22 ms`, `85.7 files/s`, 16-way conc.) | `1,570.86 ms` (`p95 1,592.50 ms`, `63.7 files/s`, 16-way conc.) | **290.9x** vs Vercel · **391.7x** vs Modal |
| Write 1 file (`4 KiB`) | **2.74 ms** (`p95 3.23 ms`, durable CAS) | `165.55 ms` (`p95 193.49 ms`, ephemeral VM) | `146.69 ms` (`p95 147.28 ms`, `/mnt/vol`) | **60.4x** vs Vercel · **53.5x** vs Modal |
| Write 1 file (`256 KiB`) | **6.80 ms** (`p95 6.91 ms`, durable CAS) | `138.82 ms` (`p95 255.17 ms`, ephemeral VM) | `154.68 ms` (`p95 283.84 ms`, `/mnt/vol`) | **20.4x** vs Vercel · **22.7x** vs Modal |
| Write 100 files (`100 x 4 KiB`) | **19.94 ms** (`p95 20.43 ms`, `5,015 files/s`, durable CAS) | `179.83 ms` (`p95 233.27 ms`, `556.1 files/s`, `writeFiles`) | `1,052.18 ms` (`p95 1,066.75 ms`, `95.0 files/s`, 16-way conc.) | **9.0x** vs Vercel · **52.8x** vs Modal |

#### 2. Inside live Vercel Sandbox (Firecracker microVM)

Inside Vercel's Firecracker microVM, `brainfs mount --daemon --auto-sync-ms 0 /workspace` attaches over kernel FUSE3 in `579.03 ms` with zero packages installed (`FOPEN_KEEP_CACHE` + local write-back staging; `--auto-sync-ms 0` isolates local write-back and explicit `flush` latency from the default `1 s` background auto-save). Native `/tmp` ext4 local writes below include `fsync`, while `brainfs` local writes return from its local write-back cache and reach Postgres durability on `brainfs flush`. Native `/vercel/sandbox` and `/tmp` files vanish when the VM exits unless you call `sandbox.snapshot()`, which stops the running VM; `brainfs flush` commits dirty inodes atomically to Postgres while keeping the VM alive:

| In-VM Operation (`node:fs`) | Native Vercel `/tmp` ext4 | `brainfs` FUSE3 (`76.96 ms` WAN tunnel) | `brainfs` Co-located Gateway (`< 0.2 ms` macOS `NFSv3`) |
| --- | ---: | ---: | ---: |
| Warm read 1 file (`4 KiB`) | **0.02 ms** (`p95 0.03 ms`) | `0.20 ms` (`p95 0.21 ms`, `FOPEN_KEEP_CACHE`) | `0.36 ms` (`p95 0.78 ms`) |
| Warm read 1 file (`256 KiB`) | **0.21 ms** (`p95 0.63 ms`) | `0.53 ms` (`p95 0.88 ms`, `FOPEN_KEEP_CACHE`) | `0.59 ms` (`p95 0.91 ms`) |
| Warm read 100 files (`100 x 4 KiB`) | **1.73 ms** (`p95 3.30 ms`) | `27.63 ms` (`p95 27.87 ms`, `0` HTTP calls) | `54.81 ms` (`p95 76.95 ms`) |
| Cold first-open read (`4 KiB`) | requires pre-upload | `77.71 ms` (`207.01 ms` on `256 KiB` over `76.96 ms` WAN) | **5.52 ms** (`7.09 ms` on `256 KiB` warm socket) |
| Local write 1 file (`4 KiB`) | `0.36 ms` (`p95 0.44 ms`, `fsync`) | `0.49 ms` (`p95 1.16 ms`, write-back cache) | local write-back cache |
| Local write 1 file (`256 KiB`) | `0.49 ms` (`p95 0.75 ms`, `fsync`) | `0.60 ms` (`p95 0.81 ms`, write-back cache) | local write-back cache |
| Local write 100 files (`100 x 4 KiB`) | `47.63 ms` (`p95 51.61 ms`, `fsync`) | `49.99 ms` (`p95 53.60 ms`, write-back cache) | local write-back cache |
| Durable commit 1 file (`4 KiB`) | `5,331.03 ms` (`snapshot()`, stops VM) | `169.83 ms` (`p95 171.37 ms`, `flush` over `76.96 ms` WAN) | **32.96 ms** (`p95 35.72 ms`) |
| Durable commit 1 file (`256 KiB`) | `5,331.03 ms` (`snapshot()`, stops VM) | `206.02 ms` (`p95 214.90 ms`, `flush` over `76.96 ms` WAN) | **35.26 ms** (`p95 36.21 ms`) |
| Durable commit 100 files (`100 x 4 KiB`) | `5,331.03 ms` (`snapshot()`, stops VM) | **288.97 ms** (`p95 299.56 ms`, `flush` over `76.96 ms` WAN) | `334.49 ms` (`p95 362.98 ms`) |
| Sandbox A -> Sandbox B handoff | `5,889.39 ms` (`5,331.03 ms` snap + `558.36 ms` boot/read; stops VM A) | `826.57 ms` (`169.83 ms` flush + `579.03 ms` mount + `77.71 ms` cold read; `362.21 ms` via SSE into mounted VM; VM A stays alive) | **32.96 ms** flush (`5.52 ms` cold read on mounted VM B) |

#### 3. Inside live Modal Sandbox (gVisor + Modal Volume)

In Modal (`4.19.0-gvisor`), `brainfs mount /workspace -- <cmd>` attempts an unprivileged `CLONE_NEWUSER | CLONE_NEWNS` FUSE3 mount when `geteuid() != 0` and falls back automatically to `sync --watch` when gVisor's sentry denies FUSE `mount(2)` (`EPERM`, see [docs/cli.md](docs/cli.md)); both single-command and multi-exec `brainfs mount --auto --daemon --auto-sync-ms 0 /workspace` batch-hydrate the workspace onto Modal's in-RAM container overlayfs (`848.09 ms` over the `154.02 ms` WAN tunnel; `--auto-sync-ms 0` isolates staged local writes and explicit `flush` latency from the default `1 s` background auto-save). Once hydrated, warm reads hit native overlayfs directly (`3.0x` to `3.9x` faster than Modal Volume FUSE), while local `--auto` writes stage onto overlayfs before `brainfs flush` commits them to Postgres:

| In-Sandbox Operation (`python3`) | Modal `/tmp` OverlayFS (ephemeral) | Modal `Volume` (`/mnt/vol`, persistent) | `brainfs mount --auto` (`sync --watch`) |
| --- | ---: | ---: | ---: |
| Initial attach / hydration | **0 ms** (empty scratch) | included in `302.65 ms` sandbox create | `848.09 ms` (`sync --watch` over `154.02 ms` WAN) |
| Warm read 1 file (`4 KiB`) | **0.03 ms** (`p95 0.04 ms`) | `0.10 ms` (`p95 0.10 ms`) | **0.03 ms** (`p95 0.04 ms`, `3.3x` vs Volume) |
| Warm read 1 file (`256 KiB`) | `0.05 ms` (`p95 0.28 ms`) | `0.12 ms` (`p95 0.14 ms`) | **0.04 ms** (`p95 0.26 ms`, `3.0x` vs Volume) |
| Warm read 100 files (`100 x 4 KiB`) | `2.76 ms` (`p95 3.03 ms`) | `9.69 ms` (`p95 9.77 ms`) | **2.51 ms** (`p95 2.54 ms`, `3.9x` vs Volume) |
| Local write 1 file (`4 KiB`) | **0.03 ms** (`p95 0.08 ms`, `fsync`) | `0.35 ms` (`p95 0.40 ms`, `fsync`) | **0.03 ms** (`p95 0.06 ms`, staged write) |
| Local write 1 file (`256 KiB`) | **0.08 ms** (`p95 0.10 ms`, `fsync`) | `0.62 ms` (`p95 0.72 ms`, `fsync`) | `0.10 ms` (`p95 1.45 ms`, staged write) |
| Local write 100 files (`100 x 4 KiB`) | **5.13 ms** (`p95 7.69 ms`, `fsync`) | `29.91 ms` (`p95 32.34 ms`, `sync -f`) | `6.38 ms` (`p95 6.45 ms`, staged write) |
| Durable commit 1 file (`4 KiB`) | lost when sandbox exits | async bg commit; no JS `commit()` (`> 6,000 ms` unpropagated to live SB B; `1,559.81 ms` with `reloadVolumes()`) | **185.50 ms** (`p95 203.43 ms`, `flush` over `154.02 ms` WAN · `32.96 ms`, `p95 35.72 ms` co-located) |
| Durable commit 1 file (`256 KiB`) | lost when sandbox exits | async bg commit; no JS `commit()` (`> 6,000 ms` unpropagated to live SB B; `1,559.81 ms` with `reloadVolumes()`) | **263.09 ms** (`p95 299.05 ms`, `flush` over `154.02 ms` WAN · `35.26 ms`, `p95 36.21 ms` co-located) |
| Durable commit 100 files (`100 x 4 KiB`) | lost when sandbox exits | async bg commit; no JS `commit()` (`> 6,000 ms` unpropagated to live SB B; `1,559.81 ms` with `reloadVolumes()`) | **296.20 ms** (`p95 321.02 ms`, `flush` over `154.02 ms` WAN · `334.49 ms`, `p95 362.98 ms` co-located) |

Vercel `sandbox.snapshot()` takes `5,331.03 ms` (`5,889.39 ms` end-to-end with restore) and stops the source VM. In `modal@0.12.0`, `ModalClient` mounts volumes with `allowBackgroundCommits: true` and exposes `sandbox.reloadVolumes()` but no JavaScript `commit()`: a file written and `fsync`ed in Sandbox A remained unpropagated to an already-running Sandbox B after `6,147.20 ms` without a reload, and reached Sandbox B `1,559.81 ms` after the write when Sandbox B called `reloadVolumes()` before each poll (`4,840.23 ms` to `5,037.77 ms` in `3` other live runs: the wait depends on when Modal's next background commit lands). `brainfs flush` commits atomically to Postgres in `32.96 ms` (`4 KiB` co-located) or `169.83 ms` to `185.50 ms` (cross-country WAN) with immediate `expected_sha256` CAS visibility across every host turn and mounted sandbox.

On `100 x 4 KiB` commits, Linux FUSE3 inside Vercel (`288.97 ms` over `76.96 ms` WAN) finishes faster than the co-located macOS `NFSv3` mount (`334.49 ms` over `< 0.2 ms` loopback); both OS and mount protocol differ here, as Linux FUSE3 tracks dirty inodes in memory while the macOS `NFSv3` path reconciles staged directory state.

Built-in ignore defaults (`node_modules`, `.next`, `target`, `.git/objects/pack/tmp_*`, `.brainfs.tmp.*`, `*.brainfs-conflict`, and macOS `._*` sidecars) and custom `.brainfsignore` rules (such as `dist` or `.cache`) bypass gateway uploads, Postgres storage, and remote hydration, staying purely local inside the mount or sync directory while `brainfs` versions `.git` refs, source files, and configs in Postgres.

### Reproduce these numbers locally

Local Postgres benchmarks need only Docker (when `BRAINFS_BENCH_DATABASE_URL` is unset, the runner starts and cleans up an ephemeral `pgvector/pgvector:pg17` container automatically):

```sh
# 1. Run the standard 5,000-file suite (W1..W9 and B1..B3)
pnpm bench

# 2. Reproduce the 1,000 -> 5,000 -> 25,000 multi-scale table
pnpm bench:scale

# 3. Reproduce the pre-optimization v0.1.0 baseline (7317cd4) vs HEAD A/B tables
node scripts/bench-postgres.mjs --ab --ab-ref 7317cd4 --tree-files 5000
node scripts/bench-postgres.mjs --ab --ab-ref 7317cd4 --tree-files 25000 --scale 0.5

# 4. Compare a feature branch against origin/dev (reports ~1.0x on an unchanged dev checkout)
pnpm bench:ab
```

Cloud sandbox comparison benchmarks support a free local `--dry-run` check; running live suites provisions billable Vercel and Modal sandboxes and requires Docker, `ngrok`, Vercel CLI auth, and Modal credentials:

```sh
# Inspect suites, timeouts, and signal handlers locally without cloud spend
pnpm bench:sandboxes -- --dry-run

# Run the live Modal + Vercel Sandbox read/write benchmark
pnpm bench:sandboxes
```

Because `origin/dev` already includes these storage and shell optimizations, running bare `pnpm bench:ab` on an unchanged `dev` checkout compares `dev` against itself (`~1.0x`). Pass `--ab-ref 7317cd4` whenever you want to reproduce the full speedup over `v0.1.0`. The `--ab` runner prints `W1` through `W9` directly (`fs.readFiles` was added after `7317cd4`); the `B1` row in both A/B tables compares `B1` from `pnpm bench` and `pnpm bench:scale` against the A/B `W3` point-read baseline.

---

## TypeScript SDK, AI tools, and Mount Gateway

### Vercel AI SDK v6 and v7 (`@braingrid/brainfs/ai`)

```ts
import { generateText } from "ai";
import { BrainFs } from "@braingrid/brainfs";
import { createBrainFsTools } from "@braingrid/brainfs/ai";

const fs = await BrainFs.open({
  workspaceId: "kernos",
  databaseUrl: process.env.DATABASE_URL,
  readRoots: ["/"],
  writeRules: {
    allow: ["/src/**"],
    deny: ["/src/generated/**"],
  },
});
const turn = fs.beginTurn({ sessionId: "agent-run-9", turnId: "step-1" });

const response = await generateText({
  model: yourModel,
  tools: createBrainFsTools(turn),
  prompt: "Search /src for hardcoded currency codes and extract them into /src/currencies.ts.",
});

await turn.commit("extract currency constants");
```

### Secret-zero projected tools (`ProjectionProvider::invoke`)

Mount synthetic files or `0555` executables whose handlers run in your host process. Sandboxes and virtual Bash scripts can run `/.tools/lookup_invoice --id INV-9` or `/.tools/lookup_invoice --help` while Stripe or internal credentials remain exclusively on your server:

```ts
const fs = await BrainFs.open({
  workspaceId: "kernos",
  databaseUrl: process.env.DATABASE_URL,
  projections: [
    {
      kind: "tool",
      prefix: "/.tools/lookup_invoice",
      description: "Look up an invoice status from the billing host",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string" } },
      },
      invoke: async (args) => {
        const { id } = args as { id: string };
        const invoice = await fetchInvoiceFromBillingApi(id, process.env.STRIPE_SECRET_KEY);
        return { status: "json", output: { id, paid: invoice.paid } };
      },
    },
  ],
});
```

Full SDK signatures, `dbAdapter` pool sharing, claims, and Next.js gateway route handlers are documented in [docs/sdk.md](docs/sdk.md).

---

## Top five Postgres providers

Every `brainfs` commit acquires a transaction-scoped advisory lock (`pg_advisory_xact_lock(hashtextextended(p_workspace_id, 0))`) inside `app_commit_fs_turn`. Because `pg_advisory_xact_lock` releases automatically when the SQL transaction ends, atomic commits, reads, claims, and hybrid search work cleanly through transaction-mode connection poolers (PgBouncer, Supavisor, Neon PgBouncer, RDS Proxy).

Session-scoped features have one distinction to plan around:

- `LISTEN/NOTIFY` live push requires a direct or session-mode Postgres connection. When your gateway connects through a transaction pooler that blocks `LISTEN`, `brainfs-gateway` continues serving SSE streams seamlessly by polling `fs_commits` above `Last-Event-ID`.
- Serverless hosts that already maintain a `pg.Pool` or Prisma client should pass `dbAdapter` so `brainfs` shares existing connections rather than opening a second pool per function instance.
- Enable `pgvector` (`CREATE EXTENSION IF NOT EXISTS vector;`) and pass `withSearch: true` on `BrainFs.open` to apply `20261206060001_brainfs_search.sql` (`fs_chunks` hybrid `tsvector` + HNSW cosine search with `k = 60` RRF). Without `pgvector`, omit `withSearch` so `migrate: true` applies only the core workspace schema.
- Blobs larger than `256 KiB` require an `objectStore` adapter (`put`, `get`, `delete`) paired with your cloud's object bucket.
- Every store call runs through a workspace-scoped SQL function that filters on `workspace_id`. On Postgres 16+, pass `withRls: true` with `migrate: true` (or `brainfs migrate --with-rls`) to also enable row-level security: the policy `brainfs_workspace_isolation` on the 8 workspace tables, the runtime role `brainfs_app`, and the owner role `brainfs_admin`. A custom query that leaves out a workspace filter then returns 0 rows. RLS stays on once enabled. Without `withRls`, direct table access stays as it is, for single-role and managed Postgres setups that cannot create roles.

### 1. Supabase

Use the Supavisor transaction pooler URL (port `6543`) for Next.js/Vercel serverless `dbAdapter` calls, and pass the direct or session pooler URL (port `5432`) to long-lived `brainfs serve` instances so `LISTEN brainfs_commits` delivers sub-10ms SSE wakeups. Enable `vector` in `Database -> Extensions` or via SQL (`CREATE EXTENSION IF NOT EXISTS vector;`), and pair Supabase Storage S3 compatibility for blobs above `256 KiB`.

```ts
import { S3Client, DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { BrainFs } from "@braingrid/brainfs";
import { Pool } from "pg";

// Port 6543 (Supavisor transaction mode): safe for pg_advisory_xact_lock
const pool = new Pool({ connectionString: process.env.SUPABASE_POOLER_URL, max: 3 });

const s3 = new S3Client({
  region: process.env.SUPABASE_REGION,
  endpoint: `https://${process.env.SUPABASE_PROJECT_REF}.supabase.co/storage/v1/s3`,
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.SUPABASE_S3_ACCESS_KEY_ID ?? "",
    secretAccessKey: process.env.SUPABASE_S3_SECRET_ACCESS_KEY ?? "",
  },
});

export const fs = await BrainFs.open({
  workspaceId: "kernos",
  dbAdapter: {
    connectionString: process.env.SUPABASE_POOLER_URL,
    query: (sql, params) => pool.query(sql, params),
  },
  objectStore: {
    async put(key, bytes) {
      await s3.send(new PutObjectCommand({ Bucket: "brainfs-blobs", Key: key, Body: bytes }));
    },
    async get(key) {
      const out = await s3.send(new GetObjectCommand({ Bucket: "brainfs-blobs", Key: key }));
      return Buffer.from(await out.Body!.transformToByteArray());
    },
    async delete(key) {
      await s3.send(new DeleteObjectCommand({ Bucket: "brainfs-blobs", Key: key }));
    },
  },
});
```

### 2. Neon

Neon provides `-pooler` endpoints (PgBouncer transaction mode) and direct compute endpoints. Point serverless turns at `NEON_POOLER_DATABASE_URL` (`?sslmode=require`) and point long-running `brainfs serve` gateways at `NEON_DIRECT_DATABASE_URL` when you want `LISTEN/NOTIFY` push without polling; keep scale-to-zero awareness in mind if a persistent `LISTEN` socket holds the compute awake. `pgvector` ships pre-installed on every Neon project, and Cloudflare R2 pairs well for `> 256 KiB` blobs with zero egress fees to cloud sandboxes.

```ts
import { BrainFs } from "@braingrid/brainfs";

export const fs = await BrainFs.open({
  workspaceId: "kernos",
  // Pooled endpoint works out of the box with rustls TLS + pg_advisory_xact_lock
  databaseUrl: process.env.NEON_POOLER_DATABASE_URL,
  objectStore: {
    async put(key, bytes) {
      await r2Bucket.put(key, bytes);
    },
    async get(key) {
      const obj = await r2Bucket.get(key);
      if (!obj) throw new Error(`missing R2 blob ${key}`);
      return Buffer.from(await obj.arrayBuffer());
    },
    async delete(key) {
      await r2Bucket.delete(key);
    },
  },
});
```

### 3. AWS Aurora and RDS for PostgreSQL

On Aurora PostgreSQL (15.4+ / 16+ / 17+) and RDS for PostgreSQL, `pgvector` (`0.7+` with HNSW) is supported natively via `CREATE EXTENSION IF NOT EXISTS vector;`. When routing Lambda or ECS tasks through RDS Proxy, transaction-level `pg_advisory_xact_lock` works without pinning proxy connections, whereas `LISTEN/NOTIFY` is blocked by RDS Proxy; point `brainfs serve` at the Aurora writer endpoint if you want `NOTIFY` push, or leave it on RDS Proxy to use `fs_commits` `Last-Event-ID` catch-up. Pair with an S3 bucket in the same region for `> 256 KiB` blobs.

```ts
import { S3Client, DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { BrainFs } from "@braingrid/brainfs";

const s3 = new S3Client({ region: process.env.AWS_REGION ?? "us-east-1" });

export const fs = await BrainFs.open({
  workspaceId: "kernos",
  // Works with either RDS Proxy or the Aurora cluster writer endpoint over rustls
  databaseUrl: process.env.AURORA_POSTGRES_URL,
  objectStore: {
    async put(key, bytes) {
      await s3.send(new PutObjectCommand({ Bucket: process.env.BRAINFS_S3_BUCKET, Key: key, Body: bytes }));
    },
    async get(key) {
      const out = await s3.send(new GetObjectCommand({ Bucket: process.env.BRAINFS_S3_BUCKET, Key: key }));
      return Buffer.from(await out.Body!.transformToByteArray());
    },
    async delete(key) {
      await s3.send(new DeleteObjectCommand({ Bucket: process.env.BRAINFS_S3_BUCKET, Key: key }));
    },
  },
});
```

### 4. Google Cloud SQL and AlloyDB

Cloud SQL for PostgreSQL and AlloyDB both include `vector` (`pgvector`) and support high-throughput advisory locking. When connecting via Cloud SQL Auth Proxy or AlloyDB Auth Proxy over a local Unix socket or loopback TCP (`127.0.0.1:5432`), both `pg_advisory_xact_lock` and `LISTEN/NOTIFY` work directly; if you enable AlloyDB's managed connection pooler in transaction mode, keep `brainfs serve` on the direct proxy port for `LISTEN`. Pair Google Cloud Storage (`@google-cloud/storage`) for blobs larger than `256 KiB`.

```ts
import { Storage } from "@google-cloud/storage";
import { BrainFs } from "@braingrid/brainfs";

const storage = new Storage();
const bucket = storage.bucket(process.env.GCS_BRAINFS_BUCKET ?? "kernos-brainfs");

export const fs = await BrainFs.open({
  workspaceId: "kernos",
  // Loopback Cloud SQL / AlloyDB Auth Proxy connection
  databaseUrl: "postgresql://app_user:secret@127.0.0.1:5432/brainfs",
  objectStore: {
    async put(key, bytes) {
      await bucket.file(key).save(bytes, { resumable: false });
    },
    async get(key) {
      const [bytes] = await bucket.file(key).download();
      return bytes;
    },
    async delete(key) {
      await bucket.file(key).delete({ ignoreNotFound: true });
    },
  },
});
```

### 5. Railway and self-hosted PostgreSQL

For Railway's `pgvector` template or self-hosted Docker/Kubernetes deployments, run `pgvector/pgvector:pg17` so both `app_commit_fs_turn` and HNSW vector indexing are available immediately. Direct TCP connections over Railway's private network (`.railway.internal`) support both `pg_advisory_xact_lock` and `LISTEN/NOTIFY` with zero proxy hops. Pair MinIO, Garage, or Railway's S3-compatible bucket (or `--object-dir` on persistent single-node disks) for `> 256 KiB` blobs.

```sh
# Self-hosted Docker Postgres 17 + pgvector + standalone gateway with local >256 KiB blob store
docker run -d --name brainfs-db \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=brainfs \
  -p 5432:5432 \
  pgvector/pgvector:pg17

brainfs migrate --with-search --database-url "postgresql://postgres:postgres@127.0.0.1:5432/brainfs"

brainfs serve \
  --database-url "postgresql://postgres:postgres@127.0.0.1:5432/brainfs" \
  --object-store-dir /var/lib/brainfs/objects \
  --secret "$BRAINFS_SECRET" \
  --listen 0.0.0.0:7480
```

---

## Top five sandbox providers

Cloud sandbox runtimes differ sharply in how their hypervisor or container sentry exposes `/dev/fuse` and `mount(2)`. `brainfs` handles all three Linux regimes from a single static `musl` binary with zero OS package installs (`apt`/`dnf` `fuse3` is never required):

1. Kernel FUSE3 (`brainfs mount --daemon /workspace`): when `geteuid() == 0` with `CAP_SYS_ADMIN` (Firecracker microVMs), `brainfs` opens `/dev/fuse` and invokes `mount(2)` directly.
2. Unprivileged namespace FUSE3 (`brainfs mount /workspace -- <cmd...>`): when `geteuid() != 0` and `/dev/fuse` + user namespaces are enabled without init-namespace `CAP_SYS_ADMIN`, `brainfs` calls `unshare(CLONE_NEWUSER | CLONE_NEWNS)` and attempts FUSE3 for the child process tree, falling back automatically to `sync --watch` if the container sentry denies FUSE `mount(2)`, and flushes on exit.
3. Automatic watch-sync fallback (`brainfs mount --auto --daemon /workspace`): when a container drops `/dev/fuse` (`ENOENT`), blocks `mount(2)` across independent `exec` sessions (`EPERM`), or omits FUSE (`ENOSYS`), `--auto` transitions transparently to `brainfs sync --watch` (`notify` + CAS commits + SSE `Last-Event-ID`).

### 1. Modal Sandboxes

Modal Sandboxes run on gVisor (`4.19.0-gvisor`). In the initial namespace, `/dev/fuse` is present while `CAP_SYS_ADMIN` is dropped (`mount(2)` returns `EPERM`). Use `brainfs mount /mnt/ws -- <cmd>` for a self-contained single-command build (attempts `unshare(CLONE_NEWUSER | CLONE_NEWNS)` + FUSE3 when `geteuid() != 0` and falls back automatically to `sync --watch` when gVisor's sentry denies FUSE `mount(2)`, flushing on exit), or run `brainfs mount --auto --daemon /workspace` when sharing `/workspace` across multiple sequential `sb.exec` calls.

```ts
import { mintGatewayToken } from "@braingrid/brainfs/gateway";
import { ModalClient } from "modal";

const token = await mintGatewayToken({
  databaseUrl: process.env.DATABASE_URL!,
  signingSecret: process.env.BRAINFS_GATEWAY_SECRET!,
  workspaceId: "kernos",
  sessionId: "modal-sb-1",
});

const modal = new ModalClient();
const app = await modal.apps.fromName("kernos-workers", { createIfMissing: true });
const image = modal.images.fromRegistry("debian:bookworm-slim");

const sb = await modal.sandboxes.create(app, image, {
  timeoutMs: 300_000,
  env: {
    BRAINFS_GATEWAY_URL: "https://gateway.example.com/api/brainfs",
    BRAINFS_TOKEN: token.accessToken,
    BRAINFS_REFRESH_TOKEN: token.refreshToken,
  },
});

try {
  await sb.filesystem.copyFromLocal("./brainfs-linux-x86_64-musl", "/usr/local/bin/brainfs");
  await (await sb.exec(["sh", "-lc", "chmod 0755 /usr/local/bin/brainfs && mkdir -p -m 0777 /mnt/ws"])).wait();

  // Option A: Single-command subshell mount (tries userns FUSE3 when geteuid() != 0, falls back to sync --watch on gVisor EPERM, flushes on exit)
  const oneShot = await sb.exec([
    "su",
    "-s",
    "/bin/sh",
    "nobody",
    "-c",
    "/usr/local/bin/brainfs mount /mnt/ws -- sh -lc 'pytest /mnt/ws/tests && echo ok > /mnt/ws/last-run.txt'",
  ]);
  await oneShot.wait();

  // Option B: Multi-exec persistent workspace (--auto selects sync --watch across execs)
  await (await sb.exec(["/usr/local/bin/brainfs", "mount", "--auto", "--daemon", "/workspace"])).wait();
  await (await sb.exec(["sh", "-lc", "echo 'step 2' >> /workspace/notes.md && brainfs flush /workspace"])).wait();
} finally {
  await sb.stop();
}
```

### 2. Vercel Sandbox

Vercel Sandbox boots dedicated Amazon Linux 2023 Firecracker microVMs (`Linux 6.18+`). Running `brainfs mount --daemon /workspace` with `sudo: true` opens `/dev/fuse` and mounts kernel FUSE3 directly via `mount(2)` (`~320 ms` over WAN, zero `dnf install` steps), while `SessionACL::All` mirrors non-root UID/GID permissions so subsequent unprivileged `sb.runCommand` calls can run `git`, `pnpm`, and compilers directly inside `/workspace`.

```ts
import { Sandbox } from "@vercel/sandbox";
import { mintGatewayToken } from "@braingrid/brainfs/gateway";
import { readFileSync } from "node:fs";

const token = await mintGatewayToken({
  databaseUrl: process.env.DATABASE_URL!,
  signingSecret: process.env.BRAINFS_GATEWAY_SECRET!,
  workspaceId: "kernos",
  sessionId: "vercel-sb-1",
});

const sb = await Sandbox.create({
  timeout: 300_000,
  env: {
    BRAINFS_GATEWAY_URL: "https://gateway.example.com/api/brainfs",
    BRAINFS_TOKEN: token.accessToken,
    BRAINFS_REFRESH_TOKEN: token.refreshToken,
  },
});

try {
  await sb.writeFiles([
    { path: "/tmp/brainfs", content: readFileSync("./brainfs-linux-x86_64-musl"), mode: 0o755 },
  ]);

  // Mount real kernel FUSE3 on /workspace (zero package installs)
  await sb.runCommand({
    cmd: "sh",
    args: ["-lc", "install -m 0755 /tmp/brainfs /usr/local/bin/brainfs && mkdir -p /workspace && brainfs mount --daemon /workspace"],
    sudo: true,
    env: {
      BRAINFS_GATEWAY_URL: "https://gateway.example.com/api/brainfs",
      BRAINFS_TOKEN: token.accessToken,
      BRAINFS_REFRESH_TOKEN: token.refreshToken,
    },
  });

  // Subsequent non-root commands use /workspace as a real POSIX + Git tree
  await sb.runCommand({
    cmd: "sh",
    args: ["-lc", "cd /workspace && pnpm test && git status && brainfs flush /workspace"],
  });
} finally {
  await sb.stop({ blocking: true });
}
```

### 3. E2B

E2B sandboxes run inside Firecracker microVMs with `/dev/fuse` enabled in the guest kernel and `sudo` available to the `user` account. Bake the static `brainfs` binary into your E2B template (or upload it once) and run `sudo -E brainfs mount --daemon /workspace` for kernel FUSE3; if an E2B sandbox is paused and resumed minutes or hours later, `brainfs` automatically rotates its expired `accessToken` via `BRAINFS_REFRESH_TOKEN` and replays missed commits over SSE `Last-Event-ID`.

```ts
import { Sandbox } from "@e2b/code-interpreter";
import { mintGatewayToken } from "@braingrid/brainfs/gateway";

const token = await mintGatewayToken({
  databaseUrl: process.env.DATABASE_URL!,
  signingSecret: process.env.BRAINFS_GATEWAY_SECRET!,
  workspaceId: "kernos",
  sessionId: "e2b-sb-1",
});

const sb = await Sandbox.create("base", {
  envs: {
    BRAINFS_GATEWAY_URL: "https://gateway.example.com/api/brainfs",
    BRAINFS_TOKEN: token.accessToken,
    BRAINFS_REFRESH_TOKEN: token.refreshToken,
  },
});

try {
  await sb.commands.run("sudo -E /usr/local/bin/brainfs mount --auto --daemon /workspace");
  const out = await sb.commands.run("cd /workspace && python3 -m unittest && brainfs flush /workspace");
  console.log(out.stdout);
} finally {
  await sb.kill();
}
```

### 4. Daytona

Daytona workspaces run either in Kata/Sysbox microVM-isolated containers or standard rootless Docker targets depending on runner configuration. Pass `--auto` (`brainfs mount --auto --daemon /workspace`) in Daytona startup hooks so runners that expose `/dev/fuse` get kernel FUSE3 automatically while restricted Docker runners fall back to `sync --watch` without changing your agent code.

```ts
import { Daytona } from "@daytonaio/sdk";
import { mintGatewayToken } from "@braingrid/brainfs/gateway";

const token = await mintGatewayToken({
  databaseUrl: process.env.DATABASE_URL!,
  signingSecret: process.env.BRAINFS_GATEWAY_SECRET!,
  workspaceId: "kernos",
  sessionId: "daytona-ws-1",
});

const daytona = new Daytona();
const sandbox = await daytona.create({
  envVars: {
    BRAINFS_GATEWAY_URL: "https://gateway.example.com/api/brainfs",
    BRAINFS_TOKEN: token.accessToken,
    BRAINFS_REFRESH_TOKEN: token.refreshToken,
  },
});

try {
  await sandbox.process.executeCommand("brainfs mount --auto --daemon /workspace");
  await sandbox.process.executeCommand("cd /workspace && cargo check && brainfs flush /workspace");
} finally {
  await daytona.delete(sandbox);
}
```

### 5. Fly Machines and Sprites

Fly Machines (and Fly Sprites ephemeral VMs) boot full Firecracker guest kernels as `root` (`uid == 0`) with `/dev/fuse` available out of the box and support fast stop/suspend states. Include the static `brainfs` binary in your Machine OCI image, pass `BRAINFS_GATEWAY_URL`, `BRAINFS_TOKEN`, and `BRAINFS_REFRESH_TOKEN` in the Machine `env` spec, and mount `/workspace` directly in your entrypoint before dropping privileges or launching the agent worker.

```ts
import { mintGatewayToken } from "@braingrid/brainfs/gateway";

const token = await mintGatewayToken({
  databaseUrl: process.env.DATABASE_URL!,
  signingSecret: process.env.BRAINFS_GATEWAY_SECRET!,
  workspaceId: "kernos",
  sessionId: "fly-machine-1",
});

await fetch(`https://api.machines.dev/v1/apps/${process.env.FLY_APP_NAME}/machines`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${process.env.FLY_API_TOKEN}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    region: "iad",
    config: {
      image: "registry.fly.io/kernos-agent-runner:latest",
      env: {
        BRAINFS_GATEWAY_URL: "https://gateway.example.com/api/brainfs",
        BRAINFS_TOKEN: token.accessToken,
        BRAINFS_REFRESH_TOKEN: token.refreshToken,
      },
      init: {
        cmd: [
          "/bin/sh",
          "-lc",
          "brainfs mount --daemon /workspace && cd /workspace && node agent-worker.mjs && brainfs flush /workspace",
        ],
      },
      auto_destroy: true,
    },
  }),
});
```

---

## Comparing agent filesystem options

| Capability | `brainfs` | `turso/agentfs` | `vercel-labs/just-bash` + `bash-tool` | `everruns/bashkit` | `openai/mcpfs` | Native sandbox / S3 volumes (`s3fs`, Modal Volumes) |
|---|---|---|---|---|---|---|
| **Primary backing store** | Existing Postgres (`<= 256 KiB` inline + `> 256 KiB` S3/R2/GCS) | Per-agent SQLite / Turso DB file | Ephemeral JS memory or host disk snapshot | Pluggable Rust `FileSystem` trait (in-memory default) | Stateless remote MCP servers | Object bucket (`S3`) or single-provider proprietary volume |
| **Multi-tenant isolation** | Row + advisory-lock scoped `workspace_id` + HMAC ACL tokens, plus opt-in Postgres row-level security (`withRls: true`) | Separate SQLite file / DB per workspace | Process-level JS object isolation | Caller-supplied Rust trait instance | Per-mount daemon instance | Bucket IAM prefixes or per-sandbox volume IDs |
| **Atomic multi-file turn CAS** | Built-in (`app_commit_fs_turn`, `expected_sha256`, idempotency key) | SQLite transactions on single DB | None (immediate mutable writes) | None built-in | None (pass-through tool reads/calls) | Eventual consistency or manual `commit()` without file-level CAS |
| **Rename-aware `.history/` & hybrid search** | Lineage-tracked `.history/` across `mv` + Postgres FTS & `pgvector` RRF | Raw SQLite tables / manual queries | None | None | None | None |
| **Zero-VM virtual Bash for chat turns** | Built-in (`bashkit` + Rust `rg`, `jq`, `awk`, `sed`, `sqlite3`, `xan`, K5 caps) | None (requires external shell/VM) | Pure TypeScript Bash interpreter (`just-bash`) | Pure Rust Bash interpreter (`bashkit`) | None (exposes FUSE/virtio-fs mount only) | None (requires booting a sandbox VM first) |
| **Real OS POSIX mount + `.git` working tree** | Linux FUSE3, Linux `CLONE_NEWUSER`, macOS NFSv3, and `sync --watch` + `.brainfsignore` | Linux FUSE + macOS NFS over local SQLite | None (virtual TS API only) | None | Linux FUSE3 + `virtio-fs` (`fusermount3` + OpenSSL) | Provider-locked or slow on thousands of small `.git` / `node_modules` ops |
| **Sandbox secret isolation** | Rolling gateway tokens + host-executed `ProjectionProvider::invoke` (`0555` `/.tools/*`) | Turso sync token inside VM if remote | Runs in-process with host JS | Custom Rust `Builtin` trait in-process | Host MCP daemon holds tool secrets over `virtio-fs` / FUSE | Sandbox holds bucket credentials or relies on provider-only mounts |

### Architectural trade-offs in depth

- `turso/agentfs`: stores each agent's filesystem and key-value audit trail inside a dedicated SQLite/libSQL database with Linux FUSE and macOS NFS support. That model fits local CLI agents or apps already standardized on Turso per-tenant databases. If your SaaS product already runs on Postgres (Supabase, Neon, RDS, Cloud SQL), introducing a second database engine for workspaces splits transactional backups, tenant provisioning, and `pgvector` search across two systems.
- `vercel-labs/just-bash` + `bash-tool`: gives TypeScript AI SDK apps a fast in-memory Bash interpreter with zero native binaries. Because it lives purely in JS memory without a Postgres CAS schema or OS FUSE/NFS mount, handing the workspace off to a real cloud sandbox for `git`, `cargo`, or `pytest` requires custom file export/import glue and offers no cross-process conflict detection.
- `everruns/bashkit`: provides the sandboxed pure-Rust Bash parser and interpreter that `brainfs-shell` embeds directly. On its own, `bashkit` is an interpreter library rather than a persistent database, Mount Gateway, or POSIX FUSE/NFS daemon; `brainfs` builds the Postgres storage engine, `ripgrep` crate integration, gateway protocol, and OS mounts around it.
- `openai/mcpfs`: pioneered mounting MCP resources and tools into sandboxes over FUSE/`virtio-fs` with open-fd snapshot caching, semaphore budgets, and xattrs. `brainfs` adopts those VFS cache and budget mechanics (`D4`) while dropping OpenSSL for `rustls`, mounting `/dev/fuse` directly without `fusermount3`, adding `--auto` fallback for gVisor/unprivileged containers, and backing regular files with atomic Postgres turns so workspaces persist across VM lifecycles.
- Provider-native volumes and S3 FUSE (`s3fs`, Mountpoint for S3, Modal Volumes): excel at multi-gigabyte ML checkpoints and dataset streaming. They struggle as shared transactional agent workspaces because S3 lacks multi-file Compare-And-Set commits, rename lineage, and sub-10ms small-file metadata turns from serverless functions, while provider-proprietary volumes lock your workspace state to one sandbox vendor.

---

## When not to use brainfs

Pick a simpler or more specialized tool when your workload matches one of these cases:

1. Multi-gigabyte media, video rendering, or ML weight streaming: `brainfs` optimizes for source trees, documents, structured data, and build artifacts (`<= 256 KiB` inline in Postgres, larger blobs content-addressed in S3/R2/GCS). If sandboxes stream 50 GB Parquet shards or PyTorch checkpoints continuously, mount Mountpoint for S3 or a provider volume directly alongside `brainfs`.
2. Ephemeral one-shot browser or serverless prompt transforms: if files never outlive a single HTTP request and never enter a cloud sandbox or multi-turn history, an in-memory `just-bash` or `bashkit` instance avoids database round trips entirely.
3. Single-user local desktop tools with no Postgres server: if your app runs purely offline on a developer's laptop with no backend database, a local directory or SQLite-backed `turso/agentfs` file avoids running Postgres.
4. High-IOPS shared POSIX databases mounted inside the FUSE tree: do not point a production Postgres or RocksDB data directory at `/workspace` over a remote HTTPS Mount Gateway; keep high-frequency local scratch databases or package caches in `.brainfsignore` so they run on native local disk.
5. Hosted Git Smart-HTTP remote servers (`git clone https://...`): `brainfs` supports real `.git` working trees (`git init`, `git status`, `git diff`, `git commit`) inside mounted sandboxes, whereas hosting a multi-tenant Git packfile server belongs to a dedicated Git server.

---

## Documentation

- [Architecture and wire protocol](docs/architecture.md): crate layout, `app_commit_fs_turn` locking, blob GC, VFS snapshot/budget invariants, and gateway endpoints.
- [TypeScript SDK guide](docs/sdk.md): `BrainFs`, `dbAdapter`, `objectStore`, path claims, `ProjectionProvider::invoke`, `@braingrid/brainfs/ai`, and `@braingrid/brainfs/gateway`.
- [CLI reference](docs/cli.md): every `brainfs` subcommand, `--auto` and `-- <cmd>` mount modes, `.brainfsignore`, and `user.brainfs.*` extended attributes.
- [Guarantees](docs/guarantees.md): what brainfs guarantees, what it does not, the test that proves each guarantee, and the POSIX table of the Linux mount.
- [Changelog](docs/changelog.md): release notes in customer language.

## License

[MIT](LICENSE)

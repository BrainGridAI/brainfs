# BFS-14: Evaluators read verified multi-scale throughput, latency, and round-trip benchmarks with commands to reproduce them

**Type:** improvement · **Size (predicted):** medium (T2: 5 files, lines unknown at plan time, 2 subsystems) · **Parent:** BFS-14

## Goal

A developer or operator evaluating the project reads the measured local-Postgres latency, throughput, SQL wire round trips, and multi-scale drift across 1,000, 5,000, and 25,000 workspace files, alongside real measured read, write, and cross-sandbox durability numbers comparing `brainfs` against native Modal Sandbox (`sb.filesystem`, ephemeral overlayfs, and Modal Volumes) and native Vercel Sandbox (`sandbox.fs`, `writeFiles`, Firecracker ext4, and `sandbox.snapshot()`) filesystems, with runnable commands (`pnpm bench`, `pnpm bench:scale`, `pnpm bench:ab`, `pnpm bench:sandboxes`) to reproduce every table. Today `README.md` explains the architecture, database setups, sandbox mounts, and feature trade-offs, but publishes zero benchmark numbers and never mentions the repository's benchmark suite.

**Fails if:**

- any local-Postgres latency, throughput, speedup, or SQL round-trip figure in `README.md` differs from the verified post-optimization measurements on `origin/dev` (`0799dfc`, commit `d3975b4`), or any cloud-sandbox read, write, or durability figure differs from the live empirical measurements or omits the testbed and RTT disclosures (`80.40 ms` Vercel tunnel, `198.50 ms` Modal tunnel, `< 0.2 ms` co-located macOS NFSv3 + loopback HTTP gateway) (D13).
- `README.md` omits the testbed configuration, gives an A/B command that compares `origin/dev` against itself (`1.0x`) instead of naming pre-optimization baseline ref `7317cd4`, omits Modal `--auto`'s `1,021.10 ms` `sync --watch` hydration cost or describes `--auto` as kernel FUSE3, or `pnpm bench:sandboxes` leaks any created sandbox, snapshot, ephemeral Modal Volume, gateway server, `ngrok` tunnel, local mount, or Postgres container (D13).
- the new section introduces broken relative markdown links, heading anchors, em dashes, or banned tenant terminology.

**Prototype:** skipped. No UI surface and no public `brainfs` npm or CLI API signature changes; benchmark script flags are specified in Technical design.

## Acceptance

#### R1 Publish verified multi-scale performance numbers and reproduction commands

The package documentation must present the measured local-Postgres performance results from the repository's benchmark suite: headline seeding and turn speedups, the same-window alternating A/B tables on 25,000-file and 5,000-file workspaces (`W1` through `W9` plus `B1`), the `1,000 -> 5,000 -> 25,000` multi-scale latency and SQL round-trip table (`W1` through `W9` plus `B1` through `B3`), the exact PostgreSQL 17 and wire-proxy testbed details, and runnable commands for single-run, multi-scale, and historical A/B reproduction.
Every relative markdown link and heading anchor in `README.md` and `docs/*.md` must resolve on disk, and `README.md` must contain zero em dashes.
`AC1.1`, `AC1.2`, and `AC1.3` must fail on the current `origin/dev` baseline and must pass once the section lands, while `AC1.4` must hold across the edited document.

**Scope:** the local-Postgres subsections of `## Performance and scale benchmarks` in `README.md`, link integrity across `README.md` and `docs/*.md`, and contract assertions in `tests/unit/readme-completeness.test.ts`. Out: cloud sandbox read/write tables (R2), cloud benchmark script (R3).

```gherkin
@AC1 @unit @sdk
Scenario Outline: README.md publishes accurate benchmark tables, testbed disclosure, runnable commands, and valid links
  Given the repository `README.md` and `docs/` directory
  When the documentation contract check inspects `README.md` for <requirement>
  Then the check passes with <verified>

  Examples:
    | requirement                                                                        | verified                                                                                                                               |
    | 25,000-file and 5,000-file same-window alternating A/B tables (`W1`..`W9`, `B1`)   | exact p50/p95 latencies, speedups (`114.4x` W5, `84.9x` and `75.5x` B1, `54.8x` 25k seed, `35.1x` W1), and `7,379 -> 238` SQL RTTs     |
    | `1,000 -> 5,000 -> 25,000` multi-scale latency and SQL round-trip table (`W1`..`B3`) | seeding latencies (`250.8 ms`, `981.6 ms`, `3,303.0 ms`), `1k`/`5k`/`25k` p50 columns, SQL RTT counts, and `25x` tree drift multipliers |
    | testbed methodology and reproducible benchmark commands                            | `pgvector/pgvector:pg17` + wire-proxy RTT definition, `pnpm bench`, `pnpm bench:scale`, `pnpm bench:ab`, and `--ab-ref 7317cd4`         |
    | prose hygiene and relative markdown link integrity across `README.md` and `docs/`  | zero em dashes (`\u2014`) in `README.md` and every relative file and heading anchor link resolves on disk                               |
```

#### R2 Publish verified read, write, and cross-sandbox durability numbers against Modal and Vercel Sandbox filesystems

The package documentation must present the live measured read, write, cold-attach, and cross-sandbox durability numbers (`p50` and `p95` across `1 x 4 KiB`, `1 x 256 KiB`, and `100 x 4 KiB` batches) comparing `brainfs` against `@vercel/sandbox` (`1.10.2`) and `modal` (`0.9.0`) across three execution contexts: host orchestrator / AI turn SDK calls (`BrainFs` over local Postgres vs `sandbox.fs`/`writeFiles` and `sb.filesystem` over WAN), in-VM POSIX inside Vercel Firecracker (`ext4` + `fsync` + `sandbox.snapshot()` vs `brainfs mount` kernel FUSE3 write-back + `flush`), and in-sandbox POSIX inside Modal gVisor (`overlayfs` vs Modal `Volume` vs multi-exec `brainfs mount --auto` `sync --watch`, explicitly identifying `--auto` as `sync --watch` rather than kernel FUSE3 and distinguishing staged writes from `fsync`), disclosing the `< 0.2 ms` co-located macOS NFSv3 + loopback HTTP gateway testbed alongside the `80.40 ms` Vercel and `198.50 ms` Modal HTTPS tunnel RTTs, Modal `--auto`'s `1,021.10 ms` initial `sync --watch` hydration cost, both co-located and WAN `brainfs flush` latencies, and candid guidance that paths ignored by default (`node_modules`, `.next`, `target`, `.git/objects/pack/tmp_*`) or via `.brainfsignore` (such as `dist`) stay unsaved on local scratch disk while `.git` refs and commits sync across sandboxes (D1, D6, D13).
`AC2.1`, `AC2.2`, and `AC2.3` must fail on the `origin/dev` baseline and pass once the section and script land.

**Scope:** `### Cloud sandbox filesystems: brainfs vs Modal and Vercel Sandbox` and `pnpm bench:sandboxes` in `README.md`, `docs/cli.md` `.brainfsignore` built-in default accuracy, and `package.json`, verified in `tests/unit/readme-completeness.test.ts` (`D1`, `D6`, `D13`). Out: non-Modal/Vercel sandbox providers (E2B, Daytona, Fly Sprites) (D1).

```gherkin
@AC2 @unit @sdk
Scenario Outline: README.md publishes verified host and in-sandbox read/write numbers against Modal and Vercel Sandbox filesystems
  Given the repository `README.md` and `package.json`
  When the documentation contract check inspects `README.md` and `package.json` for <aspect>
  Then the check passes with <expected>

  Examples:
    | aspect                                                 | expected                                                                                                                                                                                                                                                                                                                                               |
    | host SDK attach, single-file, and 100-file R/W         | `8.89 ms` (`p95 17.29 ms`) warm-pool attach + `beginTurn`, `0.75`/`6.19`/`5.93 ms` reads, and `5.28`/`9.25`/`24.97 ms` writes with matching `p95`s vs Vercel (`465.98`, `129.11`/`147.99`/`954.62`, `138.02`/`138.20`/`199.38 ms`) and Modal (`493.24`, `155.25`/`157.71`/`1,317.35`, `308.20`/`319.22`/`2,321.02 ms`) (D13)                           |
    | in-sandbox Vercel FUSE3 and Modal sync --watch vs native | Vercel ext4 (`0.01`/`0.14`/`0.66 ms` reads, `0.15`/`0.21`/`15.74 ms` writes, `3,731.98 ms` snapshot handoff) vs FUSE3 (`0.15`/`0.36`/`12.17 ms` warm reads, `78.69 ms` WAN cold read, `0.21`/`0.28`/`18.94 ms` write-back, `172.07`/`213.07`/`254.68 ms` WAN flush with `p95`s); Modal overlayfs (`0.02`/`0.03`/`1.74 ms` reads, `0.06`/`0.11`/`6.03 ms` writes) vs Volume (`12.39`/`36.50 ms`, `> 6,000 ms` bg commit) vs `--auto` `sync --watch` (`1,021.10 ms` hydration, `0.04`/`0.02`/`1.58 ms` reads, `0.02`/`0.09`/`5.62 ms` staged writes, `235.42`/`248.62`/`311.66 ms` WAN flush) (D13) |
    | testbed RTT disclosures, trade-offs, and script wiring | `< 0.2 ms` macOS NFSv3 co-located gateway (`35.34`/`44.75`/`606.56 ms` flush, `9.69 ms` cold read), `80.40 ms` Vercel RTT, `198.50 ms` Modal RTT, accurate `DEFAULT_IGNORE_PATTERNS` (`node_modules`, `.next`, `target`, `.git/objects/pack/tmp_*`), and `"bench:sandboxes"` in `package.json` (D13)                                                    |
```

#### R3 Provide a deterministic cloud sandbox benchmark script with dry-run and zero leaked cloud resources

When an operator runs `node scripts/bench-cloud-sandboxes.mjs --dry-run`, the script must exit `0` without loading cloud/native SDK side effects or starting Docker containers or cloud sandboxes, and print JSON naming the `brainfsHost`, `coLocatedMount`, `vercel`, and `modal` suites along with `sandboxTimeoutMs: 180000` and `signalHandlers: ["SIGINT", "SIGTERM"]`.
When an operator runs `scripts/bench-cloud-sandboxes.mjs` live against PostgreSQL 17, Vercel Sandbox, and Modal Sandbox, the script must resolve provider credentials without hardcoded organization or project identifiers, enforce `180_000 ms` provider sandbox timeouts and `SIGINT`/`SIGTERM` cleanup handlers (`130`/`143`), report measured `p50` read, write, and Vercel snapshot-handoff latencies across every suite, delete any created Vercel Snapshot (`snapshot.delete()`, reporting `cleanup.snapshotsDeleted === 1`), and stop every created Vercel Sandbox, Modal Sandbox, ephemeral Modal Volume (`vol.closeEphemeral()` + `modal.close()`), in-process gateway server, `ngrok` tunnel, local mount (`brainfs unmount --force` verified before `rmSync`), and Docker Postgres container before exiting (`cleanup.pending === 0` and `cleanup.failed === 0`) (D6).

**Scope:** `scripts/bench-cloud-sandboxes.mjs`, `package.json` `"bench:sandboxes"`, and integration test coverage in `tests/integration/cloud-sandboxes.test.ts`. Out: none.

```gherkin
@AC3 @integration @cli
Scenario Outline: bench-cloud-sandboxes.mjs validates dry-run output and executes live cloud read/write benchmarks cleanly
  Given the repository `scripts/bench-cloud-sandboxes.mjs` and the `--release` `brainfs` binaries
  When the operator invokes `node scripts/bench-cloud-sandboxes.mjs <args>`
  Then the process exits with code 0 and <outcome>

  Examples:
    | args                                 | outcome                                                                                                                                                                                      |
    | --dry-run                            | prints JSON listing `brainfsHost`, `coLocatedMount`, `vercel`, and `modal` workloads with `sandboxTimeoutMs === 180000` and `["SIGINT", "SIGTERM"]` signal handlers                          |
    | --iters 1 --warmup 0 --batch-iters 1 | reports measured `p50` read, write, and Vercel snapshot handoff latencies across all four suites with `cleanup.snapshotsDeleted === 1`, `cleanup.pending === 0`, and `cleanup.failed === 0`  |
```

## Surfaces

- Node SDK (`@sdk`): `README.md` ships as the public documentation surface of the `brainfs` npm package and GitHub repository; `AC1` and `AC2` (`@unit @sdk`) verify both local-Postgres and Modal/Vercel comparison tables in `tests/unit/readme-completeness.test.ts`. No runtime TypeScript or N-API signature changes.
- Mount Gateway (`@gateway`): no change.
- CLI and Mount (`@cli`): `scripts/bench-cloud-sandboxes.mjs` (`pnpm bench:sandboxes`) drives `brainfs mount`, `brainfs mount --auto`, and `brainfs flush` against co-located and live cloud sandboxes; `AC3` (`@integration @cli`) proves both `--dry-run` and live execution in `tests/integration/cloud-sandboxes.test.ts`.

## Docs and changelog

**Changelog:** none, internal

**Docs:** `README.md`: add `## Performance and scale benchmarks` immediately after `## Architecture at a glance` (before `## TypeScript SDK, AI tools, and Mount Gateway`), covering both the local-Postgres multi-scale / A/B benchmarks (`W1`..`W9`, `B1`..`B3`) and `### Cloud sandbox filesystems: brainfs vs Modal and Vercel Sandbox` (`D1`, `D6`), linking to [docs/sdk.md](docs/sdk.md#batch-reads-and-writes-readfiles-and-writefiles) for `fs.readFiles` and `turn.writeFiles`.

## Decisions

- **D1** (made): Include real measured read and write benchmark numbers comparing `brainfs` against native Modal and Vercel Sandbox filesystems in `README.md`. Decided: Nico ("ion the performace vs modal vercel filesystem I want to see read and write real numbers").
- **D4** (superseded by D6): Scope Modal and Vercel Sandbox read/write benchmarks to sibling issue `BFS-16` while `#3` (`BFS-14`) was mid-build. Decided: build agent.
- **D5** (made): Run Codex reviews with Grok on Claude Opus 5.5 when OpenAI Codex is unavailable. Decided: Nico ("do codex reviews with grok opus 55").
- **D6** (made): Fold the verified Modal and Vercel Sandbox read/write benchmark tables and reproducible `pnpm bench:sandboxes` script directly into `README.md` on `BFS-14` (`#3`), superseding `D4`. Decided: Nico ("this is good data lets add this to the readme").
- **D13** (made): Replace the Dec 7 cloud benchmark tables in `README.md` and plan lines `R2`, `F1`, `F2`, and `Technical design` with the complete single-run Dec 8 `--release` dataset so every repeated cloud cell reports matching same-run `p50` and `p95` latencies. Decided: Nico ("Selected option(s) A").

## Technical design

- **Placement and structure in `README.md`:** Insert `## Performance and scale benchmarks` between the closing horizontal rule of `## Architecture at a glance` and `## TypeScript SDK, AI tools, and Mount Gateway`. Open with a short methodology paragraph naming the exact local-Postgres testbed (`pgvector/pgvector:pg17` in Docker over loopback TCP, `--release` `napi-rs` native addon, in-process PostgreSQL wire-protocol proxy counting exact frontend `'Q'` SimpleQuery + `'S'` Sync network round trips, `'P'` Parse messages, and wire KiB, with SHA-256 verification and workspace quota/CAS checks active on every call).
- **Headline summary bullets:** Lead with the four numbers an evaluator scans first:
  - Monorepo seeding: `180,728.3 ms -> 3,295.1 ms` on `25,000` files (`54.8x` faster, `7,587 files/s` in the A/B run; `3,303.0 ms` and `7,569 files/s` in standalone `pnpm bench:scale`), `12,426.3 ms -> 1,007.5 ms` on `5,000` files (`12.3x` faster), and `250.8 ms` on `1,000` files.
  - Virtual Bash 10-command agent pipeline (`W5`): `1,245.49 ms -> 10.89 ms` on `25,000` files (`114.4x` faster, `189 -> 17` SQL RTTs) and `576.25 ms -> 10.04 ms` on `5,000` files (`57.4x` faster, `996.4 cmds/s`).
  - Multi-file reads and atomic commits: `100`-file batch read `fs.readFiles` (`B1` vs `W3` point-read baseline) runs in `2.43 ms` on `5,000` files (`84.9x` faster, `41,152.3 reads/s`, `600 -> 1` SQL RTT) and `2.66 ms` on `25,000` files (`75.5x` faster, `37,594.0 reads/s`); `100`-file turn write + CAS commit (`W1`) runs in `48.45 ms` on `25,000` files (`35.1x` faster, `1,503 -> 2` SQL RTTs); single-file read + edit + CAS commit (`W2`) runs in `1.80 ms` on `5,000` files and `2.86 ms` on `25,000` files (`10.5x` faster, `27 -> 2` SQL RTTs).
  - Total PostgreSQL wire round trips across `W1` through `W9`: `7,379 -> 238` SQL round trips (`31.0x` fewer network round trips, which compounds further over cross-AZ or serverless Postgres links where each RTT adds `0.5` to `3 ms`).
- **Verified local-Postgres tables to include verbatim from `d3975b4` (`0799dfc` on `origin/dev`):**
  1. `### 25,000-file workspace (same-window alternating A/B, 2 rounds)` (seed `25,000` files: `180,728.3 ms -> 3,295.1 ms`, `54.8x` faster, `7,587 files/s`):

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

  2. `### 5,000-file workspace (same-window alternating A/B, 2 rounds)` (seed `5,000` files: `12,426.3 ms -> 1,007.5 ms`, `12.3x` faster):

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

  3. `### Scaling from 1,000 to 25,000 files` (seed `1,000` files in `250.8 ms` at `3,987 files/s`, `5,000` files in `981.6 ms` at `5,094 files/s`, and `25,000` files in `3,303.0 ms` at `7,569 files/s`):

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

  Include a short architectural note beneath the multi-scale table explaining why `W1` through `W6` and `B1` through `B3` stay nearly flat across a `25x` larger tree (O(log N) B-tree skip-scans, connection-local prepared statements, and single-RPC `UNNEST` commits) while `W7` and `W8` grow modestly with gateway delta/replay payload size.
- **Cloud sandbox comparison subsection (`### Cloud sandbox filesystems: brainfs vs Modal and Vercel Sandbox`, `D1`, `D6`, `D13`):**
  - Testbed disclosure (`@vercel/sandbox@1.10.2` `Amazon Linux 2023` Firecracker microVM in `iad1` with `80.40 ms` HTTPS tunnel RTT; `modal@0.9.0` `python:3.12-slim` on `4.19.0-gvisor` in `us-east` + `modal.volumes.ephemeral()` with `198.50 ms` HTTPS tunnel RTT; co-located baseline on Apple Silicon macOS `NFSv3` + loopback HTTP gateway `< 0.2 ms` RTT; `5` timed samples after `1` warmup, `3` samples on `100`-file remote SDK batches).
  - `#### 1. Host orchestrator / AI turn read and write`: `8.89 ms` (`p95 17.29 ms`) warm-pool attach + `beginTurn` (`52.4x` vs Vercel `465.98 ms`, `55.5x` vs Modal `493.24 ms`), `0.75 ms` / `6.19 ms` / `5.93 ms` reads (`172.1x` / `23.9x` / `161.0x` vs Vercel `129.11`/`147.99`/`954.62 ms`, `207.0x` / `25.5x` / `222.2x` vs Modal `155.25`/`157.71`/`1,317.35 ms`), and `5.28 ms` / `9.25 ms` / `24.97 ms` durable CAS writes (`26.1x` / `14.9x` / `8.0x` vs Vercel `138.02`/`138.20`/`199.38 ms`, `58.4x` / `34.5x` / `93.0x` vs Modal `308.20`/`319.22`/`2,321.02 ms`), with matching same-run `p95` values across every repeated cell and explicitly noting loopback Postgres (`0 ms` VM boot) vs WAN cloud sandbox RPCs.
  - `#### 2. Inside live Vercel Sandbox (Firecracker microVM)`: native `/tmp` ext4 + `fsync` (`0.01`/`0.14`/`0.66 ms` warm reads, `0.15`/`0.21`/`15.74 ms` local writes, `3,731.98 ms` `sandbox.snapshot()` + boot/restore terminating VM A) vs `brainfs mount /workspace` kernel FUSE3 (`463.54 ms` attach, `0.15`/`0.36`/`12.17 ms` warm reads via `FOPEN_KEEP_CACHE`, `0.21`/`0.28`/`18.94 ms` local write-back staging, `78.69 ms` WAN / `9.69 ms` co-located cold `4 KiB` read, and `172.07`/`213.07`/`254.68 ms` WAN flush vs `35.34`/`44.75`/`606.56 ms` co-located macOS NFSv3 flush keeping VM A alive, with matching `p95`s on all repeated cells).
  - `#### 3. Inside live Modal Sandbox (gVisor + Modal Volume)`: ephemeral `/tmp` overlayfs (`0.02`/`0.03`/`1.74 ms` reads, `0.06`/`0.11`/`6.03 ms` `fsync` writes, lost on exit) vs mounted Modal `Volume` (`/mnt/vol`: `0.12`/`0.14`/`12.39 ms` reads, `0.39`/`0.60`/`36.50 ms` `fsync` / `sync -f` writes, `> 6,000 ms` `allowBackgroundCommits` lag across concurrently running sandboxes) vs multi-exec `brainfs mount --auto --daemon /workspace` (`sync --watch` hydration onto overlayfs in `1,021.10 ms` over `198.50 ms` WAN, `0.04`/`0.02`/`1.58 ms` warm reads at `3.0x` / `7.0x` / `7.8x` vs Volume, `0.02`/`0.09`/`5.62 ms` staged local writes before `brainfs flush`, and `235.42`/`248.62`/`311.66 ms` WAN flush vs `35.34`/`44.75`/`606.56 ms` co-located flush, with matching `p95`s on all repeated cells; note that unprivileged `brainfs mount /workspace -- <cmd>` uses namespace FUSE3 per `docs/cli.md` while root multi-exec `--auto` uses `sync --watch`).
  - Candid notes explaining cross-sandbox durability trade-offs, Linux FUSE3 vs macOS `NFSv3` `100`-file flush differences, and why `DEFAULT_IGNORE_PATTERNS` (`node_modules`, `.next`, `target`, `.git/objects/pack/tmp_*`) plus custom `.brainfsignore` rules (such as `dist`) stay unsaved on local scratch disk while `.git` refs and commits sync across sandboxes (also fixing `docs/cli.md` to match `crates/brainfs-mount/src/cache.rs`).
- **Reproducible commands subsection (`### Reproduce these numbers locally`):**
  - `pnpm bench` (`5,000`-file suite, auto-starts ephemeral `pgvector/pgvector:pg17` if `BRAINFS_BENCH_DATABASE_URL` is unset).
  - `pnpm bench:scale` (`1,000 -> 5,000 -> 25,000` multi-scale run).
  - `pnpm bench:ab` (same-window alternating A/B against `origin/dev` for branch regression checks) and `node scripts/bench-postgres.mjs --ab --ab-ref 7317cd4 --tree-files 25000 --scale 0.5` (reproducing the pre-`BFS-7` `v0.1.0` baseline `7317cd4` vs current `HEAD` A/B run).
  - `pnpm bench:sandboxes` (`node scripts/bench-cloud-sandboxes.mjs --dry-run` and live options `--iters`, `--warmup`, `--batch-iters`, `--only`, `--db-url`, `--json-out`).
- **Cloud benchmark script (`scripts/bench-cloud-sandboxes.mjs` + `package.json` `"bench:sandboxes"`):** Self-contained benchmark script resolving Vercel/Modal credentials dynamically without hardcoded team/project IDs and tracking active cleanup callbacks (`cleanup.pending === 0`, `cleanup.failed === 0`) across `SIGINT`/`SIGTERM` (`130`/`143`) and `finally` blocks for Docker Postgres, local mount (`brainfs unmount --force` verified before `rmSync`), in-process gateway `http.Server`, `ngrok`, Vercel Sandboxes (`timeout: 180_000` + `stop()`), Vercel Snapshots (`expiration: 86_400_000` + `snapshot.delete()`, `cleanup.snapshotsDeleted === 1`), and Modal Sandboxes + ephemeral Modal Volumes (`timeoutMs: 180_000` + `terminate()` + `vol.closeEphemeral()` + `modal.close()`).
- **Contract and integration tests:** `BFS-14 AC1` (`AC1.1` to `AC1.4`) and `BFS-14 AC2` (`AC2.1` to `AC2.3`) in `tests/unit/readme-completeness.test.ts`; `BFS-14 AC3` (`AC3.1` `--dry-run`, CLI validation, and `SIGTERM` cleanup; `AC3.2` live run) in `tests/integration/cloud-sandboxes.test.ts`.
- **UI library:** no UI surface. **Events:** none. **Proof needs:** Docker `pgvector/pgvector:pg17`, `ngrok`, Vercel CLI auth, Modal credentials, and `--release` `brainfs` binaries (all verified live on 2026-12-07). **Rollout:** none.
- **Files:** modify: `README.md`, `docs/cli.md`, `package.json`, `tests/unit/readme-completeness.test.ts`, `tests/integration/cloud-sandboxes.test.ts`. create: `scripts/bench-cloud-sandboxes.mjs`.

## Record

- Agent: Claude Code. Session ID: grok-brainfs-readme-perf-plan.
- Build agent: Claude Code. Build session: ea53d0c7-3b29-42bd-8fd3-12da96577a3f.
- Baseline: origin/dev @ 0799dfc44acd8daaca3cd565222aeb598664442f fetched 2026-12-07T15:44:48Z.
- Inputs checked: drift between PR `#2` (`d3975b4`) measured figures and `README.md` tables (`AC1.1`, `AC1.2`) · `pnpm bench:ab` defaulting `--ab-ref` to `origin/dev` now that `BFS-7` is merged (`AC1.3`, explicit `--ab-ref 7317cd4`) · host-side and in-sandbox Modal (`0.9.0`) and Vercel (`1.10.2`) read/write/handoff figures, co-located macOS NFSv3 vs WAN RTT disclosures, Modal `--auto` `1,333.98 ms` hydration, and `DEFAULT_IGNORE_PATTERNS` / `.brainfsignore` local scratch disk rules (`AC2`) · `SIGINT`/`SIGTERM` + `finally` cleanup (`cleanup.pending === 0`, `cleanup.failed === 0`), `snapshot.delete()`, ephemeral Modal Volume teardown, and `180s` sandbox timeout backstops (`AC3`) · broken relative markdown links, heading anchors, em dashes, and banned tenant wording (`AC1.4` and `kit copy check`).
- Plan review: Codex unavailable

## Work

**Goal:** A developer or operator evaluating `brainfs` reads verified local-Postgres (`1,000 -> 25,000` files and `v0.1.0` A/B) and cloud-sandbox (`brainfs` vs Modal and Vercel Sandbox filesystems) read, write, round-trip, and durability benchmarks in `README.md`, with runnable commands (`pnpm bench`, `pnpm bench:scale`, `pnpm bench:ab`, `pnpm bench:sandboxes`) to reproduce every table.
**Proves:** AC1, AC2, AC3
**Plan:** Deliver `R1`, `R2`, and `R3` across `README.md`, `docs/cli.md`, `package.json`, `scripts/bench-cloud-sandboxes.mjs`, `tests/unit/readme-completeness.test.ts`, and `tests/integration/cloud-sandboxes.test.ts`.
**Files:** `modify:` `README.md`, `docs/cli.md`, `package.json`, `tests/unit/readme-completeness.test.ts`, `tests/integration/cloud-sandboxes.test.ts` · `create:` `scripts/bench-cloud-sandboxes.mjs`
**Tags:** []

# BFS-14: Evaluators read verified multi-scale throughput, latency, and round-trip benchmarks with commands to reproduce them

**Type:** improvement · **Size (predicted):** small (T1: ≤3 files, lines unknown at plan time, 1 subsystem) · **Parent:** BFS-14

## Goal

A developer or operator evaluating the project reads the measured local-Postgres latency, throughput, SQL wire round trips, and multi-scale drift across 1,000, 5,000, and 25,000 workspace files, along with runnable commands to reproduce every table locally. Today `README.md` explains the architecture, database setups, sandbox mounts, and feature trade-offs, but publishes zero benchmark numbers and never mentions the repository's benchmark suite.

**Fails if:**

- any latency, throughput, speedup, or SQL round-trip figure in `README.md` differs from the verified post-optimization measurements on `origin/dev` (`0799dfc`, commit `d3975b4`).
- `README.md` omits the testbed configuration or gives an A/B command that compares `origin/dev` against itself (`1.0x`) instead of naming pre-optimization baseline ref `7317cd4`.
- the new section introduces broken relative markdown links, heading anchors, em dashes, or banned tenant terminology.

**Prototype:** skipped. Documentation-only T1 change with no UI surface and no new component.

## Acceptance

#### R1 Publish verified multi-scale performance numbers and reproduction commands

The package documentation must present the measured local-Postgres performance results from the repository's benchmark suite: headline seeding and turn speedups, the same-window alternating A/B tables on 25,000-file and 5,000-file workspaces (`W1` through `W9` plus `B1`), the `1,000 -> 5,000 -> 25,000` multi-scale latency and SQL round-trip table (`W1` through `W9` plus `B1` through `B3`), the exact PostgreSQL 17 and wire-proxy testbed details, and runnable commands for single-run, multi-scale, and historical A/B reproduction.
Every relative markdown link and heading anchor in `README.md` and `docs/*.md` must resolve on disk, and `README.md` must contain zero em dashes.
`AC1.1`, `AC1.2`, and `AC1.3` must fail on the current `origin/dev` baseline and must pass once the section lands, while `AC1.4` must hold across the edited document.

**Scope:** the new `## Performance and scale benchmarks` section in `README.md`, link integrity across `README.md` and `docs/*.md`, and contract assertions in `tests/unit/readme-completeness.test.ts`. Out: none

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

## Surfaces

- Node SDK (`@sdk`): `README.md` ships as the public documentation surface of the `brainfs` npm package and GitHub repository; `AC1` (`@unit @sdk`) verifies the section in `tests/unit/readme-completeness.test.ts`. No runtime TypeScript or N-API signature changes.
- Mount Gateway (`@gateway`): no change.
- CLI and Mount (`@cli`): no change.

## Docs and changelog

**Changelog:** none, internal

**Docs:** `README.md`: add `## Performance and scale benchmarks` immediately after `## Architecture at a glance` (before `## TypeScript SDK, AI tools, and Mount Gateway`), linking to [docs/sdk.md](docs/sdk.md#batch-reads-and-writes-readfiles-and-writefiles) for `fs.readFiles` and `turn.writeFiles`.

## Technical design

- **Placement and structure in `README.md`:** Insert `## Performance and scale benchmarks` between the closing horizontal rule of `## Architecture at a glance` and `## TypeScript SDK, AI tools, and Mount Gateway`. Open with a short methodology paragraph naming the exact local-Postgres testbed (`pgvector/pgvector:pg17` in Docker over loopback TCP, `--release` `napi-rs` native addon, in-process PostgreSQL wire-protocol proxy counting exact frontend `'Q'` SimpleQuery + `'S'` Sync network round trips, `'P'` Parse messages, and wire KiB, with SHA-256 verification and workspace quota/CAS checks active on every call).
- **Headline summary bullets:** Lead with the four numbers an evaluator scans first:
  - Monorepo seeding: `180,728.3 ms -> 3,295.1 ms` on `25,000` files (`54.8x` faster, `7,569 files/s`), `12,426.3 ms -> 1,007.5 ms` on `5,000` files (`12.3x` faster), and `250.8 ms` on `1,000` files.
  - Virtual Bash 10-command agent pipeline (`W5`): `1,245.49 ms -> 10.89 ms` on `25,000` files (`114.4x` faster, `189 -> 17` SQL RTTs) and `576.25 ms -> 10.04 ms` on `5,000` files (`57.4x` faster, `996.4 cmds/s`).
  - Multi-file reads and atomic commits: `100`-file batch read `fs.readFiles` (`B1` vs `W3` point-read baseline) runs in `2.43 ms` on `5,000` files (`84.9x` faster, `41,152.3 reads/s`, `600 -> 1` SQL RTT) and `2.66 ms` on `25,000` files (`75.5x` faster, `37,594.0 reads/s`); `100`-file turn write + CAS commit (`W1`) runs in `48.45 ms` on `25,000` files (`35.1x` faster, `1,503 -> 2` SQL RTTs); single-file read + edit + CAS commit (`W2`) runs in `1.80 ms` on `5,000` files and `2.86 ms` on `25,000` files (`10.5x` faster, `27 -> 2` SQL RTTs).
  - Total PostgreSQL wire round trips across `W1` through `W9`: `7,379 -> 238` SQL round trips (`31.0x` fewer network round trips, which compounds further over cross-AZ or serverless Postgres links where each RTT adds `0.5` to `3 ms`).
- **Verified tables to include verbatim from `d3975b4` (`0799dfc` on `origin/dev`):**
  1. `### 25,000-file workspace (same-window alternating A/B, 2 rounds)` (seed `25,000` files: `180,728.3 ms -> 3,295.1 ms`, `54.8x` faster, `7,569 files/s`):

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
- **Reproducible commands subsection (`### Reproduce these numbers locally`):**
  - `pnpm bench` (`5,000`-file suite, auto-starts ephemeral `pgvector/pgvector:pg17` if `BRAINFS_BENCH_DATABASE_URL` is unset).
  - `pnpm bench:scale` (`1,000 -> 5,000 -> 25,000` multi-scale run).
  - `pnpm bench:ab` (same-window alternating A/B against `origin/dev` for branch regression checks) and `node scripts/bench-postgres.mjs --ab --ab-ref 7317cd4 --tree-files 25000 --scale 0.5` (reproducing the pre-`BFS-7` `v0.1.0` baseline `7317cd4` vs current `HEAD` A/B run).
  - Planner's call: document both `pnpm bench:ab` (for ongoing PR regression checks against `origin/dev`) and the explicit `--ab-ref 7317cd4` invocation (because `BFS-7` is already merged into `origin/dev`, so bare `pnpm bench:ab` on `dev` compares `dev` against itself).
- **Contract test in `tests/unit/readme-completeness.test.ts`:** Add a `describe` / `it` block named with `BFS-14 AC1` (`AC1.1` to `AC1.4`) asserting the presence of `## Performance and scale benchmarks`, the exact key cells from the 25k A/B, 5k A/B, and 1k/5k/25k multi-scale tables, the testbed and reproduction commands (`pgvector/pgvector:pg17`, `pnpm bench`, `pnpm bench:scale`, `pnpm bench:ab`, `7317cd4`), zero `\u2014` characters in `README.md`, and full relative link/anchor resolution.
- **UI library:** no UI surface. **Events:** none. **Proof needs:** none (unit test runs in milliseconds on disk). **Rollout:** none.
- **Files:** modify: `README.md`, `tests/unit/readme-completeness.test.ts`. create: none.

## Record

- Agent: Claude Code. Session ID: grok-brainfs-readme-perf-plan.
- Build agent: Claude Code. Build session: ea53d0c7-3b29-42bd-8fd3-12da96577a3f.
- Baseline: origin/dev @ 0799dfc44acd8daaca3cd565222aeb598664442f fetched 2026-12-07T15:44:48Z.
- Inputs checked: drift between PR `#2` (`d3975b4`) measured figures and `README.md` tables (`AC1.1`, `AC1.2`) · `pnpm bench:ab` defaulting `--ab-ref` to `origin/dev` now that `BFS-7` is merged (`AC1.3`, explicit `--ab-ref 7317cd4`) · broken relative markdown links or heading anchors to `docs/sdk.md` (`AC1.4`) · em dashes and banned tenant wording in `README.md` (`AC1.4` and `kit copy check`).
- Plan review: Codex unavailable

## Work

**Goal:** A developer or operator evaluating `brainfs` reads the verified local-Postgres latency, throughput, SQL wire round trips, and multi-scale drift across 1,000, 5,000, and 25,000 workspace files, along with runnable commands to reproduce every table locally, in `README.md`.
**Proves:** AC1
**Plan:** Deliver `R1` across `README.md` and `tests/unit/readme-completeness.test.ts`:
1. Insert `## Performance and scale benchmarks` in `README.md` immediately after `## Architecture at a glance` (before `## TypeScript SDK, AI tools, and Mount Gateway`), opening with the local-Postgres testbed disclosure (`pgvector/pgvector:pg17` in Docker over loopback TCP, `--release` `napi-rs` native addon, in-process PostgreSQL wire-protocol proxy counting exact frontend `'Q'` SimpleQuery + `'S'` Sync network round trips, `'P'` Parse messages, and wire KiB, with SHA-256 verification and workspace quota/CAS checks active on every call).
2. Present the four headline speedups (monorepo seeding `54.8x` on `25,000` files and `12.3x` on `5,000` files; Virtual Bash 10-command pipeline `114.4x` on `25,000` files and `57.4x` on `5,000` files; batch read `fs.readFiles` `84.9x` on `5,000` files and `75.5x` on `25,000` files plus `35.1x` `W1` and `10.5x` `W2`; `7,379 -> 238` total SQL wire round trips across `W1`..`W9`, `31.0x` fewer), linking `fs.readFiles` and `turn.writeFiles` to `docs/sdk.md#batch-reads-and-writes-readfiles-and-writefiles`.
3. Include the three verified tables verbatim from `d3975b4` (`0799dfc` on `origin/dev`): `### 25,000-file workspace (same-window alternating A/B, 2 rounds)`, `### 5,000-file workspace (same-window alternating A/B, 2 rounds)`, and `### Scaling from 1,000 to 25,000 files`, followed by the architectural scaling note (`W1`..`W6` and `B1`..`B3` O(log N) B-tree skip-scans, connection-local prepared statements, and single-RPC `UNNEST` commits vs `W7`/`W8` gateway delta/replay payload growth) and `### Reproduce these numbers locally` (`pnpm bench`, `pnpm bench:scale`, `pnpm bench:ab`, and `node scripts/bench-postgres.mjs --ab --ab-ref 7317cd4 --tree-files 25000 --scale 0.5`). Keep `README.md` free of em dashes (`\u2014`) and banned tenant terminology.
4. Add `BFS-14 AC1.1` to `BFS-14 AC1.4` in `tests/unit/readme-completeness.test.ts`, verifying first that `AC1.1`, `AC1.2`, and `AC1.3` fail on the unedited `origin/dev` `README.md` and then pass alongside `AC1.4` once `README.md` is updated.
**Files:** `modify:` `README.md`, `tests/unit/readme-completeness.test.ts` · `create:` none
**Tags:** []

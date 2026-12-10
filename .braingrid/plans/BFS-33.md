# BFS-33: Developers install brainfs from npm on Linux and macOS, and operators download the CLI from each release

**Type:** feature · **Size (predicted):** large (T3: 18 files, 3 subsystems) · **Parent:** BFS-33

## Goal

A developer runs `npm install @braingrid/brainfs` on Linux (x64 or arm64, glibc or x64 musl) or
macOS (Apple Silicon or Intel) and the SDK loads its native addon with no build step. An operator
downloads the static `brainfs` CLI for Linux x64 or macOS from the GitHub release. Today the
package has never been published, its one tarball would carry the addon of the machine that
packed it, and the repository has no workflow that builds or publishes anything.

**Fails if:**

- an install on one of the five supported machines (K1) loads no addon, or loads the addon of
  another machine.
- a published version of `@braingrid/brainfs` names a platform package that npm does not hold
  at the same version.
- a release publishes a package, or attaches a binary, built from a commit other than its tag.

**Prototype:** skipped. No screen: the surfaces are an npm package contract, a CLI download and
two CI workflows, specified in Technical design.

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Application Developer | none (local npm install) | J1 Install the SDK |
| Sandbox Operator | none (release download) | J2 Download the CLI |

Starting state of every scenario: a clean checkout of the branch, Node 24, the Rust toolchain
with `cargo-zigbuild`, and no package of this plan on the npm registry.

The maintainer who publishes a GitHub release is not an actor of `.braingrid/actors.md`. The
release rules are in Always.

## Surfaces

| Job | Node SDK | Mount Gateway | CLI and Mount |
|---|---|---|---|
| J1 Install the SDK | `npm install @braingrid/brainfs`, `loadNativeModule()` · AC3 | no change | no change |
| J2 Download the CLI | no change | no change | release assets `brainfs-<target>` and `SHA256SUMS` · AC6 |

## Application Developer

### J1 Install the SDK

When I add brainfs to an app on Linux or macOS, I want `npm install` to bring the native addon of
my machine, so the SDK works with no Rust toolchain and no build step.

#### R1 Load the addon of the machine

When the SDK loads on a supported target (K1), the app must load the addon from the platform
package of that target (K1), unless a local development build of the addon sits next to the SDK.
When a local development build sits next to the SDK, the app must load it, whether or not a
platform package is installed.
The app must treat a Linux machine as glibc when the Node process reports a glibc runtime, and as
musl otherwise.

**Scope:** the five targets of K1, told apart by OS, CPU and C library, and a Linux machine whose C
library Node does not report (treated as musl; on arm64 that is the unsupported linux-arm64-musl
of R2). Out: Windows (D2) · linux-arm64 musl (D2) ·
FreeBSD (D2).

```gherkin
@AC1 @unit @sdk
Scenario Outline: Each supported machine maps to its own platform package
  Given a machine with platform <platform>, CPU <arch> and C library <libc>
  When the SDK picks the native addon package
  Then the package is <package>

  Examples:
    | platform | arch  | libc  | package                            |
    | linux    | x64   | glibc | @braingrid/brainfs-linux-x64-gnu   |
    | linux    | arm64 | glibc | @braingrid/brainfs-linux-arm64-gnu |
    | linux    | x64   | musl  | @braingrid/brainfs-linux-x64-musl  |
    | darwin   | arm64 | none  | @braingrid/brainfs-darwin-arm64    |
    | darwin   | x64   | none  | @braingrid/brainfs-darwin-x64      |
```

#### R2 Name the missing piece when no addon loads

If the machine is not a supported target (K1), then the app must throw `native_binary_missing`
with the platform, the CPU and the list of supported targets.
If the machine is supported, no local development build sits next to the SDK, and its platform
package is not installed, then the app must throw `native_binary_missing` that names the package
to install.

**Scope:** with no local development build next to the SDK: an unsupported machine, and a
supported machine whose optional package is absent. Out: a machine with a local development
build, which loads it (R1) · a corrupt addon file, whose `dlopen` error passes through unchanged
(Q1) · a Linux machine with glibc older than 2.17, whose `dlopen` error passes through unchanged
(Q1).

```gherkin
@AC2 @unit @sdk
Scenario Outline: A machine with no loadable addon gets an error that names the fix
  Given a machine with platform <platform>, CPU <arch> and C library <libc>
  And no local development build of the addon
  And <installed>
  When the SDK loads the native addon
  Then it throws `native_binary_missing` with a message that contains <text>

  Examples:
    | platform | arch  | libc  | installed                                     | text                                    |
    | win32    | x64   | none  | no platform package                           | "win32-x64"                             |
    | linux    | arm64 | musl  | no platform package                           | "linux-arm64-musl"                      |
    | linux    | ia32  | glibc | no platform package                           | "linux-x64-gnu, linux-arm64-gnu"        |
    | darwin   | arm64 | none  | no platform package                           | "@braingrid/brainfs-darwin-arm64"       |
```

#### R3 An install from the packed packages loads the addon

When a developer installs the packed `@braingrid/brainfs` tarball and the packed platform package
of the machine into an empty project, the app must import, load the addon from
`node_modules/@braingrid/brainfs-<target>`, and run a native call.

**Scope:** an install on each of the five targets of K1: the local check run installs on the host
target, and each pull request installs on all five (R8). Out: npm picking the optional platform
package from the registry, which only a published version shows; the stamped manifest names
exactly the K1 packages at the shared version, and Rollout step 4 reads the registry (R5).

```gherkin
@AC3 @integration @sdk
Scenario: An empty project installs the packed packages and runs a native call
  Given the packed `@braingrid/brainfs` and `@braingrid/brainfs-<host target>` tarballs at version 0.1.0
  And an empty npm project in a new directory
  When the developer installs both tarballs and imports `@braingrid/brainfs`
  Then `loadNativeModule()` returns the addon at `node_modules/@braingrid/brainfs-<host target>/brainfs.<host target>.node`
  And an in-memory workspace "kernos" writes "hello.txt" with "hi", commits, and reads "hi" back
  And the installed `@braingrid/brainfs` directory holds no `.node` file
```

## Sandbox Operator

### J2 Download the CLI

When I set up a sandbox image or a laptop, I want to download the `brainfs` binary of my machine
from the release, so I can mount a workspace with no Rust toolchain.

#### R4 Attach the CLI binaries and their checksums

When a release is published, the app must attach one `brainfs` binary for each CLI target (K3),
under its asset name (K3), and a `SHA256SUMS` file with the SHA-256 of each one.
If a CLI binary is missing from the build, then the app must attach nothing and fail the job.
When the job runs again for the same release, the app must replace the assets of the same name.

**Scope:** the three CLI targets of K3. Out: linux-arm64 CLI (D2).

```gherkin
@AC6 @unit @cli
Scenario Outline: The release asset set has every binary and its checksum
  Given built CLI binaries for <built>
  When the release job stages the CLI assets
  Then the staging <result>

  Examples:
    | built                                         | result                                                                                              |
    | linux-x64-musl, darwin-arm64, darwin-x64      | writes brainfs-linux-x86_64-musl, brainfs-darwin-arm64, brainfs-darwin-x86_64 and a SHA256SUMS with 3 matching lines |
    | linux-x64-musl, darwin-arm64                  | fails with a message that names darwin-x64, and writes no file                                     |
```

## Always

#### R5 Ship one addon per platform package

The main package must hold no `.node` file and declare zero runtime `dependencies`.
The main package must ship `README.md`, `LICENSE` and `docs/assets/logo.png`, and the README logo
must load from the published package, so it shows on npmjs.com while the repository is private
(D1).
At publish time, the main package must list exactly the platform packages of K1 as
`optionalDependencies`, each at the version of the main package.
Each platform package must declare the `os`, `cpu` and, on Linux, `libc` of its target, the
version of the main package, the repository of the project, and its own `.node` file as `main`.

**Scope:** `@braingrid/brainfs` and the five platform packages of K1. Out: none.

```gherkin
@AC4 @unit @sdk
Scenario Outline: Each package declares its target and the shared version
  Given the package manifests of the repository at version 0.1.0
  When the guard reads the manifest of <package>
  Then it declares <declares>

  Examples:
    | package                            | declares                                                                  |
    | @braingrid/brainfs                 | no `.node` in files, no dependencies, README.md, LICENSE and docs/assets/logo.png in the pack, and after stamping 5 optionalDependencies at 0.1.0 |
    | @braingrid/brainfs-linux-x64-gnu   | os linux, cpu x64, libc glibc, main brainfs.linux-x64-gnu.node            |
    | @braingrid/brainfs-linux-arm64-gnu | os linux, cpu arm64, libc glibc, main brainfs.linux-arm64-gnu.node        |
    | @braingrid/brainfs-linux-x64-musl  | os linux, cpu x64, libc musl, main brainfs.linux-x64-musl.node            |
    | @braingrid/brainfs-darwin-arm64    | os darwin, cpu arm64, main brainfs.darwin-arm64.node                      |
    | @braingrid/brainfs-darwin-x64      | os darwin, cpu x64, main brainfs.darwin-x64.node                          |
```

#### R6 Keep the target lists in step

The loader, the platform package directories, the build matrix of the release and the publish
list must name the same five targets (K1).

**Scope:** the four lists named in the rule. Out: none.

```gherkin
@AC5 @unit
Scenario: The loader, the package directories, the build matrix and the publish list agree
  Given the repository at the branch head
  When the guard reads the target list of each of the four places
  Then each list is exactly linux-x64-gnu, linux-arm64-gnu, linux-x64-musl, darwin-arm64 and darwin-x64
```

#### R7 Publish only from a matching release tag, platform packages first

When a release is published, the app must publish only if the tag equals `v<version>` of the
main package, and every platform package manifest and the Rust workspace carry that version.
When the tag matches, the app must publish each platform package before the main package,
through npm Trusted Publishing from the `npm` environment, with no npm token.
While the repository is public, the app must publish every package with provenance; while it is
private, the app must publish without provenance, which npm refuses for a private repository (D6).
If a package version is already on npm, then the app must skip that package and publish the rest,
so a re-run finishes a partial release.

**Scope:** the release trigger, the tag check, the version check, the publish order, provenance
and the token. Out: a `workflow_dispatch` publish (D3).

```gherkin
@AC7 @unit
Scenario Outline: The tag check accepts only v plus the package version
  Given every manifest of the repository at version 0.1.0
  When the release checks the tag <tag>
  Then the check <result>

  Examples:
    | tag        | result                                   |
    | v0.1.0     | passes                                   |
    | 0.1.0      | fails and names v0.1.0                   |
    | v0.1.1     | fails and names v0.1.0                   |
    | v0.1.0-rc1 | fails and names v0.1.0                   |

@AC8 @unit
Scenario Outline: The publish plan puts the platform packages first and skips what npm holds
  Given npm already holds <held> at 0.1.0
  When the release plans the publish of version 0.1.0
  Then the plan publishes <plan> in that order

  Examples:
    | held                                   | plan                                                                 |
    | nothing                                | the 5 platform packages of K1, then @braingrid/brainfs               |
    | the 5 platform packages                | @braingrid/brainfs                                                   |
    | @braingrid/brainfs-linux-x64-gnu       | the other 4 platform packages, then @braingrid/brainfs               |
    | all 6 packages                         | nothing                                                              |

@AC9 @unit
Scenario Outline: The release workflow publishes through Trusted Publishing, with provenance when the repository is public
  Given the release workflow of the repository
  And the repository is <visibility>
  When the release publishes a package
  Then it runs on release published, the publish job uses environment npm with id-token write and npm 12.2.3 (K2)
  And the `npm publish` arguments are <arguments>
  And no step reads `NPM_TOKEN` or `NODE_AUTH_TOKEN`

  Examples:
    | visibility | arguments                                |
    | public     | `--access public --provenance`           |
    | private    | `--access public`                        |
```

#### R8 Run the checks on each pull request

When a pull request targets `dev` or `main`, the app must run lint, type-check, Rust format and
clippy, the build, the unit tests, the native build of every target of K1, and the packed-install
smoke test of R3 on every target of K1.
When a release is published, the app must run the same checks before it publishes.

**Scope:** the jobs of the PR workflow and the release workflow. Out: the Docker and cloud
integration suites (D4) · the kit guards (D4).

```gherkin
@AC10 @unit
Scenario: The PR workflow and the release workflow run the same checks
  Given the checks workflow and the release workflow
  When the guard reads them
  Then the checks workflow runs on pull requests into dev and main
  And it runs lint, type-check, the Rust check, the build, the unit tests, the native build matrix and the install smoke test on each of the 5 targets
  And the release workflow calls the checks workflow and the native build before the publish job
```

## Docs and changelog

**Changelog** (feature), the text a customer reads:

> **Install brainfs from npm.** Run `npm install @braingrid/brainfs` on Linux (x64 and arm64,
> glibc, and x64 musl) or macOS (Apple Silicon and Intel). npm installs the prebuilt native addon
> of your machine, so you need no Rust toolchain. Each release also attaches the static `brainfs`
> CLI for Linux x64 and macOS, with SHA-256 checksums.

**Docs**

- `README.md`: the install step names the supported machines and the CLI download; the logo
  loads from jsDelivr (D1).
- `docs/cli.md`: download the CLI from a release and check it against `SHA256SUMS`.
- `docs/changelog.md`: the entry above.

## Constraints

- **K1 Supported targets:** `linux-x64-gnu` (`x86_64-unknown-linux-gnu`, glibc 2.17 or later),
  `linux-arm64-gnu` (`aarch64-unknown-linux-gnu`, glibc 2.17 or later), `linux-x64-musl`
  (`x86_64-unknown-linux-musl`), `darwin-arm64` (`aarch64-apple-darwin`), `darwin-x64`
  (`x86_64-apple-darwin`). Source: the coordinator's task, default started, Nico can veto.
- **K2 npm for publishing:** `npm@12.2.3`. Source: `BrainGridAI/brainfsm` `.github/workflows/release.yml` on main.
- **K3 CLI assets:** `brainfs-linux-x86_64-musl`, `brainfs-darwin-arm64`, `brainfs-darwin-x86_64`,
  and `SHA256SUMS`. Source: the coordinator's task (linux-x64-musl and darwin) and the asset name
  `brainfs-linux-x86_64-musl` that `README.md` already uses.

## Assumptions

- `@braingrid/brainfs` is the package name, set by the rename PR of the coordinator's other
  worker. Checked: the coordinator's task; the PR was not open at plan time (Proof needs).
- npm provenance needs a public source repository, and `BrainGridAI/brainfs` is public now, so
  the release publishes with provenance (D6). Checked: brainfsm's publish from a private
  repository failed with npm error 422 "Unsupported GitHub Actions source repository visibility:
  private"; `gh repo view` said PRIVATE at plan time and PUBLIC during the build.
- npm Trusted Publishing is configured per package, and a package must exist on npm before it
  can have a trusted publisher. Checked: the coordinator's task. D11 holds the first-publish step.
- `cargo-zigbuild` cross-builds the Linux addons from one host. Checked: at plan time,
  `cargo zigbuild -p brainfs-napi --target x86_64-unknown-linux-gnu.2.17` built an addon whose
  newest symbol is `GLIBC_2.17`, and the `x86_64-unknown-linux-musl` addon built with
  `-C target-feature=-crt-static`. No workflow or check run of the repository runs it today.

## Decisions

- **D2** (made): Windows is out. linux-arm64 musl and FreeBSD are not targets in this release.
  Decided: Nico, through the coordinator ("Windows is out"; default targets started).
- **D3** (made): The release publishes only on `release: published`; no manual dispatch publish.
  Decided: planner, from the task ("on release published").
- **D4** (made): The PR checks run the kit-free part of `pnpm verify` that a GitHub runner can run
  (lint, type-check, Rust check, build, unit tests), plus the native build matrix and the
  packed-install smoke (`scripts/npm-smoke.mjs`) on each K1 target. The Docker and cloud
  integration suites need Docker Desktop host networking and cloud credentials, and the kit
  guards need the kit; they stay in the local check run, which also runs AC3 on the host target.
  Decided: planner, after brainfsm's `checks.yml`, which also leaves the guards out.
- **D1** (made): Ship `docs/assets/logo.png` in `@braingrid/brainfs` and point the README logo at
  `https://cdn.jsdelivr.net/npm/@braingrid/brainfs/docs/assets/logo.png` (width 120), as brainfsm
  does. The branch merges PR #10 (`acossta/readme-logo`) while it is open. Decided: the
  coordinator ("ship docs/assets/logo.png in the @braingrid/brainfs package files and point the
  README img at https://cdn.jsdelivr.net/npm/@braingrid/brainfs/docs/assets/logo.png"). PR #10
  merged into dev before the build, so the branch takes the logo from dev.
- **Q1** (open): Wrap a `dlopen` error (a corrupt addon, or glibc older than 2.17) in
  `native_binary_missing`? Recommendation: no, because Node's message names the file and the
  missing symbol. Default: pass it through.
- **D6** (made): Pass `--provenance` only when the repository is public
  (`github.event.repository.private == false`), so the release works while the repository is
  private and gains provenance when it goes public. Supersedes Q2. Decided: the coordinator
  ("Make provenance conditional: pass --provenance only when the repository is public").
- **D11** (made, closes Q3): Nico publishes a 0.0.0 placeholder of each of the six packages from
  his laptop, then adds a trusted publisher (`BrainGridAI/brainfs`, `release.yml`, environment
  `npm`) to each. The release publishes through Trusted Publishing only, with no npm token; a
  token fallback (D10) was proposed and withdrawn. Decided: the coordinator ("Nico publishes a
  0.0.0 placeholder of all 6 package names from his laptop ... So release.yml uses OIDC only").
- **D15** (made, closes review finding a8ab83b4b20a6977): Only repository admins can create, move
  or delete a `v*` tag, so a writer cannot tag a branch with an edited `release.yml` and publish.
  Nico created the tag ruleset "release tags: admins only" (target tag, active, `refs/tags/v*`,
  rules creation, update and deletion, bypass: the Admin role) on brainfs (29236733), and the same
  on brainfsm (29236738) and braingit (29236742). Decided: Nico ("Yes, add it").

## Technical design

### Approach

Follow the napi-rs layout without the napi CLI. `packages/brainfs/npm/<target>/package.json`
holds each platform package. The loader picks the package name from `process.platform`,
`process.arch` and the C library, and keeps the local `brainfs.node` of a development build first.
`scripts/npm-release.mjs` holds the publish logic as small commands that tests call: `check-tag`,
`stamp`, `plan`, `cli-assets`.

Planner's call: write `optionalDependencies` into the main manifest only at publish time
(`stamp`), as the napi CLI does (a committed optional dependency on an unpublished package breaks
`pnpm install --frozen-lockfile`).

Planner's call: cross-build all Linux targets on `ubuntu-latest` with `cargo-zigbuild` and glibc
2.17 (an addon built against the runner's glibc 2.39 fails on Amazon Linux 2023 and Debian 12).
Build both macOS targets on `macos-latest` with `MACOSX_DEPLOYMENT_TARGET=11.0`. A musl `cdylib`
builds with `-C target-feature=-crt-static`.

Planner's call: smoke-test the packed install in CI on all five targets: linux-x64-gnu on
`ubuntu-latest`, linux-x64-musl in `node:22-alpine`, linux-arm64-gnu in `node:22-bookworm-slim` under QEMU,
darwin-arm64 on `macos-latest` and darwin-x64 on `macos-15-intel`. The smoke runs
`scripts/npm-smoke.mjs`, the same steps as AC3.

Planner's call: the CLI asset upload replaces an asset of the same name (`--clobber`), so a
re-run finishes a partial upload (R4).

### Data and state

none. The plan stores and reads no workspace data, so no tenant scenario applies.

### Contracts

`loadNativeModule()` keeps its signature. New export `nativeTarget({ platform, arch, musl })`
returns the K1 target name or `null`; `nativePackageName(target)` returns the package name.

Platform package manifest (`linux-x64-gnu`):

```json
{
  "name": "@braingrid/brainfs-linux-x64-gnu",
  "version": "0.1.0",
  "os": ["linux"],
  "cpu": ["x64"],
  "libc": ["glibc"],
  "main": "brainfs.linux-x64-gnu.node",
  "files": ["brainfs.linux-x64-gnu.node"],
  "license": "MIT",
  "repository": { "type": "git", "url": "git+https://github.com/BrainGridAI/brainfs.git" },
  "engines": { "node": ">=22" }
}
```

CLI: `node scripts/npm-release.mjs check-tag <tag>`, `stage-native <dir>` (copies each built
`brainfs.<target>.node` into its platform package, and fails when one is missing), `stamp`,
`plan [--held <names>]`, `publish` (reads the registry with `npm view` for the held set, then
publishes the plan), `cli-assets <in-dir> <out-dir>`.

### Service boundaries

The workflows call the script; the script holds the logic the tests prove. The loader lives in
`packages/brainfs/src/native-target.ts`, with no I/O except the C library probe.

### Replace or coexist

The `*.node` entry of the main package's `files` goes away. The local `brainfs.node` lookup stays
for development and the test suites.

### UI library

no UI surface.

### Events

none.

### Proof needs

- The rename PR (`@braingrid/brainfs`) of the coordinator's other worker is not open at plan
  time. The build bases its branch on that PR's branch when it exists, and rebases onto it.
- No live write: the build publishes nothing and creates no release. The PR's CI run proves the
  workflows: the native matrix and the install smoke tests run on each pull request.

### Rollout

Nico's steps, after the merge (the agent created the `npm` environment during the build, limited
to `v*` tags):

1. Publish a placeholder of each of the six packages and add a trusted publisher for
   `BrainGridAI/brainfs`, workflow `release.yml`, environment `npm` (D11). Check: each package
   page lists the publisher.
2. Confirm the `npm` environment. Check: `gh api repos/BrainGridAI/brainfs/environments/npm`
   answers, with the `v*` tag policy.
3. Publish release `v0.1.0` on a commit of `main`. Check: `npm view @braingrid/brainfs@0.1.0 optionalDependencies`
   lists 5 packages, and the release lists 4 assets. Stop: a failed job; re-run it, published
   packages are skipped.

### Files

modify:

- `packages/brainfs/package.json`: no `*.node` in files, repository.
- `packages/brainfs/src/index.ts`: the loader uses the platform package.
- `scripts/rust-gate.mjs`: a `dist` mode that compiles the TypeScript only.
- `README.md`, `docs/cli.md`, `docs/changelog.md`.

create:

- `.github/workflows/checks.yml`, `.github/workflows/native.yml`, `.github/workflows/release.yml`.
- `packages/brainfs/src/native-target.ts`.
- `packages/brainfs/npm/linux-x64-gnu/package.json`, `packages/brainfs/npm/linux-arm64-gnu/package.json`,
  `packages/brainfs/npm/linux-x64-musl/package.json`, `packages/brainfs/npm/darwin-arm64/package.json`,
  `packages/brainfs/npm/darwin-x64/package.json`.
- `scripts/npm-release.mjs`, `scripts/npm-smoke.mjs`.
- `tests/unit/native-loader.test.ts`, `tests/unit/npm-release.test.ts`,
  `tests/integration/npm-install.test.ts`.

## Record

- Agent: Claude Code. Session ID: 60f9449f-5469-4d69-94c5-70696856a2b3. Plan reviewer: Grok (Codex login revoked).
- Build agent: Claude Code. Build session: 60f9449f-5469-4d69-94c5-70696856a2b3.
- Baseline: origin/dev @ 6d20afe5e8e1b9242a0229b3403706e8e359bade fetched 2026-12-10T18:11Z.
- Inputs checked: unsupported machine → AC2 · missing optional package → AC2 · wrong tag → AC7 ·
  partial publish re-run → AC8 · missing CLI binary → AC6 · drifted target list → AC5 · tenant
  data: none (checked: no query, no blob, no gateway route changes).
- Plan review: P1 → R1 · P2 → R2 · P3 → R3 ·
  P4 → R4 · P5 → R8 · P6 → not a problem (the assumption now names the plan-time trial build) ·
  B1 → R1 · B2 → R1 · B3 → R8 · P7 → Q1 · P8 → R2 · P9 → R5 · P10 → Planner's call · P11 → not a problem (`.kit/kit.env` KIT_INSTALL and the new checks workflow run `pnpm install --frozen-lockfile`) · P12 → R7

## Tree

| ID | Title | Proves | Blocked by |
|---|---|---|---|
| BFS-34 | A developer's npm install loads the native addon of the machine from its platform package | AC1, AC2, AC3, AC4 | none |
| BFS-35 | Each pull request and each release builds, checks and ships every platform package and the CLI | AC5, AC6, AC7, AC8, AC9, AC10 | BFS-34 |

| Scenario | Child |
|---|---|
| AC1 | BFS-34 |
| AC2 | BFS-34 |
| AC3 | BFS-34 |
| AC4 | BFS-34 |
| AC5 | BFS-35 |
| AC6 | BFS-35 |
| AC7 | BFS-35 |
| AC8 | BFS-35 |
| AC9 | BFS-35 |
| AC10 | BFS-35 |

Docs: `README.md` → BFS-34 · `docs/cli.md`, `docs/changelog.md` → BFS-35. Changelog entry → BFS-35.

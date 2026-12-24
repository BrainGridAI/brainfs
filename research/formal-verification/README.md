# Formal verification and battle-testing methods for brainfs

Study date: 2026-12-24. Model: Claude Fable 5.2. Base: `dev` at `95afebe`.
Scope: research only. No product file changes. The prototype is in `prototype/`.

## 1. Recommendation

1. Put a model-based property test (fast-check) on the turn and commit protocol, and run the
   same model against all three stores (in-memory, `databaseUrl`, `dbAdapter`). The prototype
   does this in about 300 lines, runs in 18 s, finds 4 of 4 seeded bugs, and found 1 real
   difference between two brainfs stores.
2. Measure the tests with seeded SQL bugs (mutants of `app_commit_fs_turn_impl`), and ship the
   invariant queries as `brainfs fsck`. A test that cannot find a seeded bug proves nothing.
3. Do not buy or build proofs now (Lean, Dafny, Verus, SMT, Alloy). The commit is one
   serialized Postgres transaction, so the bugs are in semantics and edge cases, and random
   testing against a model finds those for 1% of the cost.

## 2. The article

Source: Davis Treybig, "Commercializing and productizing formal verification", Substack,
2026-12-07. Subtitle: "Startup opportunities at the intersection of AI + Math".
I read it through a fetch tool, and a second fetch checked every name below against the page.

### 2.1 What it names

| Group | Names | What the article says |
|---|---|---|
| Interactive provers | Lean, MathLib, Coq/Rocq, Isabelle | Lean is the default language for mathematics and for AI. These are "the most expressive", and a person or a model builds each proof step. |
| SMT-based verifiers | Dafny, Verus, Z3 | They "sit in the middle". Z3 does the proof search, and it "can time out or give up". Verus adds proofs to Rust. |
| Model checkers | TLA+, Alloy, FizzBee | They check a bounded model in full. They are good for concurrency and timing bugs. TLA+ has "been used for decades" in distributed systems. FizzBee tries to be easier to read. |
| Restricted languages | Datalog, Bend2 | Datalog makes some violations impossible by construction and loses expressiveness. Bend2 mixes execution and proving. |
| Testing next to proofs | Antithesis, Datadog (Ephyra), deterministic simulation testing, property based testing | Ephyra is a property based testing library driven by an agent. The author calls it "a cool new form of classical software testing", not formal methods. Formal models can guide where a deterministic simulation spends its time. |
| Field reports | Microsoft (Azure Storage, GitHub Copilot), Mergify, Tursom, Anthropic, AWS (BenchProofer, permissions), Lean Client (a Solana validator in Lean) | Teams found race conditions and edge cases in software that was years old. AWS BenchProofer: "only 61.4%" of generated Lean specs passed review. |
| AI and math companies | Math Inc, Axiom Math, Logical Intelligence, Harmonic | They aim at mathematics. The author doubts that they become product companies. |
| Verification products | Aretta, Schematic (Quill), Colimit, Lanyon, Espresso, Xcelsa, Metalift | Aretta: English prompts become proof annotations. Quill: compliance proofs shown as English. Lanyon: one DSL compiled to C and to Lean. Espresso and Xcelsa: a model rewrites SQL or RTL, and a proof shows the rewrite is equivalent. |
| Operations research | Gurobi, CPLEX, FICO Express, OptiMUS, NL4Opt | Modeling takes months and often a PhD. LLMs can write the model. |

The article does not name Jepsen, FoundationDB, P, Quint, Kani or fast-check. Certora and
Synopsys VC Formal are only link targets (blockchains, semiconductors).

### 2.2 Cost, adoption, payoff

- Cost. The cost is expertise, not compute. Most engineers "could not actually tell you what
  proofs should exist" for their code. Lean is "quite a bit more complex" to write. The article
  gives no prices.
- Adoption. "Likely less than .01% of all software written today is formally verified." Users
  today are aircraft, blockchains, cryptography, distributed systems, semiconductors and
  permission systems. Adoption rises because LLMs write Lean.
- Payoff. Distributed systems are the strongest case: consensus, messaging, coordination,
  durability. Then payments, permissions, and "is this faster version equivalent".
- The specification is the hard part. Three answers: wait for better models (rejected), let
  the user write it (rejected), or "pre-define what the spec should be" for one narrow domain
  (preferred).
- "Verified but Vacuous": a proof of a weak specification is worth nothing.
- "Trust is the byproduct, not the end outcome." Sell a better product that the method makes
  possible. Do not ask the user to read proofs.

### 2.3 What this means for brainfs

- brainfs is in the domain where the article says the methods pay: shared state, concurrent
  writers, durability, tenant isolation.
- brainfs can take the preferred answer for its users. The properties are fixed (section 3),
  so a user never writes a specification. The user runs their own workload, and brainfs checks
  the fixed properties on it. That is audience (b).
- The "vacuous" warning applies to tests too. Section 5 answers it with seeded bugs.
- The author's doubt about writing whole applications in a prover applies to brainfs: about
  65,000 lines of Rust, SQL and TypeScript (tests included) will not move to Lean.

## 3. What brainfs must guarantee

brainfs is a filesystem in Postgres. A turn buffers writes in memory, and one SQL function
(`app_commit_fs_turn_impl`, 1,080 lines) applies the turn under a workspace advisory lock.
A mount (FUSE3 on Linux, NFSv3 on macOS, `sync --watch` as a fallback) talks to a stateless
gateway. Row-level security is opt-in. There are three stores behind one trait
(`BrainFsStore`): in-memory, `databaseUrl` (Rust pool) and `dbAdapter` (a JavaScript query
function).

Tests today: about 225 `it` blocks in 15 integration files (more with table rows), 75 Rust
unit tests, and guard tests. All are example tests. There is no property-based test, no fuzz
target, no seeded-bug check and no POSIX suite in the repository.

| # | Property | How it is tested today | Gap |
|---|---|---|---|
| P1 | No lost update. A commit is refused when a path it writes changed after the turn saw it. Three modes: a read (hash), `expectedHash` (hash or absent), a blind write (commit id of the turn's base). | `vfs-and-gateway` AC3.1 to AC3.4 (4 examples); `blob-pins` R12; the 32-agent chaos test checks `used_bytes` and `ref_count`, not which update won. | The three modes and their mixes are not explored. Nothing checks that an acknowledged write is still there. Prototype A and B cover this. |
| P2 | Atomic commit. All mutations of one commit apply, or none. | AC3.4 (one stale path refuses the whole turn). | Not checked after a refusal for quota or for a path rule. Prototype A compares the full file list after every commit. |
| P3 | Turn atomicity with checkpoints. `@braingrid/brainfs/ai` calls `turn.checkpoint(false)` during a turn (minimum interval 3,000 ms). A checkpoint is a real commit that other readers see. | One test: "persists periodic checkpoints superseded by final commit". | No test says what another turn sees between a checkpoint and a refused final commit. The rule is not written down. The coalescing code is the most complex part of the commit function. |
| P4 | Idempotent retry. The same `(session, turn, checkpoint_seq)` returns the first commit; a different payload is refused. | AC3.2; chaos test. | Not tested with a lost reply (the commit lands, the client gets an error). |
| P5 | Crash consistency. Postgres gives it for a commit. Outside one transaction: a blob above 256 KiB is put in object storage, then committed; `gcBlobs` deletes the object, then the row; the mount saves in the background. | `mount-auto-save` AC1 (a closed edit survives a killed mount); GC and pin tests R7, R8; `rls-switch-stale-store`. | No fault is injected between the object-store step and the SQL step. No kill of the database connection in a commit. |
| P6 | Accounting. `used_bytes` equals the sum of file sizes and stays under `max_bytes`; `ref_count` equals file rows plus change rows plus pin rows. | Chaos test asserts both with SQL; `blob-pins` R2. | The checks live in single tests. They are not run after every scenario. `prototype/fsck.ts` makes them reusable. |
| P7 | Namespace rules. No path is a file and a directory; paths are normalized; a symlink cannot leave the workspace root. | Chaos and scale test (prefix exclusivity), AC4.4, adversarial regressions. | The glob, overlap and symlink rules exist twice, in SQL (`app_glob_matches`, `app_patterns_overlap`, `app_is_valid_rel_symlink`) and in Rust (`claims.rs`, `vfs.rs`). Nothing checks that the twins agree. |
| P8 | Rename. A rename moves content and history, checks the source and the target, and two renames do not lose a file. | AC1.4, history tests, `mount-auto-save` AC17 (5 cases). | Rename races between turns (A renames `x` to `y`, B writes `x` or `y`) have no systematic test. The rename code in `turn.rs` is 200 lines with 3 overlay cases. |
| P9 | Claims. An exclusive claim of another session refuses a commit that touches a matching path, the rename source included. | AC4.6, AC4.7, AC21.3. | Overlap of two glob patterns is undecidable to test by example. `patterns_overlap` uses a static-prefix rule; a property test can search for two patterns that match one path and are reported as disjoint. |
| P10 | Tenant isolation without RLS. Every query has a `workspace_id` predicate; a blob of another workspace is refused. | AC21.1 to AC21.x, forged-digest test, pin probes. | Review bar RB1 is checked by people and by examples. No test enumerates all store methods. |
| P11 | Tenant isolation with RLS. 8 tables with 2 policies each; `brainfs_app` and `brainfs_admin`; definer helpers refuse another workspace; fail closed. | `postgres-rls` (53 tests), `rls-table-lists` (the table list is pinned), `commit-rls-branches`, `rls-off-inline-sql`, `rls-switch-stale-store`. | The best-covered area. Missing: a check generated from the catalog, so that a new table or a new `app_*` function cannot be forgotten. |
| P12 | Gateway tokens. A token binds workspace, read roots, write rules and expiry; refresh rotates; revocation holds. | AC12.1 to AC12.6, adversarial regressions. | Parser and MAC code has no fuzz target. |
| P13 | Mount cache coherence. An open descriptor keeps its snapshot; `mtime` moves only when the digest changes; 16 readers make 1 fetch; a late catch-up reply never rolls back a newer commit. | `MountVfsProbe` tests, `mount-auto-save` AC7.1 to AC7.8, AC20, cloud e2e R14. | Each race has one hand-written schedule. The order of SSE events, catch-up replies and local saves is not explored. |
| P14 | POSIX behavior of the mount. The FUSE layer has `lookup getattr setattr readlink mkdir unlink rmdir symlink rename open create read write flush fsync fsyncdir release readdir access statfs listxattr getxattr`. | e2e tests run real tools (`git`, shells) in the FUSE3 container and in cloud sandboxes. | No conformance suite. No hard links, `mknod`, locks or `setxattr`; that is fine, but the list of what is not supported is not written down or pinned. |
| P15 | Budgets map to errnos (`EMFILE`, `ENOSPC`, `EAGAIN`). | `sdk-contracts` unit test and Rust tests in `brainfs-mount`. | Not combined with concurrency. |

Things the code shows that a user can get wrong, and that the documents do not state:

- A read-derived check compares hashes, so a change from A to B and back to A is not a
  conflict. A blind write compares commit ids, so the same history is a conflict.
- Only the paths a turn writes are checked. A turn that reads `plan.md` and writes `code.ts`
  commits even when `plan.md` changed (write skew). A user who needs more takes a claim or
  writes the file it depends on.
- With checkpoints, a refused final commit leaves the checkpointed part of the turn visible.

## 4. Methods compared

Sizes: S is up to 3 days, M is 1 to 2 weeks, L is 3 weeks or more.
Check run places: a sandbox has no Docker, so no Postgres and no FUSE container. The Mac units
(`verify:integration`, `test:e2e:console`, `e2e` in `scripts/kit-units.mjs`) have both. A new
vitest file under `tests/unit` or `tests/integration` needs no new unit.

Audience (a) is brainfs itself. Audience (b) is a user or integrator who tests their own use.

| Method | What it finds or proves | Effort | Run time | Place in the check run | (a) | (b) | Fit |
|---|---|---|---|---|---|---|---|
| Model-based property testing (fast-check) | Any difference between brainfs and a small executable model, over random interleavings of turns; shrinks to a short case. Finds, does not prove. | S to land the prototype; M to add rename, checkpoints, claims, symlinks, RLS on | 150 runs on Postgres in 3 s; 20,000 runs in memory in 18 s | In-memory half in `verify:unit` (sandbox). Postgres half in `verify:integration` (Mac). Fixed seed in the gate; random seed in a nightly run. | Yes | Yes: export the model and the runner | **First** |
| Seeded SQL bugs (mutation testing of the commit function) | The power of the tests: each seeded bug must be found. | S for 15 to 20 mutants | 2 to 4 s a mutant | `verify:integration` (Mac) | Yes | No | **First** |
| Invariant queries (`fsck`) | Broken accounting, a file without a blob, a file that is also a directory, state that differs from history. | S | Milliseconds a workspace | Called at the end of integration tests; also a CLI command | Yes | Yes: `brainfs fsck` after a load test | **First** |
| History checking, own checker | Lost acknowledged updates under real parallel commits. No model needed. | S (prototype B) | 0.4 s for 48 parallel turns | `verify:integration` (Mac) | Yes | Yes: a recorder around the SDK | **First** |
| History checking with Elle or Porcupine | Elle: transactional anomalies in list-append histories. Porcupine: linearizability against a model. | M for Porcupine (Go); L for Elle (JVM, Clojure) | Seconds to minutes | A new Mac unit with a new toolchain | Small gain: commits of one workspace are already in one total order by `commit_id`, so the own checker covers the same rules | No | Never for Elle; Porcupine only if the gateway gets a cache |
| Crash and fault injection | Wrong state after a lost reply, a failed object-store put, a killed connection, a killed mount. | M: fault wrappers for `dbAdapter` and `objectStore`, driven by fast-check, with `fsck` after each run. Rust `fail` points are M more. | Seconds | Wrappers on the in-memory store in `verify:unit`; with Postgres in `verify:integration` | Yes | Yes: the wrappers are what a user needs to test retry code | **Next** |
| Deterministic simulation, in-process seeded scheduler | Order-dependent bugs with a replayable seed. fast-check has `schedulerFor` for JavaScript promises. In Rust: `turmoil`, `madsim` or `shuttle` for the mount and the gateway on the in-memory store. | M for the TypeScript layer; L for the Rust mount | Seconds a seed | `verify:unit` (sandbox), no database | Yes, for the mount save and catch-up protocol (P13) | Yes: a user schedules their own agents | **Next** (TypeScript); later (Rust) |
| Deterministic simulation, Antithesis | The same class of bug across the whole real system (Postgres, gateway, mounts) in a deterministic hypervisor, with replay. | M to L: container setup, workload, SDK assertions | Hours of machine time a run, on their cloud | Outside the check run; nightly | Yes, when the gateway runs as several instances | No | Later. It is a paid service; this study did not check the price. |
| POSIX suites: fsx, fsstress | fsx: data corruption on one file under random read, write, truncate. fsstress: crashes and hangs under an operation storm. | S for fsx; S to M for fsstress | 1 to 5 minutes | In the FUSE3 container, in a Mac unit | Yes (P14, P13) | No | **Next** |
| POSIX suites: pjdfstest | Errno and metadata conformance, about 8,000 assertions. Many will fail by design (no hard links, `mknod`, `chown`). | M: most of the work is the expected-fail list, which then is the written POSIX contract | 5 to 10 minutes | FUSE3 container, Mac unit, as root | Yes (P14) | No | **Next**, after fsx |
| POSIX suites: xfstests | The broadest suite; needs test and scratch mounts and a FUSE configuration. | L | 30 minutes or more | Too slow for the gate | Low gain over fsx and pjdfstest | No | Never, unless a customer needs it |
| TLA+ or Quint for the protocol | All interleavings of a small model. Proves the design in a bound, not the code. | M for one protocol. Quint installs from npm and reads like TypeScript; TLC and Apalache need Java (present on the Mac). | Seconds to minutes | `quint run` in `verify:unit` (sandbox) | The commit needs none: one lock, one transaction, and the executable model in the prototype is its specification. The mount save, conflict and catch-up protocol (P13) is the one place with a real interleaving space. | No | Later, for the mount protocol only |
| P | State machines with a systematic scheduler. | L: a .NET toolchain and a second code base | Minutes | A new unit | No gain over Quint here | No | Never |
| Alloy for the RLS policy model | Holes in a model of roles, policies and tables, in a bound. | M | Seconds | Needs Java | Low: the policy is one equality on 8 tables. The risk is a table or function that the migration forgets, and a model does not see the migration. | No | Never |
| SMT on RLS policies | That no query returns a row of another workspace, for a model of the policies. | L: there is no ready tool for Postgres RLS with `SECURITY DEFINER` functions | Seconds | New toolchain | Same as Alloy | No | Never |
| Catalog check and generated probes for RLS (replaces the two rows above) | Reads `pg_class`, `pg_policies` and `pg_proc` of the migrated database: every table with `workspace_id` has both policies; every `app_*` function with a workspace argument refuses another workspace with 42501. Complete over the real schema. | S to M | Seconds | `verify:integration` (Mac) | Yes (P10, P11) | Yes: a user runs it on their own database after `migrate --with-rls` | **Next** |
| Twin tests, SQL against Rust | A glob, an overlap or a symlink case where the SQL function and the Rust function differ (P7, P9). | S | Seconds | `verify:integration` (Mac) | Yes | No | **Next** |
| Lean or Dafny | A proof of a model or of a second implementation. | L, and it needs a person who knows the prover | Minutes | New toolchain | No: it proves code that brainfs does not run | No | Never |
| Verus (and Kani) on Rust | A proof, or a bounded check, of a pure Rust function. Async code, `tokio` and SQL are out of reach. | L for Verus; S to M for Kani or `proptest` on the same functions | Minutes | `verify:unit` (sandbox) for Kani | Only the pure kernels: path normalization, symlink resolution, token parsing, budget counters | No | Never for Verus now. `proptest` or `cargo fuzz` on the kernels: next, S. |

## 5. The prototype

Two tests against real brainfs code, on the repository's shared test Postgres
(`tests/integration/helpers/global-setup-postgres.ts`).

```sh
node scripts/rust-gate.mjs build
(cd research/formal-verification && pnpm install --ignore-workspace)
pnpm exec vitest run --config research/formal-verification/vitest.config.ts --maxWorkers=4
```

Result on 2026-12-24, on a shared machine with a load average of 13 to 23 on 24 cores:

```
 Test Files  2 passed (2)
      Tests  10 passed (10)
   Duration  18.02s (tests 99%)
```

| File | Role |
|---|---|
| `prototype/commit-model.ts` | The model (the specification, about 100 lines), the operation generator, and the runner that drives the SDK and the model together |
| `prototype/sql-mutants.ts` | 4 seeded bugs. Each is one text edit of the real `app_commit_fs_turn_impl`, loaded into the test's own database only |
| `prototype/fsck.ts` | 8 invariant queries |
| `prototype/commit-model.test.ts` | Prototype A |
| `prototype/lost-update-history.test.ts` | Prototype B |
| `prototype/harness.ts` | One database a test, one shared pool, the three stores |

fast-check is installed in `research/formal-verification/node_modules` only. The root
`package.json` and lockfile do not change.

### 5.1 Prototype A: model-based test

fast-check makes a list of up to 40 operations (`read`, `write`, `write` with "expect absent",
`delete`, `commit`) for 3 sessions on 4 paths (`a`, `a/b`, `c`, `d`) with a 64-byte quota. The
runner applies each operation to brainfs and to the model. After each commit it compares the
result code, the file list with hashes, the content and `usedBytes`. At the end it runs `fsck`.

On the real code:

| Store | Runs | Time | Result |
|---|---|---|---|
| `dbAdapter` (Postgres) | 150 in the test; 4,000 in a soak | 2.8 s; 82 s | Agrees with the model |
| `databaseUrl` (Postgres) | 40 | 2.4 s | Agrees with the model |
| In-memory | 150 in the test; 20,000 in a soak | 0.1 s; 18 s | 1 difference found: F1 below |

On the seeded bugs (`dbAdapter` store, seed 20261224):

| Seeded bug | Found at run | Shortest counterexample after shrinking |
|---|---|---|
| M1: a blind write ignores a change after the turn's base commit (lost update) | 11 | `s0.write(a); s1.write(a); s1.commit(); s0.commit()`: the model says `cas_conflict`, brainfs says `ok` |
| M2: a write after a read ignores a change after the read (lost update) | 133 | `s1.read(a); s0.write(a); s1.write(a); s0.commit(); s1.commit()`: the model says `cas_conflict`, brainfs says `ok` |
| M3: a delete does not give back its bytes (quota drift) | 37 | `s0.write(a); s0.commit(); s0.delete(a); s0.commit()`: `usedBytes` is 1, the model has 0 |
| M4: a file below a file is accepted | 39 | `s1.write(a); s1.commit(); s0.write(a/b); s0.commit()`: the model says `invalid_argument`, brainfs says `ok` |

Each mutant takes 2 to 4 s, shrinking included.

### 5.2 Finding F1: a real difference between two brainfs stores

The in-memory run failed at run 363 of seed 5 and shrank in 15 steps to this turn:

```
s1.write(a/b, 9 bytes); s1.write(a, 26 bytes); s1.write(d, 30 bytes); s1.commit()
```

The commit breaks two rules: `a` is a file and a directory, and 65 bytes exceed the 64-byte
quota. Postgres refuses with `quota_exceeded`. The in-memory store refuses with
`invalid_argument`. Both refuse, so no data is at risk. But `docs/sdk.md` tells users to take
the in-memory store in unit tests, and a user's error handling then sees a different code in
tests and in production. The test `FINDING F1` pins the difference as it is today. The fix is
a product decision (which order is right) and about 5 lines.

No example test would find this: it needs two broken rules in one commit.

### 5.3 Prototype B: history check under real concurrency

8 agents run in parallel on one handle (`databaseUrl` store), 6 rounds. Each one reads
`counter.txt`, writes the value plus 1, and commits. The rule: the final counter equals the
number of acknowledged commits.

| Database | Acknowledged | Refused | Final counter | Verdict |
|---|---|---|---|---|
| Real commit function | 8 | 40 | 8 | No lost update (7 or 8 acknowledged, by run) |
| Seeded bug M2 | 48 | 0 | 8 | 40 acknowledged increments lost: found (40 or 41, by run) |

This check needs no model of brainfs. An integrator can run it around their own agent code.

### 5.4 Limits of the prototype

- The model has no rename, copy, checkpoint, claim, symlink, large blob or gateway commit.
  These are the parts with the most code and the fewest tests (P3, P8, P9).
- RLS on is not run. It needs the suite lock and the cluster roles (`rls-suite-lock.ts`).
- Operations in prototype A run one at a time. The turns interleave, the SQL calls do not.
  Prototype B covers parallel calls for one workload.
- Random testing finds bugs. It does not prove their absence. 4 mutants is a small sample.

## 6. Plan

### First (about 2 weeks in all)

| Step | Size | Notes |
|---|---|---|
| 1. Move prototype A and B into `tests/`, add `fast-check` to the root dev dependencies | S | In-memory half in `tests/unit` (runs in sandboxes), Postgres half in `tests/integration` (Mac). Fixed seed in the gate, so the `no-test-retry` guard holds. A failure prints the seed and the path to replay. |
| 2. Decide F1 and make the in-memory store agree with Postgres | S | Then the model needs no `pathRuleFirst` switch. |
| 3. Extend the model: rename and copy, checkpoints, claims, symlinks, `expectedHash` with a hash, the RLS-on store | M | Write down P3 first: what another turn may see after a checkpoint. Expect findings here. |
| 4. Grow the mutant list to 15 to 20 and require that each one is found | S | Add the claims function. A mutant that survives names a missing test. |
| 5. Make `fsck` a CLI command and call it at the end of the chaos, pin and mount tests | S | Internal first. |

### Next (about 6 weeks in all, each step stands alone)

| Step | Size | Notes |
|---|---|---|
| 6. Fault wrappers for `dbAdapter` and `objectStore`, driven by fast-check, with `fsck` after each run | M | Covers P4 and P5: lost reply, failed put, GC stopped between the object and the row. |
| 7. fsx, then a pjdfstest subset, in the FUSE3 container | M | The expected-fail list becomes the written POSIX contract (P14). |
| 8. Twin tests: SQL glob, overlap and symlink functions against the Rust ones; `proptest` or `cargo fuzz` on path normalization and token parsing | S | P7, P9, P12. |
| 9. RLS catalog check and generated cross-workspace probes over every `app_*` function | S to M | A new table or function cannot be forgotten (P10, P11). |
| 10. Seeded schedules (`schedulerFor`) for the mount save, conflict and catch-up protocol through `MountVfsProbe` | M | P13. A Quint specification of this protocol is the alternative if the code is too hard to drive. |
| 11. A user test kit, `@braingrid/brainfs/testing`: the model runner, the history recorder, the fault wrappers, `fsck`, and a "what brainfs guarantees" page | M | Customer facing (public API and documents): it needs a plan and a prototype stop before the build. `fast-check` stays the user's dependency, so RB2 (zero runtime dependencies) holds. |

### Later

- Antithesis, when the gateway runs as several instances for paying customers. L with the
  contract. Steps 1, 6 and 10 are the workload it would need.
- A Rust deterministic simulation (`turmoil` or `madsim`) of mount and gateway on the
  in-memory store. L.

### Never (with the reason)

- Lean or Dafny: they prove a second implementation, not the code that runs.
- Verus: it does not reach async Rust or SQL, where the logic is.
- SMT or Alloy on the RLS policies: the policy is one equality; the catalog check (step 9)
  covers the real schema.
- P: a second toolchain with no gain over fast-check schedules or Quint.
- Elle and a JVM Jepsen harness: one workspace has one total order of commits; the own
  checker covers it.
- The full xfstests suite: slow, and fsx plus pjdfstest cover what the mount supports.

## 7. Outside this goal

- outside this goal: `docs/architecture.md` and `README.md` give the commit lock as
  `pg_advisory_xact_lock(hashtext('brainfs'), hashtext(p_workspace_id))`. The current function
  takes `pg_advisory_xact_lock(hashtextextended(p_workspace_id, 0))`, a single key with no
  `brainfs` namespace.
- outside this goal: finding F1 (section 5.2) needs a product decision.

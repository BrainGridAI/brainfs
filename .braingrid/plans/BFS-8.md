# BFS-8: A project-scoped session gets its full search limit when other paths outrank its own

**Type:** fix · **Size (predicted):** medium (T2: ≤12 files, lines unknown at plan time, 4 subsystems) · **Parent:** BFS-8

## Goal

An application developer who opens a workspace handle with `readRoots` gets search results from the files that handle can read, up to the limit asked for. Today the store ranks and cuts the whole workspace to the limit first and drops unreadable hits after, so a handle scoped to `/projects/a` in a workspace that holds 40 projects can get 0 hits while matching files exist under `/projects/a`. The returned `ftsRank` and `vectorRank` also count chunks the handle cannot read.

**Fails if:**

- a handle with `readRoots` gets fewer hits than its limit while more matching readable chunks exist.
- a handle with `readRoots` gets any hit, or any rank or score, that a file outside its read roots changes.
- a handle with `readRoots` gets the text of a file outside its roots through a symlink inside them.

**Prototype:** Open the prototype → https://app.radial.build/p/braingrid/BFS-8/41bfe5cc-cccd-44f6-9409-a494278b21ab · contracts only, no UI surface: no critic.

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Application Developer | `developer` (test fixture tenant `kernos`) | J1 Search the readable part of a workspace |

Starting state of every scenario: Postgres holds the applied `brainfs` schema migrations with search enabled, and each scenario runs on its own fresh workspace ids, `kernos-<uuid>` and `rival-<uuid>` (named `kernos` and `rival` below), because `TEST_DATABASE_URL` keeps data between runs. An AI agent that calls search through the SDK acts through a surface, never as an actor.

## Surfaces

The columns are the surfaces of the project ([surfaces.md](../surfaces.md)), all of them.

| Job | Node SDK | Mount Gateway | CLI and Mount |
|---|---|---|---|
| J1 Search the readable part of a workspace | `BrainFs.search()` on a handle opened with `readRoots`, over `databaseUrl` and over a `dbAdapter` · AC1 | no change | no change |

The Mount Gateway has no search route. `brainfs search` opens an unscoped handle, so its results do not change (AC5 proves the unscoped path). A rule is proven one time, at the Rust service or on one surface.

## Application Developer

### J1 Search the readable part of a workspace

When I give an agent a handle scoped to one project of an org workspace, I want its searches to return the best matches from that project, so the agent finds the files it is allowed to use.

**Flow:** no UI surface.

**Components:** no UI surface.

#### R1 Fill the limit from readable files

When a handle with read roots searches, the app must rank and cut to the limit only the chunks under its read roots, and must return the smaller of the limit and the number of matching readable chunks.

```gherkin
@AC1 @integration @sdk
Scenario Outline: A scoped handle gets its full limit when other projects outrank it
  Given the workspace "kernos" holds 50 files under "/projects/b/" that each contain "invoice" 5 times
  And the workspace "kernos" holds 3 files under "/projects/a/" that each contain "invoice" 1 time
  And every file is indexed with an embedding, and each "/projects/b/" embedding is strictly nearer the embedding of "invoice" than each "/projects/a/" embedding
  And a handle on "kernos" opened over <connection> with readRoots ["/projects/a"]
  When the handle searches <mode> with limit 10
  Then the handle gets exactly 3 hits
  And every hit path starts with "projects/a/"

  Examples:
    | connection    | mode                               |
    | databaseUrl   | for "invoice"                      |
    | databaseUrl   | with the embedding of "invoice"    |
    | databaseUrl   | for "invoice" with its embedding   |
    | a dbAdapter   | for "invoice"                      |
    | a dbAdapter   | with the embedding of "invoice"    |
    | a dbAdapter   | for "invoice" with its embedding   |
```

AC1.1 is the reported failure. Every AC1 row must return fewer than 3 hits on the baseline and 3 after the fix. A `dbAdapter` row must fail, not skip, when its `psql` helper cannot run.

```gherkin
@AC2 @unit
Scenario: The memory store fills the limit from readable files
  Given a memory store with workspace "kernos" holding 50 chunks containing "invoice" under "projects/b/" and 3 under "projects/z/"
  And a handle on "kernos" with readRoots ["/projects/z"]
  When the handle searches for "invoice" with limit 10
  Then the handle gets exactly 3 hits
  And every hit path starts with "projects/z/"
```

AC2 must return 0 hits on the baseline: "projects/z/" sorts after "projects/b/", so the memory store's path tie-break cannot rescue it.

```gherkin
@AC8 @integration
Scenario: Vector search under a scope is exact when the database uses its vector index
  Given the workspace "kernos" holds 5000 chunks under "/projects/b/" whose embeddings are strictly nearer the embedding of "invoice" than any chunk under "/projects/a/"
  And the workspace "kernos" holds 3 files under "/projects/a/" indexed with embeddings
  And table statistics on "fs_files" and "fs_chunks" are analyzed
  And a handle on "kernos" with readRoots ["/projects/a"]
  When the handle searches with the embedding of "invoice" and limit 10
  Then the handle gets exactly 3 hits
  And every hit path starts with "projects/a/"
```

AC8 runs on `PostgresStore` and through a `dbAdapter`. Running `ANALYZE` on `fs_files` and `fs_chunks` updates `reltuples` so 5000 workspace rows make the planner choose `idx_fs_chunks_embedding_hnsw` (without `ANALYZE`, `reltuples = 0` falls back to a primary-key scan and hides an HNSW cut bug). AC8 must return fewer than 3 hits on the baseline, and also on a build that adds the scope predicate but keeps the indexed `ORDER BY`, which returns only "/projects/b/" rows before the filter.

#### R2 Rank among readable files only

When a handle with read roots searches, the app must compute each hit's `score`, `ftsRank` and `vectorRank` from the readable chunks only, so the best readable hit has rank 1 in each list it appears in.

```gherkin
@AC3 @integration
Scenario: Hidden chunks do not push ranks down
  Given the workspace "kernos" holds 50 files under "/projects/b/" that each contain "invoice" 5 times, indexed with embeddings strictly nearer the embedding of "invoice" than that of "/projects/a/q3.md"
  And 1 file "/projects/a/q3.md" that contains "invoice" 1 time, indexed with an embedding
  And a handle on "kernos" with readRoots ["/projects/a"]
  When the handle searches for "invoice" with the embedding of "invoice" and limit 10
  Then the one hit is "projects/a/q3.md" with ftsRank 1 and vectorRank 1
  And its score equals the score of the same file searched from a workspace that holds only that file
```

#### R3 Match read roots by whole path segments

When a store searches with a read scope, it must return a chunk exactly when its path equals a root or starts with a root followed by "/". A root "/" reads every path, and an empty root list reads nothing. AC4 checks each store's own output, with no handle filter after it, so a predicate that is too wide fails the scenario: `PostgresStore` and `MemoryStore` through `search_hybrid`, and `JsDbAdapterStore` through the rows its search statement returns to `dbAdapter.query`. Each row builds its scope with `SearchScope::from_read_roots`, so `["/"]` binds `All` and `[]` binds an empty list. AC4.1 proves that "/projects/ab" is not under "/projects/a", and AC4.6 that `%` and `_` match only themselves.

**Scope:** each read-root form `AccessPolicy::new` accepts: a directory root, a root that is a file path, the root "/", an empty list, several roots, a root whose name holds `%` or `_`, and 200 roots; and each store: `PostgresStore`, `JsDbAdapterStore`, `MemoryStore`. Out: a symlink inside a root (R7)

```gherkin
@AC4 @integration
Scenario Outline: A store returns a chunk exactly when its path is under the scope
  Given the workspace "kernos" holds files that contain "invoice" at "/projects/a/x.md", "/projects/ab/y.md", "/p%_a/z.md", "/pxxa/w.md" and "/org/n.md", each indexed with an embedding
  When each of the three stores searches for "invoice" with its embedding, limit 50 and the scope built from <roots>
  Then each store returns exactly the paths <paths>

  Examples:
    | roots                                         | paths                           |
    | ["/projects/a"]                               | "projects/a/x.md"               |
    | ["/projects/a/x.md"]                          | "projects/a/x.md"               |
    | ["/"]                                         | all 5 paths                     |
    | []                                            | none                            |
    | ["/projects/a", "/org"]                       | "org/n.md", "projects/a/x.md"   |
    | ["/p%_a"]                                     | "p%_a/z.md"                     |
    | 199 roots "/none-1" to "/none-199" and "/org" | "org/n.md"                      |
```

#### R4 Leave unscoped search unchanged

Where a handle has no read roots, the app must return the same hits, in the same order, with the same ranks and scores as before this change, except that a chunk stored under a symlink path is no longer returned (R7).

```gherkin
@AC5 @integration
Scenario: An unscoped handle gets the same results as before
  Given the workspace "kernos" holds the 53 files of AC1
  And a handle on "kernos" opened without readRoots
  When the handle searches for "invoice" with the embedding of "invoice" and limit 10
  Then the handle gets 10 hits that are all under "projects/b/"
  And the hits, ranks and scores equal the output the builder recorded at the baseline for this fixture, kept as a constant in the test
```

#### R5 Keep another workspace out

If another workspace holds matching chunks at the same paths, then the app must return none of them to a scoped or an unscoped handle.

```gherkin
@AC6 @integration
Scenario Outline: Another tenant's chunks never reach a search
  Given the workspace "rival" holds "/projects/a/secret.md" that contains "invoice" 9 times
  And the workspace "kernos" holds "/projects/a/q3.md" that contains "invoice" 1 time
  And a handle on "kernos" with readRoots <roots>
  When the handle searches for "invoice" with limit 10
  Then the one hit is "projects/a/q3.md"

  Examples:
    | roots           |
    | ["/projects/a"] |
    | none            |
```

#### R7 Search a symlink only as its target

When a file is indexed through a symlink, the app must store its chunks under the path of the file the link resolves to, and a search must return no chunk stored under a symlink path, so a scoped handle can find a linked file's text only when it can read the target.

```gherkin
@AC9 @integration
Scenario Outline: A symlink inside a root does not expose a file outside it
  Given the workspace "kernos" holds "/secret/plan.md" that contains "invoice"
  And "/projects/a/link.md" is a symlink to "../../secret/plan.md"
  And <seed>
  And a handle on "kernos" with readRoots <roots>
  When the handle searches for "invoice" with limit 10
  Then the hit paths are exactly <paths>

  Examples:
    | seed                                                                               | roots           | paths            |
    | an unscoped handle indexed "/projects/a/link.md"                                   | ["/projects/a"] | none             |
    | an unscoped handle indexed "/projects/a/link.md"                                   | ["/secret"]     | "secret/plan.md" |
    | an unscoped handle indexed "/projects/a/link.md"                                   | none            | "secret/plan.md" |
    | a chunk of "projects/a/link.md" inserted into `fs_chunks` as the baseline wrote it | ["/projects/a"] | none             |
    | a chunk of "projects/a/link.md" inserted into `fs_chunks` as the baseline wrote it | none            | none             |
```

AC9.4 and AC9.5 seed a link-path row directly, because the new `index_file` no longer writes one. The handle filter (R6) cannot see that a path is a link, so the store must skip link-path chunks for every scope.

## Always

#### R6 Keep the filter after the store as a second check

When the store returns hits to a handle with read roots, the app must still drop any hit outside the read roots before it returns them.

```gherkin
@AC7 @unit
Scenario: A store that ignores the scope still leaks nothing
  Given a test store whose search returns hits under "projects/a/" and "projects/b/" whatever scope it gets
  And a handle with readRoots ["/projects/a"] on that store
  When the handle searches for "invoice" with limit 10
  Then every hit path starts with "projects/a/"
```

## Docs and changelog

**Changelog** (fix): **Scoped search returns your full result count.** Search on a handle opened with `readRoots` now returns up to `limit` matches from the files that handle can read, and ranks count only those files. A file reached through a symlink is found under its real path, and only by handles that can read it. If you implement `BrainFsStore` in Rust, `search_hybrid` now takes a `scope` argument.

**Docs:** `docs/sdk.md`: a new "## Search" section right after "## Atomic turns, Compare-And-Set, and path claims": `BrainFs.open({ ..., withSearch: true, readRoots })`, `indexFile`, and `search`, showing that a handle with `readRoots` searches only those roots with `limit` applied to readable matches, and that a symlink is found under its target path.

## Constraints

none

## Assumptions

- The database provides `starts_with(text, text)` (Postgres 11+). Checked: the search statements already use `websearch_to_tsquery`, which has the same Postgres 11 floor, and the README self-hosted guide runs Postgres 17.
- `fs_chunks.path` holds the relative path with no leading "/", the form `BrainFsHandle::index_file` writes after `check_read`. Checked: `crates/brainfs-core/src/lib.rs` `index_file`, and `to_abs_path(&h.path)` in `search`.
- A `dbAdapter` passes a JSON text parameter and a null parameter through to its driver, and the SQL casts them. Checked: `JsDbAdapterStore::commit_turn` in `packages/brainfs/src/lib.rs` already sends `Value::Null` and a `$8::jsonb` parameter. The repository's adapter helper (`tests/integration/vfs-and-gateway.test.ts`) is a `psql` shim that inlines parameters as literals, so AC1.4 to AC1.6 prove the SQL and its casts, not one driver's parameter typing.
- `fs_chunks` has one global HNSW index on `embedding` (`idx_fs_chunks_embedding_hnsw`), so a statement that orders by `embedding <=> q` with a `LIMIT` can get an approximate top-k (about `hnsw.ef_search`, default 40) before the `WHERE` filter when table statistics are up to date (`ANALYZE fs_files, fs_chunks`) and the planner picks that index, as it does when one workspace holds most rows. The GIN index on `tsv` is exact. Checked: `migrations/20261206060001_brainfs_search.sql`, `20261206221023_perf_bulk_ops.sql`, and verified with `EXPLAIN` on Postgres 17 + pgvector.
- `index_file` reads a symlink's target and stores the text under the link's path and the link's `sha256`, and `read_file_fast` returns no bytes for a link. Checked: `BrainFsHandle::index_file` and `read_rel_follow_symlinks` in `crates/brainfs-core/src/lib.rs`; `fs_files.symlink_target` marks a link.

## Decisions

none

## Technical design

**Approach.** Push the read-root filter into the store, below the candidate limit, and keep the handle's filter as a second check.

1. Add `SearchScope` in `crates/brainfs-core/src/search.rs`: `All`, or `Prefixes(Vec<String>)` with relative roots (leading "/" stripped).
2. `SearchScope::from_read_roots(Option<&[String]>)` is the one mapping: `None` gives `All`; any root that normalizes to "/" (`"/"`, `""`, `"."`) gives `All`; else `Prefixes` with the leading "/" stripped, which is an empty list for `[]`. `BrainFsHandle::search` builds the scope from `self.policy()` with it and returns `Ok(vec![])` with no store call for an empty `Prefixes`. It passes the scope to `search_hybrid` and keeps the `is_readable_abs` filter (R6).
3. `PostgresStore` (three statements: full-text, vector, and the hybrid `UNION ALL`) and `JsDbAdapterStore` (two statements: full-text and vector): every `WHERE` gains, before `ORDER BY ... LIMIT`:
   - the scope predicate. `PostgresStore` binds the roots as `$n::text[]` (`Option<Vec<String>>`, NULL for `All`): `AND ($n::text[] IS NULL OR EXISTS (SELECT 1 FROM unnest($n::text[]) r(root) WHERE starts_with(c.path || '/', r.root || '/')))`. `JsDbAdapterStore` binds one JSON text and reads it with `jsonb_array_elements_text($n::jsonb)` in the same predicate. One bytewise `starts_with` covers both the exact file root and the directory root under any collation, and `%` and `_` in a root match only themselves (AC4.2, AC4.6).
   - `AND f.symlink_target IS NULL` (R7), for `All` and for `Prefixes`.
4. Vector candidates under `Prefixes` order by `(c.embedding <=> q) + 0`, so the planner cannot use the HNSW index and computes the exact distance for the workspace's scoped chunks (AC8). This applies to every scoped vector `ORDER BY`: `PostgresStore`'s vector-only statement, the vector arm of its hybrid `UNION ALL`, and `JsDbAdapterStore`'s vector statement. Under `All` the `ORDER BY` stays `c.embedding <=> q`; its `WHERE` still gains the NULL scope parameter and `f.symlink_target IS NULL` (R4 keeps every other result the same).
5. `MemoryStore`: the same root test in the two loops over `st.chunks`, before sorting, and a skip of each chunk whose `files` entry is a symlink.
6. `index_file`: resolve the symlink chain with the handle's policy, and store the chunks under the final target's path and `sha256`. A read root that is itself a symlink to a directory is matched as the string it is, as `AccessPolicy` matches it today; chunks live only under target paths, so such a root finds nothing through the link.
7. `rrf_fuse` does not change. Its ranks now come from the filtered candidate lists, which gives R2.

- Planner's call: `text[]` in `PostgresStore`, JSON text in `JsDbAdapterStore` (each matches how that store already binds parameters: `PostgresStore` passes `text[]` natively, the adapter sends JSON and casts in SQL).
- Planner's call: an exact vector scan under a scope, not `hnsw.iterative_scan` (iterative scan needs pgvector 0.8 and a `SET LOCAL` on the same connection, which the `dbAdapter` path cannot promise; a scoped scan reads only one workspace's chunks).
- Planner's call: index a symlink under its target path and skip link-path chunks in every search, not a resolve step after the query (no migration, and the limit stays filled from readable chunks).
- Planner's call: change the `search_hybrid` trait signature instead of adding a second method (the crates are `0.1.0`, the three implementers are in this repository, and a default method could not filter correctly for an outside store).

**Data and state.** No migration and no new index. Chunks that the baseline stored under a symlink path stay in `fs_chunks` but no search returns them (AC9.4, AC9.5); a later `index_file` of the link writes the target path. The exact scoped vector scan reads every chunk of the workspace through the `fs_chunks` primary key `(workspace_id, path, chunk_index)` and applies the path predicate as a filter, so its cost grows with the workspace's chunk count (Proof needs). (`idx_fs_chunks_ws_path` was dropped by `20261206221023_perf_bulk_ops.sql`.)

**Contracts.**

```rust
// crates/brainfs-core/src/search.rs (new)
pub enum SearchScope { All, Prefixes(Vec<String>) }

// crates/brainfs-core/src/store.rs (changed)
async fn search_hybrid(
    &self,
    workspace_id: &str,
    query: &str,
    embedding: Option<&[f32]>,
    limit: usize,
    scope: &SearchScope,
) -> Result<Vec<SearchHit>, BrainFsError>;
```

npm `BrainFs.search(query, { embedding, limit })` and the CLI do not change.

**Service boundaries.** The scope comes only from the handle's `AccessPolicy`; no caller passes it. `workspace_id` stays the first predicate of every statement (RB1).

**Replace or coexist.** Replaces the post-limit-only filter in `BrainFsHandle::search`; that filter stays as the second check (R6).

**UI library.** no UI surface.

**Events.** none.

**Proof needs.** No live write. The integration scenarios use the local Postgres the suite starts (`TEST_DATABASE_URL` or the embedded start in `tests/integration/vfs-and-gateway.test.ts`). Speed: the builder adds to `scripts/bench-postgres.mjs` a search-only timing (search calls only, no write or index in the timed span) on a workspace of 20,000 chunks with embeddings, for three handles: unscoped, scoped to one root, and scoped to 200 roots. It runs it 5 times on the baseline and on the build tree in the same window and reports the medians. Planner's call: an unscoped median more than 10% slower than the baseline, or a scoped hybrid median above 250 ms, stops the build for a decision. No unmerged pull request.

**Rollout.** none. A library release; no production deployment.

**Files.**

- modify: `crates/brainfs-core/src/search.rs`, `crates/brainfs-core/src/store.rs`, `crates/brainfs-core/src/lib.rs` (and its test module: AC2, and AC7's store, a wrapper around `MemoryStore` that ignores the scope), `packages/brainfs/src/lib.rs`, `tests/integration/vfs-and-gateway.test.ts` (AC1 adapter rows use `dbAdapter.query`, not `connectionString`), `scripts/bench-postgres.mjs`, `docs/sdk.md`, `docs/changelog.md`
- create: none

## Record

- Agent: Claude Code. Session ID: ac26216c-7f9f-422d-9df0-ef390ba7e32b.
- Build agent: Grok Build.
- Build session: 1337cb52-cd27-4736-9201-83506823e24e.
- Baseline: origin/dev @ 0799dfc44acd8daaca3cd565222aeb598664442f fetched 2026-12-07T16:37Z.
- Inputs checked: a scope that leaves fewer readable matches than the limit (AC1) · vector-only and hybrid modes (AC1.2, AC1.3) · the `dbAdapter` store (AC1.4 to AC1.6) · the memory store (AC2) · ranks under a scope (AC3) · sibling prefix, file root, "/" root, empty roots, several roots, `%` and `_`, 200 roots (AC4) · unscoped handle (AC5) · another workspace at the same path (AC6) · a store that ignores the scope (AC7) · the vector index cutting before the filter after `ANALYZE` (AC8) · a symlink inside a root to a file outside it, new and already indexed (AC9) · `"/"`, `""` and `"."` roots (`SearchScope::from_read_roots` gives `All`, AC4.3) · a symlink found from its target's root and from an unscoped handle (AC9.2, AC9.3) · a read root that is itself a directory symlink (Technical design step 6) · collation (one bytewise `starts_with`, AC4.2) · speed (Proof needs, W6 benchmark) · empty query with no embedding (unchanged: returns no hits before any filter) · a malformed root (refused by `AccessPolicy::new`, unchanged).
- Plan review: Codex unavailable
- Adversarial review (Opus 5.5, fresh agent): HNSW cut → AC8, Technical design step 4 · AC4 cannot fail → AC4 (store output, no handle filter) · symlink leak → R7, AC9 · AC2 passes on baseline → AC2 (`projects/z`) · AC1 vector rows pass on baseline → AC1 (nearer `/projects/b/` embeddings) · dbAdapter skip → AC1 (fail, not skip) · shared workspace → starting state (fresh ids) · binding rationale → Technical design step 3 · speed gate blind → Proof needs · docs target → Docs. Verdict: ready after the high findings are fixed.
- Adversarial review (Grok): root "/" matches nothing at the store → Technical design step 2 (`SearchScope::from_read_roots`), AC4 · AC8 does not miss on baseline → AC8 (nearer rows in the same workspace) · dropped `idx_fs_chunks_ws_path` → Data and state · symlink success path and baseline seed → AC9.2 to AC9.5 · adapter store not callable directly → AC4 (rows captured in `dbAdapter.query`) · unscoped statement wording → Technical design step 4 · collation of the file-root arm → Technical design step 3 · `ANALYZE` needed for HNSW planner choice in AC8 → AC8, Assumptions · `docs/sdk.md` section placement → Docs. Verdict: ready after the high findings are fixed.


## Tree

| Child | Title | Blocked by | Proves | Tags |
| :--- | :--- | :--- | :--- | :--- |
| BFS-18 | Scoped workspace sessions receive full search results and accurate ranks from readable paths | none | AC1, AC2, AC3, AC4, AC5, AC6, AC7, AC8 | `[auth, db]` |
| BFS-19 | Workspace sessions find linked files only when allowed to read their real path | BFS-18 | AC9 | `[auth, db]` |

### Coverage matrix

| Scenario | Child |
| :--- | :--- |
| AC1 | BFS-18 |
| AC2 | BFS-18 |
| AC3 | BFS-18 |
| AC4 | BFS-18 |
| AC5 | BFS-18 |
| AC6 | BFS-18 |
| AC7 | BFS-18 |
| AC8 | BFS-18 |
| AC9 | BFS-19 |

- **Surfaces:** J1 `@sdk` -> BFS-18 · J1 `@gateway` -> no change · J1 `@cli` -> no change.
- **Docs and changelog:** `docs/sdk.md`, `docs/changelog.md` -> BFS-19.
- **UI library / components:** no UI surface.
- **Events:** none.
- **Proof needs:** local Postgres (`TEST_DATABASE_URL` / embedded `pgvector/pgvector:pg17` in `tests/integration/vfs-and-gateway.test.ts`) -> BFS-18, BFS-19 · 20,000-chunk search-only speed gate (`scripts/bench-postgres.mjs`) -> BFS-18, BFS-19.
- **Files:** `crates/brainfs-core/src/search.rs` -> BFS-18 · `crates/brainfs-core/src/store.rs`, `crates/brainfs-core/src/lib.rs`, `packages/brainfs/src/lib.rs`, `tests/integration/vfs-and-gateway.test.ts`, `scripts/bench-postgres.mjs` -> BFS-18, BFS-19 · `docs/sdk.md`, `docs/changelog.md` -> BFS-19.

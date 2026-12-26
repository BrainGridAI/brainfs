# TypeScript SDK guide

The `@braingrid/brainfs` package ships three entrypoints with zero runtime npm dependencies:

- `@braingrid/brainfs`: `BrainFs`, `BrainFsTurn`, `BrainFsSdkError`, and `ProjectionRegistration` types.
- `@braingrid/brainfs/ai`: `createBrainFsTools` for Vercel AI SDK v6 and v7 tool loops.
- `@braingrid/brainfs/gateway`: `createGatewayHandler`, `mintGatewayToken`, and `revokeGatewaySession`.

## Opening a workspace

Pass `databaseUrl` for a direct Rust `deadpool-postgres` pool, `dbAdapter` to attach a serverless Node database pool, or omit both in unit tests to use an isolated in-memory store.

```ts
import { BrainFs } from "@braingrid/brainfs";

const fs = await BrainFs.open({
  workspaceId: "kernos",
  databaseUrl: process.env.DATABASE_URL,
  maxBytes: 512 * 1024 * 1024, // 512 MiB workspace quota
  migrate: true,
});
```

### Postgres row-level security and connection poolers (`withRls`)

On Postgres 16+, pass `withRls: true` with `migrate: true` to have Postgres refuse every row of another workspace, also for a query that leaves out the `workspace_id` filter:

```ts
const fs = await BrainFs.open({
  workspaceId: "kernos",
  databaseUrl: process.env.MIGRATION_DATABASE_URL,
  migrate: true,
  withRls: true,
});
```

- Run the migration once with a login that can create roles. The migration creates `brainfs_app` and `brainfs_admin`, makes `brainfs_admin` the owner of the brainfs tables, and grants the migrating login both roles with `WITH INHERIT FALSE, SET TRUE`. A login without `CREATEROLE` fails with SQLSTATE `42501`, and the message names the `CREATE ROLE` and `GRANT` statements for a database administrator to run first.
- Once enabled, RLS stays on: a later `migrate: true` without `withRls` keeps it on. There is no downgrade.
- `withRls: true` without `migrate: true` checks that RLS is already on, and fails with `invalid_argument` when it is not, or when there is no `databaseUrl` or `dbAdapter`.
- Give the runtime login only `GRANT brainfs_app TO app_user WITH INHERIT FALSE, SET TRUE;`. A login without it fails on `BrainFs.open` with a `storage_error` whose message names SQLSTATE `42501` and the `GRANT`. Give `gcBlobs` its own worker login with `GRANT brainfs_admin TO gc_worker WITH INHERIT FALSE, SET TRUE;` in addition to `brainfs_app`.
- Every brainfs call sets `app.workspace_id` and the role with `SET LOCAL` semantics and restores them before it returns, so transaction-mode poolers and a shared `dbAdapter` pool are safe. Never run a session-level `SET app.workspace_id` yourself on a pooled connection.
- RLS has a speed cost. With RLS on, every brainfs call runs an `app_*` SQL function that checks the RLS state and sets the role and `app.workspace_id`. In the brainfs benchmark against the previous release, RLS on cost 0.1 to 0.25 ms per read round trip and about 1 ms per commit. A 100-file commit took 63% less time, and search queries stayed within 5%. Seeding and indexing 20,000 search chunks took 35.8 s against 13.5 s. With RLS off, brainfs keeps the inline SQL of the previous release for most calls and runs at about its speed.
- A custom `BrainFsStore` that does not implement `migrate_with_options` rejects `withRls: true` with `invalid_argument`.
- Row-level security protects against a query that leaves out the workspace filter. It does not protect against code that holds the database login, because that code can set `app.workspace_id` itself. Keep the login on the host.

### Sharing a serverless Node connection pool (`dbAdapter`)

On Vercel Functions, Cloudflare Hyperdrive, or Next.js route handlers that already configure a `pg.Pool` or pooled connection URL, pass `dbAdapter` on `BrainFs.open`:

```ts
import { BrainFs } from "@braingrid/brainfs";
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });

const fs = await BrainFs.open({
  workspaceId: "kernos",
  dbAdapter: {
    connectionString: process.env.DATABASE_URL,
    query: (sql, params) => pool.query(sql, params),
  },
});
```

### Pairing external object storage (`> 256 KiB` blobs)

Files up to `256 KiB` (`262,144` bytes) stay inline in `fs_blobs.content`. Supply `objectStore` to store larger artifacts in S3, Cloudflare R2, or GCS:

```ts
const fs = await BrainFs.open({
  workspaceId: "kernos",
  databaseUrl: process.env.DATABASE_URL,
  objectStore: {
    async put(key, bytes) {
      await s3Client.putObject({ Bucket: "kernos-blobs", Key: key, Body: bytes });
    },
    async get(key) {
      const out = await s3Client.getObject({ Bucket: "kernos-blobs", Key: key });
      return Buffer.from(await out.Body.transformToByteArray());
    },
    async delete(key) {
      await s3Client.deleteObject({ Bucket: "kernos-blobs", Key: key });
    },
  },
});
```

## Atomic turns, Compare-And-Set, and path claims

`beginTurn` opens an isolated overlay. Reads inside the turn see uncommitted writes immediately, while concurrent sessions see nothing until `commit()` succeeds.

```ts
const [claim] = await fs.claimPaths("agent-a", ["/src/billing/**"], 300);

const turn = fs.beginTurn({
  sessionId: "agent-a",
  turnId: "turn-01",
});

await turn.writeFile("/src/billing/calc.ts", "export const taxRate = 0.0825;\n");
await turn.editFile(
  "/src/billing/calc.ts",
  "export const taxRate = 0.0825;",
  "export const taxRate = 0.085;",
);

const committed = await turn.commit("update billing tax rate");
if (claim) {
  await fs.releaseClaim(claim.claimId);
}
```

If another session modified `/src/billing/calc.ts` after `turn` observed its base digest, `turn.commit()` throws `BrainFsSdkError` with `code === "cas_conflict"`. Calling `commit()` a second time with the same `(workspaceId, sessionId, turnId)` returns the original `commitId` without re-applying mutations.

A commit that breaks more than one rule gets one code, the same on every store (in-memory, `databaseUrl` and `dbAdapter`). The checks run in this order: `path_claimed`, then each mutation in turn (`cas_conflict` for a changed digest, `not_found` for a missing rename source), then `quota_exceeded` when the turn would pass `maxBytes`, then `invalid_argument` when a path would be both a file and a directory.

A turn checks each path it changes at commit time:

- A path the turn read must still hold the content it read (`cas_conflict` otherwise).
- A path written with `expectedHash` must hold that hash, or not exist for `expectedHash: null`.
- A path written blind (no read, no `expectedHash`) must not have changed in another turn since the turn's first blind change.

`renameFile(from, to)` moves the content of `from` to `to` at commit time. With `copySource: true`, `from` stays. With `expectedTargetHash`, `to` must hold that hash (or not exist for `null`). The commit fails with `not_found` when another turn deleted `from` first, and with `cas_conflict` when another turn changed `from` after this turn read it.

`checkpoint(true)` commits what the turn has buffered so far, and other turns see it at once. The turn stays open: a later change to a checkpointed path expects the content the checkpoint wrote, so the final `commit()` fails with `cas_conflict` when another turn changed that path after the checkpoint. A checkpointed path that the turn does not change again is not checked: the other turn's change stands. A refused final commit does not undo a checkpoint.

A dropped reply is safe to retry. Call `commit()` again on the same turn object, or begin a new turn with the same `(sessionId, turnId)`, the same changes and the same commit message: brainfs returns the first `commitId` with `idempotent: true` and applies nothing twice. A retry with other changes or another message fails with `invalid_argument`.

### Batch reads and writes (`readFiles` and `writeFiles`)

Use `fs.readFiles(paths)`, `turn.readFiles(paths)`, and `turn.writeFiles(items)` to read or stage many files in one round trip. Each method still resolves symlinks, routes projected paths, and records Compare-And-Set base digests:

```ts
const turn = fs.beginTurn({ sessionId: "agent-a", turnId: "turn-02" });

await turn.writeFiles([
  { path: "/src/index.ts", content: 'export * from "./math.js";\n' },
  { path: "/src/math.ts", content: "export const add = (a: number, b: number) => a + b;\n" },
]);

const [indexBuf, mathBuf] = await turn.readFiles(["/src/index.ts", "/src/math.ts"]);
await turn.writeFile(
  "/src/bundle-manifest.json",
  JSON.stringify({ indexBytes: indexBuf.length, mathBytes: mathBuf.length }),
);
await turn.commit("batch stage index and math modules");
```

## Pinning blobs for layers built on brainfs

A layer that keeps its own versions on top of brainfs, such as a Git history or a snapshot store, can reuse the blobs brainfs already stores instead of copying them. The layer pins each digest it references under its own scope. `gcBlobs`, history pruning and workspace deletion keep a pinned blob until every scope releases it.

| Call | Returns | Does |
|---|---|---|
| `fs.pinBlobs(scopeId, sha256s)` | `{ pinned, alreadyPinned }` | Pins up to 10,000 digests, all or nothing. A digest the scope already pins counts in `alreadyPinned` and keeps its `createdAt`. |
| `fs.unpinBlobs(scopeId, sha256s)` | `{ unpinned }` | Removes the scope's pins on those digests. |
| `fs.unpinScope(scopeId)` | `{ unpinned }` | Removes every pin of the scope, whatever their number. |
| `fs.listPinnedBlobs(scopeId, { after?, limit? })` | `PinnedBlob[]` | One page of `{ sha256, byteSize, createdAt }`, sorted by `sha256`, after the digest `after`. `limit` is 1 to 10,000 (default 1,000). |
| `fs.stagePinnedBlobs(scopeId, sha256s)` | `{ staged }` | Makes pinned digests ready to commit by digest in this workspace, with no upload and no download. |
| `fs.readPinnedBlob(scopeId, sha256)` | `Buffer` | Returns the whole blob, checked against its size and `sha256`. |

```ts
const repo = "braingit:kernos:site";
const { pinned } = await fs.pinBlobs(repo, ["9f86d081884c7d65...", "60303ae22b998861..."]);
const page = await fs.listPinnedBlobs(repo, { limit: 500 });
await fs.unpinScope(repo); // the next gcBlobs reclaims what nothing else uses
```

Every batch holds at most 10,000 digests, counted before duplicates are removed. A digest is 64 lowercase hexadecimal characters. A scope id holds 1 to 512 characters, at least one that is not white space, and no NUL character. A call that breaks these rules fails with `invalid_argument`.

### Who may pin

- A handle may pin a digest that its workspace can read: a file, a change in history, or a blob staged in the last 15 minutes that no commit has used yet. It may also pin a digest that the scope already pins.
- Any other digest refuses the whole batch with `blob_not_found`. `err.sha256s` lists each refused digest, sorted:

```ts
try {
  await fs.pinBlobs(repo, digests);
} catch (err) {
  if (err instanceof BrainFsSdkError && err.code === "blob_not_found") {
    console.warn("not pinned:", err.sha256s);
  }
}
```

- A blob that `gcBlobs` is deleting also fails with `blob_not_found`. Upload it again and pin it.
- A handle opened with `readRoots` or `writeRules` is refused every pin call with `invalid_argument`. Pin from a handle with full access.
- A pin never lets another workspace read a blob: `inspectBlob`, a gateway read and a commit by digest in another workspace still answer `not_found`.

### Blobs staged before a pin

A blob uploaded through the gateway (`PUT /v1/blobs/{sha256}`) and not yet committed stays readable by its workspace for 15 minutes. Pin it inside that window. After the window, a pinned blob stays until its scope releases it, and an unpinned one goes at the next `gcBlobs`.

### A scope id is a capability

`stagePinnedBlobs` and `readPinnedBlob` trust whoever names the scope, and `unpinScope` and `listPinnedBlobs` act on any scope. Keep scope ids on the host, never in a workspace or a token. When one host serves many tenants, name scopes `<service>:<tenantId>:<resourceId>`, for example `braingit:<tenantId>:<repoId>`, so that two tenants never share a scope by accident.

### Restoring into a new workspace

After the workspace that wrote the blobs is gone, the scope still holds them. Stage them into a new workspace by scope, then commit them by digest:

```ts
const fresh = await BrainFs.open({ workspaceId: "kernos-restore", databaseUrl, objectStore });
await fresh.stagePinnedBlobs(repo, [bigSha, smallSha]); // { staged: 2 }, no byte copy

const gateway = createGatewayHandler({ fs: fresh, signingSecret });
const { accessToken } = await gateway.mintToken({ sessionId: "restore" });
await gateway(
  new Request("http://gw.local/v1/commits", {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      turnId: "restore-1",
      message: "restore from repo",
      mutations: [
        { op: "write", path: "src/big.bin", sha256: bigSha, byteSize: 52_428_800 },
        { op: "write", path: "src/a.txt", sha256: smallSha, byteSize: 1024 },
      ],
    }),
  }),
);
```

A staged digest stays ready for 15 minutes, even if the scope releases it in that time. It counts toward the workspace `maxBytes` only when a commit names it. To read the bytes without a commit, call `readPinnedBlob(repo, sha256)`.

### Migrating a `dbAdapter` host

`migrate: true` applies the pin table and functions once and records each step in `fs_schema_migrations`. A `dbAdapter` host runs `migrate` once, before it serves traffic, as a databaseUrl host does.

The Mount Gateway and the `brainfs` CLI expose none of these calls: pins belong to the host.

## Search

Open a handle with `withSearch: true` to index workspace files into full-text and 1536-dimension `pgvector` chunks and query them with Reciprocal Rank Fusion (`fs.search`):

```ts
import assert from "node:assert/strict";
import { BrainFs, BrainFsSdkError } from "@braingrid/brainfs";

// PostgreSQL connection string with the pgvector extension installed.
const databaseUrl =
  process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/brainfs";
const docEmbedding1536 = new Array<number>(1536).fill(0).map((_, i) => (i === 0 ? 1 : 0));
const queryEmbedding1536 = new Array<number>(1536).fill(0).map((_, i) => (i === 0 ? 1 : 0));

const admin = await BrainFs.open({
  workspaceId: "kernos",
  databaseUrl,
  migrate: true,
  withSearch: true,
});

const seed = admin.beginTurn({ sessionId: "admin", turnId: "turn-search-seed" });
await seed.writeFile("/projects/a/q3.md", "Q3 customer invoice summary\n");
for (let i = 1; i <= 25; i++) {
  await seed.writeFile(`/projects/b/inv-${i}.md`, "invoice invoice invoice ledger\n");
}
await seed.writeFile("/secret/audit.md", "invoice invoice invoice confidential audit\n");
await seed.writeFile("/projects/a/audit-link.md", "", {
  symlinkTarget: "../../secret/audit.md",
});
await seed.commit("seed project docs and symlink");

// Indexing through a symlink replaces chunks under the resolved target ("secret/audit.md").
await admin.indexFile("/projects/a/q3.md", { embedding: docEmbedding1536 });
for (let i = 1; i <= 25; i++) {
  await admin.indexFile(`/projects/b/inv-${i}.md`, { embedding: docEmbedding1536 });
}
await admin.indexFile("/projects/a/audit-link.md", { embedding: docEmbedding1536 });

const scoped = await BrainFs.open({
  workspaceId: "kernos",
  databaseUrl,
  withSearch: true,
  readRoots: ["/projects/a"],
});

// SearchHit.path is workspace-relative (no leading slash).
// Even when 26 unreadable files outrank "/projects/a/q3.md", scoped search returns it at rank 1.
const hits = await scoped.search("invoice", {
  embedding: queryEmbedding1536,
  limit: 1,
});
assert.deepEqual(
  hits.map((h) => ({ path: h.path, ftsRank: h.ftsRank, vectorRank: h.vectorRank })),
  [{ path: "projects/a/q3.md", ftsRank: 1, vectorRank: 1 }],
);

// Indexing a symlink whose target lies outside readRoots rejects with "outside_read_roots".
await assert.rejects(
  () => scoped.indexFile("/projects/a/audit-link.md"),
  (err: unknown) => err instanceof BrainFsSdkError && err.code === "outside_read_roots",
);

// Indexing a path that does not exist rejects with "not_found".
await assert.rejects(
  () => scoped.indexFile("/projects/a/missing.md"),
  (err: unknown) => err instanceof BrainFsSdkError && err.code === "not_found",
);

const fullWorkspace = await BrainFs.open({
  workspaceId: "kernos",
  databaseUrl,
  withSearch: true,
  readRoots: ["/"],
});
const allHits = await fullWorkspace.search("invoice", { limit: 30 });
assert.equal(allHits.length, 27);
assert.ok(allHits.some((h) => h.path === "secret/audit.md"));
assert.ok(allHits.every((h) => h.path !== "projects/a/audit-link.md"));

const emptyScope = await BrainFs.open({
  workspaceId: "kernos",
  databaseUrl,
  withSearch: true,
  readRoots: [],
});
const noHits = await emptyScope.search("invoice", { limit: 10 });
assert.deepEqual(noHits, []);
```

When a handle is opened with `readRoots`, `fs.search` restricts candidate retrieval inside the store before ranking and truncation:

- A scoped handle receives up to `limit` hits from readable paths, and `ftsRank`, `vectorRank`, and `score` count only readable files.
- `readRoots: []` returns `[]` immediately without querying the store, and `readRoots: ["/"]` searches all non-symlink files in the workspace.
- `fs.indexFile` throws `BrainFsSdkError` with `code === "not_found"` when the path does not exist, and `code === "outside_read_roots"` when the path or a symlink's resolved target is outside `readRoots` (matching `fs.readFile`).
- Indexing a symlink stores (and replaces) chunks on the resolved target file's path, including its stored embedding: calling `indexFile` on a symlink without `embedding` clears the target's vector embedding just like calling `indexFile` on the target path directly. Search returns a linked file only to handles allowed to read that target. A `readRoots` entry that points to a symlinked directory matches nothing because chunks are stored under real target paths; pass the real target directory in `readRoots` instead.

## Projected files and secret-zero host tools (`ProjectionProvider`)

Register `projections` on `BrainFs.open` to expose live application rows as files (`kind: "provider"` or `kind: "map"`) or mount executable `0555` tools under `/.tools/` (`kind: "tool"`) whose implementation runs on your host:

```ts
const fs = await BrainFs.open({
  workspaceId: "kernos",
  databaseUrl: process.env.DATABASE_URL,
  projections: [
    {
      kind: "tool",
      prefix: "/.tools/lookup_ticket",
      description: "Fetch a ticket from the host tracker API",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string" } },
      },
      invoke: async (args) => {
        const { id } = args as { id: string };
        const ticket = await fetchTicketWithHostSecret(id, process.env.LINEAR_API_KEY);
        return { status: "json", output: ticket };
      },
    },
  ],
});
```

Inside both virtual Bash (`/.tools/lookup_ticket --id BFS-1`) and OS-mounted cloud sandboxes (`/workspace/.tools/lookup_ticket --id BFS-1`), `--help` prints generated flag usage from `inputSchema`, arguments validate before crossing the boundary, and `LINEAR_API_KEY` never enters sandbox memory or environment variables.

## Vercel AI SDK integration (`@braingrid/brainfs/ai`)

`createBrainFsTools(turn)` returns a ready-to-pass tool map (`bash`, `read_file`, `write_file`, `edit_file`) bound to a `BrainFsTurn`:

```ts
import { generateText } from "ai";
import { BrainFs } from "@braingrid/brainfs";
import { createBrainFsTools } from "@braingrid/brainfs/ai";

const fs = await BrainFs.open({ workspaceId: "kernos", databaseUrl: process.env.DATABASE_URL });
const turn = fs.beginTurn({ sessionId: "chat-42", turnId: "msg-7" });

const result = await generateText({
  model: yourModel,
  tools: createBrainFsTools(turn),
  prompt: "Inspect src/, fix any failing CSV parser edge cases, and summarize your diff.",
});

await turn.commit("agent turn msg-7");
```

## Mount Gateway (`@braingrid/brainfs/gateway`)

Embed the Mount Gateway directly inside a Next.js App Router route (`app/api/brainfs/[...path]/route.ts`), Hono, Cloudflare Worker, or standalone Node server:

```ts
import { createGatewayHandler, mintGatewayToken } from "@braingrid/brainfs/gateway";

const gateway = createGatewayHandler({
  databaseUrl: process.env.DATABASE_URL,
  signingSecret: process.env.BRAINFS_GATEWAY_SECRET!,
  basePath: "/api/brainfs",
});

export const GET = gateway;
export const POST = gateway;

const credentials = await mintGatewayToken({
  databaseUrl: process.env.DATABASE_URL,
  signingSecret: process.env.BRAINFS_GATEWAY_SECRET!,
  workspaceId: "kernos",
  sessionId: "sandbox-01",
  readRoots: ["/"],
  writeRules: {
    allow: ["/**"],
    deny: ["/.locked/**"],
  },
  ttlSecs: 900,
  maxSessionSecs: 86_400,
});
```

## Testing your application (`@braingrid/brainfs/testing`)

The testing subpath gives your tests the same checks that brainfs runs on itself. It adds no
runtime dependency: `runModel` needs `fast-check` (`pnpm add -D fast-check`), and the other
exports work without it.

| Export | What it does |
|---|---|
| `runModel({ open, runs?, seed?, maxOps?, path?, workspacePrefix? })` | Runs random turns against your store and against a model of the commit rules, and stops at the first difference. `open(workspaceId)` returns a new, empty workspace for each run. `maxOps` (default 40) is the most operations in one run, the 4 that start every run included. `path` comes from the `replay` call of a failure report and runs that failure again. `workspacePrefix` (default `brainfs-model`) starts each workspace id. |
| `recordHistory(fs)` | Wraps a handle. Each `readFile`, `writeFile`, `deleteFile`, `renameFile`, `writeSymlink`, `checkpoint` and `commit` on it and on its turns becomes one event, with its start (`seq`) and end (`done`) on one counter. A `readFiles` call becomes one read event per path, all with the start and end of the call. A rename with `copySource: true` has `copy: true`. |
| `checkHistory(events)` | Reports a lost write: a read that started after a write was acknowledged and returns an older version. A read that overlaps the acknowledgement may see either version. An acknowledged write that no read sees is listed as `unread`. |
| `faultyDbAdapter(inner, plan)` | Wraps a `dbAdapter`: `commit:before` fails the commit before it is sent, `commit:reply` runs it and loses the reply, `commit:socket` closes the socket after the statement is written (needs a `pg.Pool`). |
| `faultyObjectStore(inner, plan)` | Wraps an `objectStore`: `object:put` fails a put, `object:put-slow` makes a put take 2 s, `object:delete` fails a delete in `gcBlobs`. |
| `fsck({ databaseUrl, workspaceId })` | Checks the byte count, the blobs and the history of one workspace, and returns the report of `brainfs fsck --json`. It takes a database URL only, never a gateway token or an adapter. |

A plan is `{ at: "<point>", times? }` for a fixed point, `{ at: null }` for no fault, or
`{ seed }` for a seeded fault at any point. The plan is read on each call, so a test can change it
between steps. The wrapper adds each fault it injects to `plan.injected`, by point, for example
`{ "commit:reply": 1 }`.

```ts
import { BrainFs } from "@braingrid/brainfs";
import { checkHistory, fsck, recordHistory, runModel } from "@braingrid/brainfs/testing";

const databaseUrl = process.env.DATABASE_URL!;

// 1. The commit rules hold on your store.
const report = await runModel({
  open: (workspaceId) => BrainFs.open({ workspaceId, databaseUrl, maxBytes: 64 }),
  runs: 20,
});
if (!report.ok) throw new Error(JSON.stringify(report.failure, null, 2));

// 2. Your application never reads an acknowledged write as lost.
const { fs, history } = recordHistory(await BrainFs.open({ workspaceId: "kernos", databaseUrl }));
await runYourApplication(fs);
const verdict = checkHistory(history());
if (!verdict.ok) throw new Error(JSON.stringify(verdict.lost, null, 2));

// 3. The workspace accounting agrees with the files.
const audit = await fsck({ databaseUrl, workspaceId: "kernos" });
if (!audit.ok) throw new Error(JSON.stringify(audit.broken, null, 2));
```

A failing `runModel` report holds the seed, the smallest failing steps, the expected and actual
state, the package version and a `replay` call that runs the same steps again.

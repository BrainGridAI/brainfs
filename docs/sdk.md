# TypeScript SDK guide

The `brainfs` package ships three entrypoints with zero runtime npm dependencies:

- `brainfs`: `BrainFs`, `BrainFsTurn`, `BrainFsSdkError`, and `ProjectionRegistration` types.
- `brainfs/ai`: `createBrainFsTools` for Vercel AI SDK v6 and v7 tool loops.
- `brainfs/gateway`: `createGatewayHandler`, `mintGatewayToken`, and `revokeGatewaySession`.

## Opening a workspace

Pass `databaseUrl` for a direct Rust `deadpool-postgres` pool, `dbAdapter` to attach a serverless Node database pool, or omit both in unit tests to use an isolated in-memory store.

```ts
import { BrainFs } from "brainfs";

const fs = await BrainFs.open({
  workspaceId: "kernos",
  databaseUrl: process.env.DATABASE_URL,
  maxBytes: 512 * 1024 * 1024, // 512 MiB workspace quota
  migrate: true,
});
```

### Sharing a serverless Node connection pool (`dbAdapter`)

On Vercel Functions, Cloudflare Hyperdrive, or Next.js route handlers that already configure a `pg.Pool` or pooled connection URL, pass `dbAdapter` on `BrainFs.open`:

```ts
import { BrainFs } from "brainfs";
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

## Search

Open a handle with `withSearch: true` to index workspace files into full-text and 1536-dimension `pgvector` chunks and query them with Reciprocal Rank Fusion (`fs.search`):

```ts
import assert from "node:assert/strict";
import { BrainFs, BrainFsSdkError } from "brainfs";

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

## Vercel AI SDK integration (`brainfs/ai`)

`createBrainFsTools(turn)` returns a ready-to-pass tool map (`bash`, `read_file`, `write_file`, `edit_file`) bound to a `BrainFsTurn`:

```ts
import { generateText } from "ai";
import { BrainFs } from "brainfs";
import { createBrainFsTools } from "brainfs/ai";

const fs = await BrainFs.open({ workspaceId: "kernos", databaseUrl: process.env.DATABASE_URL });
const turn = fs.beginTurn({ sessionId: "chat-42", turnId: "msg-7" });

const result = await generateText({
  model: yourModel,
  tools: createBrainFsTools(turn),
  prompt: "Inspect src/, fix any failing CSV parser edge cases, and summarize your diff.",
});

await turn.commit("agent turn msg-7");
```

## Mount Gateway (`brainfs/gateway`)

Embed the Mount Gateway directly inside a Next.js App Router route (`app/api/brainfs/[...path]/route.ts`), Hono, Cloudflare Worker, or standalone Node server:

```ts
import { createGatewayHandler, mintGatewayToken } from "brainfs/gateway";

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

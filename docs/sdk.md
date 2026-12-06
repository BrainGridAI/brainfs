# TypeScript SDK guide

The `brainfs` package ships three entrypoints with zero runtime npm dependencies:

- `brainfs`: `BrainFs`, `BrainFsTurn`, `BrainFsSdkError`, and `ProjectionProvider` types.
- `brainfs/ai`: `createBrainFsTools` for Vercel AI SDK v6 and v7 tool loops.
- `brainfs/gateway`: `createGatewayHandler`, `createGatewayServer`, `mintGatewayToken`, and `revokeGatewaySession`.

## Opening a workspace

Pass `databaseUrl` for a direct Rust `deadpool-postgres` pool, `dbAdapter` to reuse an existing Node database pool, or omit both in unit tests to use an isolated in-memory store.

```ts
import { BrainFs } from "brainfs";

const fs = await BrainFs.open({
  workspaceId: "kernos",
  databaseUrl: process.env.DATABASE_URL,
  maxBytes: 512 * 1024 * 1024, // 512 MiB workspace quota
});

await fs.migrate();
```

### Sharing a serverless Node connection pool (`dbAdapter`)

On Vercel Functions, Cloudflare Hyperdrive, or Next.js route handlers that already hold a `pg.Pool` or Prisma client, pass `dbAdapter` so `brainfs` executes its SQL batch through your existing pool without opening extra Postgres connections:

```ts
import { BrainFs } from "brainfs";
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });

const fs = await BrainFs.open({
  workspaceId: "kernos",
  dbAdapter: {
    async query(sql, paramsJson) {
      const params = JSON.parse(paramsJson) as unknown[];
      const result = await pool.query(sql, params);
      return JSON.stringify(result.rows);
    },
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
const claim = await fs.acquireClaim({
  path: "/src/billing",
  sessionId: "agent-a",
  ttlSeconds: 300,
});

const turn = fs.beginTurn({
  sessionId: "agent-a",
  turnId: "turn-01",
  policy: {
    readRoots: ["/"],
    writeRules: [{ prefix: "/src", allow: true }],
  },
});

await turn.writeFile("/src/billing/calc.ts", "export const taxRate = 0.0825;\n");
await turn.editRange("/src/billing/calc.ts", 1, 1, "export const taxRate = 0.085;\n");

const committed = await turn.commit("update billing tax rate");
await fs.releaseClaim(claim.claimId, "agent-a");
```

If another session modified `/src/billing/calc.ts` after `turn` observed its base digest, `turn.commit()` throws `BrainFsSdkError` with `code === "CONFLICT"`. Calling `commit()` a second time with the same `(workspaceId, sessionId, turnId)` returns the original `commitId` without re-applying mutations.

## Projected files and secret-zero host tools (`ProjectionProvider`)

Register a `ProjectionProvider` to expose live application rows as files or mount executable `0555` tools under `/.tools/` whose implementation runs on your host:

```ts
const fs = await BrainFs.open({
  workspaceId: "kernos",
  databaseUrl: process.env.DATABASE_URL,
  projections: [
    {
      prefix: "/.tools",
      list: () => [
        {
          subPath: "lookup_ticket",
          byteSize: 0,
          writable: false,
          executable: true,
          description: "Fetch a ticket from the host tracker API",
          inputSchema: {
            type: "object",
            required: ["id"],
            properties: { id: { type: "string" } },
          },
        },
      ],
      read: () => null,
      invoke: async (_subPath, args) => {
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

`createBrainFsTools` returns a ready-to-pass tool map (`bash`, `readFile`, `writeFile`, `editFile`, `listFiles`, `searchFiles`) bound to a `BrainFsTurn`:

```ts
import { generateText } from "ai";
import { BrainFs } from "brainfs";
import { createBrainFsTools } from "brainfs/ai";

const fs = await BrainFs.open({ workspaceId: "kernos", databaseUrl: process.env.DATABASE_URL });
const turn = fs.beginTurn({ sessionId: "chat-42", turnId: "msg-7" });

const result = await generateText({
  model: yourModel,
  tools: createBrainFsTools({ fs, turn }),
  prompt: "Inspect src/, fix any failing CSV parser edge cases, and summarize your diff.",
});

await turn.commit("agent turn msg-7");
```

## Mount Gateway (`brainfs/gateway`)

Embed the Mount Gateway directly inside a Next.js App Router route (`app/api/brainfs/[...path]/route.ts`), Hono, Cloudflare Worker, or standalone Node server:

```ts
import { createGatewayHandler, mintGatewayToken } from "brainfs/gateway";

const gateway = await createGatewayHandler({
  databaseUrl: process.env.DATABASE_URL,
  signingSecret: process.env.BRAINFS_GATEWAY_SECRET,
  basePath: "/api/brainfs",
});

export const GET = gateway.fetch;
export const POST = gateway.fetch;

const credentials = await mintGatewayToken({
  databaseUrl: process.env.DATABASE_URL,
  signingSecret: process.env.BRAINFS_GATEWAY_SECRET,
  workspaceId: "kernos",
  sessionId: "sandbox-01",
  readRoots: ["/"],
  writeRules: [
    { prefix: "/", allow: true },
    { prefix: "/.locked", allow: false },
  ],
  ttlSeconds: 900,
  sessionMaxSeconds: 86_400,
});
```

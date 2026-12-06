#!/usr/bin/env node
import { createGatewayHandler } from "../packages/brainfs/dist/gateway/index.js";
import { BrainFs } from "../packages/brainfs/dist/index.js";

const port = Number(process.env.KIT_DEV_PORT ?? process.env.PORT ?? 4319);
const signingSecret =
  process.env.BRAINFS_GATEWAY_SECRET ?? "brainfs-local-dev-gateway-secret-key-2026";
const databaseUrl = process.env.DATABASE_URL;

const fs = await BrainFs.open({
  workspaceId: process.env.BRAINFS_WORKSPACE_ID ?? "dev-workspace",
  databaseUrl,
  migrate: Boolean(databaseUrl),
});

const gateway = createGatewayHandler({
  fs,
  signingSecret,
});

const server = await gateway.listen(port, "127.0.0.1");
const keepAlive = setInterval(() => {}, 60_000);
process.stdout.write(`brainfs dev gateway listening on ${server.url}\n`);

const shutdown = () => {
  clearInterval(keepAlive);
  server.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

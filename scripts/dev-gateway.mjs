#!/usr/bin/env node
import { createServer } from "node:http";

const port = Number(process.env.KIT_DEV_PORT ?? process.env.PORT ?? 4319);
const server = createServer((req, res) => {
  if (req.url === "/health" || req.url === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "brainfs-dev", port }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { code: "not_found", message: "Route not found" } }));
});

server.listen(port, "127.0.0.1", () => {
  process.stdout.write(`brainfs dev gateway listening on http://127.0.0.1:${port}\n`);
});

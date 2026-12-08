import { createConnection, createServer, type Server } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PausableTcpProxy } from "./helpers/pausable-tcp-proxy.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("BFS-17 AC5: the request counter of the test proxy", () => {
  let target: Server;
  let proxy: PausableTcpProxy;
  let proxyPort = 0;

  beforeAll(async () => {
    target = createServer((sock) => sock.resume());
    await new Promise<void>((r) => target.listen(0, "127.0.0.1", () => r()));
    const address = target.address();
    if (address === null || typeof address === "string") {
      throw new Error("the target server has no port");
    }
    proxy = new PausableTcpProxy(address.port);
    proxyPort = await proxy.start();
  });

  afterAll(async () => {
    await proxy.close();
    await new Promise<void>((r) => target.close(() => r()));
  });

  it("BFS-17 AC5 counter: counts a request line that arrives in two reads, one time", async () => {
    const sock = createConnection({ host: "127.0.0.1", port: proxyPort });
    await new Promise<void>((r) => sock.once("connect", () => r()));
    sock.setNoDelay(true);
    sock.write("GET /v1/tr");
    await sleep(100);
    sock.write("ee HTTP/1.1\r\nHost: x\r\n\r\n");
    await sleep(100);
    sock.write("PUT /v1/blobs/ab HTTP/1.1\r\nHost: x\r\n\r\n");
    await sleep(100);
    sock.destroy();
    expect(proxy.requests()).toEqual({ "GET /v1/tree": 1, "PUT /v1/blobs/ab": 1 });
  });
});

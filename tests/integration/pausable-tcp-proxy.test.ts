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

describe("BFS-51 AC17 regressions of the next-reply hold", () => {
  let target: Server;
  let proxy: PausableTcpProxy;
  let proxyPort = 0;

  beforeAll(async () => {
    // The target answers each request 300 ms late, as a slow catch-up reply would.
    target = createServer((sock) => {
      sock.on("data", () => {
        setTimeout(() => sock.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok"), 300);
      });
    });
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

  it("BFS-51 AC17 cancel: a matched request whose reply comes after the cancel gets its reply", async () => {
    let held = false;
    void proxy.holdNextResponse("/v1/tree").then(() => {
      held = true;
    });
    const sock = createConnection({ host: "127.0.0.1", port: proxyPort });
    await new Promise<void>((r) => sock.once("connect", () => r()));
    let received = "";
    sock.on("data", (chunk: Buffer) => {
      received += chunk.toString("latin1");
    });
    sock.write("GET /v1/tree HTTP/1.1\r\nhost: x\r\n\r\n");
    await sleep(100);
    expect(held, "no reply byte has come yet").toBe(false);
    proxy.cancelNextResponse();
    const deadline = Date.now() + 2000;
    while (!received.endsWith("ok") && Date.now() < deadline) {
      await sleep(20);
    }
    sock.destroy();
    expect(received).toContain("200 OK");
    expect(proxy.nextResponseHeld).toBe(false);
  });
});

import { type AddressInfo, createConnection, createServer, type Socket } from "node:net";

/** One HTTP request line, for example `PUT /v1/blobs/ab12 HTTP/1.1`. */
const REQUEST_LINE =
  /(GET|POST|PUT|PATCH|DELETE|HEAD) (\/[^ ?\r\n]*)(?:\?[^ \r\n]*)? HTTP\/1\.[01]\r\n/g;

const RESPONSE_503 =
  "HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\nContent-Length: 11\r\nConnection: close\r\n\r\nunavailable";

type ProxyMode = "pass" | "drop" | "fail503";

/** One proxied connection, for the response hold. */
interface Conn {
  client: Socket;
  upstream: Socket;
  lastPath: string;
  /** The prefix that holds the responses of this connection now, with the held bytes. */
  hold: { prefix: string; chunks: Buffer[]; ended: boolean } | null;
}

/**
 * A TCP proxy in front of a test gateway. It counts the HTTP requests by method and path, and it
 * can drop every connection (`pause`), answer 503 to every request (`failWith503`), hold the
 * requests whose path starts with a prefix until `releaseHeld` (`holdRequests`), or hold the
 * responses to them until `releaseResponses` (`holdResponses`).
 *
 * Tests that use it must call the CLI and the file system through async APIs, because the proxy
 * forwards bytes on the Node event loop.
 */
export class PausableTcpProxy {
  private mode: ProxyMode = "pass";
  private readonly counts = new Map<string, number>();
  private readonly sockets = new Set<Socket>();
  private holdPrefix: string | null = null;
  private readonly heldFlushes: Array<() => void> = [];
  private readonly responseHolds = new Set<string>();
  private readonly conns = new Set<Conn>();
  /** The one-shot hold of `holdNextResponse`, armed until a reply is held. */
  private next: { prefix: string; key: string; onHeld: () => void } | null = null;
  private nextKey: string | null = null;
  private nextSeq = 0;
  private readonly server = createServer((clientSock) => this.onConnection(clientSock));

  constructor(private readonly targetPort: number) {}

  async start(host = "127.0.0.1"): Promise<number> {
    await new Promise<void>((resolveListen, rejectListen) => {
      this.server.once("error", rejectListen);
      this.server.listen(0, host, () => resolveListen());
    });
    return (this.server.address() as AddressInfo).port;
  }

  /** The number of `GET /v1/blobs/...` requests since the last reset. */
  get blobGetCount(): number {
    return this.requestCount("/v1/blobs/", "GET");
  }

  /** The number of requests whose path starts with `pathPrefix`, of one method or of all. */
  requestCount(pathPrefix: string, method?: string): number {
    let total = 0;
    for (const [key, n] of this.counts) {
      const [m, path] = key.split(" ", 2);
      if (path?.startsWith(pathPrefix) && (method === undefined || m === method)) {
        total += n;
      }
    }
    return total;
  }

  /** Every counted request as `METHOD /path`, with its count. */
  requests(): Record<string, number> {
    return Object.fromEntries(this.counts);
  }

  resetCounts(): void {
    this.counts.clear();
  }

  /** Drop every open connection and refuse new ones. */
  pause(): void {
    this.mode = "drop";
    this.destroyAll();
  }

  /** Answer `503 Service Unavailable` to every request, on new and on open connections. */
  failWith503(): void {
    this.mode = "fail503";
    this.destroyAll();
  }

  /** Forward requests again. */
  resume(): void {
    this.mode = "pass";
  }

  /** Hold each new request whose path starts with `pathPrefix` until `releaseHeld`. */
  holdRequests(pathPrefix: string): void {
    this.holdPrefix = pathPrefix;
  }

  /** The number of connections that hold a request now. */
  get heldCount(): number {
    return this.heldFlushes.length;
  }

  releaseHeld(): void {
    this.holdPrefix = null;
    for (const flush of this.heldFlushes.splice(0)) {
      flush();
    }
  }

  /**
   * Hold the responses of each connection whose request path starts with `pathPrefix`: of the
   * open connections (for example a long event stream) and of the later requests. With
   * `onlyNewRequests`, only of the later requests: the rest of a reply just released still passes.
   */
  holdResponses(pathPrefix: string, opts: { onlyNewRequests?: boolean } = {}): void {
    this.responseHolds.add(pathPrefix);
    if (opts.onlyNewRequests) {
      return;
    }
    for (const c of this.conns) {
      if (c.hold === null && c.lastPath.startsWith(pathPrefix)) {
        c.hold = { prefix: pathPrefix, chunks: [], ended: false };
      }
    }
  }

  /** The number of connections that hold response bytes for `pathPrefix` now. */
  heldResponses(pathPrefix: string): number {
    let n = 0;
    for (const c of this.conns) {
      if (c.hold?.prefix === pathPrefix && c.hold.chunks.length > 0) {
        n += 1;
      }
    }
    return n;
  }

  /** Send the held responses of `pathPrefix`, in order, and stop holding them. */
  releaseResponses(pathPrefix: string): void {
    this.responseHolds.delete(pathPrefix);
    for (const c of this.conns) {
      const hold = c.hold;
      if (hold?.prefix !== pathPrefix) {
        continue;
      }
      c.hold = null;
      for (const chunk of hold.chunks) {
        c.client.write(chunk);
      }
      if (hold.ended) {
        c.client.end();
      }
    }
  }

  /**
   * BFS-51 K5: hold the reply to the next request whose path starts with `pathPrefix`, and only
   * that one. The promise resolves when the first byte of that reply is held. Later replies on
   * the same connection wait behind it, as they would behind a slow reply.
   */
  holdNextResponse(pathPrefix: string): Promise<void> {
    this.next = null;
    this.nextSeq += 1;
    const key = `next#${this.nextSeq}:${pathPrefix}`;
    return new Promise<void>((resolveHeld) => {
      this.next = { prefix: pathPrefix, key, onHeld: resolveHeld };
    });
  }

  /**
   * Stop the hold of `holdNextResponse`. A request that it matched already, whose reply has not
   * come yet, is let go too: its reply, and every reply behind it, then passes when it comes.
   */
  cancelNextResponse(): void {
    this.releaseNextResponse();
  }

  /** Whether a reply of `holdNextResponse` is held now. */
  get nextResponseHeld(): boolean {
    return this.nextKey !== null;
  }

  /** Send the reply that `holdNextResponse` held, and every reply behind it. */
  releaseNextResponse(): void {
    this.next = null;
    const key = this.nextKey;
    this.nextKey = null;
    if (key !== null) {
      this.releaseResponses(key);
    }
  }

  /**
   * BFS-51 K5: drop the open connections whose last request path starts with `pathPrefix`, for
   * example the `/v1/events` stream. New connections pass.
   */
  dropStreams(pathPrefix = "/v1/events"): number {
    let n = 0;
    for (const c of [...this.conns]) {
      if (c.lastPath.startsWith(pathPrefix)) {
        c.client.destroy();
        c.upstream.destroy();
        this.conns.delete(c);
        n += 1;
      }
    }
    return n;
  }

  async close(): Promise<void> {
    this.releaseNextResponse();
    for (const prefix of [...this.responseHolds]) {
      this.releaseResponses(prefix);
    }
    this.releaseHeld();
    this.pause();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /**
   * Counts the complete request lines of `chunk`. A line that a read splits is kept in `carry`
   * and counted when its end arrives.
   */
  private count(chunk: Buffer, carry: { text: string }): Array<{ method: string; path: string }> {
    const found: Array<{ method: string; path: string }> = [];
    const text = carry.text + chunk.toString("latin1");
    const end = text.lastIndexOf("\r\n");
    const complete = end >= 0 ? text.slice(0, end + 2) : "";
    carry.text = (end >= 0 ? text.slice(end + 2) : text).slice(-8192);
    for (const m of complete.matchAll(REQUEST_LINE)) {
      const key = `${m[1]} ${m[2]}`;
      this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
      found.push({ method: m[1] ?? "", path: m[2] ?? "" });
    }
    return found;
  }

  private destroyAll(): void {
    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();
  }

  private onConnection(clientSock: Socket): void {
    if (this.mode === "drop") {
      clientSock.destroy();
      return;
    }
    this.sockets.add(clientSock);
    clientSock.on("close", () => this.sockets.delete(clientSock));

    const carry = { text: "" };
    if (this.mode === "fail503") {
      clientSock.on("data", (chunk: Buffer) => {
        if (this.count(chunk, carry).length > 0) {
          clientSock.end(RESPONSE_503);
        }
      });
      clientSock.on("error", () => clientSock.destroy());
      return;
    }

    const upstream = createConnection({ host: "127.0.0.1", port: this.targetPort });
    this.sockets.add(upstream);
    upstream.on("close", () => this.sockets.delete(upstream));

    const conn: Conn = { client: clientSock, upstream, lastPath: "", hold: null };
    this.conns.add(conn);
    clientSock.on("close", () => this.conns.delete(conn));

    let held: Buffer[] | null = null;
    let heldNotify: (() => void) | null = null;
    clientSock.on("data", (chunk: Buffer) => {
      const lines = this.count(chunk, carry);
      const last = lines.at(-1);
      if (last !== undefined) {
        conn.lastPath = last.path;
        const holdBy = [...this.responseHolds].find((p) => last.path.startsWith(p));
        if (conn.hold === null && holdBy !== undefined) {
          conn.hold = { prefix: holdBy, chunks: [], ended: false };
        }
        const next = this.next;
        if (conn.hold === null && next !== null && last.path.startsWith(next.prefix)) {
          this.next = null;
          this.nextKey = next.key;
          this.responseHolds.add(next.key);
          conn.hold = { prefix: next.key, chunks: [], ended: false };
          heldNotify = next.onHeld;
        }
      }
      const prefix = this.holdPrefix;
      if (held === null && prefix !== null && lines.some((l) => l.path.startsWith(prefix))) {
        const buffered: Buffer[] = [];
        held = buffered;
        this.heldFlushes.push(() => {
          held = null;
          for (const b of buffered) {
            upstream.write(b);
          }
        });
      }
      if (held !== null) {
        held.push(chunk);
      } else {
        upstream.write(chunk);
      }
    });
    clientSock.on("end", () => {
      if (held === null) {
        upstream.end();
      }
    });
    upstream.on("data", (chunk: Buffer) => {
      if (conn.hold !== null) {
        conn.hold.chunks.push(chunk);
        if (heldNotify !== null) {
          const notify = heldNotify;
          heldNotify = null;
          notify();
        }
      } else {
        clientSock.write(chunk);
      }
    });
    upstream.on("end", () => {
      if (conn.hold !== null) {
        conn.hold.ended = true;
      } else {
        clientSock.end();
      }
    });

    const dropBoth = () => {
      clientSock.destroy();
      upstream.destroy();
    };
    clientSock.on("error", dropBoth);
    upstream.on("error", dropBoth);
    upstream.on("close", () => {
      if (conn.hold === null) {
        clientSock.destroy();
      }
    });
  }
}

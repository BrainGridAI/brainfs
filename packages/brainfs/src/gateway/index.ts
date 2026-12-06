import {
  type BrainFs,
  BrainFsSdkError,
  loadNativeModule,
  type NativeGatewayBinding,
  unwrapNativeError,
  type WriteRules,
} from "../index.js";

export interface MintGatewayTokenOptions {
  /** Existing `BrainFs` workspace handle (shares its store and projections). */
  fs?: BrainFs;
  /** Postgres connection URL when `fs` is not passed. */
  databaseUrl?: string;
  /** HMAC-SHA256 signing secret (at least 16 bytes). */
  signingSecret: string | Uint8Array;
  /** Workspace ID; defaults to `fs.workspaceId` when `fs` is provided. */
  workspaceId?: string;
  /** Session identifier bound into both `accessToken` and `refreshToken`. */
  sessionId: string;
  /** Optional read-only root restrictions (`["/src", "/docs"]`). */
  readRoots?: string[];
  /** Optional allow/deny write glob rules. */
  writeRules?: WriteRules;
  /** Short-lived `accessToken` TTL in seconds (default `300`). */
  ttlSecs?: number;
  /** Maximum session lifetime in seconds for rolling `refreshToken` (default `28800` = `8h`). */
  maxSessionSecs?: number;
  /** Optional epoch timestamp override for deterministic tests. */
  nowEpochSecs?: number;
}

export interface MintedSessionTokens {
  workspaceId: string;
  sessionId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  maxExpiresAt: number;
}

export interface CreateGatewayOptions {
  /** Primary `BrainFs` handle sharing its store, objectStore, and projections. */
  fs?: BrainFs;
  /** Additional workspace handles whose projections should be registered on this gateway. */
  workspaces?: BrainFs[];
  /** Direct Postgres connection URL when `fs` is omitted. */
  databaseUrl?: string;
  /** Optional local directory object store when `databaseUrl` is used without `fs`. */
  objectStoreDir?: string;
  /** Default workspace quota in bytes (`1 GiB` default). */
  maxBytes?: number;
  /** HMAC-SHA256 signing secret (at least 16 bytes). */
  signingSecret: string | Uint8Array;
  /** Optional URL path prefix stripped before routing (for example `"/api/brainfs"`). */
  basePath?: string;
}

export interface GatewayListenHandle {
  readonly port: number;
  readonly url: string;
  close(): void;
}

export interface GatewayFetchHandler {
  (request: Request): Promise<Response>;
  mintToken(
    options: Omit<MintGatewayTokenOptions, "fs" | "databaseUrl" | "signingSecret">,
  ): Promise<MintedSessionTokens>;
  revokeSession(workspaceId: string, sessionId: string): Promise<boolean>;
  registerWorkspace(fs: BrainFs): void;
  setTestClockEpochSecs(epochSecs: number | null): void;
  listen(port?: number, host?: string): Promise<GatewayListenHandle>;
}

function toSecretBuffer(secret: string | Uint8Array): Buffer {
  return typeof secret === "string" ? Buffer.from(secret, "utf8") : Buffer.from(secret);
}

function buildNativeGateway(options: CreateGatewayOptions): NativeGatewayBinding {
  const mod = loadNativeModule();
  const secretBuf = toSecretBuffer(options.signingSecret);
  try {
    let gw: NativeGatewayBinding;
    if (options.fs) {
      gw = mod.NativeGateway.fromBrainFs(options.fs._native, secretBuf);
    } else if (options.databaseUrl) {
      gw = mod.NativeGateway.openPostgres(
        options.databaseUrl,
        secretBuf,
        options.objectStoreDir ?? null,
        options.maxBytes ?? null,
      );
    } else {
      throw new BrainFsSdkError(
        "invalid_argument",
        "createGatewayHandler requires either 'fs' or 'databaseUrl'",
      );
    }
    for (const extra of options.workspaces ?? []) {
      gw.registerWorkspace(extra._native);
    }
    return gw;
  } catch (err) {
    unwrapNativeError(err);
  }
}

export async function mintGatewayToken(
  options: MintGatewayTokenOptions,
): Promise<MintedSessionTokens> {
  const workspaceId = options.workspaceId ?? options.fs?.workspaceId;
  if (!workspaceId) {
    throw new BrainFsSdkError(
      "invalid_argument",
      "mintGatewayToken requires 'workspaceId' (or 'fs' handle)",
    );
  }
  const gw = buildNativeGateway({
    fs: options.fs,
    databaseUrl: options.databaseUrl,
    signingSecret: options.signingSecret,
  });
  try {
    const raw = await gw.mintToken(
      JSON.stringify({
        workspaceId,
        sessionId: options.sessionId,
        readRoots: options.readRoots ?? null,
        writeRules: options.writeRules ?? null,
        ttlSecs: options.ttlSecs ?? 300,
        maxSessionSecs: options.maxSessionSecs ?? 28_800,
        nowEpochSecs: options.nowEpochSecs ?? null,
      }),
    );
    return JSON.parse(raw) as MintedSessionTokens;
  } catch (err) {
    unwrapNativeError(err);
  }
}

export async function revokeGatewaySession(options: {
  fs?: BrainFs;
  databaseUrl?: string;
  signingSecret: string | Uint8Array;
  workspaceId: string;
  sessionId: string;
}): Promise<boolean> {
  const gw = buildNativeGateway({
    fs: options.fs,
    databaseUrl: options.databaseUrl,
    signingSecret: options.signingSecret,
  });
  try {
    return await gw.revokeSession(options.workspaceId, options.sessionId);
  } catch (err) {
    unwrapNativeError(err);
  }
}

function stripBasePath(pathname: string, basePath?: string): string {
  if (!basePath) {
    return pathname;
  }
  const norm = `/${basePath.replace(/^\/+|\/+$/g, "")}`;
  if (norm === "/") {
    return pathname;
  }
  if (pathname === norm) {
    return "/";
  }
  if (pathname.startsWith(`${norm}/`)) {
    return pathname.slice(norm.length);
  }
  return pathname;
}

export function createGatewayHandler(options: CreateGatewayOptions): GatewayFetchHandler {
  const gw = buildNativeGateway(options);
  const defaultWorkspaceId = options.fs?.workspaceId;

  const handler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url, "http://brainfs.local");
    const routePath = stripBasePath(url.pathname, options.basePath);
    const fullUri = `${routePath}${url.search}`;

    const headersPairs: Array<[string, string]> = [];
    request.headers.forEach((value, key) => {
      headersPairs.push([key, value]);
    });
    const headersJson = JSON.stringify(headersPairs);

    if (request.method.toUpperCase() === "GET" && routePath === "/v1/events") {
      const wsQuery = url.searchParams.get("workspace_id");
      const rawLastId =
        url.searchParams.get("Last-Event-ID") ??
        url.searchParams.get("last_event_id") ??
        url.searchParams.get("lastEventId") ??
        url.searchParams.get("since_commit") ??
        url.searchParams.get("sinceCommit");
      const parsedLastId =
        rawLastId !== null && rawLastId.trim() !== "" ? Number.parseInt(rawLastId, 10) : null;
      const lastEventId =
        parsedLastId !== null && Number.isFinite(parsedLastId) ? parsedLastId : null;

      const sseRes = await gw.openSse(headersJson, wsQuery, lastEventId);
      if (sseRes.status !== 200) {
        return new Response(sseRes.errorJson ?? "{}", {
          status: sseRes.status,
          headers: { "content-type": "application/json" },
        });
      }

      const sub = sseRes.takeSubscription();
      if (!sub) {
        return new Response(
          JSON.stringify({ error: { code: "storage_error", message: "SSE subscription missing" } }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      }

      const onAbort = () => {
        sub.close();
      };
      request.signal.addEventListener("abort", onAbort, { once: true });

      const readable = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await sub.nextChunk();
            if (chunk === null) {
              request.signal.removeEventListener("abort", onAbort);
              controller.close();
              return;
            }
            controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
          } catch {
            request.signal.removeEventListener("abort", onAbort);
            sub.close();
            controller.close();
          }
        },
        cancel() {
          request.signal.removeEventListener("abort", onAbort);
          sub.close();
        },
      });

      return new Response(readable, {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        },
      });
    }

    const bodyBytes =
      request.method === "GET" || request.method === "HEAD"
        ? Buffer.alloc(0)
        : Buffer.from(await request.arrayBuffer());

    const buffered = await gw.dispatchHttp(request.method, fullUri, headersJson, bodyBytes);
    const respHeaders = new Headers();
    const parsedRespHeaders = JSON.parse(buffered.headersJson) as Array<[string, string]>;
    for (const [k, v] of parsedRespHeaders) {
      respHeaders.append(k, v);
    }

    return new Response(new Uint8Array(buffered.body), {
      status: buffered.status,
      headers: respHeaders,
    });
  };

  const fn = handler as GatewayFetchHandler;

  fn.mintToken = async (opts) => {
    const workspaceId = opts.workspaceId ?? defaultWorkspaceId;
    if (!workspaceId) {
      throw new BrainFsSdkError(
        "invalid_argument",
        "gateway.mintToken requires 'workspaceId' when handler has no default workspace",
      );
    }
    try {
      const raw = await gw.mintToken(
        JSON.stringify({
          workspaceId,
          sessionId: opts.sessionId,
          readRoots: opts.readRoots ?? null,
          writeRules: opts.writeRules ?? null,
          ttlSecs: opts.ttlSecs ?? 300,
          maxSessionSecs: opts.maxSessionSecs ?? 28_800,
          nowEpochSecs: opts.nowEpochSecs ?? null,
        }),
      );
      return JSON.parse(raw) as MintedSessionTokens;
    } catch (err) {
      unwrapNativeError(err);
    }
  };

  fn.revokeSession = async (workspaceId: string, sessionId: string) => {
    try {
      return await gw.revokeSession(workspaceId, sessionId);
    } catch (err) {
      unwrapNativeError(err);
    }
  };

  fn.registerWorkspace = (fs: BrainFs) => {
    gw.registerWorkspace(fs._native);
  };

  fn.setTestClockEpochSecs = (epochSecs: number | null) => {
    gw.setTestClock(epochSecs);
  };

  fn.listen = async (port = 0, host = "127.0.0.1"): Promise<GatewayListenHandle> => {
    try {
      const srv = await gw.listenTcp(`${host}:${port}`);
      const keepAlive = setInterval(() => {}, 60_000);
      return {
        get port() {
          return srv.port;
        },
        get url() {
          return srv.url;
        },
        close() {
          clearInterval(keepAlive);
          srv.close();
        },
      };
    } catch (err) {
      unwrapNativeError(err);
    }
  };

  return fn;
}

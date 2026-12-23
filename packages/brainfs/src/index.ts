import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  currentMachine,
  type MachineDescription,
  machineTargetName,
  NATIVE_TARGETS,
  nativePackageName,
  nativeTarget,
} from "./native-target.js";

export {
  type MachineDescription,
  NATIVE_TARGETS,
  type NativeTarget,
  nativePackageName,
  nativeTarget,
} from "./native-target.js";

export interface BrainFsDbAdapter {
  connectionString?: string;
  query?: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
}

export interface BrainFsObjectStore {
  put(key: string, bytes: Buffer | Uint8Array): Promise<void> | void;
  get(key: string): Promise<Buffer | Uint8Array | null> | Buffer | Uint8Array | null;
  delete(key: string): Promise<void> | void;
}

export interface ProjectionEntry {
  path: string;
  byteSize: number;
  mode: number;
  writable: boolean;
  executable: boolean;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export type ProjectionInvokeResult =
  | { status: "json"; output: unknown }
  | { status: "text"; output: string }
  | { status: "error"; output: { message: string; code: number } };

export type ProjectionRegistration =
  | {
      kind?: "provider";
      prefix: string;
      writable?: boolean;
      list: () => Promise<ProjectionEntry[]> | ProjectionEntry[];
      read: (
        subPath: string,
      ) => Promise<Buffer | Uint8Array | string | null> | Buffer | Uint8Array | string | null;
      write?: (subPath: string, bytes: Buffer) => Promise<void> | void;
      invoke?: (
        subPath: string,
        args: Record<string, unknown>,
      ) => Promise<ProjectionInvokeResult> | ProjectionInvokeResult;
    }
  | {
      kind: "tool";
      prefix: string;
      description: string;
      inputSchema: Record<string, unknown>;
      invoke: (
        args: Record<string, unknown>,
      ) => Promise<ProjectionInvokeResult | unknown> | ProjectionInvokeResult | unknown;
    }
  | {
      kind: "map";
      prefix: string;
      writable?: boolean;
      initialFiles?: Record<string, string | Buffer | Uint8Array>;
    };

export interface ShellLimits {
  maxLoopIterations?: number;
  maxFuel?: number;
  maxOutputBytes?: number;
  maxMemoryBytes?: number;
}

export interface WriteRules {
  allow?: string[];
  deny?: string[];
}

export interface BrainFsOptions {
  workspaceId: string;
  databaseUrl?: string;
  dbAdapter?: BrainFsDbAdapter;
  objectStore?: BrainFsObjectStore;
  objectStoreDir?: string;
  maxBytes?: number;
  readRoots?: string[];
  writeRules?: WriteRules;
  projections?: ProjectionRegistration[];
  shellLimits?: ShellLimits;
  migrate?: boolean;
  withSearch?: boolean;
  /**
   * With `migrate: true`, enable Postgres 16+ workspace row-level security. Default
   * `false`. Once enabled on a database it stays enabled on later migrations. Without
   * `migrate: true`, open checks that row-level security is already on and fails with
   * `invalid_argument` when it is not or when there is no Postgres backend.
   */
  withRls?: boolean;
}

export interface WorkspaceStat {
  workspaceId: string;
  maxBytes: number;
  usedBytes: number;
  headCommitId: number;
  updatedAt: string;
}

export interface FileEntry {
  workspaceId: string;
  path: string;
  sha256: string;
  byteSize: number;
  mode: number;
  symlinkTarget: string | null;
  commitId: number;
  updatedAt: string;
}

export interface BlobInfo {
  sha256: string;
  byteSize: number;
  inlineBytes: number;
  storageKey: string | null;
  refCount: number;
}

export interface CommitTurnOutcome {
  commitId: number;
  parentCommitId: number;
  headCommitId: number;
  usedBytes: number;
  idempotent: boolean;
}

export interface PathClaim {
  claimId: string;
  workspaceId: string;
  sessionId: string;
  pattern: string;
  expiresAt: string;
  createdAt: string;
}

export interface FileRevision {
  commitId: number;
  path: string;
  previousPath: string | null;
  op: string;
  sha256: string | null;
  byteSize: number;
  mode: number;
  message: string;
  createdAt: string;
}

export interface SearchHit {
  path: string;
  chunkIndex: number;
  sha256: string;
  content: string;
  score: number;
  ftsRank: number | null;
  vectorRank: number | null;
}

export interface GcResult {
  deletedBlobs: string[];
}

/** Result of `pinBlobs`: digests newly pinned and digests the scope already pinned. */
export interface PinResult {
  pinned: number;
  alreadyPinned: number;
}

/** Result of `unpinBlobs` and `unpinScope`: the number of pins removed. */
export interface UnpinResult {
  unpinned: number;
}

/** Result of `stagePinnedBlobs`: the number of distinct digests staged. */
export interface StagePinnedResult {
  staged: number;
}

/** One pin of a scope, as `listPinnedBlobs` returns it. */
export interface PinnedBlob {
  sha256: string;
  byteSize: number;
  /** RFC 3339 UTC time the scope first pinned the digest. */
  createdAt: string;
}

export interface ListPinnedBlobsOptions {
  /** Return pins whose digest sorts after this digest. */
  after?: string;
  /** Page size, an integer from 1 to 10,000 (default 1,000). */
  limit?: number;
}

export interface ShellExecOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  limitExceeded: boolean;
}

export interface TurnWriteOptions {
  mode?: number;
  symlinkTarget?: string;
  expectedHash?: string | null;
}

export interface TurnWriteBatchItem extends TurnWriteOptions {
  path: string;
  content: Buffer | Uint8Array | string;
}

export class BrainFsSdkError extends Error {
  readonly code: string;
  /** Set on `blob_not_found`: every digest that failed, sorted ascending. */
  readonly sha256s?: string[];

  constructor(code: string, message: string, sha256s?: string[]) {
    super(message);
    this.name = "BrainFsSdkError";
    this.code = code;
    if (sha256s !== undefined) {
      this.sha256s = sha256s;
    }
  }
}

interface NativeTurnBinding {
  readFile(path: string): Promise<Buffer>;
  readFiles(paths: string[]): Promise<Buffer[]>;
  readLines(path: string, startLine: number, endLine: number): Promise<string>;
  writeFiles(
    paths: string[],
    contents: Buffer[],
    modes?: Array<number | null> | null,
    symlinkTargets?: Array<string | null> | null,
    checkExpecteds?: boolean[] | null,
    expectedSha256s?: Array<string | null> | null,
  ): Promise<void>;
  tryWriteFileSync(
    path: string,
    content: Buffer,
    mode: number | null | undefined,
    symlinkTarget: string | null | undefined,
    checkExpected: boolean,
    expectedSha256: string | null | undefined,
  ): boolean;
  writeFile(
    path: string,
    content: Buffer,
    mode: number | null | undefined,
    symlinkTarget: string | null | undefined,
    checkExpected: boolean,
    expectedSha256: string | null | undefined,
  ): Promise<void>;
  editFile(path: string, oldText: string, newText: string): Promise<string>;
  deleteFile(
    path: string,
    checkExpected: boolean,
    expectedSha256: string | null | undefined,
  ): Promise<void>;
  renameFile(
    fromPath: string,
    toPath: string,
    copySource: boolean,
    checkExpected: boolean,
    expectedTargetSha256: string | null | undefined,
  ): Promise<void>;
  listFiles(prefix?: string | null): Promise<string>;
  checkpoint(force: boolean): Promise<string | null>;
  commit(message: string): Promise<string>;
  execShell(command: string, limitsJson?: string | null): Promise<string>;
}

interface NativeFsBinding {
  beginTurn(sessionId: string, turnId: string): NativeTurnBinding;
  workspaceStat(): Promise<string>;
  statFile(path: string): Promise<string | null>;
  inspectBlob(sha256: string): Promise<string | null>;
  readFile(path: string): Promise<Buffer>;
  readFiles(paths: string[]): Promise<Buffer[]>;
  writeProjectionOrTurn(
    sessionId: string,
    turnId: string,
    path: string,
    content: Buffer,
    mode: number | null | undefined,
    symlinkTarget: string | null | undefined,
    message: string,
  ): Promise<string | null>;
  listFiles(prefix?: string | null): Promise<string>;
  claimPaths(sessionId: string, patterns: string[], ttlSecs: number): Promise<string>;
  releaseClaim(claimId: string, sessionId?: string | null): Promise<boolean>;
  gcBlobs(retainCommits: number): Promise<string>;
  pinBlobs(scopeId: string, sha256s: string[]): Promise<string>;
  unpinBlobs(scopeId: string, sha256s: string[]): Promise<string>;
  unpinScope(scopeId: string): Promise<string>;
  listPinnedBlobs(scopeId: string, after?: string | null, limit?: number | null): Promise<string>;
  stagePinnedBlobs(scopeId: string, sha256s: string[]): Promise<string>;
  readPinnedBlob(scopeId: string, sha256: string): Promise<Buffer>;
  fileHistory(path: string, limit: number): Promise<string>;
  restoreFile(sessionId: string, turnId: string, path: string, commitId: number): Promise<string>;
  indexFile(path: string, embedding?: number[] | null): Promise<void>;
  search(query: string, embedding: number[] | null | undefined, limit: number): Promise<string>;
}

export interface NativeBufferedGatewayResponse {
  status: number;
  headersJson: string;
  body: Buffer;
}

export interface NativeSseSubscriptionBinding {
  nextChunk(): Promise<Buffer | null>;
  close(): void;
}

export interface NativeEitherSseResult {
  status: number;
  errorJson: string | null;
  takeSubscription(): NativeSseSubscriptionBinding | null;
}

export interface NativeGatewayServerBinding {
  readonly port: number;
  readonly url: string;
  close(): void;
}

export interface NativeGatewayBinding {
  registerWorkspace(fs: NativeFsBinding): void;
  setTestClock(epochSecs?: number | null): void;
  mintToken(optsJson: string): Promise<string>;
  revokeSession(workspaceId: string, sessionId: string): Promise<boolean>;
  dispatchHttp(
    method: string,
    uri: string,
    headersJson: string,
    body: Buffer,
  ): Promise<NativeBufferedGatewayResponse>;
  openSse(
    headersJson: string,
    queryWorkspaceId?: string | null,
    lastEventId?: number | null,
  ): Promise<NativeEitherSseResult>;
  listenTcp(bindAddr: string): Promise<NativeGatewayServerBinding>;
}

export interface NativeModule {
  NativeBrainFs: {
    open(
      configJson: string,
      objectStoreCb?: ((reqJson: string) => Promise<string>) | null,
      projectionsJson?: string | null,
      projectionCb?: ((reqJson: string) => Promise<string>) | null,
      dbQueryCb?: ((reqJson: string) => Promise<string>) | null,
    ): Promise<NativeFsBinding>;
  };
  NativeGateway: {
    fromBrainFs(fs: NativeFsBinding, signingSecret: Buffer): NativeGatewayBinding;
    openPostgres(
      databaseUrl: string,
      signingSecret: Buffer,
      objectStoreDir?: string | null,
      maxBytes?: number | null,
    ): NativeGatewayBinding;
  };
  NativeMountVfs: {
    create(workspaceId: string, budgetJson: string, fetchDelayMs: number): NativeMountVfsBinding;
  };
}

export interface NativeMountVfsBinding {
  setFetchDelayMs(delayMs: number): void;
  fetchCount(): number;
  putRemoteBlob(sha256: string, content: Buffer): void;
  seedFile(
    path: string,
    sha256: string,
    byteSize: number,
    mode: number,
    commitId: number,
    mtimeNs: number,
  ): void;
  applyCommitEvent(eventJson: string, observedNowNs: number): void;
  statNode(path: string): string;
  openFile(path: string, writable: boolean): Promise<string>;
  readHandle(fh: number, offset: number, size: number): Buffer;
  releaseHandle(fh: number): void;
  setCustomXattr(path: string, attrName: string, value: Buffer): void;
  listxattr(path: string, size: number): string;
  getxattr(path: string, attrName: string, size: number): string;
}

let cachedNative: NativeModule | null = null;

export interface NativeLoadContext {
  /** Describes the machine. Called only when no local development build is found. */
  machine: () => MachineDescription;
  /** Local development builds (`pnpm build` copies `brainfs.node` next to the package). */
  localCandidates: string[];
  exists: (path: string) => boolean;
  requireModule: (id: string) => unknown;
  /** True when the package's own `package.json` resolves: the package is on disk. */
  packageInstalled: (id: string) => boolean;
}

/**
 * True when loading `id` failed because the package itself is not installed, not a file inside
 * it. Node says "Cannot find module" and Yarn Plug'n'Play "Required unplugged package missing
 * from disk", both with code MODULE_NOT_FOUND, so the test is whether the package resolves.
 */
/**
 * The `packageInstalled` check of `loadNativeModule`: a package is installed when its own
 * `package.json` resolves from `req`, even if its entry file (the addon) is gone or broken.
 */
export function packageInstalledFrom(req: Pick<NodeJS.Require, "resolve">) {
  return (id: string): boolean => {
    try {
      req.resolve(`${id}/package.json`);
      return true;
    } catch {
      return false;
    }
  };
}

function isPackageNotFound(err: unknown, id: string, ctx: NativeLoadContext): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "MODULE_NOT_FOUND" && !ctx.packageInstalled(id);
}

/**
 * Loads the native addon: a local development build when one sits next to the SDK, else the
 * platform package of the machine (`@braingrid/brainfs-<target>`). An error from loading an
 * installed addon (a corrupt file, a missing glibc symbol) passes through unchanged.
 */
export function loadNativeModuleFrom(ctx: NativeLoadContext): NativeModule {
  for (const candidate of ctx.localCandidates) {
    if (ctx.exists(candidate)) {
      return ctx.requireModule(candidate) as NativeModule;
    }
  }
  const machine = ctx.machine();
  const target = nativeTarget(machine);
  if (target === null) {
    throw new BrainFsSdkError(
      "native_binary_missing",
      `brainfs has no prebuilt native addon for ${machineTargetName(machine)}; supported targets: ${NATIVE_TARGETS.join(", ")}`,
    );
  }
  const packageName = nativePackageName(target);
  try {
    return ctx.requireModule(packageName) as NativeModule;
  } catch (err) {
    if (isPackageNotFound(err, packageName, ctx)) {
      throw new BrainFsSdkError(
        "native_binary_missing",
        `brainfs native addon for ${target} is not installed: install ${packageName}, an optional dependency of @braingrid/brainfs. Reinstall without --no-optional or --omit=optional, and with a lockfile made on a ${target} machine or one that lists it; in a bundled app, keep @braingrid/brainfs external. In a checkout of the brainfs repository, run \`pnpm build\`.`,
      );
    }
    throw err;
  }
}

export function loadNativeModule(): NativeModule {
  if (cachedNative) {
    return cachedNative;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const req = createRequire(import.meta.url);
  // One literal require per platform package, so bundlers and file tracers (webpack, Next.js,
  // Vercel's nft) can see the optional packages and copy the installed one into the output.
  const requirePlatformPackage = (id: string): unknown => {
    switch (id) {
      case "@braingrid/brainfs-linux-x64-gnu":
        return req("@braingrid/brainfs-linux-x64-gnu");
      case "@braingrid/brainfs-linux-arm64-gnu":
        return req("@braingrid/brainfs-linux-arm64-gnu");
      case "@braingrid/brainfs-linux-x64-musl":
        return req("@braingrid/brainfs-linux-x64-musl");
      case "@braingrid/brainfs-darwin-arm64":
        return req("@braingrid/brainfs-darwin-arm64");
      case "@braingrid/brainfs-darwin-x64":
        return req("@braingrid/brainfs-darwin-x64");
      default:
        return req(id);
    }
  };
  cachedNative = loadNativeModuleFrom({
    machine: currentMachine,
    localCandidates: [
      join(here, "..", "brainfs.node"),
      join(here, "brainfs.node"),
      join(here, "..", "..", "brainfs.node"),
    ],
    exists: existsSync,
    requireModule: requirePlatformPackage,
    packageInstalled: packageInstalledFrom(req),
  });
  return cachedNative;
}

export function unwrapNativeError(err: unknown): never {
  if (err instanceof BrainFsSdkError) {
    throw err;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const marker = "BRAINFS_ERR:";
  const idx = msg.indexOf(marker);
  if (idx >= 0) {
    const jsonSlice = msg.slice(idx + marker.length);
    try {
      const parsed = JSON.parse(jsonSlice) as {
        code?: string;
        message?: string;
        sha256s?: unknown;
      };
      const sha256s = Array.isArray(parsed.sha256s)
        ? parsed.sha256s.filter((s): s is string => typeof s === "string")
        : undefined;
      throw new BrainFsSdkError(parsed.code ?? "storage_error", parsed.message ?? msg, sha256s);
    } catch (inner) {
      if (inner instanceof BrainFsSdkError) {
        throw inner;
      }
    }
  }
  throw new BrainFsSdkError("storage_error", msg);
}

function toBuffer(val: Buffer | Uint8Array | string): Buffer {
  if (Buffer.isBuffer(val)) {
    return val;
  }
  if (typeof val === "string") {
    return Buffer.from(val, "utf8");
  }
  return Buffer.from(val);
}

function normalizePrefixKey(prefix: string): string {
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, "");
  return `/${trimmed}`;
}

function createObjectStoreBridge(store: BrainFsObjectStore): (reqJson: string) => Promise<string> {
  return async (reqJson: string): Promise<string> => {
    try {
      const req = JSON.parse(reqJson) as {
        op: "put" | "get" | "delete";
        key: string;
        bytesB64?: string;
      };
      if (req.op === "put") {
        const buf = Buffer.from(req.bytesB64 ?? "", "base64");
        await store.put(req.key, buf);
        return JSON.stringify({ ok: true, data: null });
      }
      if (req.op === "get") {
        const res = await store.get(req.key);
        if (res === null || res === undefined) {
          return JSON.stringify({ ok: true, data: null });
        }
        return JSON.stringify({ ok: true, data: toBuffer(res).toString("base64") });
      }
      if (req.op === "delete") {
        await store.delete(req.key);
        return JSON.stringify({ ok: true, data: null });
      }
      return JSON.stringify({ ok: false, error: `unknown objectStore op` });
    } catch (err) {
      return JSON.stringify({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

function normalizeToolOutcome(raw: unknown): ProjectionInvokeResult {
  if (
    raw &&
    typeof raw === "object" &&
    "status" in raw &&
    ((raw as { status: unknown }).status === "json" ||
      (raw as { status: unknown }).status === "text" ||
      (raw as { status: unknown }).status === "error")
  ) {
    return raw as ProjectionInvokeResult;
  }
  if (typeof raw === "string") {
    return { status: "text", output: raw };
  }
  return { status: "json", output: raw };
}

function createProjectionBridge(registrations: ProjectionRegistration[]): {
  specsJson: string;
  cb: (reqJson: string) => Promise<string>;
} {
  const byPrefix = new Map<string, ProjectionRegistration>();
  const specs: Array<Record<string, unknown>> = [];

  for (const reg of registrations) {
    if (reg.kind === "map") {
      continue;
    }
    const pfx = normalizePrefixKey(reg.prefix);
    byPrefix.set(pfx, reg);
    if (reg.kind === "tool") {
      specs.push({
        kind: "tool",
        prefix: pfx,
        writable: false,
        description: reg.description,
        inputSchema: reg.inputSchema,
      });
    } else {
      specs.push({
        kind: "provider",
        prefix: pfx,
        writable: reg.writable ?? Boolean(reg.write),
      });
    }
  }

  const cb = async (reqJson: string): Promise<string> => {
    try {
      const req = JSON.parse(reqJson) as {
        op: "list" | "read" | "write" | "invoke";
        prefix: string;
        subPath?: string;
        bytesB64?: string;
        args?: Record<string, unknown>;
      };
      const target = byPrefix.get(normalizePrefixKey(req.prefix));
      if (!target || target.kind === "map") {
        return JSON.stringify({ ok: false, error: `projection '${req.prefix}' not registered` });
      }
      if (target.kind === "tool") {
        if (req.op !== "invoke") {
          return JSON.stringify({ ok: false, error: `unsupported op '${req.op}' on tool` });
        }
        const out = normalizeToolOutcome(await target.invoke(req.args ?? {}));
        return JSON.stringify({ ok: true, data: out });
      }

      if (req.op === "list") {
        const list = await target.list();
        return JSON.stringify({ ok: true, data: list });
      }
      if (req.op === "read") {
        const bytes = await target.read(req.subPath ?? "");
        if (bytes === null || bytes === undefined) {
          return JSON.stringify({ ok: true, data: null });
        }
        return JSON.stringify({ ok: true, data: toBuffer(bytes).toString("base64") });
      }
      if (req.op === "write") {
        if (!target.write) {
          return JSON.stringify({ ok: false, error: `projection '${req.prefix}' is read-only` });
        }
        const buf = Buffer.from(req.bytesB64 ?? "", "base64");
        await target.write(req.subPath ?? "", buf);
        return JSON.stringify({ ok: true, data: null });
      }
      if (req.op === "invoke") {
        if (!target.invoke) {
          return JSON.stringify({
            ok: false,
            error: `projection '${req.prefix}' is not executable`,
          });
        }
        const out = await target.invoke(req.subPath ?? "", req.args ?? {});
        return JSON.stringify({ ok: true, data: out });
      }
      return JSON.stringify({ ok: false, error: "unsupported projection op" });
    } catch (err) {
      return JSON.stringify({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  return { specsJson: JSON.stringify(specs), cb };
}

function serializeDbRowValue(val: unknown): unknown {
  if (val === null || val === undefined) {
    return null;
  }
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    return { __brainfsB64: Buffer.from(val).toString("base64") };
  }
  if (val instanceof Date) {
    return val.toISOString();
  }
  if (typeof val === "bigint") {
    return val.toString();
  }
  return val;
}

function createDbAdapterBridge(
  queryFn: NonNullable<BrainFsDbAdapter["query"]>,
): (reqJson: string) => Promise<string> {
  return async (reqJson: string): Promise<string> => {
    try {
      const req = JSON.parse(reqJson) as {
        sql: string;
        params?: unknown[];
      };
      const rawParams = req.params ?? [];
      const decodedParams = rawParams.map((p) => {
        if (
          p &&
          typeof p === "object" &&
          "__brainfsB64" in p &&
          typeof (p as { __brainfsB64: unknown }).__brainfsB64 === "string"
        ) {
          return Buffer.from((p as { __brainfsB64: string }).__brainfsB64, "base64");
        }
        return p;
      });
      const res =
        decodedParams.length > 0 ? await queryFn(req.sql, decodedParams) : await queryFn(req.sql);
      const rows = (res?.rows ?? []).map((row) => {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(row)) {
          out[k] = serializeDbRowValue(v);
        }
        return out;
      });
      return JSON.stringify({ ok: true, data: rows });
    } catch (err) {
      return JSON.stringify({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

export class BrainFsTurn {
  readonly sessionId: string;
  readonly turnId: string;
  /** @internal */
  readonly _native: NativeTurnBinding;
  /** @internal */
  readonly _fs: BrainFs;
  /** @internal */
  private _commitCleanups: Array<() => void> = [];

  /** @internal */
  constructor(fs: BrainFs, sessionId: string, turnId: string, native: NativeTurnBinding) {
    this._fs = fs;
    this.sessionId = sessionId;
    this.turnId = turnId;
    this._native = native;
  }

  /** @internal */
  _onCommitCleanup(fn: () => void): void {
    this._commitCleanups.push(fn);
  }

  async readFile(path: string): Promise<Buffer> {
    try {
      return await this._native.readFile(path);
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async readFiles(paths: string[]): Promise<Buffer[]> {
    try {
      return await this._native.readFiles(paths);
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async readText(path: string): Promise<string> {
    const buf = await this.readFile(path);
    return buf.toString("utf8");
  }

  async readLines(path: string, startLine: number, endLine: number): Promise<string> {
    try {
      return await this._native.readLines(path, startLine, endLine);
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async writeFile(
    path: string,
    content: Buffer | Uint8Array | string,
    opts: TurnWriteOptions = {},
  ): Promise<void> {
    const hasExpected = Object.hasOwn(opts, "expectedHash");
    const buf = toBuffer(content);
    try {
      const handledSync = this._native.tryWriteFileSync(
        path,
        buf,
        opts.mode ?? null,
        opts.symlinkTarget ?? null,
        hasExpected,
        opts.expectedHash ?? null,
      );
      if (handledSync) {
        return;
      }
      await this._native.writeFile(
        path,
        buf,
        opts.mode ?? null,
        opts.symlinkTarget ?? null,
        hasExpected,
        opts.expectedHash ?? null,
      );
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async writeFiles(items: TurnWriteBatchItem[]): Promise<void> {
    if (items.length === 0) {
      return;
    }
    const paths = new Array<string>(items.length);
    const contents = new Array<Buffer>(items.length);
    let anyMode = false;
    let anySymlink = false;
    let anyExpected = false;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      paths[i] = item.path;
      contents[i] = toBuffer(item.content);
      if (item.mode !== undefined) anyMode = true;
      if (item.symlinkTarget !== undefined) anySymlink = true;
      if (Object.hasOwn(item, "expectedHash")) anyExpected = true;
    }
    const modes = anyMode ? items.map((it) => it.mode ?? null) : null;
    const symlinkTargets = anySymlink ? items.map((it) => it.symlinkTarget ?? null) : null;
    const checkExpecteds = anyExpected
      ? items.map((it) => Object.hasOwn(it, "expectedHash"))
      : null;
    const expectedSha256s = anyExpected
      ? items.map((it) => (Object.hasOwn(it, "expectedHash") ? (it.expectedHash ?? null) : null))
      : null;
    try {
      await this._native.writeFiles(
        paths,
        contents,
        modes,
        symlinkTargets,
        checkExpecteds,
        expectedSha256s,
      );
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async writeSymlink(
    path: string,
    target: string,
    opts: { expectedHash?: string | null } = {},
  ): Promise<void> {
    await this.writeFile(path, Buffer.from(target, "utf8"), {
      mode: 0o120777,
      symlinkTarget: target,
      ...(Object.hasOwn(opts, "expectedHash") ? { expectedHash: opts.expectedHash } : {}),
    });
  }

  async editFile(path: string, oldText: string, newText: string): Promise<string> {
    try {
      return await this._native.editFile(path, oldText, newText);
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async deleteFile(path: string, opts: { expectedHash?: string | null } = {}): Promise<void> {
    const hasExpected = Object.hasOwn(opts, "expectedHash");
    try {
      await this._native.deleteFile(path, hasExpected, opts.expectedHash ?? null);
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async renameFile(
    fromPath: string,
    toPath: string,
    opts: { copySource?: boolean; expectedTargetHash?: string | null } = {},
  ): Promise<void> {
    const hasExpected = Object.hasOwn(opts, "expectedTargetHash");
    try {
      await this._native.renameFile(
        fromPath,
        toPath,
        Boolean(opts.copySource),
        hasExpected,
        opts.expectedTargetHash ?? null,
      );
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async listFiles(prefix?: string): Promise<FileEntry[]> {
    try {
      const raw = await this._native.listFiles(prefix ?? null);
      return JSON.parse(raw) as FileEntry[];
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async checkpoint(force = false): Promise<CommitTurnOutcome | null> {
    try {
      const raw = await this._native.checkpoint(force);
      return raw ? (JSON.parse(raw) as CommitTurnOutcome) : null;
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async commit(message = ""): Promise<CommitTurnOutcome> {
    for (const cleanup of this._commitCleanups.splice(0)) {
      cleanup();
    }
    try {
      const raw = await this._native.commit(message);
      return JSON.parse(raw) as CommitTurnOutcome;
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async exec(command: string, limits?: ShellLimits): Promise<ShellExecOutput> {
    const merged: ShellLimits = {
      ...(this._fs.shellLimits ?? {}),
      ...(limits ?? {}),
    };
    const hasAny =
      merged.maxLoopIterations !== undefined ||
      merged.maxFuel !== undefined ||
      merged.maxOutputBytes !== undefined ||
      merged.maxMemoryBytes !== undefined;
    try {
      const raw = await this._native.execShell(command, hasAny ? JSON.stringify(merged) : null);
      return JSON.parse(raw) as ShellExecOutput;
    } catch (err) {
      unwrapNativeError(err);
    }
  }
}

export class BrainFs {
  readonly workspaceId: string;
  readonly shellLimits?: ShellLimits;
  /** @internal */
  readonly _native: NativeFsBinding;

  private constructor(workspaceId: string, native: NativeFsBinding, shellLimits?: ShellLimits) {
    this.workspaceId = workspaceId;
    this._native = native;
    this.shellLimits = shellLimits;
  }

  static async open(options: BrainFsOptions): Promise<BrainFs> {
    const nativeMod = loadNativeModule();
    if (options.dbAdapter && !options.dbAdapter.connectionString && !options.dbAdapter.query) {
      throw new BrainFsSdkError(
        "invalid_argument",
        "dbAdapter must provide either connectionString or query(sql, params)",
      );
    }
    const databaseUrl = options.databaseUrl ?? options.dbAdapter?.connectionString;
    const dbQueryCb =
      !databaseUrl && options.dbAdapter?.query
        ? createDbAdapterBridge(options.dbAdapter.query)
        : null;

    const mapProjections: Array<{
      prefix: string;
      writable: boolean;
      filesB64: Record<string, string>;
    }> = [];
    const callbackProjections: ProjectionRegistration[] = [];

    for (const proj of options.projections ?? []) {
      if (proj.kind === "map") {
        const filesB64: Record<string, string> = {};
        for (const [k, v] of Object.entries(proj.initialFiles ?? {})) {
          filesB64[k] = toBuffer(v).toString("base64");
        }
        mapProjections.push({
          prefix: proj.prefix,
          writable: proj.writable ?? true,
          filesB64,
        });
      } else {
        callbackProjections.push(proj);
      }
    }

    const configJson = JSON.stringify({
      workspaceId: options.workspaceId,
      databaseUrl,
      objectStoreDir: options.objectStoreDir,
      maxBytes: options.maxBytes,
      readRoots: options.readRoots,
      writeRules: options.writeRules,
      migrate: Boolean(options.migrate),
      withSearch: Boolean(options.withSearch),
      withRls: Boolean(options.withRls),
      mapProjections,
    });

    const objectStoreCb = options.objectStore ? createObjectStoreBridge(options.objectStore) : null;

    const projBridge =
      callbackProjections.length > 0 ? createProjectionBridge(callbackProjections) : null;

    try {
      const native = await nativeMod.NativeBrainFs.open(
        configJson,
        objectStoreCb,
        projBridge?.specsJson ?? null,
        projBridge?.cb ?? null,
        dbQueryCb,
      );
      return new BrainFs(options.workspaceId, native, options.shellLimits);
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  beginTurn(meta: { sessionId: string; turnId: string }): BrainFsTurn {
    const nativeTurn = this._native.beginTurn(meta.sessionId, meta.turnId);
    return new BrainFsTurn(this, meta.sessionId, meta.turnId, nativeTurn);
  }

  async stat(): Promise<WorkspaceStat> {
    try {
      return JSON.parse(await this._native.workspaceStat()) as WorkspaceStat;
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async statFile(path: string): Promise<FileEntry | null> {
    try {
      const raw = await this._native.statFile(path);
      return raw ? (JSON.parse(raw) as FileEntry) : null;
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async inspectBlob(sha256: string): Promise<BlobInfo | null> {
    try {
      const raw = await this._native.inspectBlob(sha256);
      return raw ? (JSON.parse(raw) as BlobInfo) : null;
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async readFile(path: string): Promise<Buffer> {
    try {
      return await this._native.readFile(path);
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async readFiles(paths: string[]): Promise<Buffer[]> {
    try {
      return await this._native.readFiles(paths);
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async readText(path: string): Promise<string> {
    const buf = await this.readFile(path);
    return buf.toString("utf8");
  }

  async writeFile(
    path: string,
    content: Buffer | Uint8Array | string,
    opts: { sessionId?: string; turnId?: string; mode?: number; message?: string } = {},
  ): Promise<CommitTurnOutcome | null> {
    try {
      const raw = await this._native.writeProjectionOrTurn(
        opts.sessionId ?? "default",
        opts.turnId ?? `write-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        path,
        toBuffer(content),
        opts.mode ?? null,
        null,
        opts.message ?? `write ${path}`,
      );
      return raw ? (JSON.parse(raw) as CommitTurnOutcome) : null;
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async listFiles(prefix?: string): Promise<FileEntry[]> {
    try {
      return JSON.parse(await this._native.listFiles(prefix ?? null)) as FileEntry[];
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async claimPaths(sessionId: string, patterns: string[], ttlSecs: number): Promise<PathClaim[]> {
    try {
      return JSON.parse(await this._native.claimPaths(sessionId, patterns, ttlSecs)) as PathClaim[];
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async releaseClaim(claimId: string, sessionId?: string): Promise<boolean> {
    try {
      return await this._native.releaseClaim(claimId, sessionId ?? null);
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async gcBlobs(opts: { retainCommits?: number } = {}): Promise<GcResult> {
    try {
      return JSON.parse(await this._native.gcBlobs(opts.retainCommits ?? 0)) as GcResult;
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  /**
   * Pins up to 10,000 digests under `scopeId`, all or nothing, so `gcBlobs`, history pruning
   * and workspace deletion keep them. Each digest must be readable by this workspace or
   * already pinned by the scope; otherwise the call fails with `blob_not_found` and
   * `err.sha256s`.
   */
  async pinBlobs(scopeId: string, sha256s: string[]): Promise<PinResult> {
    try {
      return JSON.parse(await this._native.pinBlobs(scopeId, sha256s)) as PinResult;
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  /** Removes the pins of `scopeId` on `sha256s`; the next `gcBlobs` may reclaim them. */
  async unpinBlobs(scopeId: string, sha256s: string[]): Promise<UnpinResult> {
    try {
      return JSON.parse(await this._native.unpinBlobs(scopeId, sha256s)) as UnpinResult;
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  /** Removes every pin of `scopeId`, whatever their number. */
  async unpinScope(scopeId: string): Promise<UnpinResult> {
    try {
      return JSON.parse(await this._native.unpinScope(scopeId)) as UnpinResult;
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  /** One page of the pins of `scopeId`, sorted by `sha256`. */
  async listPinnedBlobs(scopeId: string, opts: ListPinnedBlobsOptions = {}): Promise<PinnedBlob[]> {
    const { after, limit } = opts;
    if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 10_000)) {
      throw new BrainFsSdkError("invalid_argument", "limit must be an integer from 1 to 10000");
    }
    try {
      return JSON.parse(
        await this._native.listPinnedBlobs(scopeId, after ?? null, limit ?? null),
      ) as PinnedBlob[];
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  /**
   * Authorizes this workspace to commit up to 10,000 digests that `scopeId` pins, all or
   * nothing, with no byte copy. A later commit names them by digest within the 15-minute
   * staging window. A digest the scope does not pin fails with `blob_not_found`.
   */
  async stagePinnedBlobs(scopeId: string, sha256s: string[]): Promise<StagePinnedResult> {
    try {
      return JSON.parse(await this._native.stagePinnedBlobs(scopeId, sha256s)) as StagePinnedResult;
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  /**
   * Reads a blob that `scopeId` pins, whole, verified against its size and sha256. Works after
   * the workspace that wrote it is gone. A digest the scope does not pin fails with
   * `blob_not_found`.
   */
  async readPinnedBlob(scopeId: string, sha256: string): Promise<Buffer> {
    try {
      return await this._native.readPinnedBlob(scopeId, sha256);
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async fileHistory(path: string, limit = 50): Promise<FileRevision[]> {
    try {
      return JSON.parse(await this._native.fileHistory(path, limit)) as FileRevision[];
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async restoreFile(
    path: string,
    commitId: number,
    meta: { sessionId: string; turnId: string },
  ): Promise<CommitTurnOutcome> {
    try {
      return JSON.parse(
        await this._native.restoreFile(meta.sessionId, meta.turnId, path, commitId),
      ) as CommitTurnOutcome;
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async indexFile(path: string, opts: { embedding?: number[] } | null = {}): Promise<void> {
    try {
      await this._native.indexFile(path, opts?.embedding ?? null);
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async search(
    query: string,
    opts: { embedding?: number[]; limit?: number } | null = {},
  ): Promise<SearchHit[]> {
    try {
      return JSON.parse(
        await this._native.search(query, opts?.embedding ?? null, opts?.limit ?? 10),
      ) as SearchHit[];
    } catch (err) {
      unwrapNativeError(err);
    }
  }
}

export interface MountBudgetOptions {
  maxOpenFiles: number;
  maxRamBytes: number;
  maxCacheBytes: number;
  maxInflightFetches: number;
}

export interface MountNodeInfo {
  path: string;
  sha256: string;
  byteSize: number;
  mode: number;
  commitId: number;
  mtimeNs: number;
  dirty: boolean;
  tier: string;
  claim: string;
}

export class MountVfsProbe {
  private readonly _native: NativeMountVfsBinding;

  constructor(workspaceId: string, budget: MountBudgetOptions, fetchDelayMs = 0) {
    this._native = loadNativeModule().NativeMountVfs.create(
      workspaceId,
      JSON.stringify(budget),
      fetchDelayMs,
    );
  }

  setFetchDelayMs(delayMs: number): void {
    this._native.setFetchDelayMs(delayMs);
  }

  fetchCount(): number {
    return this._native.fetchCount();
  }

  putRemoteBlob(sha256: string, content: Buffer | string): void {
    const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    this._native.putRemoteBlob(sha256, buf);
  }

  seedFile(opts: {
    path: string;
    sha256: string;
    byteSize: number;
    mode?: number;
    commitId: number;
    mtimeNs: number;
  }): void {
    this._native.seedFile(
      opts.path,
      opts.sha256,
      opts.byteSize,
      opts.mode ?? 0o644,
      opts.commitId,
      opts.mtimeNs,
    );
  }

  applyCommitEvent(event: Record<string, unknown>, observedNowNs: number): void {
    try {
      this._native.applyCommitEvent(JSON.stringify(event), observedNowNs);
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  statNode(path: string): MountNodeInfo {
    try {
      return JSON.parse(this._native.statNode(path)) as MountNodeInfo;
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  async openFile(
    path: string,
    writable = false,
  ): Promise<{ fh: number; flags: { keepCache: boolean; directIo: boolean } }> {
    try {
      return JSON.parse(await this._native.openFile(path, writable)) as {
        fh: number;
        flags: { keepCache: boolean; directIo: boolean };
      };
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  readHandle(fh: number, offset: number, size: number): Buffer {
    try {
      return this._native.readHandle(fh, offset, size);
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  releaseHandle(fh: number): void {
    try {
      this._native.releaseHandle(fh);
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  setCustomXattr(path: string, attrName: string, value: Buffer | string): void {
    try {
      const buf = typeof value === "string" ? Buffer.from(value, "utf8") : value;
      this._native.setCustomXattr(path, attrName, buf);
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  listxattr(
    path: string,
    size: number,
  ): { kind: "size"; size: number } | { kind: "data"; size: number; names: string[] } {
    try {
      return JSON.parse(this._native.listxattr(path, size));
    } catch (err) {
      unwrapNativeError(err);
    }
  }

  getxattr(
    path: string,
    attrName: string,
    size: number,
  ): { kind: "size"; size: number } | { kind: "data"; size: number; utf8: string } {
    try {
      return JSON.parse(this._native.getxattr(path, attrName, size));
    } catch (err) {
      unwrapNativeError(err);
    }
  }
}

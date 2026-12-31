/**
 * Guard of the native addon loader and the platform packages (BFS-33).
 *
 * `@braingrid/brainfs` ships no `.node` file. Each supported machine gets its addon from its own
 * platform package, `@braingrid/brainfs-<target>`, which the main package lists as an optional
 * dependency at publish time (`scripts/npm-release.mjs stamp`).
 */

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  BrainFsSdkError,
  loadNativeModuleFrom,
  type MachineDescription,
  type NativeLoadContext,
  nativePackageName,
  nativeTarget,
  packageInstalledFrom,
} from "../../packages/brainfs/src/index.js";
import { detectMusl, NATIVE_TARGETS } from "../../packages/brainfs/src/native-target.js";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");

function machine(platform: string, arch: string, libc: string): MachineDescription {
  return { platform, arch, musl: libc === "musl" };
}

const nodeRequire = createRequire(import.meta.url);

/** The error Node's own `require` throws for a module that is not there, as the loader sees it. */
function moduleNotFound(id: string): Error {
  try {
    nodeRequire(id);
  } catch (err) {
    return err as Error;
  }
  throw new Error(`${id} resolves in this checkout, so it cannot stand for a missing module`);
}

/** A loader context with no local build and the given installed packages. */
function context(
  m: MachineDescription,
  installed: Record<string, unknown>,
  local: Record<string, unknown> = {},
): NativeLoadContext {
  return {
    machine: () => m,
    localCandidates: ["/sdk/brainfs.node"],
    exists: (path) => path in local,
    requireModule: (id) => {
      if (id in local) return local[id];
      if (id in installed) return installed[id];
      throw moduleNotFound(id);
    },
    packageInstalled: (id) => id in installed,
  };
}

describe("BFS-33 AC1: Each supported machine maps to its own platform package", () => {
  const rows: Array<[string, string, string, string, string]> = [
    ["AC1.1", "linux", "x64", "glibc", "@braingrid/brainfs-linux-x64-gnu"],
    ["AC1.2", "linux", "arm64", "glibc", "@braingrid/brainfs-linux-arm64-gnu"],
    ["AC1.3", "linux", "x64", "musl", "@braingrid/brainfs-linux-x64-musl"],
    ["AC1.4", "darwin", "arm64", "none", "@braingrid/brainfs-darwin-arm64"],
    ["AC1.5", "darwin", "x64", "none", "@braingrid/brainfs-darwin-x64"],
  ];
  it.each(rows)("BFS-33 %s: %s %s %s loads %s", (_id, platform, arch, libc, pkg) => {
    const m = machine(platform, arch, libc);
    const target = nativeTarget(m);
    expect(target).not.toBeNull();
    expect(nativePackageName(target as NonNullable<typeof target>)).toBe(pkg);
    const addon = { from: pkg };
    expect(loadNativeModuleFrom(context(m, { [pkg]: addon }))).toBe(addon);
  });

  it("BFS-33 R1: a local development build loads first, with or without a platform package", () => {
    const m = machine("darwin", "arm64", "none");
    const local = { "/sdk/brainfs.node": { from: "local" } };
    const probed = context(m, {}, local);
    let machineProbes = 0;
    probed.machine = () => {
      machineProbes += 1;
      return m;
    };
    expect(loadNativeModuleFrom(probed)).toEqual({ from: "local" });
    expect(machineProbes).toBe(0);
    expect(
      loadNativeModuleFrom(
        context(m, { "@braingrid/brainfs-darwin-arm64": { from: "pkg" } }, local),
      ),
    ).toEqual({ from: "local" });
  });

  describe("BFS-33 R1: a Linux machine is glibc when Node reports a glibc runtime, and musl otherwise", () => {
    const report = (header: Record<string, unknown> | Error) => ({
      excludeNetwork: false,
      getReport: () => {
        if (header instanceof Error) throw header;
        return { header };
      },
    });
    it.each([
      ["glibc 2.36 reported", "linux", report({ glibcVersionRuntime: "2.36" }), false],
      ["no glibc reported (Alpine)", "linux", report({}), true],
      ["an empty glibc version", "linux", report({ glibcVersionRuntime: "" }), true],
      ["the report throws", "linux", report(new Error("report off")), true],
      // null, not undefined: an undefined argument takes the default, this process's own report.
      ["no report at all", "linux", null, true],
      ["macOS, whatever the report says", "darwin", report({}), false],
    ] as const)("%s", (_case, platform, r, musl) => {
      expect(detectMusl(platform, r)).toBe(musl);
    });

    it("asks the report to leave out the network section, and restores the setting", () => {
      let excludedDuringCall: boolean | undefined;
      const r = {
        excludeNetwork: false,
        getReport() {
          excludedDuringCall = this.excludeNetwork;
          return { header: { glibcVersionRuntime: "2.39" } };
        },
      };
      expect(detectMusl("linux", r)).toBe(false);
      expect(excludedDuringCall).toBe(true);
      expect(r.excludeNetwork).toBe(false);
    });
  });

  it("BFS-33 R2: an installed package whose addon file is missing passes Node's error through", () => {
    const m = machine("linux", "x64", "glibc");
    const ctx = context(m, {});
    const missingFile =
      "/app/node_modules/@braingrid/brainfs-linux-x64-gnu/brainfs.linux-x64-gnu.node";
    ctx.requireModule = () => {
      throw moduleNotFound(missingFile);
    };
    ctx.packageInstalled = () => true;
    expect(() => loadNativeModuleFrom(ctx)).toThrow(missingFile);
    try {
      loadNativeModuleFrom(ctx);
    } catch (err) {
      expect(err).not.toBeInstanceOf(BrainFsSdkError);
    }
  });

  it("BFS-33 R2: under Yarn Plug'n'Play, a platform package npm skipped is native_binary_missing", () => {
    const m = machine("linux", "x64", "glibc");
    const ctx = context(m, {});
    // The error Yarn 4.5 PnP throws for an optional platform package it did not install
    // (captured from a real project: esbuild requiring @esbuild/linux-x64 on macOS).
    ctx.requireModule = () => {
      throw Object.assign(
        new Error(
          "Required unplugged package missing from disk. This may happen when switching branches without running installs (unplugged packages must be fully materialized on disk to work).",
        ),
        { code: "MODULE_NOT_FOUND", pnpCode: "QUALIFIED_PATH_RESOLUTION_FAILED" },
      );
    };
    expect(() => loadNativeModuleFrom(ctx)).toThrow(BrainFsSdkError);
    expect(() => loadNativeModuleFrom(ctx)).toThrow("install @braingrid/brainfs-linux-x64-gnu");
  });

  describe("BFS-33 R2: the real packageInstalled check, with Node's own require", () => {
    // A project with one platform package installed whose addon file is gone, and none other.
    const project = mkdtempSync(join(tmpdir(), "brainfs-installed-"));
    afterAll(() => rmSync(project, { recursive: true, force: true }));
    const pkgDir = join(project, "node_modules", "@braingrid", "brainfs-linux-x64-gnu");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({
        name: "@braingrid/brainfs-linux-x64-gnu",
        main: "brainfs.linux-x64-gnu.node",
      }),
    );
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "kernos-app" }));
    const req = createRequire(join(project, "index.js"));
    const realContext = (m: MachineDescription): NativeLoadContext => ({
      machine: () => m,
      localCandidates: [],
      exists: () => false,
      requireModule: (id) => req(id),
      packageInstalled: packageInstalledFrom(req),
    });

    it("says installed for a package whose addon is gone, and not installed for an absent one", () => {
      const installed = packageInstalledFrom(req);
      expect(installed("@braingrid/brainfs-linux-x64-gnu")).toBe(true);
      expect(installed("@braingrid/brainfs-darwin-arm64")).toBe(false);
    });

    it("an absent platform package is native_binary_missing", () => {
      const run = () => loadNativeModuleFrom(realContext(machine("darwin", "arm64", "none")));
      expect(run).toThrow(BrainFsSdkError);
      expect(run).toThrow("install @braingrid/brainfs-darwin-arm64");
    });

    it("an installed package with no addon file passes Node's error through", () => {
      let err: unknown;
      try {
        loadNativeModuleFrom(realContext(machine("linux", "x64", "glibc")));
      } catch (e) {
        err = e;
      }
      expect(err).not.toBeInstanceOf(BrainFsSdkError);
      expect((err as { code?: string }).code).toBe("MODULE_NOT_FOUND");
    });
  });

  it("BFS-33 R2: an addon that fails to load passes its own error through", () => {
    const m = machine("linux", "x64", "glibc");
    const ctx = context(m, {});
    ctx.requireModule = () => {
      throw Object.assign(new Error("GLIBC_2.39 not found"), { code: "ERR_DLOPEN_FAILED" });
    };
    expect(() => loadNativeModuleFrom(ctx)).toThrow("GLIBC_2.39 not found");
  });
});

describe("BFS-33 AC2: A machine with no loadable addon gets an error that names the fix", () => {
  const rows: Array<[string, string, string, string, string]> = [
    ["AC2.1", "win32", "x64", "none", "win32-x64"],
    ["AC2.2", "linux", "arm64", "musl", "linux-arm64-musl"],
    ["AC2.3", "linux", "ia32", "glibc", "linux-x64-gnu, linux-arm64-gnu"],
    ["AC2.4", "darwin", "arm64", "none", "@braingrid/brainfs-darwin-arm64"],
  ];
  it.each(rows)("BFS-33 %s: %s %s %s names %s", (_id, platform, arch, libc, text) => {
    let caught: unknown;
    try {
      loadNativeModuleFrom(context(machine(platform, arch, libc), {}));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BrainFsSdkError);
    expect((caught as BrainFsSdkError).code).toBe("native_binary_missing");
    expect((caught as BrainFsSdkError).message).toContain(text);
    if (_id !== "AC2.4") {
      expect((caught as BrainFsSdkError).message).toContain(NATIVE_TARGETS.join(", "));
    } else {
      expect((caught as BrainFsSdkError).message).toContain("pnpm build");
    }
  });
});

describe("BFS-33 AC4: Each package declares its target and the shared version", () => {
  const work = mkdtempSync(join(tmpdir(), "bfs33-ac4-"));
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  const readManifest = (dir: string) =>
    JSON.parse(readFileSync(join(REPO_ROOT, dir, "package.json"), "utf8")) as Record<
      string,
      unknown
    >;

  it("BFS-33 AC4.1: @braingrid/brainfs ships no addon, no dependency, the README, LICENSE and logo, and 5 optionalDependencies after stamping", () => {
    const main = readManifest("packages/brainfs");
    const version = readManifest("").version;
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(main.version).toBe(version);
    expect((main.files as string[]).some((f) => f.includes(".node"))).toBe(false);
    expect(main.files).toEqual(
      expect.arrayContaining(["dist", "README.md", "LICENSE", "docs/assets/logo.png"]),
    );
    expect(Object.keys((main.dependencies as object | undefined) ?? {})).toEqual([]);
    expect(main.optionalDependencies).toBeUndefined();

    // Stamp a copy of the repository, as the release does, and pack it.
    const root = join(work, "repo");
    mkdirSync(join(root, "packages/brainfs/dist"), { recursive: true });
    cpSync(
      join(REPO_ROOT, "packages/brainfs/package.json"),
      join(root, "packages/brainfs/package.json"),
    );
    cpSync(join(REPO_ROOT, "packages/brainfs/npm"), join(root, "packages/brainfs/npm"), {
      recursive: true,
      filter: (src) => !src.endsWith(".node"),
    });
    writeFileSync(join(root, "packages/brainfs/dist/index.js"), "export {};\n");
    writeFileSync(join(root, "README.md"), "# brainfs\n");
    writeFileSync(join(root, "LICENSE"), "MIT\n");
    mkdirSync(join(root, "docs/assets"), { recursive: true });
    writeFileSync(join(root, "docs/assets/logo.png"), "png");
    execFileSync(process.execPath, [
      join(REPO_ROOT, "scripts/npm-release.mjs"),
      "--root",
      root,
      "stamp",
    ]);

    const stamped = JSON.parse(readFileSync(join(root, "packages/brainfs/package.json"), "utf8"));
    expect(stamped.optionalDependencies).toEqual({
      "@braingrid/brainfs-linux-x64-gnu": version,
      "@braingrid/brainfs-linux-arm64-gnu": version,
      "@braingrid/brainfs-linux-x64-musl": version,
      "@braingrid/brainfs-darwin-arm64": version,
      "@braingrid/brainfs-darwin-x64": version,
    });
    const packed = JSON.parse(
      execFileSync("npm", ["pack", "--dry-run", "--json"], {
        cwd: join(root, "packages/brainfs"),
        encoding: "utf8",
      }),
    ) as Array<{ files: Array<{ path: string }> }>;
    const files = packed[0].files.map((f) => f.path).sort();
    expect(files).toEqual(
      ["LICENSE", "README.md", "dist/index.js", "docs/assets/logo.png", "package.json"].sort(),
    );
  });

  const rows: Array<[string, string, string, string, string | null]> = [
    ["AC4.2", "linux-x64-gnu", "linux", "x64", "glibc"],
    ["AC4.3", "linux-arm64-gnu", "linux", "arm64", "glibc"],
    ["AC4.4", "linux-x64-musl", "linux", "x64", "musl"],
    ["AC4.5", "darwin-arm64", "darwin", "arm64", null],
    ["AC4.6", "darwin-x64", "darwin", "x64", null],
  ];
  it.each(
    rows,
  )("BFS-33 %s: @braingrid/brainfs-%s declares os %s, cpu %s, libc %s", (_id, target, os, cpu, libc) => {
    const m = readManifest(`packages/brainfs/npm/${target}`);
    expect(m.name).toBe(`@braingrid/brainfs-${target}`);
    expect(m.version).toBe(readManifest("packages/brainfs").version);
    expect(m.os).toEqual([os]);
    expect(m.cpu).toEqual([cpu]);
    expect(m.libc).toEqual(libc ? [libc] : undefined);
    expect(m.main).toBe(`brainfs.${target}.node`);
    expect(m.files).toEqual([`brainfs.${target}.node`]);
    expect(m.license).toBe("MIT");
    expect((m.repository as { url: string }).url).toBe(
      "git+https://github.com/BrainGridAI/brainfs.git",
    );
  });
});

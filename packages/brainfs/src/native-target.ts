import { readFileSync } from "node:fs";

/**
 * The machines that get a prebuilt native addon. Each target is published as its own npm
 * package (`@braingrid/brainfs-<target>`), which the main package lists as an optional
 * dependency; npm installs only the one whose `os`, `cpu` and `libc` match the machine.
 *
 * Keep this list in step with `packages/brainfs/npm/<target>/`, the build matrix in
 * `.github/workflows/native.yml` and `scripts/npm-release.mjs` (tests/unit/npm-release.test.ts).
 */
export const NATIVE_TARGETS = [
  "linux-x64-gnu",
  "linux-arm64-gnu",
  "linux-x64-musl",
  "darwin-arm64",
  "darwin-x64",
] as const;

export type NativeTarget = (typeof NATIVE_TARGETS)[number];

export const NATIVE_PACKAGE_SCOPE = "@braingrid";

export interface MachineDescription {
  platform: string;
  arch: string;
  /** True on a Linux machine whose C library is musl. Ignored on other platforms. */
  musl: boolean;
}

/** The target name of a machine, as `<platform>-<arch>[-<libc>]`, supported or not. */
export function machineTargetName(machine: MachineDescription): string {
  if (machine.platform === "linux") {
    return `linux-${machine.arch}-${machine.musl ? "musl" : "gnu"}`;
  }
  return `${machine.platform}-${machine.arch}`;
}

/** The supported target of a machine, or `null` when no prebuilt addon exists for it. */
export function nativeTarget(machine: MachineDescription): NativeTarget | null {
  const name = machineTargetName(machine);
  return (NATIVE_TARGETS as readonly string[]).includes(name) ? (name as NativeTarget) : null;
}

export function nativePackageName(target: NativeTarget): string {
  return `${NATIVE_PACKAGE_SCOPE}/brainfs-${target}`;
}

export function nativeFileName(target: NativeTarget): string {
  return `brainfs.${target}.node`;
}

/** Detects a musl C library. Returns false on any platform other than Linux. */
export function detectMusl(platform: string = process.platform): boolean {
  if (platform !== "linux") {
    return false;
  }
  try {
    if (readFileSync("/usr/bin/ldd", "utf8").includes("musl")) {
      return true;
    }
  } catch {
    // No ldd script (distroless images): fall back to the process report.
  }
  const report = process.report?.getReport() as
    | { header?: { glibcVersionRuntime?: string } }
    | undefined;
  return !report?.header?.glibcVersionRuntime;
}

export function currentMachine(): MachineDescription {
  return { platform: process.platform, arch: process.arch, musl: detectMusl() };
}

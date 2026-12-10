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

const NATIVE_PACKAGE_SCOPE = "@braingrid";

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

interface NodeReport {
  excludeNetwork?: boolean;
  getReport(): unknown;
}

/** The glibc version the Node process reports, or `undefined` when it reports none. */
function reportedGlibc(report: NodeReport | null): string | undefined {
  if (!report) {
    return undefined;
  }
  // The network section is the slow part of a report, and the C library needs none of it.
  const excludeNetwork = report.excludeNetwork;
  report.excludeNetwork = true;
  try {
    const header = (report.getReport() as { header?: { glibcVersionRuntime?: unknown } }).header;
    return typeof header?.glibcVersionRuntime === "string" && header.glibcVersionRuntime !== ""
      ? header.glibcVersionRuntime
      : undefined;
  } catch {
    return undefined;
  } finally {
    report.excludeNetwork = excludeNetwork;
  }
}

/**
 * True on a Linux machine whose C library is musl. A Linux process is glibc when Node reports a
 * glibc runtime, and musl otherwise: the same signal npm's libc filter reads to pick the platform
 * package it installs. Always false on other platforms. `report` defaults to `process.report`;
 * `null` stands for a Node process with no report API.
 */
export function detectMusl(
  platform: string = process.platform,
  report: NodeReport | null = (process.report as NodeReport | undefined) ?? null,
): boolean {
  if (platform !== "linux") {
    return false;
  }
  return reportedGlibc(report) === undefined;
}

export function currentMachine(): MachineDescription {
  return { platform: process.platform, arch: process.arch, musl: detectMusl() };
}

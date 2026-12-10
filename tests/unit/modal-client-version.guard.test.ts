/**
 * Guard of the Modal client version.
 *
 * The live sandbox suites (`tests/integration/cloud-sandboxes.test.ts`,
 * `scripts/bench-cloud-sandboxes.mjs`) create their sandboxes in the Modal app
 * `brainfs-ci-sandboxes`. Modal runs a sandbox on its new backend only when the client that
 * creates it is npm `modal` 0.11.0 or later. An older client keeps the sandboxes on the old
 * backend with no error, so this test pins the version the repository installs.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MODAL_NEW_BACKEND_MIN_CLIENT,
  modalSandboxBackend,
} from "../integration/helpers/modal-sandbox-backend.js";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const read = (rel: string) => readFileSync(resolve(REPO_ROOT, rel), "utf8");

type Version = [number, number, number];
type Check = { ok: true; versions: string[] } | { ok: false; reason: string };

function parseVersion(text: string): Version | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function atLeast(version: string, min: string): boolean {
  const v = parseVersion(version);
  const floor = parseVersion(min);
  if (!v || !floor) return false;
  for (let i = 0; i < 3; i += 1) {
    const a = v[i] ?? 0;
    const b = floor[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/** The lowest version a package.json range allows. Reads `x.y.z`, `^x.y.z` and `~x.y.z`. */
function checkPackageRange(range: string | undefined): Check {
  if (range === undefined) return { ok: false, reason: "no modal dependency in package.json" };
  const m = /^[\^~]?(\d+\.\d+\.\d+)$/.exec(range.trim());
  const lowest = m?.[1];
  if (!lowest) return { ok: false, reason: `unreadable modal range "${range}"` };
  return atLeast(lowest, MODAL_NEW_BACKEND_MIN_CLIENT)
    ? { ok: true, versions: [lowest] }
    : {
        ok: false,
        reason: `modal range allows ${lowest}, below ${MODAL_NEW_BACKEND_MIN_CLIENT}`,
      };
}

/** Every resolved `modal@x.y.z` entry of a pnpm-lock.yaml (packages and snapshots). */
function checkLockfile(lock: string): Check {
  const versions = new Set<string>();
  const entry = /^ {2}'?modal@(\d+\.\d+\.\d+)(?:\([^)\n]*\))*'?:/gm;
  for (let m = entry.exec(lock); m; m = entry.exec(lock)) {
    if (m[1]) versions.add(m[1]);
  }
  if (versions.size === 0) return { ok: false, reason: "no modal@ entry in pnpm-lock.yaml" };
  const low = [...versions].filter((v) => !atLeast(v, MODAL_NEW_BACKEND_MIN_CLIENT));
  return low.length === 0
    ? { ok: true, versions: [...versions] }
    : {
        ok: false,
        reason: `pnpm-lock.yaml resolves modal ${low.join(", ")}, below ${MODAL_NEW_BACKEND_MIN_CLIENT}`,
      };
}

const PACKAGE_JSON = JSON.parse(read("package.json")) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

describe("npm modal client (the brainfs-ci-sandboxes app)", () => {
  it("the package.json range allows nothing below 0.11.0", () => {
    const range = PACKAGE_JSON.dependencies?.modal ?? PACKAGE_JSON.devDependencies?.modal;
    expect(checkPackageRange(range)).toEqual({ ok: true, versions: ["0.12.0"] });
  });

  it("every modal version pnpm-lock.yaml resolves is 0.11.0 or later", () => {
    expect(checkLockfile(read("pnpm-lock.yaml"))).toEqual({ ok: true, versions: ["0.12.0"] });
  });

  it("a range of ^0.9.0 fails and names 0.9.0", () => {
    const result = checkPackageRange("^0.9.0");
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain("0.9.0");
  });

  it("refuses an old resolution, a missing entry and an unreadable range", () => {
    const oldLock = "packages:\n\n  modal@0.9.0:\n    resolution: {integrity: sha512-x}\n";
    expect(checkLockfile(oldLock)).toMatchObject({ ok: false });
    expect(
      checkLockfile("packages:\n\n  ms@2.1.3:\n    resolution: {integrity: sha512-x}\n"),
    ).toEqual({ ok: false, reason: "no modal@ entry in pnpm-lock.yaml" });
    expect(checkPackageRange("latest")).toMatchObject({ ok: false });
    expect(checkPackageRange(undefined)).toMatchObject({ ok: false });
  });
});

describe("the sandbox id shows the Modal backend", () => {
  it.each([
    ["sb-01M9B5YTZ2JKCSF68K3PDG8Y1B", "new"],
    ["sb-8S8XagH0Lxay73toKBgI9z", "old"],
    ["sb-lvHLCS0jRV1SsWkSqgvHUC", "old"],
    ["sx-01M9B5YTZ2JKCSF68K3PDG8Y1B", "unknown"],
    ["sb-gone", "unknown"],
  ])("%s reads as the %s backend", (id, backend) => {
    expect(modalSandboxBackend(id)).toBe(backend);
  });
});

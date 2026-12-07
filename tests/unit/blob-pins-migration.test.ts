import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const MIGRATIONS = resolve(REPO_ROOT, "migrations");

function commitImplBody(sql: string): string {
  const start = sql.indexOf("CREATE OR REPLACE FUNCTION app_commit_fs_turn_impl(");
  expect(start, "app_commit_fs_turn_impl not found").toBeGreaterThanOrEqual(0);
  const end = sql.indexOf("\n$$;", start);
  expect(end).toBeGreaterThan(start);
  return sql.slice(start, end + "\n$$;".length);
}

function normalize(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

function removeOnce(body: string, term: string): string {
  const at = body.indexOf(term);
  expect(at, `term not found: ${term}`).toBeGreaterThanOrEqual(0);
  const rest = body.slice(at + term.length);
  expect(rest.includes(term), `term found twice: ${term}`).toBe(false);
  return body.slice(0, at) + rest;
}

describe("BFS-15 blob pins migration and review bar", () => {
  it("BFS-15 AC17: The re-created commit function differs from 0.1.0 only by pin counting", () => {
    const pinsFile = readdirSync(MIGRATIONS).find((f) => /^\d{14}_blob_pins\.sql$/.test(f));
    expect(pinsFile, "the blob_pins migration exists").toBeTruthy();
    const original = commitImplBody(
      readFileSync(resolve(MIGRATIONS, "20261206221023_perf_bulk_ops.sql"), "utf8"),
    );
    let recreated = commitImplBody(readFileSync(resolve(MIGRATIONS, pinsFile as string), "utf8"));

    recreated = normalize(recreated);
    for (const term of [
      "+ (SELECT count(*) FROM fs_blob_pins p WHERE p.sha256 = b.sha256)",
      "+ (SELECT count(*) FROM fs_blob_pins p WHERE p.sha256 = s)",
    ]) {
      recreated = removeOnce(recreated, term);
    }
    expect(normalize(recreated)).toBe(normalize(original));
  });

  it("BFS-15 AC19: The package and crates keep the bar", () => {
    const pkg = JSON.parse(
      readFileSync(resolve(REPO_ROOT, "packages/brainfs/package.json"), "utf8"),
    ) as { dependencies?: Record<string, string> };
    expect(pkg.dependencies ?? {}).toEqual({});
    expect("dependencies" in pkg).toBe(false);

    const cargoLock = readFileSync(resolve(REPO_ROOT, "Cargo.lock"), "utf8");
    expect(cargoLock).not.toMatch(/name\s*=\s*"native-tls"/);
    expect(cargoLock).not.toMatch(/name\s*=\s*"openssl-sys"/);
  });
});

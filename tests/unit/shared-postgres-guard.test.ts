import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  externalServerUrl,
  MIGRATIONS_DIR,
  templateNameFor,
} from "../integration/helpers/global-setup-postgres.js";

// BFS-36: the integration suite shares one Postgres server. These checks need no server.

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");

function walk(dir: string, keep: (path: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "target" || entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path, keep));
    else if (keep(path)) out.push(path);
  }
  return out;
}

/** A docker argument list that starts a container of the Postgres image (the literal form). */
const RUNS_PG_CONTAINER = /\[\s*"run"[^\]]*pgvector\/pgvector/s;

describe("BFS-36 R1: no test file starts its own Postgres container", () => {
  it("BFS-36 AC1: no test file starts its own Postgres container", () => {
    const helpers = join(REPO_ROOT, "tests/integration/helpers");
    const files = [
      ...walk(join(REPO_ROOT, "tests/integration"), (p) => p.endsWith(".test.ts")),
      ...walk(join(REPO_ROOT, "crates"), (p) => p.endsWith(".rs")),
    ].filter((p) => !p.startsWith(helpers));
    expect(files.length).toBeGreaterThan(10);
    const offenders = files
      .filter((p) => {
        const src = readFileSync(p, "utf8");
        return RUNS_PG_CONTAINER.test(src) || src.includes("TEST_DATABASE_URL");
      })
      .map((p) => relative(REPO_ROOT, p));
    expect(offenders).toEqual([]);
    // The guard sees the form it refuses.
    expect(RUNS_PG_CONTAINER.test(`["run", "-d", "pgvector/pgvector:pg17"]`)).toBe(true);
    expect(RUNS_PG_CONTAINER.test(`["ps", "--filter", "ancestor=pgvector/pgvector:pg16"]`)).toBe(
      false,
    );
  });
});

describe("BFS-36 R2: the template follows the migration files", () => {
  it("BFS-36 AC3: the template name follows the bytes of the migration files", () => {
    const dir = mkdtempSync(join(tmpdir(), "brainfs-tpl-name-"));
    try {
      cpSync(MIGRATIONS_DIR, dir, { recursive: true });
      const base = templateNameFor(dir);
      expect(base).toMatch(/^brainfs_tpl_[0-9a-f]{12}$/);
      expect(templateNameFor(dir)).toBe(base);
      expect(templateNameFor(MIGRATIONS_DIR)).toBe(base);
      const first = readdirSync(dir)
        .filter((f) => f.endsWith(".sql"))
        .sort()[0] as string;
      const bytes = readFileSync(join(dir, first));
      bytes[bytes.length - 1] = bytes[bytes.length - 1] === 0x20 ? 0x0a : 0x20;
      writeFileSync(join(dir, first), bytes);
      expect(templateNameFor(dir)).not.toBe(base);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("BFS-36 R6: which variable names the server", () => {
  const cases: Array<[string, NodeJS.ProcessEnv, string | null, string | null]> = [
    [
      "1",
      { BRAINFS_TEST_PG_URL: "postgres://a/x" },
      "TEST_DATABASE_URL=postgres://b/x",
      "postgres://a/x",
    ],
    ["2", { BRAINFS_TEST_PG_URL: "", TEST_DATABASE_URL: "postgres://c/x" }, null, "postgres://c/x"],
    ["3", {}, "BRAINFS_TEST_PG_URL=postgres://d/x", "postgres://d/x"],
    [
      "4",
      { TEST_DATABASE_URL: "postgres://e/x" },
      "BRAINFS_TEST_PG_URL=postgres://f/x",
      "postgres://e/x",
    ],
    ["5", {}, 'BRAINFS_TEST_PG_URL="postgres://g/x"', "postgres://g/x"],
    ["6", {}, null, null],
  ];
  for (const [row, env, file, result] of cases) {
    it(`BFS-36 AC12.${row}: the setup uses ${result ?? "Docker"}`, () => {
      expect(externalServerUrl(env, file)).toBe(result);
    });
  }
});

describe("BFS-36 R9: the integration project runs files one at a time", () => {
  it("BFS-36 AC16: the integration project runs files one at a time", async () => {
    const config = (await import("../../vitest.config.js")).default as {
      test?: { projects?: Array<{ test?: Record<string, unknown> }> };
    };
    const integration = config.test?.projects?.find((p) => p.test?.name === "integration");
    expect(integration?.test?.fileParallelism).toBe(false);
    expect(integration?.test?.globalSetup).toEqual([
      "tests/integration/helpers/global-setup-postgres.ts",
    ]);
  });
});

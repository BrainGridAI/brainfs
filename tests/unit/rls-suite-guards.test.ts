import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// BFS-9: the RLS suite runs against a server named by BRAINFS_TEST_PG_URL, which may be shared, and
// its assertions are the proof of the RLS policies. These checks need no server.

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const read = (path: string) => readFileSync(resolve(REPO_ROOT, path), "utf8");
const RLS_SUITE = "tests/integration/postgres-rls.test.ts";

describe("BFS-9 guard: the RLS suite is safe on a shared server", () => {
  it("BFS-9 guard: the suite drops only what it marked or created", () => {
    const lines = read(RLS_SUITE).split("\n");
    const src = lines.join("\n");
    expect(src).toMatch(/COMMENT ON DATABASE \$\{ident\(db\)\} IS '\$\{SUITE_MARK\}'/);
    const drops = lines
      .map((line, at) => ({ line, at }))
      .filter(({ line }) => /DROP (DATABASE|ROLE)\b/.test(line));
    expect(drops.length).toBeGreaterThan(0);
    for (const { line, at } of drops) {
      if (line.includes("${")) {
        const before = lines.slice(Math.max(0, at - 6), at).join("\n");
        expect(before, `line ${at + 1} drops a name it did not check`).toContain("!== SUITE_MARK");
      } else {
        const [, kind, name] = /DROP (DATABASE|ROLE) (?:IF EXISTS )?(\w+)/.exec(line) ?? [];
        expect(src, `line ${at + 1} drops ${name}, which the suite never creates`).toMatch(
          new RegExp(`CREATE ${kind} ${name}\\b`),
        );
      }
    }
  });

  it("BFS-9 guard: every file that turns RLS on takes the suite lock in the postgres database", async () => {
    const { rlsSuiteLockUrl } = await import("../integration/helpers/rls-suite-lock.js");
    expect(rlsSuiteLockUrl("postgres://u:p@db.example:5432/brainfs?sslmode=require")).toBe(
      "postgres://u:p@db.example:5432/postgres?sslmode=require",
    );
    const dir = resolve(REPO_ROOT, "tests/integration");
    const files = readdirSync(dir).filter((f) => f.endsWith(".test.ts"));
    const lockers = files.filter((f) => read(`tests/integration/${f}`).includes(`"--with-rls"`));
    expect(lockers).toEqual(
      expect.arrayContaining([
        "commit-model-rls.test.ts",
        "commit-rls-branches.test.ts",
        "postgres-rls.test.ts",
        "rls-catalog.test.ts",
        "rls-switch-stale-store.test.ts",
      ]),
    );
    for (const f of lockers) {
      const src = read(`tests/integration/${f}`);
      expect(src, `${f} takes its own advisory lock`).not.toContain("pg_advisory_lock(");
      expect(src, `${f} does not take the suite lock`).toContain("takeRlsSuiteLock(");
    }
  });

  it("BFS-9 guard: the suite logins have a random password that expires", () => {
    const src = read(RLS_SUITE);
    expect(src).not.toMatch(/const PW = ["'`]/);
    expect(src).toContain("const PW = randomBytes(");
    const logins = src.split("\n").filter((l) => l.includes("LOGIN PASSWORD"));
    expect(logins.length).toBeGreaterThan(0);
    for (const l of logins) expect(l).toContain("VALID UNTIL");
  });
});

describe("BFS-9 guard: the RLS and gate tests can fail", () => {
  it("BFS-9 guard: each AC3 mutation asserts the workspace of every row it returned", () => {
    const src = read(RLS_SUITE);
    const start = src.indexOf('describe("AC3 writes"');
    expect(start).toBeGreaterThan(-1);
    const block = src.slice(start, src.indexOf("for (const [i, tc] of cases.entries())", start));
    const mutations = block.split(/\n\s*\{\n\s*name: /).filter((c) => c.includes("expectRows:"));
    expect(mutations.length).toBeGreaterThanOrEqual(4);
    for (const c of mutations) {
      expect(c).toMatch(/RETURNING workspace_id, /);
      expect(c).toMatch(/expectRows: \[/);
    }
    const check = src.slice(src.indexOf("for (const [i, tc] of cases.entries())", start));
    expect(check).toContain(
      "expect(res.rows.map((r) => [r.workspace_id, r.mode])).toEqual(tc.expectRows)",
    );
  });

  it("BFS-9 guard: AC13.3 has a reversed round that alone sets each median", () => {
    const src = read("tests/unit/bench-regression-gate.test.ts");
    const start = src.indexOf('it("BFS-9 AC13.3:');
    expect(start).toBeGreaterThan(-1);
    const block = src.slice(start, src.indexOf("\n  });\n", start));
    const aggregations = [...block.matchAll(/aggregateRuns\(\[([\s\S]*?)\]\)/g)].map((m) => m[1]);
    expect(aggregations).toHaveLength(2);
    for (const rounds of aggregations) {
      const scales = [...(rounds ?? "").matchAll(/(\[\.\.\.)?scaled\(([\d.]+)/g)].map((m) => ({
        reversed: m[1] !== undefined,
        k: Number(m[2]),
      }));
      expect(scales).toHaveLength(3);
      const [reversed] = scales.filter((s) => s.reversed);
      const others = scales.filter((s) => !s.reversed).map((s) => s.k);
      expect(reversed, "one round arrives reversed").toBeDefined();
      expect(Math.min(...others)).toBeLessThan(reversed?.k ?? 0);
      expect(Math.max(...others)).toBeGreaterThan(reversed?.k ?? 0);
    }
    expect(block).toMatch(/for \(const \[i, s\] of cand\.entries\(\)\) \{\n\s*expect\(s\.p50Ms\)/);
  });
});

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BrainFs, type BrainFsDbAdapter, BrainFsSdkError } from "@braingrid/brainfs";
import * as fc from "fast-check";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FV_NEXT } from "../support/fv-next-counts.js";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-51 R5: each rule that brainfs keeps in Rust and in SQL gives one answer for generated input.
// The Rust side is the test-only twin_oracle example of brainfs-core; the SQL side is the twin
// function called directly. The same cases also run end to end on the in-memory and the dbAdapter
// stores, which must give the same outcome code.

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const ORACLE = join(
  process.env.BRAINFS_TEST_TARGET_DIR ?? join(REPO_ROOT, "target"),
  "debug/examples/twin_oracle",
);

type Pair = "glob" | "overlap" | "symlink";
type Case = { pair: Pair; a: string; b: string };
type RustAnswer = { ok: boolean } | { err: string };

const SQL: Record<Pair, string> = {
  glob: "SELECT app_glob_matches($1, $2) AS v",
  overlap: "SELECT app_patterns_overlap($1, $2) AS v",
  symlink: "SELECT app_is_valid_rel_symlink($1, $2) AS v",
};

/** R5: every input is at most 12 characters. */
const MAX_INPUT = 12;
const short = (s: string) => s.length <= MAX_INPUT;
/** R5: the alphabet of patterns. */
const TOKENS = ["a", "b", "m", "d", "t", "x", "/", "*", "**", "?", "."] as const;
const NAME = fc.stringMatching(/^[abmdtx.]{1,3}$/);
/** A name of a matched path may hold a literal wildcard character, as a stored name may (FND65). */
const PATH_NAME = fc.stringMatching(/^[abmdtx.*?]{1,3}$/);
const pattern = fc
  .array(fc.constantFrom(...TOKENS), { minLength: 1, maxLength: 12 })
  .map((t) => t.join("").slice(0, MAX_INPUT))
  .filter((p) => p.length > 0);
/** An absolute path of 1 to 4 segments. */
const absPath = fc
  .array(PATH_NAME, { minLength: 1, maxLength: 4 })
  .map((s) => `/${s.join("/")}`)
  .filter(short);
/** A link path of 1 to 4 segments, and a target of 1 to 4 segments of `..`, `.`, names or none. */
const linkPath = fc
  .array(NAME, { minLength: 1, maxLength: 4 })
  .map((s) => s.join("/"))
  .filter(short);
const target = fc
  .array(fc.oneof(fc.constant(".."), fc.constant("."), fc.constant(""), NAME), {
    minLength: 1,
    maxLength: 4,
  })
  .map((s) => s.join("/"))
  .filter(short);

async function cases(pair: Pair): Promise<Case[]> {
  const arb: fc.Arbitrary<[string, string]> =
    pair === "glob"
      ? fc.tuple(pattern, absPath)
      : pair === "overlap"
        ? fc.tuple(pattern, pattern)
        : fc.tuple(linkPath, target);
  // K2: each pair draws its cases from the seed of K2, the seed its title reports.
  const all = await fc.sample(arb, { seed: FV_NEXT.seed, numRuns: FV_NEXT.twinCases });
  return all.map(([a, b]) => ({
    pair,
    a,
    b,
  }));
}

function rustAnswers(all: Case[]): RustAnswer[] {
  const out = execFileSync(ORACLE, [], {
    input: all.map((c) => JSON.stringify(c)).join("\n"),
    encoding: "utf8",
  });
  return out
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as RustAnswer);
}

function poolAdapter(p: pg.Pool): BrainFsDbAdapter {
  return {
    query: async (sql: string, params?: unknown[]) => {
      const res = params && params.length > 0 ? await p.query(sql, params) : await p.query(sql);
      const last = Array.isArray(res) ? res[res.length - 1] : res;
      return { rows: (last?.rows ?? []) as Record<string, unknown>[] };
    },
  };
}

async function outcome(step: () => Promise<unknown>): Promise<string> {
  try {
    await step();
    return "ok";
  } catch (err) {
    return err instanceof BrainFsSdkError ? err.code : `throw: ${String(err)}`;
  }
}

let testDb: TestDatabase;
let pool: pg.Pool;
let caseNo = 0;

type StoreKind = "memory" | "dbAdapter";

async function open(kind: StoreKind): Promise<BrainFs> {
  caseNo += 1;
  const workspaceId = `kernos-twin-${kind}-${caseNo}`;
  return kind === "memory"
    ? BrainFs.open({ workspaceId })
    : BrainFs.open({ workspaceId, dbAdapter: poolAdapter(pool) });
}

/** The outcome code of one case on one store, as session B sees it. */
async function storeOutcome(kind: StoreKind, c: Case): Promise<string> {
  const fs = await open(kind);
  if (c.pair === "overlap") {
    const a = await outcome(() => fs.claimPaths("session-a", [c.a], 60));
    const b = await outcome(() => fs.claimPaths("session-b", [c.b], 60));
    return `${a}/${b}`;
  }
  if (c.pair === "glob") {
    const a = await outcome(() => fs.claimPaths("session-a", [c.a], 60));
    const turn = fs.beginTurn({ sessionId: "session-b", turnId: "t1" });
    const b = await outcome(async () => {
      await turn.writeFile(c.b.slice(1), "x");
      await turn.commit("twin");
    });
    return `${a}/${b}`;
  }
  const turn = fs.beginTurn({ sessionId: "session-b", turnId: "t1" });
  return outcome(async () => {
    await turn.writeSymlink(c.a, c.b);
    await turn.commit("twin");
  });
}

describe("BFS-51 R5 the SQL and Rust twins", () => {
  beforeAll(async () => {
    // RR3 FND107: always build, so a binary left from older Rust code never answers; cargo
    // returns at once when nothing changed.
    execFileSync("cargo", ["build", "--locked", "-p", "brainfs-core", "--example", "twin_oracle"], {
      cwd: REPO_ROOT,
      stdio: "pipe",
      // The PATH of scripts/rust-gate.mjs, so that cargo is found as in the check run.
      env: {
        ...process.env,
        PATH: `${process.env.HOME ?? ""}/.cargo/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
      },
    });
    if (!existsSync(ORACLE)) throw new Error(`cargo built no ${ORACLE}`);
    testDb = await startTestPostgresContainer();
    pool = new pg.Pool({ connectionString: testDb.url, max: 8 });
    await BrainFs.open({
      workspaceId: "bootstrap-sql-twins",
      databaseUrl: testDb.url,
      migrate: true,
    });
  }, 600_000);

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(testDb);
  });

  const PAIRS: Pair[] = ["glob", "overlap", "symlink"];
  it("BFS-51 AC11.pairs: the twin pairs are the pairs of K2", () => {
    expect(PAIRS).toHaveLength(FV_NEXT.twinPairs);
  });

  for (const pair of PAIRS) {
    it(`BFS-51 AC11.${pair}: ${FV_NEXT.twinCases} generated cases get one answer from Rust and SQL (seed ${FV_NEXT.seed})`, async () => {
      const all = await cases(pair);
      expect(all).toHaveLength(FV_NEXT.twinCases);
      expect(
        all.filter((c) => !short(c.a) || !short(c.b)),
        "inputs over 12 characters",
      ).toEqual([]);
      const rust = rustAnswers(all);
      const differences: string[] = [];
      let refused = 0;
      // RR2 FND91: each loop counts the cases it compared, apart from the generated count.
      let compared = 0;
      for (const [i, c] of all.entries()) {
        compared += 1;
        const r = rust[i];
        let sql: boolean | string;
        try {
          sql = (await pool.query(SQL[pair], [c.a, c.b])).rows[0].v as boolean;
        } catch (err) {
          sql = `raised: ${(err as Error).message}`;
        }
        const inputs = `${JSON.stringify(c.a)}, ${JSON.stringify(c.b)}`;
        if (r === undefined) {
          differences.push(`${inputs}: no Rust answer`);
        } else if (typeof sql === "string") {
          // The SQL twin answers every input, also one that the Rust normalizer refuses.
          differences.push(`${inputs}: SQL ${sql}`);
        } else if ("ok" in r) {
          if (r.ok !== sql) differences.push(`${inputs}: Rust ${r.ok}, SQL ${sql}`);
        } else if (pair === "symlink") {
          // A target that Rust refuses must be invalid in SQL too: SQL is the boundary of a
          // caller that skips the Rust front end.
          refused += 1;
          if (sql !== false) differences.push(`${inputs}: Rust refuses (${r.err}), SQL ${sql}`);
        } else {
          // A claim pattern that Rust refuses never reaches SQL (claimPaths refuses it first,
          // AC11 end to end); the SQL twin still answers it without an error.
          refused += 1;
        }
      }
      process.stdout.write(`[TWIN] ${pair}: ${all.length} cases, ${refused} refused by Rust\n`);
      expect(compared).toBe(FV_NEXT.twinCases);
      expect(differences, differences.join("\n")).toEqual([]);

      const stores: string[] = [];
      let stored = 0;
      for (const c of all) {
        stored += 1;
        const [mem, db] = [await storeOutcome("memory", c), await storeOutcome("dbAdapter", c)];
        if (mem !== db)
          stores.push(
            `${JSON.stringify(c.a)}, ${JSON.stringify(c.b)}: memory ${mem}, dbAdapter ${db}`,
          );
      }
      expect(stored).toBe(FV_NEXT.twinCases);
      expect(stores, stores.join("\n")).toEqual([]);
    }, 600_000);
  }

  // Cases a twin difference was found on (BFS-51), kept whatever the generator draws.
  const KNOWN: Array<Case & { expected: boolean }> = [
    { pair: "glob", a: "?**", b: "/bx/bx", expected: false },
    { pair: "glob", a: "a**", b: "/ab/c", expected: false },
    { pair: "glob", a: "a**", b: "/abc", expected: true },
    { pair: "glob", a: "**a", b: "/b/a", expected: false },
    { pair: "glob", a: "a/**/b", b: "/a/b", expected: true },
    { pair: "glob", a: "**", b: "/a/b", expected: true },
    { pair: "glob", a: "/*/**", b: "/*", expected: false },
    { pair: "glob", a: "/*/**", b: "/a/b", expected: true },
    { pair: "symlink", a: "x/l", b: "a//", expected: false },
    { pair: "symlink", a: "x/l", b: "a/", expected: true },
  ];
  it("BFS-51 AC11.known: the cases of a found twin difference get one answer", async () => {
    const rust = rustAnswers(KNOWN);
    for (const [i, c] of KNOWN.entries()) {
      const r = rust[i];
      const rustValue = r !== undefined && "ok" in r ? r.ok : false;
      const sql = (await pool.query(SQL[c.pair], [c.a, c.b])).rows[0].v as boolean;
      const label = `${c.pair} ${JSON.stringify(c.a)}, ${JSON.stringify(c.b)}`;
      expect({ rust: rustValue, sql }, label).toEqual({ rust: c.expected, sql: c.expected });
    }
  });

  const AC12: Array<{ a: string; b: string; result: string }> = [
    { a: "a/*", b: "a/b", result: "path_claimed" },
    { a: "a/**", b: "a/b/c", result: "path_claimed" },
    { a: "a/?", b: "a/bc", result: "ok" },
    { a: "*.md", b: "b.txt", result: "ok" },
  ];
  for (const [i, row] of AC12.entries()) {
    it(`BFS-51 AC12.${i + 1}: session A claims ${row.a}, session B claims ${row.b}: ${row.result}`, async () => {
      for (const kind of ["memory", "dbAdapter"] as const) {
        const fs = await open(kind);
        expect(await outcome(() => fs.claimPaths("session-a", [row.a], 60)), kind).toBe("ok");
        expect(await outcome(() => fs.claimPaths("session-b", [row.b], 60)), kind).toBe(row.result);
      }
    });
  }

  // BFS-51 R14: the docs give the lock that the installed commit function takes.
  it("BFS-51 AC26: docs/architecture.md and README.md give the advisory lock of app_commit_fs_turn_impl", async () => {
    const def = (
      await pool.query(
        "SELECT pg_get_functiondef(p.oid) AS d FROM pg_proc p WHERE p.proname = 'app_commit_fs_turn_impl'",
      )
    ).rows.map((r) => r.d as string);
    expect(def).toHaveLength(1);
    const locks = [...(def[0] ?? "").matchAll(/pg_advisory_xact_lock\(([^;]*?)\);/g)].map(
      (m) => `pg_advisory_xact_lock(${m[1]})`,
    );
    expect(locks.length, "the commit takes one workspace lock").toBe(1);
    const lock = locks[0] as string;
    expect(lock).toBe("pg_advisory_xact_lock(hashtextextended(p_workspace_id, 0))");
    for (const rel of ["docs/architecture.md", "README.md"]) {
      const text = readFileSync(join(REPO_ROOT, rel), "utf8");
      expect(text, rel).toContain(lock);
      expect(text, rel).not.toContain("hashtext('brainfs')");
    }
  });
});

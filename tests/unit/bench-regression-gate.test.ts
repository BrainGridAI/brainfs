import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import * as bench from "../../scripts/bench-postgres.mjs";

interface Sample {
  id: string;
  name?: string;
  unitCount?: number;
  p50Ms: number;
  p95Ms: number;
  sqlRoundTrips?: number;
}

interface GateResult {
  passed: boolean;
  failures: string[];
  rows: Array<{ id: string; deltaPct: number; passed: boolean }>;
}

const aggregateRuns = bench.aggregateRuns as (
  runs: Array<{ results: Sample[] }>,
  opts?: { expectedIds?: readonly string[]; label?: string },
) => Sample[];
const evaluateRegressionGate = bench.evaluateRegressionGate as (
  baseline: Sample[],
  candidate: Sample[],
  opts: {
    expectedIds?: readonly string[];
    maxRegressionPct: number;
    ceilingIds?: readonly string[];
    ceilingMs?: number;
    perRoundTripMs?: number;
    floorMs?: number;
    flatIds?: readonly string[];
    flatMaxRegressionPct?: number;
  },
) => GateResult;
const gateOptionsFor = bench.gateOptionsFor as (
  opts: { searchBench?: boolean; withRls?: boolean },
  maxRegressionPct: number,
) => Parameters<typeof evaluateRegressionGate>[2];
const CORE = bench.CORE_WORKLOAD_IDS as readonly string[];
const SEARCH = bench.SEARCH_WORKLOAD_IDS as readonly string[];
const CORE_OPTS = {
  maxRegressionPct: 5,
  perRoundTripMs: bench.CORE_PER_ROUND_TRIP_MS as number,
  flatIds: bench.CORE_FLAT_IDS as readonly string[],
};

const SEARCH_OPTS = {
  expectedIds: SEARCH,
  maxRegressionPct: 10,
  ceilingIds: ["S2", "S3"],
  ceilingMs: 250,
};

function samples(ids: readonly string[], p50: (id: string, i: number) => number): Sample[] {
  return ids.map((id, i) => ({
    id,
    name: id,
    unitCount: 1,
    p50Ms: p50(id, i),
    p95Ms: p50(id, i) * 1.5,
  }));
}

const BASE_MS = (_id: string, i: number) => 100 + i * 10;

describe("BFS-9 AC13: benchmark aggregation and regression gate", () => {
  it("BFS-9 AC13.1: core W1..W9 with a max delta of +4.9% passes a 5% budget", () => {
    const base = aggregateRuns([{ results: samples(CORE, BASE_MS) }]);
    const cand = aggregateRuns([
      { results: samples(CORE, (id, i) => BASE_MS(id, i) * (id === "W5" ? 1.049 : 1.01)) },
    ]);
    const gate = evaluateRegressionGate(base, cand, { maxRegressionPct: 5 });
    expect(gate.failures).toEqual([]);
    expect(gate.passed).toBe(true);
    expect(Math.max(...gate.rows.map((r) => r.deltaPct))).toBeCloseTo(4.9, 5);
  });

  it("BFS-9 AC13.2: W3 at +5.1% fails a 5% budget and names W3", () => {
    const base = samples(CORE, BASE_MS);
    const cand = samples(CORE, (id, i) => BASE_MS(id, i) * (id === "W3" ? 1.051 : 1));
    const gate = evaluateRegressionGate(base, cand, { maxRegressionPct: 5 });
    expect(gate.passed).toBe(false);
    expect(gate.failures).toHaveLength(1);
    expect(gate.failures[0]).toContain("W3 regressed +5.1% > +5.0%");
  });

  it("BFS-9 AC13.3: rounds in a different order aggregate by ID, never by index", () => {
    // Round 2 arrives reversed (W9 first) and holds the middle value of every workload, so it
    // alone sets each median: pairing samples by index changes every median but W5's.
    const scaled = (k: number, w1 = k) =>
      samples(CORE, (id, i) => BASE_MS(id, i) * (id === "W1" ? w1 : k));
    const base = aggregateRuns([
      { results: scaled(1.0) },
      { results: [...scaled(1.1)].reverse() },
      { results: scaled(1.2) },
    ]);
    expect(base.map((s) => s.id)).toEqual([...CORE]);
    for (const [i, s] of base.entries()) expect(s.p50Ms).toBeCloseTo(1.1 * (100 + i * 10), 9);

    const cand = aggregateRuns([
      { results: scaled(0.9) },
      { results: [...scaled(1.1, 1.122)].reverse() },
      { results: scaled(1.3) },
    ]);
    for (const [i, s] of cand.entries()) {
      expect(s.p50Ms).toBeCloseTo((i === 0 ? 1.122 : 1.1) * (100 + i * 10), 9);
    }
    const gate = evaluateRegressionGate(base, cand, { maxRegressionPct: 5 });
    expect(gate.passed).toBe(true);
    const w1 = gate.rows.find((r) => r.id === "W1");
    expect(w1?.deltaPct).toBeCloseTo(2.0, 5);
    expect(Math.max(...gate.rows.map((r) => r.deltaPct))).toBeCloseTo(2.0, 5);
  });

  it("BFS-9 AC13.4: search S1..S3 within +10% and S2, S3 under 250 ms passes", () => {
    const base = samples(SEARCH, (id) => ({ S1: 40, S2: 120, S3: 200 })[id] ?? 1);
    const cand = samples(SEARCH, (id) => ({ S1: 43.9, S2: 131, S3: 219 })[id] ?? 1);
    const gate = evaluateRegressionGate(
      aggregateRuns([{ results: base }], { expectedIds: SEARCH }),
      aggregateRuns([{ results: cand }], { expectedIds: SEARCH }),
      SEARCH_OPTS,
    );
    expect(gate.failures).toEqual([]);
    expect(gate.passed).toBe(true);
  });

  it("BFS-9 AC13.5: S2 at +11.2% or S3 at 260 ms fails and names the workload", () => {
    const base = samples(SEARCH, (id) => ({ S1: 40, S2: 161.8, S3: 200 })[id] ?? 1);
    const s2 = evaluateRegressionGate(
      base,
      samples(SEARCH, (id) => ({ S1: 40, S2: 180, S3: 200 })[id] ?? 1),
      SEARCH_OPTS,
    );
    expect(s2.passed).toBe(false);
    expect(s2.failures.join("\n")).toContain("S2 regressed +11.2% > +10.0%");

    const s3Base = samples(SEARCH, (id) => ({ S1: 40, S2: 120, S3: 250 })[id] ?? 1);
    const s3 = evaluateRegressionGate(
      s3Base,
      samples(SEARCH, (id) => ({ S1: 40, S2: 120, S3: 260 })[id] ?? 1),
      SEARCH_OPTS,
    );
    expect(s3.passed).toBe(false);
    expect(s3.failures).toEqual(["S3 median 260.00 ms > 250 ms ceiling"]);
  });

  it("BFS-9 AC13.6: a missing W6 or a duplicate W4 in any round or summary fails and names it", () => {
    const full = samples(CORE, BASE_MS);
    const noW6 = full.filter((s) => s.id !== "W6");
    const dupW4 = [...full, { id: "W4", p50Ms: 999, p95Ms: 999 }];
    const unknown = [...full, { id: "W10", p50Ms: 1, p95Ms: 1 }];

    expect(() => aggregateRuns([{ results: full }, { results: noW6 }])).toThrow(
      "missing workload W6",
    );
    expect(() => aggregateRuns([{ results: dupW4 }, { results: full }])).toThrow(
      "duplicate workload W4",
    );
    expect(() => aggregateRuns([{ results: unknown }])).toThrow("unknown workload W10");

    const missing = evaluateRegressionGate(full, noW6, { maxRegressionPct: 5 });
    expect(missing.passed).toBe(false);
    expect(missing.failures).toContain("candidate: missing workload W6");
    const dup = evaluateRegressionGate(dupW4, full, { maxRegressionPct: 5 });
    expect(dup.passed).toBe(false);
    expect(dup.failures).toContain("baseline: duplicate workload W4");
  });

  it("BFS-9 AC13.7: p50Ms or p95Ms of 0, -1, NaN, or Infinity fails naming the invalid sample", () => {
    const full = samples(CORE, BASE_MS);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      for (const metric of ["p50Ms", "p95Ms"] as const) {
        const broken = full.map((s) => (s.id === "W2" ? { ...s, [metric]: bad } : s));
        expect(() => aggregateRuns([{ results: full }, { results: broken }])).toThrow(
          `invalid metric sample W2 ${metric}=${String(bad)}`,
        );
        const asBase = evaluateRegressionGate(broken, full, { maxRegressionPct: 5 });
        expect(asBase.passed).toBe(false);
        expect(asBase.failures.join("\n")).toContain(
          `baseline: invalid metric sample W2 ${metric}`,
        );
        const asCand = evaluateRegressionGate(full, broken, { maxRegressionPct: 5 });
        expect(asCand.passed).toBe(false);
        expect(asCand.failures.join("\n")).toContain(
          `candidate: invalid metric sample W2 ${metric}`,
        );
      }
    }
  });

  it("BFS-9 AC13.8: a maxRegressionPct of NaN or -1 fails naming the invalid threshold", () => {
    const full = samples(CORE, BASE_MS);
    for (const bad of [Number.NaN, -1]) {
      const gate = evaluateRegressionGate(full, full, { maxRegressionPct: bad });
      expect(gate.passed).toBe(false);
      expect(gate.failures[0]).toContain(`invalid threshold maxRegressionPct=${String(bad)}`);
    }
  });

  it("BFS-9 AC13.9: a core read of 20 round trips may regress by 20 x 40 us over 5%", () => {
    expect(CORE_OPTS.perRoundTripMs).toBe(0.04);
    expect(CORE_OPTS.flatIds).toEqual(["W1"]);
    const base = samples(CORE, () => 5).map((s) => ({ ...s, sqlRoundTrips: 20 }));
    // +0.8 ms on a 5 ms read is +16%, inside 20 round trips x 0.04 ms = 0.8 ms.
    const ok = base.map((s) => (s.id === "W2" ? { ...s, p50Ms: 5.8 } : s));
    const pass = evaluateRegressionGate(base, ok, CORE_OPTS);
    expect(pass.failures).toEqual([]);
    expect(pass.passed).toBe(true);

    const over = base.map((s) => (s.id === "W2" ? { ...s, p50Ms: 5.85 } : s));
    const fail = evaluateRegressionGate(base, over, CORE_OPTS);
    expect(fail.passed).toBe(false);
    expect(fail.failures).toHaveLength(1);
    expect(fail.failures[0]).toContain("W2 regressed +17.0% > +5.0%");
    expect(fail.failures[0]).toContain("0.850 ms > 0.800 ms (20 round trips x 0.04 ms)");
  });

  it("BFS-9 AC13.10: W1 keeps the flat 5% budget whatever its round trips", () => {
    const base = samples(CORE, () => 5).map((s) => ({ ...s, sqlRoundTrips: 20 }));
    const cand = base.map((s) => (s.id === "W1" ? { ...s, p50Ms: 5.3 } : s));
    const gate = evaluateRegressionGate(base, cand, CORE_OPTS);
    expect(gate.passed).toBe(false);
    expect(gate.failures).toEqual(["W1 regressed +6.0% > +5.0% (5.30 ms vs 5.00 ms)"]);
  });

  it("BFS-9 AC13.11: a long workload keeps the 5% budget when it exceeds the round-trip one", () => {
    const base = samples(CORE, () => 100).map((s) => ({ ...s, sqlRoundTrips: 10 }));
    // 10 round trips allow 0.4 ms; 5% of 100 ms allows 5 ms, so +4.9 ms passes, +5.1 ms fails.
    const pass = evaluateRegressionGate(
      base,
      base.map((s) => (s.id === "W7" ? { ...s, p50Ms: 104.9 } : s)),
      CORE_OPTS,
    );
    expect(pass.passed).toBe(true);
    const fail = evaluateRegressionGate(
      base,
      base.map((s) => (s.id === "W7" ? { ...s, p50Ms: 105.1 } : s)),
      CORE_OPTS,
    );
    expect(fail.passed).toBe(false);
    expect(fail.failures[0]).toContain("W7 regressed +5.1% > +5.0%");
  });

  it("BFS-9 AC13.12: a candidate that adds round trips gets no larger allowance", () => {
    const base = samples(CORE, () => 5).map((s) => ({ ...s, sqlRoundTrips: 2 }));
    // The baseline makes 2 round trips (0.08 ms); 5% of 5 ms is 0.25 ms. A candidate at
    // 5.8 ms with 20 round trips must fail, not borrow 20 x 0.04 = 0.8 ms.
    const cand = base.map((s) => (s.id === "W2" ? { ...s, p50Ms: 5.8, sqlRoundTrips: 20 } : s));
    const gate = evaluateRegressionGate(base, cand, CORE_OPTS);
    expect(gate.passed).toBe(false);
    expect(gate.failures).toEqual([
      "W2 regressed +16.0% > +5.0% and +0.800 ms > 0.080 ms (2 round trips x 0.04 ms) (5.80 ms vs 5.00 ms)",
    ]);
  });

  it("BFS-9 AC13.13: a baseline round-trip count of NaN, Infinity, -1, 1.5 or text fails", () => {
    const full = samples(CORE, () => 5).map((s) => ({ ...s, sqlRoundTrips: 2 }));
    const cand = full.map((s) => (s.id === "W3" ? { ...s, p50Ms: 50 } : s));
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, "unknown"]) {
      const base = full.map((s) =>
        s.id === "W3" ? { ...s, sqlRoundTrips: bad as unknown as number } : s,
      );
      const gate = evaluateRegressionGate(base, cand, CORE_OPTS);
      expect(gate.passed).toBe(false);
      expect(gate.failures).toEqual([
        `baseline: invalid sqlRoundTrips W3=${String(bad)} (need an integer >= 0)`,
      ]);
    }
    // The search gate has no round-trip allowance, so a bad count cannot open it.
    const sBase = samples(SEARCH, () => 40).map((s) => ({
      ...s,
      sqlRoundTrips: Number.NaN,
    }));
    const sCand = sBase.map((s) => (s.id === "S1" ? { ...s, p50Ms: 400 } : s));
    const search = evaluateRegressionGate(sBase, sCand, SEARCH_OPTS);
    expect(search.passed).toBe(false);
    expect(search.failures[0]).toContain("S1 regressed +900.0% > +10.0%");
  });

  it("BFS-9 AC13.14: --with-rls gates W2..W9 at max(30%, 250 us x round trips, 1.5 ms) and W1 at 5%", () => {
    const rls = gateOptionsFor({ withRls: true }, 30);
    expect(rls).toMatchObject({
      maxRegressionPct: 30,
      perRoundTripMs: 0.25,
      floorMs: 1.5,
      flatIds: ["W1"],
      flatMaxRegressionPct: 5,
    });
    expect(gateOptionsFor({}, 5)).toMatchObject({ perRoundTripMs: 0.04, flatIds: ["W1"] });
    expect(gateOptionsFor({}, 5)).not.toHaveProperty("floorMs");
    expect(gateOptionsFor({ withRls: true, searchBench: true }, 10)).toEqual(
      expect.objectContaining({ expectedIds: SEARCH, maxRegressionPct: 10 }),
    );

    const base = samples(CORE, () => 2).map((s) => ({
      ...s,
      sqlRoundTrips: s.id === "W3" ? 100 : 2,
    }));
    // W2: 2 round trips allow 0.5 ms, below the 1.5 ms floor: +1.5 ms passes, +1.51 ms fails.
    const floorOk = evaluateRegressionGate(
      base,
      base.map((s) => (s.id === "W2" ? { ...s, p50Ms: 3.5 } : s)),
      rls,
    );
    expect(floorOk.failures).toEqual([]);
    const floorOver = evaluateRegressionGate(
      base,
      base.map((s) => (s.id === "W2" ? { ...s, p50Ms: 3.51 } : s)),
      rls,
    );
    expect(floorOver.failures).toEqual([
      "W2 regressed +75.5% > +30.0% and +1.510 ms > 1.500 ms (2 round trips x 0.25 ms, floor 1.5 ms) (3.51 ms vs 2.00 ms)",
    ]);
    // W3: 100 round trips allow 25 ms, above the floor.
    const rttOk = evaluateRegressionGate(
      base,
      base.map((s) => (s.id === "W3" ? { ...s, p50Ms: 27 } : s)),
      rls,
    );
    expect(rttOk.failures).toEqual([]);
    const rttOver = evaluateRegressionGate(
      base,
      base.map((s) => (s.id === "W3" ? { ...s, p50Ms: 27.1 } : s)),
      rls,
    );
    expect(rttOver.passed).toBe(false);
    expect(rttOver.failures[0]).toContain("+25.100 ms > 25.000 ms (100 round trips x 0.25 ms");
    // W1 gets no allowance and no 30%: +6% fails.
    const w1 = evaluateRegressionGate(
      base,
      base.map((s) => (s.id === "W1" ? { ...s, p50Ms: 2.12 } : s)),
      rls,
    );
    expect(w1.failures).toEqual(["W1 regressed +6.0% > +5.0% (2.12 ms vs 2.00 ms)"]);
  });

  it("BFS-9 AC13.15: a floorMs or flatMaxRegressionPct of NaN or -1 fails naming the invalid value", () => {
    const full = samples(CORE, BASE_MS);
    for (const bad of [Number.NaN, -1]) {
      const floor = evaluateRegressionGate(full, full, { ...CORE_OPTS, floorMs: bad });
      expect(floor.passed).toBe(false);
      expect(floor.failures[0]).toContain(`invalid floorMs=${String(bad)}`);
      const flat = evaluateRegressionGate(full, full, { ...CORE_OPTS, flatMaxRegressionPct: bad });
      expect(flat.passed).toBe(false);
      expect(flat.failures[0]).toContain(`invalid threshold flatMaxRegressionPct=${String(bad)}`);
    }
  });
});

describe("BFS-9 R5: the bench CLI refuses a gate input its mode would not use", () => {
  type CliOpts = { withRls: boolean; compareJson: string };
  const parseArgs = bench.parseArgs as (argv: string[]) => CliOpts;
  const checkGateArgs = bench.checkGateArgs as (opts: CliOpts) => void;
  const multiScaleChildArgs = bench.multiScaleChildArgs as (
    opts: CliOpts,
    dbUrl: string,
    fileCount: number,
    outPath: string,
  ) => string[];
  const check =
    (...args: string[]) =>
    () =>
      checkGateArgs(parseArgs(["node", "bench-postgres.mjs", ...args]));
  const dir = mkdtempSync(join(tmpdir(), "bfs9-bench-args-"));
  const baseline = join(dir, "baseline.json");
  writeFileSync(baseline, '{"results":[]}\n');
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("BFS-9 R5: an assertion with a missing --compare file fails instead of skipping the gate", () => {
    const missing = join(dir, "missing.json");
    expect(check("--compare", missing, "--assert-max-regression-pct", "5")).toThrow(
      `--compare baseline not found: ${missing}`,
    );
    expect(
      check("--search-bench", "--compare", missing, "--assert-max-regression-pct", "10"),
    ).toThrow("--compare baseline not found");
    expect(check("--assert-max-regression-pct", "5")).toThrow("needs a baseline");
    expect(check("--compare", baseline, "--assert-max-regression-pct", "5")).not.toThrow();
  });

  it("BFS-9 R5: --scale-list refuses --compare and an assertion, and its children keep --with-rls", () => {
    expect(check("--scale-list", "1000,5000", "--assert-max-regression-pct", "30")).toThrow(
      "--scale-list does not compare runs",
    );
    expect(check("--scale-list", "1000,5000", "--compare", baseline)).toThrow(
      "--scale-list does not compare runs",
    );
    const opts = parseArgs([
      "node",
      "bench-postgres.mjs",
      "--scale-list",
      "1000,5000",
      "--with-rls",
    ]);
    expect(() => checkGateArgs(opts)).not.toThrow();
    expect(multiScaleChildArgs(opts, "postgresql://x", 1000, join(dir, "o.json"))).toContain(
      "--with-rls",
    );
  });

  it("BFS-9 R5: an A/B run refuses --compare and keeps its own assertion", () => {
    expect(check("--ab-baseline-root", dir, "--compare", baseline)).toThrow(
      "--compare does not apply to an A/B run",
    );
    expect(
      check("--ab-baseline-root", dir, "--with-rls", "--assert-max-regression-pct", "30"),
    ).not.toThrow();
  });

  it("BFS-9 R5: the CLI runs its gate when started by path and by --entry-url", () => {
    const script = fileURLToPath(new URL("../../scripts/bench-postgres.mjs", import.meta.url));
    const missing = join(dir, "missing-entry.json");
    const gate = ["--compare", missing, "--assert-max-regression-pct", "5"];
    for (const entry of [[script], ["--no-warnings", "--entry-url", pathToFileURL(script).href]]) {
      const run = spawnSync(process.execPath, [...entry, ...gate], { encoding: "utf8" });
      expect(run.status, entry.join(" ")).toBe(1);
      expect(run.stderr).toContain(`--compare baseline not found: ${missing}`);
    }
  });

  it("BFS-9 R5: a Node release without import.meta.main still finds the entry point", () => {
    const isEntryPoint = bench.isEntryPoint as (
      meta: { url: string; main?: boolean },
      argv1: string | undefined,
    ) => boolean;
    const script = fileURLToPath(new URL("../../scripts/bench-postgres.mjs", import.meta.url));
    const url = pathToFileURL(script).href;
    const link = join(dir, "bench-link.mjs");
    symlinkSync(script, link);
    expect(isEntryPoint({ url }, script)).toBe(true);
    expect(isEntryPoint({ url }, url)).toBe(true);
    expect(isEntryPoint({ url }, link)).toBe(true);
    expect(isEntryPoint({ url }, pathToFileURL(link).href)).toBe(true);
    expect(isEntryPoint({ url }, join(dir, "other.mjs"))).toBe(false);
    expect(isEntryPoint({ url }, undefined)).toBe(false);
    expect(isEntryPoint({ url, main: false }, script)).toBe(false);
    expect(isEntryPoint({ url, main: true }, undefined)).toBe(true);
  });
});

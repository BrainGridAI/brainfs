import { describe, expect, it } from "vitest";
// @ts-expect-error: plain ESM script without type declarations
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
    flatIds?: readonly string[];
  },
) => GateResult;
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
    const round1 = samples(CORE, BASE_MS);
    const round2 = [...samples(CORE, BASE_MS)].reverse();
    const round3 = samples(CORE, BASE_MS);
    const base = aggregateRuns([{ results: round1 }, { results: round2 }, { results: round3 }]);
    expect(base.map((s) => s.id)).toEqual([...CORE]);
    for (const [i, s] of base.entries()) expect(s.p50Ms).toBe(100 + i * 10);

    const c1 = samples(CORE, (id, i) => BASE_MS(id, i) * (id === "W1" ? 1.02 : 1));
    const c2 = [...samples(CORE, (id, i) => BASE_MS(id, i) * (id === "W1" ? 1.02 : 1.0))].reverse();
    const c3 = samples(CORE, (id, i) => BASE_MS(id, i) * (id === "W9" ? 1.02 : 1));
    const cand = aggregateRuns([{ results: c1 }, { results: c2 }, { results: c3 }]);
    const gate = evaluateRegressionGate(base, cand, { maxRegressionPct: 5 });
    expect(gate.passed).toBe(true);
    const w1 = gate.rows.find((r) => r.id === "W1");
    expect(w1?.deltaPct).toBeCloseTo(2.0, 5);
    // Round 2 arrives reversed (W9 first): an index-based aggregation would pair W1 with W9
    // and report about +80%, so this maximum proves aggregation by workload ID.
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
});

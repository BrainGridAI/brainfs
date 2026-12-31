import { BrainFs } from "@braingrid/brainfs";
import { describe, expect, it } from "vitest";
import { PRUNE_SCENARIOS } from "../support/prune-scenarios.js";

// BFS-53: the in-memory store keeps the stale-base check of a turn older than a gcBlobs prune.
// The Postgres runs of the same scenarios are in tests/integration/fault-runs.test.ts.

describe("BFS-51 a prune keeps the stale-base check (in-memory store)", () => {
  PRUNE_SCENARIOS.forEach((sc, i) => {
    it(`BFS-51 AC1.${i + 1}: ${sc.label}: ${sc.expected} with and without the prune`, async () => {
      const without = await sc.run(await BrainFs.open({ workspaceId: `kernos-np-${i}` }), false);
      const pruned = await sc.run(await BrainFs.open({ workspaceId: `kernos-p-${i}` }), true);
      expect(without).toBe(sc.expected);
      expect(pruned).toBe(sc.expected);
    });
  });
});

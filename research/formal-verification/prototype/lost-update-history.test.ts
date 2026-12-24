import { describe, expect, it } from "vitest";
import { fsck } from "./fsck.js";
import { type Bench, openBench, openWorkspace } from "./harness.js";
import { MUTANTS } from "./sql-mutants.js";

// History check under real concurrency (the Jepsen "counter" workload, in small). N agents run
// in parallel on one workspace. Each one reads a counter file, writes the value plus 1, and
// commits. A commit is acknowledged ("ok") or refused ("cas_conflict").
//
// The checked rule: the final counter equals the number of acknowledged commits. A smaller final
// value means an acknowledged update was lost. No model of the protocol is needed, so an
// integrator can run the same check on their own agent code.

const AGENTS = 8;
const ROUNDS = 6;

interface History {
  acknowledged: number;
  refused: number;
  other: string[];
  final: number;
  broken: string[];
}

async function counterWorkload(bench: Bench, workspaceId: string): Promise<History> {
  const fs = await openWorkspace(bench, "databaseUrl", workspaceId);
  const init = fs.beginTurn({ sessionId: "init", turnId: "init" });
  await init.writeFile("counter.txt", "0");
  await init.commit("init");

  const history: History = { acknowledged: 0, refused: 0, other: [], final: 0, broken: [] };
  for (let round = 0; round < ROUNDS; round += 1) {
    await Promise.all(
      Array.from({ length: AGENTS }, async (_, agent) => {
        const turn = fs.beginTurn({ sessionId: `agent-${agent}`, turnId: `r${round}-a${agent}` });
        const seen = Number((await turn.readFile("counter.txt")).toString("utf8"));
        await turn.writeFile("counter.txt", String(seen + 1));
        try {
          await turn.commit(`increment to ${seen + 1}`);
          history.acknowledged += 1;
        } catch (err) {
          const code = String((err as { code?: string }).code);
          if (code === "cas_conflict") history.refused += 1;
          else history.other.push(code);
        }
      }),
    );
  }
  history.final = Number((await fs.readFile("counter.txt")).toString("utf8"));
  history.broken = await fsck(bench.pool, workspaceId);
  return history;
}

describe("FV prototype B: lost-update history check under parallel commits", () => {
  it("the real commit function loses no acknowledged increment", async () => {
    const bench = await openBench();
    try {
      const h = await counterWorkload(bench, "kernos-counter");
      process.stdout.write(
        `[FV] real: ${h.acknowledged} acknowledged, ${h.refused} refused, final counter ${h.final}\n`,
      );
      expect(h.other).toEqual([]);
      expect(h.broken).toEqual([]);
      expect(h.acknowledged).toBeGreaterThanOrEqual(ROUNDS);
      expect(h.final).toBe(h.acknowledged);
    } finally {
      await bench.close();
    }
  });

  it("finds the seeded bug M2-lost-update-stale-read", async () => {
    const mutant = MUTANTS.find((m) => m.id === "M2-lost-update-stale-read");
    if (!mutant) throw new Error("mutant M2 is gone");
    const bench = await openBench(mutant);
    try {
      const h = await counterWorkload(bench, "kernos-counter");
      process.stdout.write(
        `[FV] M2: ${h.acknowledged} acknowledged, ${h.refused} refused, final counter ${h.final}: ` +
          `${h.acknowledged - h.final} acknowledged increments lost\n`,
      );
      expect(h.final).toBeLessThan(h.acknowledged);
    } finally {
      await bench.close();
    }
  });
});

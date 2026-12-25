import { createHash } from "node:crypto";
import type { BrainFs } from "@braingrid/brainfs";

// BFS-53: a turn whose base is older than a gcBlobs prune must meet the changes the prune
// removed. Each scenario runs once with the prune and once without; both runs must give the
// same result. tests/unit/prune-stale-base.test.ts runs them on the in-memory store and
// tests/integration/fault-runs.test.ts on Postgres.

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "ok";
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
    throw err;
  }
}

export interface PruneScenario {
  label: string;
  /** The result of the old turn's final commit, with no prune. */
  expected: string;
  run(fs: BrainFs, prune: boolean): Promise<string>;
}

export const PRUNE_SCENARIOS: PruneScenario[] = [
  {
    label: "another turn created and deleted the path after the old turn's base",
    expected: "cas_conflict",
    async run(fs, prune) {
      const old = fs.beginTurn({ sessionId: "s1", turnId: "old" });
      await old.deleteFile("a");
      const t1 = fs.beginTurn({ sessionId: "s0", turnId: "create" });
      await t1.writeFile("a", "created");
      await t1.commit("create");
      const t2 = fs.beginTurn({ sessionId: "s0", turnId: "remove" });
      await t2.deleteFile("a");
      await t2.commit("remove");
      if (prune) await fs.gcBlobs({ retainCommits: 0 });
      await old.writeFile("a", "late");
      return codeOf(() => old.commit("late"));
    },
  },
  {
    // A checkpoint moves the turn's base past the other turn's change. The turn's own pruned
    // touches must not refuse its final commit.
    label: "the old turn's own checkpoints touched the path after another turn's change",
    expected: "ok",
    async run(fs, prune) {
      const old = fs.beginTurn({ sessionId: "s1", turnId: "old" });
      await old.deleteFile("z");
      const other = fs.beginTurn({ sessionId: "s0", turnId: "other" });
      await other.writeFile("a", "other");
      await other.commit("other");
      await old.writeFile("a", "own", { expectedHash: sha("other") });
      await old.checkpoint(true);
      await old.deleteFile("a", { expectedHash: sha("own") });
      await old.checkpoint(true);
      if (prune) await fs.gcBlobs({ retainCommits: 0 });
      await old.writeFile("a", "late");
      return codeOf(() => old.commit("late"));
    },
  },
  {
    label: "a path no other turn touched stays writable after the prune",
    expected: "ok",
    async run(fs, prune) {
      const old = fs.beginTurn({ sessionId: "s1", turnId: "old" });
      await old.deleteFile("z");
      const t1 = fs.beginTurn({ sessionId: "s0", turnId: "elsewhere" });
      await t1.writeFile("b", "b");
      await t1.commit("elsewhere");
      const t2 = fs.beginTurn({ sessionId: "s0", turnId: "elsewhere-2" });
      await t2.deleteFile("b");
      await t2.commit("elsewhere 2");
      if (prune) await fs.gcBlobs({ retainCommits: 0 });
      await old.writeFile("a", "late");
      return codeOf(() => old.commit("late"));
    },
  },
];

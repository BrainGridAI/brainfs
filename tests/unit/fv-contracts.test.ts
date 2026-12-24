import { describe, expect, it } from "vitest";

// BFS-44: contracts of the verification work that need no database.

/** Every name a value exposes: own keys and the methods of its prototype chain. */
function namesOf(value: unknown): string[] {
  const names = new Set<string>();
  let obj: unknown = value;
  while (obj && obj !== Object.prototype && obj !== Function.prototype) {
    for (const k of Object.getOwnPropertyNames(obj)) names.add(k);
    obj = Object.getPrototypeOf(obj);
  }
  return [...names];
}

describe("BFS-44 fsck stays off the npm package (R9)", () => {
  it("BFS-44 AC15: the npm package has no fsck", async () => {
    const core = await import("@braingrid/brainfs");
    const ai = await import("@braingrid/brainfs/ai");
    const gateway = await import("@braingrid/brainfs/gateway");
    const names: string[] = [];
    for (const mod of [core, ai, gateway] as Record<string, unknown>[]) {
      for (const [key, value] of Object.entries(mod)) {
        names.push(key);
        if (typeof value === "function") names.push(...namesOf(value), ...namesOf(value.prototype));
      }
    }
    // The classes a caller holds: BrainFs and the turn it returns.
    names.push(...namesOf(core.BrainFs), ...namesOf(core.BrainFs.prototype));
    const fs = await core.BrainFs.open({ workspaceId: "kernos" });
    names.push(...namesOf(fs), ...namesOf(fs.beginTurn({ sessionId: "s", turnId: "t" })));
    expect(names.length).toBeGreaterThan(20);
    expect(names.filter((n) => n.toLowerCase().includes("fsck"))).toEqual([]);
  });
});

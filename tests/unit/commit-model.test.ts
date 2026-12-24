import { BrainFs, BrainFsSdkError } from "@braingrid/brainfs";
import { describe, expect, it } from "vitest";

// BFS-44: the commit protocol on the in-memory store. The Postgres runs of the same cases are in
// tests/integration/commit-model.test.ts.

const bytes = (n: number, fill: string): Buffer => Buffer.alloc(n, fill);

async function refusalCode(
  workspaceId: string,
  writes: ReadonlyArray<readonly [string, number]>,
): Promise<string> {
  const fs = await BrainFs.open({ workspaceId, maxBytes: 64 });
  const turn = fs.beginTurn({ sessionId: "s1", turnId: `${workspaceId}-t1` });
  for (const [path, size] of writes) {
    await turn.writeFile(path, bytes(size, path[0] ?? "x"));
  }
  let caught: unknown;
  try {
    await turn.commit("refused commit");
  } catch (err) {
    caught = err;
  }
  expect(caught, "the commit must be refused").toBeInstanceOf(BrainFsSdkError);
  return (caught as BrainFsSdkError).code;
}

describe("BFS-44 the in-memory commit protocol", () => {
  const cases: ReadonlyArray<{
    label: string;
    writes: ReadonlyArray<readonly [string, number]>;
    code: string;
  }> = [
    {
      label: '"a/b" 9 bytes, "a" 26 bytes, "d" 30 bytes',
      writes: [
        ["a/b", 9],
        ["a", 26],
        ["d", 30],
      ],
      code: "quota_exceeded",
    },
    {
      label: '"a/b" 9 bytes, "a" 26 bytes',
      writes: [
        ["a/b", 9],
        ["a", 26],
      ],
      code: "invalid_argument",
    },
    { label: '"d" 65 bytes', writes: [["d", 65]], code: "quota_exceeded" },
  ];

  cases.forEach((c, i) => {
    it(`BFS-44 AC17.${i + 1}: ${c.label} is refused with ${c.code}`, async () => {
      expect(await refusalCode(`kernos-ac17-${i + 1}`, c.writes)).toBe(c.code);
    });
  });
});

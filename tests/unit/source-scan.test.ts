import { describe, expect, it } from "vitest";

// BFS-51 R13: the scans of the guard tests on known-bad input. They live in their own file, so
// that a fix of a scan replays against the code of an older commit. The module loads inside each
// test, so this file loads at a commit that has no such module.
const scan = () => import("../support/source-scan.js");
describe("BFS-51 R13 the guard source scans", () => {
  it("BFS-51 AC25 FND112: an assertion inside a string is no executed count", async () => {
    const { runningTestCode } = await scan();
    const quoted = runningTestCode(
      'it("x", () => { const s = "expect(n).toBe(FV_NEXT.schedules)"; });',
    );
    expect(quoted).not.toContain("expect(n).toBe(FV_NEXT.schedules)");
    const tpl = runningTestCode(
      "it('y', () => { log(`expect(m).toHaveLength(FV_NEXT.twinCases)`); });",
    );
    expect(tpl).not.toContain("expect(m).toHaveLength(FV_NEXT.twinCases)");
    const real = runningTestCode('it("z", () => { expect(k).toBe(FV_NEXT.schedules); });');
    expect(real).toContain("expect(k).toBe(FV_NEXT.schedules)");
  });

  it("BFS-51 AC24 FND105: a method named test or it is no test call", async () => {
    const { testTitles } = await scan();
    expect(testTitles('re.test("BFS-1 AC1: a regex call"); obj.it("BFS-1 AC2: a method")')).toEqual(
      [],
    );
    expect(testTitles('$test("BFS-1 AC3: a name"); my_it("BFS-1 AC4: another")')).toEqual([]);
    expect(testTitles('test("BFS-1 AC5: a call", () => {})')).toEqual(["BFS-1 AC5: a call"]);
  });
});

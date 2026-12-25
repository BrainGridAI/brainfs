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

  it("BFS-51 AC13 FND118: a commented seed or a block without the config is no fixed seed", async () => {
    const { propertyConfigProblems } = await scan();
    const good = [
      "const PROPERTY_CASES: u32 = 256;",
      "fn config() -> ProptestConfig { ProptestConfig {",
      "  cases: PROPERTY_CASES,",
      "  rng_seed: RngSeed::Fixed(20261224),",
      "  failure_persistence: None,",
      "  ..ProptestConfig::default() } }",
      "proptest! {",
      "    #![proptest_config(config())]",
      "    fn p(x in 0u8..) {}",
      "}",
    ].join("\n");
    expect(propertyConfigProblems(good, 256, 20261224)).toEqual([]);
    const commented = good.replace(
      "  rng_seed: RngSeed::Fixed(20261224),",
      "  rng_seed: RngSeed::Random,\n  // rng_seed: RngSeed::Fixed(20261224),",
    );
    expect(propertyConfigProblems(commented, 256, 20261224)).toEqual(["seed"]);
    const unapplied = good.replace("    #![proptest_config(config())]\n", "");
    expect(propertyConfigProblems(unapplied, 256, 20261224)).toEqual([
      "a proptest! block without #![proptest_config(config())]",
    ]);
  });

  it("BFS-51 AC13 FND119: a pin in a string or outside fn config() configures nothing", async () => {
    const { propertyConfigProblems } = await scan();
    const good = [
      "const PROPERTY_CASES: u32 = 256;",
      "fn config() -> ProptestConfig {",
      "  ProptestConfig {",
      "    cases: PROPERTY_CASES,",
      "    rng_seed: RngSeed::Fixed(20261224),",
      "    failure_persistence: None,",
      "    ..ProptestConfig::default()",
      "  }",
      "}",
      "proptest! {",
      "    #![proptest_config(config())]",
      "    fn p(x in 0u8..) {}",
      "}",
    ].join("\n");
    expect(propertyConfigProblems(good, 256, 20261224)).toEqual([]);
    const pin =
      "cases: PROPERTY_CASES, rng_seed: RngSeed::Fixed(20261224), failure_persistence: None,";
    const weak = good
      .replace("    cases: PROPERTY_CASES,", "    cases: 8,")
      .replace("RngSeed::Fixed(20261224)", "RngSeed::Random")
      .replace(
        "proptest! {",
        `const _PIN: &str = "${pin}";\nconst _RAW: &str = r#"${pin}"#;\nproptest! {`,
      );
    expect(propertyConfigProblems(weak, 256, 20261224)).toEqual(["cases", "seed"]);
    const outside = good
      .replace("    rng_seed: RngSeed::Fixed(20261224),\n", "")
      .replace(
        "proptest! {",
        "fn other() { let _ = ProptestConfig { rng_seed: RngSeed::Fixed(20261224), ..x }; }\nproptest! {",
      );
    expect(propertyConfigProblems(outside, 256, 20261224)).toEqual(["seed"]);
  });
});

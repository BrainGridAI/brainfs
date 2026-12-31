// BFS-51 K2: every run count of the Next-list tests, in one place, so the check run stays inside
// its budget (R13) and tests/unit/fv-next-contracts.test.ts can pin each number.

export const FV_NEXT = {
  /** The seed of every generated run. */
  seed: 20261224,
  /** AC1 to AC4: generated fault runs, and the most operations in one run. */
  faultRuns: 60,
  faultMaxOps: 12,
  /** AC11 to AC13: generated cases per SQL and Rust twin pair, and the pairs. */
  twinCases: 100,
  twinPairs: 3,
  /** AC14: proptest cases per property. */
  propertyCases: 256,
  /** AC5: the fsx seeds. */
  fsxSeeds: [20261224, 20261225, 20261226] as const,
  /** AC17: seeded mount schedules, and the most events in one schedule. */
  schedules: 20,
  scheduleMaxEvents: 6,
  /** AC19: the runModel runs of the testing subpath. */
  testingRuns: 20,
} as const;

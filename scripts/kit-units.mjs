#!/usr/bin/env node
// The unit list of a sandbox check run (`checkUnits` of vm/modal.json, kit docs/check-shards.md).
//
// A sandbox has no Docker, so it has no test Postgres. The units that need no database run in
// sandboxes. The units that need the `brainfs-test-pg` container, Docker or the ngrok endpoint
// run on the Mac, in this checkout (`"place": "mac"`).
//
// The three units of `verify` together run what `pnpm verify` runs: `pnpm validate`, then the
// unit half and the integration half of `pnpm test:all`.

// A Mac shard runs no setup hook, and a new checkout has no CLI binary under `target/`: each Mac
// unit builds the binaries its tests read (`rust-gate.mjs test-binaries`) before it runs them.
const TEST_BINARIES = "node scripts/rust-gate.mjs test-binaries";
const DOCKER_REASON =
  "needs Docker (the test Postgres and the FUSE3 container) and the ngrok endpoint; a sandbox has neither";

// It starts with the Rust lint: Clippy in a sandbox reads the Linux code only, and the macOS
// code (the NFSv3 mount) is compiled only on the Mac.
const INTEGRATION =
  "node scripts/rust-gate.mjs check" +
  " && node scripts/rust-gate.mjs build" +
  ` && ${TEST_BINARIES}` +
  " && RUN_INTEGRATION=1 pnpm exec vitest run --project integration --reporter=verbose" +
  " && RUN_INTEGRATION=1 node scripts/rust-gate.mjs test";

const UNITS = [
  { id: "validate", kind: "validate", check: "validate", argv: ["pnpm", "validate"] },
  { id: "unit", kind: "unit", check: "unit", argv: ["pnpm", "test:unit"] },
  {
    id: "verify:validate",
    kind: "validate",
    check: "verify",
    estSecs: 60,
    argv: ["pnpm", "validate"],
  },
  { id: "verify:unit", kind: "unit", check: "verify", estSecs: 180, argv: ["pnpm", "test:unit"] },
  {
    id: "verify:integration",
    kind: "integration",
    check: "verify",
    estSecs: 720,
    argv: ["sh", "-c", INTEGRATION],
    place: "mac",
    placeReason: DOCKER_REASON,
  },
  {
    id: "test:e2e:console",
    kind: "e2e",
    check: "test:e2e:console",
    estSecs: 150,
    argv: ["sh", "-c", `${TEST_BINARIES} && pnpm test:e2e:console`],
    place: "mac",
    placeReason: DOCKER_REASON,
  },
  {
    id: "e2e",
    kind: "e2e",
    check: "test:e2e:gate",
    estSecs: 150,
    argv: ["sh", "-c", `${TEST_BINARIES} && pnpm test:e2e:gate`],
    place: "mac",
    placeReason: DOCKER_REASON,
  },
];

/** The checks the kit names for this run and this proof level; empty when it names none. */
const named = new Set(
  [process.env.KIT_CHECKS, process.env.KIT_LEVEL_CHECKS]
    .flatMap((list) => (list ?? "").split(","))
    .map((name) => name.trim())
    .filter(Boolean),
);

const units = named.size === 0 ? UNITS : UNITS.filter((unit) => named.has(unit.check));
process.stdout.write(`${JSON.stringify({ units }, null, 2)}\n`);

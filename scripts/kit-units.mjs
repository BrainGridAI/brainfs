#!/usr/bin/env node
// The unit list of a sandbox check run (`checkUnits` of vm/modal.json, kit docs/check-shards.md).
//
// A sandbox has no Docker, so it has no test Postgres. The units that need no database run in
// sandboxes. The units that need the `brainfs-test-pg` container, Docker or the ngrok endpoint
// run on the Mac, in this checkout (`"place": "mac"`).
//
// The three units of `verify` together run what `pnpm verify` runs: `pnpm validate`, then the
// unit half and the integration half of `pnpm test:all`.

// It starts with the Rust lint: Clippy in a sandbox reads the Linux code only, and the macOS
// code (the NFSv3 mount) is compiled only on the Mac.
const INTEGRATION =
  "node scripts/rust-gate.mjs check" +
  " && node scripts/rust-gate.mjs build" +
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
  },
  {
    id: "test:e2e:console",
    kind: "e2e",
    check: "test:e2e:console",
    estSecs: 150,
    argv: ["pnpm", "test:e2e:console"],
    place: "mac",
  },
  {
    id: "e2e",
    kind: "e2e",
    check: "test:e2e:gate",
    estSecs: 150,
    argv: ["pnpm", "test:e2e:gate"],
    place: "mac",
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

#!/usr/bin/env node
// The unit list of a sandbox check run (`checkUnits` of vm/modal.json, kit docs/check-shards.md).
//
// A sandbox has no Docker, so it has no test Postgres. The units that need no database run in
// sandboxes. The units that need the `brainfs-test-pg` container, Docker or the ngrok endpoint
// run on the Mac, in this checkout (`"place": "mac"`).
//
// The units of `verify` together run what `pnpm verify` runs: `pnpm validate`, the unit half of
// `pnpm test:all` and its integration half, split into the units of scripts/check-units.mjs. The
// e2e half of `pnpm test:all` is the check test:e2e:console (or test:e2e:gate) of each tier.
//
// The kit runs the Mac units of a check in one shard, one after another, in this order. The first
// unit of a group (`<group>:build`) builds once and starts the supervisor of the group, which runs
// the units in their parallel lanes; each later unit waits for its own result and exits with it.
// A Mac shard runs no setup hook, and a new checkout has no CLI binary under `target/`: the build
// unit builds the binaries the tests read (`rust-gate.mjs test-binaries`).
//
// The release units of scripts/check-units.mjs (RELEASE_UNITS) are listed in a release run only:
// KIT_RELEASE_TREE=1, or a detached head.
import { unitsOfRun } from "./check-units.mjs";

const DOCKER_REASON =
  "needs Docker (the test Postgres and the FUSE3 container) and the ngrok endpoint; a sandbox has neither";
const CHECK_UNITS = ["node", "scripts/check-units.mjs"];

/** The Mac units of one group of scripts/check-units.mjs, for one kit check. */
function groupUnits(group, check, kind, buildSecs, buildArgs = []) {
  const mac = { place: "mac", placeReason: DOCKER_REASON, report: "junit" };
  return [
    {
      id: `${group === "integration" ? "verify" : "e2e"}:build`,
      kind,
      check,
      estSecs: buildSecs,
      argv: [...CHECK_UNITS, "start", group, ...buildArgs],
      ...mac,
    },
    ...unitsOfRun()
      .filter((unit) => unit.group === group)
      .map((unit) => ({
        id: unit.id,
        kind,
        check,
        estSecs: unit.estSecs,
        argv: [...CHECK_UNITS, "unit", unit.id],
        ...mac,
      })),
  ];
}

const UNITS = [
  { id: "validate", kind: "validate", check: "validate", argv: ["pnpm", "validate"] },
  { id: "unit", kind: "unit", check: "unit", argv: ["pnpm", "test:unit"] },
  {
    id: "verify:validate",
    kind: "validate",
    check: "verify",
    estSecs: 30,
    argv: ["pnpm", "validate"],
  },
  { id: "verify:unit", kind: "unit", check: "verify", estSecs: 165, argv: ["pnpm", "test:unit"] },
  // It starts with the Rust lint (`--lint`): Clippy in a sandbox reads the Linux code only, and the
  // macOS code (the NFSv3 mount) is compiled only on the Mac.
  ...groupUnits("integration", "verify", "integration", 420, ["--lint"]),
  {
    id: "test:e2e:console",
    kind: "e2e",
    check: "test:e2e:console",
    estSecs: 470,
    argv: ["pnpm", "test:e2e:console"],
    place: "mac",
    placeReason: DOCKER_REASON,
  },
  ...groupUnits("e2e", "test:e2e:gate", "e2e", 120),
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

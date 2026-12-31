// BFS-51 AC13: the proptest properties of the path and token code, run through cargo, so that the
// check run counts the scenario under its id. tests/unit/fv-next-contracts.test.ts pins the counts.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listedTests, moduleTests, OWNED_TESTS } from "../../scripts/rust-owned-tests.mjs";
import { FV_NEXT } from "../support/fv-next-counts.js";
import { propertyConfigProblems } from "../support/source-scan.js";

const ROOT = process.cwd();

/** Each property of AC13, by the crate test path cargo prints. */
const PROPERTIES = [
  "vfs::property_tests::normalize_rel_path_is_idempotent_and_canonical",
  "claims::property_tests::normalize_claim_pattern_is_idempotent_and_absolute",
  "claims::property_tests::patterns_overlap_is_symmetric",
  "claims::property_tests::two_patterns_that_match_one_path_overlap",
  "token::property_tests::extract_bearer_token_takes_only_a_bearer_value",
  "token::property_tests::any_string_is_refused_unless_minted",
  "token::property_tests::a_token_with_one_byte_changed_fails",
  "token::property_tests::a_minted_token_verifies_to_its_claims",
  // RR6 FND121: the value that each config() returns is K2's (cases, seed, no persistence file).
  "vfs::property_tests::the_property_config_is_k2",
  "claims::property_tests::the_property_config_is_k2",
  "token::property_tests::the_property_config_is_k2",
];

const FILES = [
  "crates/brainfs-core/src/vfs.rs",
  "crates/brainfs-core/src/claims.rs",
  "crates/brainfs-gateway/src/token.rs",
];

describe("BFS-51 R6 the path and token properties", () => {
  it(
    "BFS-51 AC13: the path and token properties hold for 256 cases each at seed 20261224",
    () => {
      for (const rel of FILES) {
        // RR4 FND118: the live code, comments stripped, and every proptest! block applies it.
        const src = readFileSync(join(ROOT, rel), "utf8");
        expect(propertyConfigProblems(src, FV_NEXT.propertyCases, FV_NEXT.seed), rel).toEqual([]);
      }
      const cargo = (args: string[]) =>
        spawnSync(
          "cargo",
          [
            "test",
            "-p",
            "brainfs-core",
            "-p",
            "brainfs-gateway",
            "--lib",
            "--locked",
            "--",
            ...args,
          ],
          {
            cwd: ROOT,
            encoding: "utf8",
            maxBuffer: 64 * 1024 * 1024,
            // The PATH of scripts/rust-gate.mjs, so that cargo is found as in the check run.
            env: {
              ...process.env,
              PATH: `${process.env.HOME ?? ""}/.cargo/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
            },
          },
        );
      // Every test of the property modules, each by its whole name (scripts/rust-gate.mjs skips
      // them), but the single tests that tests/unit/rust-fix-regressions.test.ts runs once.
      const list = cargo(["--list"]);
      expect(list.status, list.stderr.slice(-4000)).toBe(0);
      const names = moduleTests(listedTests(list.stdout)).filter((n) => !OWNED_TESTS.includes(n));
      for (const name of PROPERTIES) expect(names, name).toContain(name);
      const r = cargo(["--exact", ...names]);
      const out = `${r.stdout}\n${r.stderr}`;
      expect(r.status, out.slice(-4000)).toBe(0);
      for (const name of PROPERTIES) {
        expect(out, name).toContain(`test ${name} ... ok`);
      }
    },
    15 * 60 * 1000,
  );
});

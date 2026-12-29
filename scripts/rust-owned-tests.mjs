// The Rust tests that a vitest file owns, so that each one runs once: scripts/rust-gate.mjs skips
// them, and the vitest file that owns one runs it. Each name is matched whole (libtest `--exact`),
// never as a substring, so a test with a longer name is never skipped by mistake.

/**
 * The modules whose tests tests/unit/rust-properties.test.ts runs: a whole path segment.
 * @type {string[]}
 */
export const OWNED_MODULES = ["property_tests"];

/**
 * The single tests that tests/unit/rust-fix-regressions.test.ts runs, by their full name.
 * @type {string[]}
 */
export const OWNED_TESTS = [
  "tests::a_save_older_than_a_remote_delete_does_not_bring_the_path_back",
  "claims::property_tests::a_wildcard_base_takes_no_recursive_shortcut",
];

/**
 * The test names of the output of `cargo test -- --list` (lines `<name>: test`).
 * @param {string} output
 * @returns {string[]}
 */
export function listedTests(output) {
  const names = [];
  for (const line of output.split("\n")) {
    const m = /^(.+): test$/.exec(line.trim());
    if (m) names.push(m[1]);
  }
  return [...new Set(names)];
}

/**
 * The names of an owned module: a path segment equal to the module, never a part of one.
 * @param {string[]} names
 * @returns {string[]}
 */
export function moduleTests(names) {
  return names.filter((name) => name.split("::").some((part) => OWNED_MODULES.includes(part)));
}

/**
 * The listed names that a vitest file owns: the owned modules and the owned single tests.
 * @param {string[]} names
 * @returns {string[]}
 */
export function ownedTests(names) {
  return names.filter((name) => OWNED_TESTS.includes(name) || moduleTests([name]).length > 0);
}

/**
 * The libtest arguments that skip exactly the owned tests of `names` and nothing else.
 * @param {string[]} names
 * @returns {string[]}
 */
export function exactSkipArgs(names) {
  return ["--exact", ...ownedTests(names).flatMap((name) => ["--skip", name])];
}

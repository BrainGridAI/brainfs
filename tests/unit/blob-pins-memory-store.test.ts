import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

// The MemoryStore scenarios of BFS-15 need store internals (workspace removal, a past staging
// window, a latched object delete), so they run as Rust tests in
// crates/brainfs-core/src/store.rs (`pin_tests`). This file runs them once and reports each
// case under its scenario id.

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const HOME = process.env.HOME ?? "";
const PATH = `${HOME}/.cargo/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`;

let cargoOutput = "";

beforeAll(() => {
  try {
    cargoOutput = execFileSync(
      "cargo",
      ["test", "-p", "brainfs-core", "--lib", "--locked", "pin_tests::bfs15_"],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, PATH },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
      },
    );
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    cargoOutput = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
  }
}, 900_000);

function expectRustCase(fn: string) {
  const line = new RegExp(`^test store::pin_tests::${fn} \\.\\.\\. (ok|FAILED)$`, "m").exec(
    cargoOutput,
  );
  expect(line?.[1], `cargo test case ${fn}\n${cargoOutput.slice(-4000)}`).toBe("ok");
}

describe("BFS-15 MemoryStore pin scenarios", () => {
  const cases: Array<[string, string]> = [
    [
      "BFS-15 AC1.1: an inline 1024-byte blob survives a commit that deletes src/a.bin",
      "bfs15_ac1_1_inline_blob_survives_a_commit_delete",
    ],
    [
      "BFS-15 AC1.2: an object-store 300000-byte blob survives a commit that deletes src/a.bin",
      "bfs15_ac1_2_object_blob_survives_a_commit_delete",
    ],
    [
      "BFS-15 AC1.3: an inline 1024-byte blob survives removal of kernos with its rows",
      "bfs15_ac1_3_inline_blob_survives_workspace_removal",
    ],
    [
      "BFS-15 AC1.4: an object-store 300000-byte blob survives removal of kernos with its rows",
      "bfs15_ac1_4_object_blob_survives_workspace_removal",
    ],
    [
      "BFS-15 AC8.1: unpin_blobs of the only pin returns 1 and gcBlobs lists X",
      "bfs15_ac8_1_unpin_releases_the_only_pin",
    ],
    [
      "BFS-15 AC8.2: unpin_blobs of one of two pins returns 1 and gcBlobs does not list X",
      "bfs15_ac8_2_another_scope_keeps_the_blob",
    ],
    [
      "BFS-15 AC8.3: unpin_scope returns 2 and gcBlobs lists X and Y",
      "bfs15_ac8_3_unpin_scope_releases_every_pin",
    ],
    [
      "BFS-15 AC22: MemoryStore refuses a pin while a GC run deletes the object",
      "bfs15_ac22_pin_refused_while_gc_deletes_the_object",
    ],
    [
      "BFS-15 AC23.1: pin_blobs [P1] returns pinned 1, already_pinned 0",
      "bfs15_ac23_1_a_valid_batch_pins",
    ],
    [
      "BFS-15 AC23.2: pin_blobs [P1, Z1] fails with blob_not_found [Z1]",
      "bfs15_ac23_2_an_absent_digest_refuses_the_batch",
    ],
    [
      "BFS-15 AC23.3: pin_blobs [P1, a digest with an active GC claim] fails with blob_not_found",
      "bfs15_ac23_3_a_gc_claimed_digest_refuses_the_batch",
    ],
    [
      "BFS-15 AC23.4: a tab scope fails with invalid_argument",
      "bfs15_ac23_4_a_whitespace_scope_is_invalid",
    ],
    [
      "BFS-15 AC23.5: 10,001 copies of P1 fail with invalid_argument",
      "bfs15_ac23_5_ten_thousand_and_one_copies_are_invalid",
    ],
    [
      "BFS-15 AC24.1: [P1, P1, P2] returns pinned 1, already_pinned 1 and keeps created_at",
      "bfs15_ac24_1_repeated_pins_are_no_ops",
    ],
    [
      "BFS-15 AC24.2: [] returns pinned 0, already_pinned 0 and keeps created_at",
      "bfs15_ac24_2_an_empty_batch_is_a_no_op",
    ],
    [
      "BFS-15 AC25: MemoryStore lists a scope's pins in pages",
      "bfs15_ac25_lists_a_page_after_a_digest",
    ],
    [
      "BFS-15 AC30.1: stage_pinned_blobs [A] returns staged 1 and a ws_2 commit naming A succeeds",
      "bfs15_ac30_1_stages_a_pinned_blob_and_commits_it",
    ],
    [
      "BFS-15 AC30.2: stage_pinned_blobs [A, C] fails with blob_not_found [C] and writes no staging row",
      "bfs15_ac30_2_a_digest_of_another_scope_refuses_the_batch",
    ],
    [
      "BFS-15 AC33.1: read_pinned_blob returns the 1024 bytes of X",
      "bfs15_ac33_1_reads_an_inline_pinned_blob",
    ],
    [
      "BFS-15 AC33.2: read_pinned_blob returns the 300000 bytes of X",
      "bfs15_ac33_2_reads_an_object_store_pinned_blob",
    ],
    [
      "BFS-15 AC33.3: another scope fails with blob_not_found [X]",
      "bfs15_ac33_3_another_scope_cannot_read_it",
    ],
  ];

  for (const [title, fn] of cases) {
    it(title, () => {
      expectRustCase(fn);
    });
  }

  it("a handle with restricted readRoots or writeRules is refused every pin call", () => {
    expectRustCase("bfs15_restricted_handle_refuses_every_pin_call");
  });

  it("a staging row whose window a commit cleared does not authorize a pin", () => {
    expectRustCase("bfs15_r9_a_cleared_staging_row_does_not_authorize_a_pin");
  });

  it("read_pinned_blob needs no Tokio runtime", () => {
    expectRustCase("bfs15_read_pinned_blob_needs_no_tokio_runtime");
  });
});

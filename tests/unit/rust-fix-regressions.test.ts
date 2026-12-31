// BFS-51 review round 3: regressions of Rust fixes, run from vitest so the fix proof replays them
// at the reviewed commit. The claims case runs the Rust test itself; the Linux FUSE case reads
// the source, because the FUSE3 crate code builds on Linux only.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();

/** The body of `fn <name>(` in a Rust source: from the signature to its matching brace. */
function rustFnBody(src: string, name: string): string {
  const start = src.indexOf(`fn ${name}(`);
  expect(start, `fn ${name} is in the file`).toBeGreaterThanOrEqual(0);
  const open = src.indexOf("{", src.indexOf(")", start));
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`fn ${name} has no closing brace`);
}

describe("BFS-51 review round 3 Rust fixes", () => {
  it("BFS-51 AC5 FND108: a FUSE flush or fsync checks the caller before it reads or clears the handle error", () => {
    const src = readFileSync(join(ROOT, "crates/brainfs-mount/src/fuse_linux.rs"), "utf8");
    for (const name of ["flush", "fsync"]) {
      const body = rustFnBody(src, name).replace(/\/\/[^\n]*/g, "");
      const check = body.indexOf("self.check_caller(req)");
      expect(check, `${name} calls check_caller`).toBeGreaterThan(0);
      expect(body).not.toMatch(/_req\s*:/);
      expect(check).toBeLessThan(body.indexOf("open_fds"));
      expect(check).toBeLessThan(body.indexOf("take_error"));
    }
  });

  it("BFS-51 AC11 FND107: the twin run builds the oracle every time, not only when it is missing", () => {
    const src = readFileSync(join(ROOT, "tests/integration/sql-twins.test.ts"), "utf8");
    const start = src.indexOf("beforeAll(");
    const setup = src.slice(start, src.indexOf("startTestPostgresContainer", start));
    const build = setup.indexOf('"--example", "twin_oracle"');
    expect(build, "beforeAll builds twin_oracle").toBeGreaterThan(0);
    expect(setup.slice(0, build)).not.toMatch(/if\s*\(\s*!\s*existsSync\(ORACLE\)/);
  });

  it(
    "BFS-51 AC17 FND55: a save older than an applied remote delete does not bring the path back",
    () => {
      const r = spawnSync(
        "cargo",
        [
          "test",
          "-p",
          "brainfs-mount",
          "--lib",
          "--locked",
          "--",
          "--exact",
          "tests::a_save_older_than_a_remote_delete_does_not_bring_the_path_back",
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
      const out = `${r.stdout}\n${r.stderr}`;
      expect(r.status, out.slice(-4000)).toBe(0);
      expect(out).toMatch(/test result: ok\. 1 passed/);
    },
    15 * 60 * 1000,
  );

  it(
    "BFS-51 AC12 FND65: a recursive claim with a wildcard base matches as in SQL",
    () => {
      const r = spawnSync(
        "cargo",
        [
          "test",
          "-p",
          "brainfs-core",
          "--lib",
          "--locked",
          "--",
          "--exact",
          "claims::property_tests::a_wildcard_base_takes_no_recursive_shortcut",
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
      const out = `${r.stdout}\n${r.stderr}`;
      expect(r.status, out.slice(-4000)).toBe(0);
      expect(out).toMatch(/test result: ok\. 1 passed/);
    },
    15 * 60 * 1000,
  );
});

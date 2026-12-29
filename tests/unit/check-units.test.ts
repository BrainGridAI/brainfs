// The test units of the check run (scripts/check-units.mjs, scripts/kit-units.mjs): each test runs
// once, in one unit, and no test file or Rust test is left out of every unit.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  cargoJunit,
  E2E_FILE,
  E2E_FLOWS,
  integrationFiles,
  units,
} from "../../scripts/check-units.mjs";

const ROOT = process.cwd();

interface Unit {
  id: string;
  group: string;
  phase: number;
  lane: string;
  estSecs: number;
  project?: string;
  files?: string[];
  env?: Record<string, string>;
  argv?: string[];
}

const ALL = units() as Unit[];
const ofGroup = (group: string) => ALL.filter((u) => u.group === group);

/** Every .rs file under a folder, skipping target/ and node_modules/. */
function rustFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "target" || name === "node_modules") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...rustFiles(path));
    else if (name.endsWith(".rs")) out.push(path);
  }
  return out;
}

describe("the check run units", () => {
  it("each integration test file runs in exactly one unit, mount-auto-save once for each transport", () => {
    const runs = new Map<string, string[]>();
    for (const unit of ofGroup("integration").filter((u) => u.project)) {
      expect(unit.project, unit.id).toBe("integration");
      for (const file of unit.files ?? []) {
        runs.set(file, [...(runs.get(file) ?? []), unit.id]);
      }
    }
    const files = integrationFiles();
    expect(files.length).toBeGreaterThan(20);
    expect([...runs.keys()].sort()).toEqual(files);
    for (const [file, ids] of runs) {
      if (file.endsWith("/mount-auto-save.test.ts")) {
        expect(ids.sort(), file).toEqual(["int:fuse-linux", "int:nfs-mac"]);
      } else {
        expect(ids, file).toHaveLength(1);
      }
    }
    const transport = (id: string) => ALL.find((u) => u.id === id)?.env?.BRAINFS_MOUNT_TRANSPORT;
    expect(transport("int:fuse-linux")).toBe("fuse3");
    expect(transport("int:nfs-mac")).toBe("nfs3");
    expect(runs.has(E2E_FILE)).toBe(false);
  });

  it("the mount-auto-save file runs the transport its unit names", () => {
    const src = readFileSync(join(ROOT, "tests/integration/mount-auto-save.test.ts"), "utf8");
    expect(src).toContain('if (TRANSPORT !== "nfs3") {');
    expect(src).toContain('if (process.platform === "darwin" && TRANSPORT !== "fuse3") {');
  });

  it("the console e2e file runs in the e2e project only, one unit for each flow", () => {
    const e2e = ofGroup("e2e");
    expect(e2e.map((u) => u.env?.BRAINFS_E2E_FLOW)).toEqual(E2E_FLOWS);
    for (const unit of e2e) {
      expect(unit.project, unit.id).toBe("e2e");
      expect(unit.files, unit.id).toEqual([E2E_FILE]);
      expect(unit.id).toBe(`e2e:${unit.env?.BRAINFS_E2E_FLOW}`);
    }
    // The flows of the test file are the flows of the units.
    const src = readFileSync(join(ROOT, E2E_FILE), "utf8");
    const declared = /const E2E_FLOWS = \[([^\]]*)\]/.exec(src)?.[1] ?? "";
    expect([...declared.matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual(E2E_FLOWS);
  });

  it("every test of the console e2e file belongs to a flow", () => {
    const src = readFileSync(join(ROOT, E2E_FILE), "utf8");
    // The file has one top-level describe; each of its children is a test or a describe.
    expect(src.match(/^(describe|it|test)[.(]/gm)).toHaveLength(1);
    const children = src.match(/^ {2}(describe|it|test)\b[^\n]*/gm) ?? [];
    expect(children.length).toBeGreaterThan(8);
    for (const line of children) {
      expect(line, line).toMatch(
        /^ {2}(describe|it)\.runIf\(inFlow\("[a-z-]+"\)( \|\| inFlow\("[a-z-]+"\))*\)\(/,
      );
    }
    for (const m of src.matchAll(/inFlow\("([a-z-]+)"\)/g)) {
      expect(E2E_FLOWS, m[1]).toContain(m[1]);
    }
    for (const flow of E2E_FLOWS) {
      expect(src, flow).toMatch(new RegExp(`(it|describe)\\.runIf\\([^\\n]*inFlow\\("${flow}"\\)`));
    }
  });

  it("the vitest projects split the integration files from the console e2e file", async () => {
    const config = (await import("../../vitest.config.js")).default as {
      test?: {
        projects?: Array<{
          test?: {
            name?: string;
            include?: string[];
            exclude?: string[];
            globalSetup?: string[];
            fileParallelism?: boolean;
          };
        }>;
      };
    };
    const project = (name: string) => config.test?.projects?.find((p) => p.test?.name === name);
    expect(project("integration")?.test?.exclude).toContain(E2E_FILE);
    const e2e = project("e2e")?.test;
    expect(e2e?.include).toEqual([E2E_FILE]);
    expect(e2e?.fileParallelism).toBe(false);
    expect(e2e?.globalSetup).toEqual(["tests/integration/helpers/global-setup-postgres.ts"]);
  });

  it("the kit unit list has a build unit, then every unit of the group, each with a JUnit report", () => {
    const out = execFileSync("node", ["scripts/kit-units.mjs"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, KIT_CHECKS: "", KIT_LEVEL_CHECKS: "" },
    });
    const kit = JSON.parse(out).units as Array<{
      id: string;
      check: string;
      estSecs?: number;
      argv: string[];
      report?: string;
      place?: string;
    }>;
    expect(new Set(kit.map((u) => u.id)).size).toBe(kit.length);
    for (const [check, group, build] of [
      ["verify", "integration", "verify:build"],
      ["test:e2e:gate", "e2e", "e2e:build"],
    ] as const) {
      const mac = kit.filter((u) => u.check === check && u.place === "mac");
      expect(mac.map((u) => u.id)).toEqual([build, ...ofGroup(group).map((u) => u.id)]);
      expect(mac[0]?.argv.slice(0, 4)).toEqual(["node", "scripts/check-units.mjs", "start", group]);
      for (const unit of mac) {
        expect(unit.report, unit.id).toBe("junit");
        expect(unit.estSecs, unit.id).toBeGreaterThan(0);
      }
      for (const unit of mac.slice(1)) {
        expect(unit.argv).toEqual(["node", "scripts/check-units.mjs", "unit", unit.id]);
      }
    }
    expect(kit.find((u) => u.id === "verify:build")?.argv).toContain("--lint");
  });

  it("the Rust tests that a vitest file owns live where the skips of rust-gate expect them", () => {
    const withProperties = rustFiles(join(ROOT, "crates"))
      .concat(rustFiles(join(ROOT, "packages/brainfs/src")))
      .filter((path) => /\bmod property_tests\b/.test(readFileSync(path, "utf8")))
      .map((path) => path.slice(ROOT.length + 1))
      .sort();
    // tests/unit/rust-properties.test.ts runs the property tests of these two crates only.
    expect(withProperties).toEqual([
      "crates/brainfs-core/src/claims.rs",
      "crates/brainfs-core/src/vfs.rs",
      "crates/brainfs-gateway/src/token.rs",
    ]);
    const gate = readFileSync(join(ROOT, "scripts/rust-gate.mjs"), "utf8");
    expect(gate).toContain('"property_tests",');
    expect(gate).toContain(
      '"tests::a_save_older_than_a_remote_delete_does_not_bring_the_path_back",',
    );
    const props = readFileSync(join(ROOT, "tests/unit/rust-properties.test.ts"), "utf8");
    expect(props).toContain(
      '"claims::property_tests::a_wildcard_base_takes_no_recursive_shortcut"',
    );
  });

  it("no Rust doc comment holds a code block: the runs have no doc test to leave out", () => {
    const withDocTests = rustFiles(join(ROOT, "crates"))
      .concat(rustFiles(join(ROOT, "packages/brainfs/src")))
      .filter((path) => /^\s*\/\/[/!]\s*```/m.test(readFileSync(path, "utf8")));
    // A doc test needs `cargo test --doc` in a unit: add it to rust-gate.mjs with the first one.
    expect(withDocTests).toEqual([]);
  });

  it("a cargo log becomes a JUnit report with one case for each test", () => {
    const log = [
      "     Running /x/target/debug/deps/brainfs_mount-1",
      "test tests::a ... ok",
      "test tests::b ... FAILED",
      "test tests::c ... ignored",
      "     Running /x/target/debug/deps/brainfs-2",
      "test cli::d ... ok",
    ].join("\n");
    const xml = cargoJunit(log, "int:rust", 1);
    expect(xml).toContain('tests="3" failures="1" errors="0" skipped="1"');
    expect(xml).toContain('tests="1" failures="0" errors="0" skipped="0"');
    expect(xml).toContain('name="tests::b"><failure');
    // A failed run with no failed test still fails a case.
    expect(cargoJunit("", "int:rust", 101)).toContain('name="int:rust exits 0"><failure');
  });
});

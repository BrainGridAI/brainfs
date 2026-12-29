// The test units of the check run (scripts/check-units.mjs, scripts/kit-units.mjs): each test runs
// once, in one unit, and no test file or Rust test is left out of every unit.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  cargoJunit,
  E2E_FILE,
  E2E_FLOWS,
  exitOf,
  integrationFiles,
  RELEASE_UNITS,
  releaseRun,
  unitEnv,
  units,
  unitsOfRun,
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
  release?: boolean;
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

/** Every integration test file, found by a walk of its own, apart from integrationFiles(). */
function walkTests(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(ROOT, dir))) {
    if (name === "node_modules") continue;
    const rel = `${dir}/${name}`;
    if (statSync(join(ROOT, rel)).isDirectory()) out.push(...walkTests(rel));
    else if (name.endsWith(".test.ts")) out.push(rel);
  }
  return out.sort();
}

/**
 * The describes of more than one flow in the console e2e file, and what is wrong with them: each
 * child test gates on one flow, and that flow is one of the parent's, else it never runs or runs
 * twice.
 */
function sharedDescribes(src: string): { shared: number; problems: string[] } {
  const lines = src.split("\n");
  const starts = lines.flatMap((line, i) => (/^ {2}(describe|it|test)\b/.test(line) ? [i] : []));
  const shared = starts.filter((i) => lines[i]?.includes(" || "));
  const problems: string[] = [];
  const flowsOf = (line: string) => [...line.matchAll(/inFlow\("([a-z-]+)"\)/g)].map((m) => m[1]);
  // Under any flow-gated describe, one flow or many, a gated test or describe at any depth gates
  // on flows of that describe only: a flow outside it never runs there.
  for (const start of starts) {
    const parentFlows = flowsOf(lines[start] ?? "");
    if (parentFlows.length === 0) continue;
    const end = starts.find((i) => i > start) ?? lines.length;
    for (const line of lines.slice(start + 1, end)) {
      if (!/^\s+(describe|it|test)\.runIf\(/.test(line)) continue;
      for (const flow of flowsOf(line)) {
        if (!parentFlows.includes(flow)) {
          problems.push(`flow ${flow} is not a flow of its describe: ${line.trim()}`);
        }
      }
    }
  }
  for (const start of shared) {
    const end = starts.find((i) => i > start) ?? lines.length;
    const tests = lines.slice(start, end).filter((line) => /^ {6}(it|test)\b/.test(line));
    if (tests.length < 2) problems.push(`one test only: ${lines[start]}`);
    for (const line of tests) {
      const child = line.match(/^ {6}it\.runIf\(inFlow\("([a-z-]+)"\)\)\(/);
      if (!child) problems.push(`not gated on one flow: ${line.trim()}`);
    }
  }
  return { shared: shared.length, problems };
}

/** The lines that name `property_tests` but the module line of an owned property test module. */
function propertyTestsOutside(files: Record<string, string>): string[] {
  return Object.entries(files).flatMap(([path, src]) =>
    src
      .split("\n")
      .filter((line) => line.includes("property_tests"))
      .filter((line) => !/^\s*mod property_tests \{\s*$/.test(line))
      .map((line) => `${path}: ${line.trim()}`),
  );
}

/**
 * The doc comments of a Rust source, each as its text lines: the `///` and `//!` lines of a run
 * (one doc each), the doc block comments (opened by slash-star-star or slash-star-bang), and
 * the strings of #[doc = "..."]. String and char literals are skipped, so a glob string that
 * holds slash-star-star is no comment.
 */
function rustDocs(src: string): string[][] {
  const docs: string[][] = [];
  let lineRun: string[] | null = null;
  let i = 0;
  const endRun = () => {
    if (lineRun) docs.push(lineRun);
    lineRun = null;
  };
  while (i < src.length) {
    const rest = src.slice(i, i + 3);
    if (src.startsWith("//", i)) {
      const end = src.indexOf("\n", i) === -1 ? src.length : src.indexOf("\n", i);
      const line = src.slice(i, end);
      const doc = /^\/\/[/!](?![/!])/.test(line);
      if (doc) {
        lineRun ??= [];
        lineRun.push(line.slice(3).replace(/^ /, ""));
      } else endRun();
      i = end + 1;
      continue;
    }
    if (src.startsWith("/*", i)) {
      endRun();
      let depth = 0;
      let j = i;
      while (j < src.length) {
        if (src.startsWith("/*", j)) {
          depth++;
          j += 2;
        } else if (src.startsWith("*/", j)) {
          depth--;
          j += 2;
          if (depth === 0) break;
        } else j++;
      }
      const block = src.slice(i, j);
      if (/^\/\*[*!]/.test(block) && !/^\/\*\*\*/.test(block) && block !== "/**/") {
        docs.push(
          block
            .slice(3, -2)
            .split("\n")
            .map((line) => line.replace(/^\s*\* ?/, (m) => (m.includes("*") ? "" : m))),
        );
      }
      i = j;
      continue;
    }
    if (/^r#*"/.test(src.slice(i, i + 8)) && !/\w/.test(src[i - 1] ?? "")) {
      const hashes = (src.slice(i + 1).match(/^#*/) ?? [""])[0];
      const close = `"${hashes}`;
      const end = src.indexOf(close, i + 2 + hashes.length);
      i = end === -1 ? src.length : end + close.length;
      continue;
    }
    if (src[i] === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      const text = src.slice(i + 1, j);
      if (/#\[doc\s*=\s*$/.test(src.slice(Math.max(0, i - 20), i))) {
        docs.push(text.split("\\n"));
      }
      i = j + 1;
      continue;
    }
    if (src[i] === "'" && /^'(\\.|[^\\'])'/.test(src.slice(i, i + 4 + 6))) {
      // A char literal ('"', '\\'', '\\u{..}'); a lifetime has no closing quote and goes on.
      const m = src.slice(i).match(/^'(\\u\{[0-9a-fA-F]+\}|\\.|[^\\'])'/);
      i += m ? m[0].length : 1;
      continue;
    }
    if (src[i] === "\n" && rest !== "") {
      // A blank line or code between doc lines ends a run of them.
      const next = src.slice(i + 1).match(/^\s*/)?.[0] ?? "";
      if (
        !src.startsWith("///", i + 1 + next.length) &&
        !src.startsWith("//!", i + 1 + next.length)
      ) {
        endRun();
      }
    }
    i++;
  }
  endRun();
  return docs;
}

/**
 * True when a Rust source holds a doc test: a fence (backticks or tildes) in any doc comment,
 * or an indented code block (after a blank line, a line indented 4 more than the doc's text).
 */
/** The Markdown columns of a line's indentation: a tab moves to the next multiple of 4. */
function columns(line: string): number {
  let col = 0;
  for (const ch of line) {
    if (ch === " ") col++;
    else if (ch === "\t") col += 4 - (col % 4);
    else break;
  }
  return col;
}

function hasDocTest(src: string): boolean {
  for (const lines of rustDocs(src)) {
    // CommonMark has two fences: three backticks or three tildes, each one a doc test.
    if (lines.some((line) => /^\s*(```|~~~)/.test(line))) return true;
    const indents = lines.filter((l) => l.trim()).map(columns);
    const base = Math.min(...indents);
    for (let k = 1; k < lines.length; k++) {
      const line = lines[k] ?? "";
      const before = (lines[k - 1] ?? "").trim();
      // An indented code block starts after a blank line, a heading or a thematic break.
      const opens =
        before === "" || /^#{1,6}(\s|$)/.test(before) || /^([-*_])( *\1){2,} *$/.test(before);
      if (line.trim() && opens && columns(line) >= base + 4) return true;
    }
  }
  return false;
}

/** An env with no GIT_* variable, so a git call in a temp repo never reaches this checkout. */
function cleanGitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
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
    // The console e2e file runs in the e2e project only (vitest.config.ts excludes it here).
    expect(files).toEqual(walkTests("tests/integration").filter((f) => f !== E2E_FILE));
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
    const { shared, problems } = sharedDescribes(src);
    expect(shared).toBeGreaterThan(1);
    expect(problems).toEqual([]);
  });

  it("the bench and the live cloud units run in a release run only", () => {
    expect(ALL.filter((u) => u.release).map((u) => u.id)).toEqual(RELEASE_UNITS);
    expect(RELEASE_UNITS).toEqual([
      "int:bench",
      "e2e:live-vercel",
      "e2e:live-modal",
      "e2e:bench-live",
    ]);
    expect(unitsOfRun(true)).toEqual(ALL);
    expect(unitsOfRun(false).map((u: Unit) => u.id)).toEqual(
      ALL.filter((u) => !RELEASE_UNITS.includes(u.id)).map((u) => u.id),
    );
    expect(ALL.find((u) => u.id === "int:bench")?.files).toEqual([
      "tests/integration/blob-pins-bench.test.ts",
    ]);
    // The live part of the bench leaves the PR run; its dry-run part stays (e2e:bench).
    const src = readFileSync(join(ROOT, E2E_FILE), "utf8");
    expect(src).toMatch(/it\.runIf\(inFlow\("bench-live"\)\)\(\s*"BFS-14 AC3\.2:/);
    expect(src).toMatch(/it\.runIf\(inFlow\("bench"\)\)\(\s*"BFS-14 AC3\.1:/);
  });

  it("a release run is KIT_RELEASE_TREE=1 or a detached head", () => {
    const dir = mkdtempSync(join(tmpdir(), "check-units-release-"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
          cwd: dir,
          env: cleanGitEnv(),
          stdio: "ignore",
        });
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "one");
      // A GIT_DIR of another repository (as a git hook sets it) changes neither that repository
      // nor the answer for this one.
      const other = join(dir, "other");
      execFileSync("git", ["init", "-q", "-b", "main", other], {
        env: cleanGitEnv(),
        stdio: "ignore",
      });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.com",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "o",
        ],
        { cwd: other, env: cleanGitEnv(), stdio: "ignore" },
      );
      execFileSync("git", ["checkout", "-q", "--detach"], {
        cwd: other,
        env: cleanGitEnv(),
        stdio: "ignore",
      });
      const saved = process.env.GIT_DIR;
      process.env.GIT_DIR = join(other, ".git");
      try {
        git("commit", "-q", "--allow-empty", "-m", "two");
        expect(releaseRun(cleanGitEnv(), dir)).toBe(false);
        expect(releaseRun({}, dir)).toBe(false);
      } finally {
        if (saved === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = saved;
      }
      const count = (cwd: string) =>
        execFileSync("git", ["rev-list", "--count", "HEAD"], {
          cwd,
          env: cleanGitEnv(),
          encoding: "utf8",
        }).trim();
      expect(count(dir)).toBe("2");
      expect(count(other)).toBe("1");
      expect(releaseRun(cleanGitEnv(), dir)).toBe(false);
      expect(releaseRun({ ...cleanGitEnv(), KIT_RELEASE_TREE: "1" }, dir)).toBe(true);
      git("checkout", "-q", "--detach");
      expect(releaseRun(cleanGitEnv(), dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the PR run keeps a test for each guard of a release unit", () => {
    const pr = unitsOfRun(false) as Unit[];
    const inUnit = (id: string) => pr.find((u) => u.id === id);
    // The pin scope (RB1): blob-pins in int:pg-core, blob-pins-memory-store in the unit project.
    expect(inUnit("int:pg-core")?.files).toContain("tests/integration/blob-pins.test.ts");
    expect(statSync(join(ROOT, "tests/unit/blob-pins-memory-store.test.ts")).isFile()).toBe(true);
    // The gateway tokens: AC13 and AC10 in e2e:local-cli, AC20 in e2e:suspend-resume.
    expect(inUnit("e2e:local-cli")).toBeDefined();
    expect(inUnit("e2e:suspend-resume")).toBeDefined();
    const src = readFileSync(join(ROOT, E2E_FILE), "utf8");
    for (const [flow, test] of [
      ["local-cli", "BFS-1 AC13:"],
      ["local-cli", "BFS-1 AC10:"],
      ["suspend-resume", "BFS-1 AC20:"],
    ]) {
      expect(src, test).toMatch(new RegExp(`it\\.runIf\\(inFlow\\("${flow}"\\)\\)\\(\\s*"${test}`));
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
    const list = (release: string) =>
      JSON.parse(
        execFileSync("node", ["scripts/kit-units.mjs"], {
          cwd: ROOT,
          encoding: "utf8",
          env: { ...process.env, KIT_CHECKS: "", KIT_LEVEL_CHECKS: "", KIT_RELEASE_TREE: release },
        }),
      ).units as Array<{ id: string }>;
    // This checkout's HEAD decides the run without KIT_RELEASE_TREE; with it, every unit runs.
    const run = new Set((unitsOfRun(releaseRun({})) as Unit[]).map((u) => u.id));
    const other = list("").map((u) => u.id);
    expect(other.filter((id) => ALL.some((u) => u.id === id))).toEqual(
      ALL.filter((u) => run.has(u.id)).map((u) => u.id),
    );
    const kit = list("1") as Array<{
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
    // The skip "property_tests" is a substring filter: no other Rust test may hold that name.
    const sources = Object.fromEntries(
      rustFiles(join(ROOT, "crates"))
        .concat(rustFiles(join(ROOT, "packages/brainfs/src")))
        .map((path) => [path.slice(ROOT.length + 1), readFileSync(path, "utf8")]),
    );
    expect(propertyTestsOutside(sources)).toEqual([]);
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
      // Any fence counts: a `///` or `//!` line, a `/** */` or `/*! */` block, or a #[doc] string.
      .filter((path) => hasDocTest(readFileSync(path, "utf8")));
    // A doc test needs `cargo test --doc` in a unit: add it to rust-gate.mjs with the first one.
    expect(withDocTests).toEqual([]);
  });

  it("pnpm verify by hand still runs every vitest project: unit, integration and e2e", () => {
    const scripts = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts;
    expect(scripts.verify).toBe("pnpm validate && pnpm test:all");
    const all: string = scripts["test:all"];
    expect(all).toContain("vitest run --project unit");
    expect(all).toContain("node scripts/check-units.mjs run integration");
    expect(all).toContain("RUN_INTEGRATION=1 node scripts/check-units.mjs run e2e");
    // The kit's e2e checks run the same group.
    expect(scripts["test:e2e:console"]).toBe(
      "RUN_INTEGRATION=1 node scripts/check-units.mjs run e2e",
    );
    expect(scripts["test:e2e:gate"]).toBe(scripts["test:e2e:console"]);
  });

  it("a unit's exit file counts only when it holds a whole number", () => {
    expect(exitOf("0\n")).toBe(0);
    expect(exitOf("3")).toBe(3);
    // A file read while its writer is still on it is empty or cut: a failure, never exit 0.
    expect(exitOf("")).toBe(1);
    expect(exitOf("  ")).toBe(1);
    expect(exitOf("0x")).toBe(1);
    const src = readFileSync(join(ROOT, "scripts/check-units.mjs"), "utf8");
    // The writer puts the whole file in place with one rename.
    expect(src).toMatch(/function writeWhole[\s\S]*?renameSync/);
    expect(src).toMatch(/writeWhole\([^)]*exit/);
  });

  it("a unit never inherits BRAINFS_TEST_BUILD, so no lane cleans the shared target", () => {
    const unit = ALL.find((u) => u.id === "int:nfs-mac") as Unit;
    const env = unitEnv(unit, { BRAINFS_TEST_BUILD: "1", PATH: "/bin" });
    expect(env.BRAINFS_TEST_BUILD).toBeUndefined();
    expect(env.PATH).toBe("/bin");
    expect(env.RUN_INTEGRATION).toBe("1");
    expect(env.BRAINFS_MOUNT_TRANSPORT).toBe(unit.env?.BRAINFS_MOUNT_TRANSPORT);
  });

  it("the Rust units run the integration test targets of each crate too", () => {
    const gate = readFileSync(join(ROOT, "scripts/rust-gate.mjs"), "utf8");
    expect(gate).toContain('["-p", "brainfs-mount", "--tests"]');
    expect(gate).toContain('["-p", "brainfs-cli", "--tests"]');
    expect(gate).toContain(
      'runCargo(["test", "--workspace", "--tests", "--locked", "--", ...skipArgs()]);',
    );
  });

  it("the shared-describe check refuses a child of no flow or of a flow outside its describe", () => {
    const src = (child: string) =>
      [
        'describe("x", () => {',
        '  describe.runIf(inFlow("bench") || inFlow("bench-live"))("shared", () => {',
        '      it.runIf(inFlow("bench"))("one", () => {});',
        `      ${child}`,
        "  });",
        "});",
      ].join("\n");
    expect(sharedDescribes(src('it.runIf(inFlow("bench-live"))("two", () => {});'))).toEqual({
      shared: 1,
      problems: [],
    });
    expect(
      sharedDescribes(src('it.runIf(inFlow("local-cli"))("two", () => {});')).problems,
    ).toEqual([
      'flow local-cli is not a flow of its describe: it.runIf(inFlow("local-cli"))("two", () => {});',
    ]);
    // A one-flow describe with a child of another flow loses that child too.
    const single = [
      'describe("x", () => {',
      '  describe.runIf(inFlow("local-cli"))("one flow", () => {',
      '    it.runIf(inFlow("suspend-resume"))("lost", () => {});',
      "  });",
      "});",
    ].join("\n");
    expect(sharedDescribes(single).problems).toEqual([
      'flow suspend-resume is not a flow of its describe: it.runIf(inFlow("suspend-resume"))("lost", () => {});',
    ]);
    expect(sharedDescribes(src('it("two", () => {});')).problems).toEqual([
      'not gated on one flow: it("two", () => {});',
    ]);
  });

  it("the property_tests check refuses any other Rust name that holds property_tests", () => {
    const owned = "#[cfg(test)]\nmod property_tests {\n    fn a() {}\n}\n";
    expect(propertyTestsOutside({ "a.rs": owned })).toEqual([]);
    expect(
      propertyTestsOutside({ "b.rs": "#[test]\nfn claim_property_tests_hold() {}\n" }),
    ).toEqual(["b.rs: fn claim_property_tests_hold() {}"]);
    expect(propertyTestsOutside({ "c.rs": "mod other_property_tests {\n}\n" })).toEqual([
      "c.rs: mod other_property_tests {",
    ]);
  });

  it("the doc test check finds a fence in any doc form and an indented code block", () => {
    const fence = "```";
    expect(hasDocTest("/// Adds.\nfn a() {}\n")).toBe(false);
    expect(hasDocTest(`out.push_str("\\n${fence}\\n");\n`)).toBe(false);
    expect(hasDocTest(`/// ${fence}\n/// a();\n/// ${fence}\nfn a() {}\n`)).toBe(true);
    expect(hasDocTest(`//! ${fence}\n//! a();\n//! ${fence}\n`)).toBe(true);
    expect(hasDocTest(`/**\n ${fence}\n a();\n ${fence}\n */\nfn a() {}\n`)).toBe(true);
    expect(hasDocTest(`/*!\n${fence}\na();\n${fence}\n*/\n`)).toBe(true);
    expect(hasDocTest(`#[doc = "${fence}\\na();\\n${fence}"]\nfn a() {}\n`)).toBe(true);
    expect(hasDocTest("/// Adds.\n///\n///     a();\nfn a() {}\n")).toBe(true);
    // A tab is four Markdown columns; a heading opens a code block with no blank line.
    expect(hasDocTest("/// Adds.\n///\n/// \tassert!(false);\npub fn a() {}\n")).toBe(true);
    expect(hasDocTest("/// Adds.\n///\n///\tassert!(false);\npub fn a() {}\n")).toBe(true);
    expect(hasDocTest("/// # Example\n///     a();\npub fn a() {}\n")).toBe(true);
    expect(hasDocTest("/// Adds.\n/// ---\n///     a();\npub fn a() {}\n")).toBe(true);
    expect(hasDocTest("/**\n~~~rust\nassert!(false);\n~~~\n*/\npub fn a() {}\n")).toBe(true);
    expect(hasDocTest("/// ~~~\n/// a();\n/// ~~~\nfn a() {}\n")).toBe(true);
    expect(hasDocTest("/**\nAdds.\n\n    a();\n*/\npub fn a() {}\n")).toBe(true);
    expect(hasDocTest("/**\n * Adds.\n *\n *     a();\n */\npub fn a() {}\n")).toBe(true);
    expect(hasDocTest("/*!\n  Adds.\n\n      a();\n*/\n")).toBe(true);
    // A plain block comment is no doc, and a doc block with no indented line holds no test.
    expect(hasDocTest("/*\nAdds.\n\n    a();\n*/\nfn a() {}\n")).toBe(false);
    expect(hasDocTest("/**\n * Adds.\n *\n * More.\n */\npub fn a() {}\n")).toBe(false);
    // An indented line that goes on a paragraph is no code block.
    expect(hasDocTest("/// - one\n///     two\nfn a() {}\n")).toBe(false);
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

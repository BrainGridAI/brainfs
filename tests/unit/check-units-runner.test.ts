// The runner of scripts/check-units.mjs, driven in a child process with its unit files in a temp
// folder (CHECK_UNITS_DIR): the deadline, the unit lock, the env of a unit, the exit files.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { integrationFiles } from "../../scripts/check-units.mjs";

const ROOT = process.cwd();
const RUNNER = pathToFileURL(join(ROOT, "scripts/check-units.mjs")).href;

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "check-units-runner-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Result {
  exit: number;
  secs: number;
  locked?: boolean;
}

/** Runs `body` (an ES module body) with the runner's exports in scope; returns what it prints. */
function drive(body: string, env: Record<string, string> = {}): Record<string, Result> {
  const script = `import * as r from ${JSON.stringify(RUNNER)};\n${body}`;
  const out = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: ROOT,
    env: { ...process.env, ...env, CHECK_UNITS_DIR: dir },
    encoding: "utf8",
    timeout: 60_000,
  });
  expect(out.status, out.stderr).toBe(0);
  const last = out.stdout.trim().split("\n").at(-1) ?? "{}";
  return JSON.parse(last);
}

const node = JSON.stringify(process.execPath);

describe("the runner of the check run units", () => {
  it("at the deadline a unit that ignores SIGTERM is killed and no queued unit starts", () => {
    const started = Date.now();
    const results = drive(`
      const node = ${node};
      const list = [
        { id: "t:stubborn", phase: 1, lane: "a",
          argv: [node, "-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"] },
        { id: "t:queued", phase: 1, lane: "a", argv: [node, "-e", "0"] },
        { id: "t:later", phase: 2, lane: "a", argv: [node, "-e", "0"] },
      ];
      setTimeout(() => r.stopAll(300), 800);
      const results = await r.runLanes(list);
      console.log(JSON.stringify(Object.fromEntries(results)));
    `);
    expect(Date.now() - started).toBeLessThan(20_000);
    // A unit ended by a signal fails; SIGTERM alone left it running.
    expect(results["t:stubborn"]?.exit).toBe(128);
    for (const id of ["t:queued", "t:later"]) {
      expect(results[id]?.exit, id).toBe(1);
      expect(readFileSync(join(dir, `${id}.log`), "utf8"), id).toContain("did not start");
    }
  });

  it("both mount-auto-save transports run without BRAINFS_TEST_BUILD and with their transport", () => {
    const results = drive(
      `
      const node = ${node};
      const print = "console.log('build=' + (process.env.BRAINFS_TEST_BUILD ?? 'unset') + ' transport=' + process.env.BRAINFS_MOUNT_TRANSPORT)";
      const list = r.units()
        .filter((u) => u.id === "int:fuse-linux" || u.id === "int:nfs-mac")
        .map((u) => ({ ...u, project: undefined, argv: [node, "-e", print] }));
      const results = await r.runLanes(list);
      console.log(JSON.stringify(Object.fromEntries(results)));
    `,
      { BRAINFS_TEST_BUILD: "1" },
    );
    expect(Object.keys(results).sort()).toEqual(["int:fuse-linux", "int:nfs-mac"]);
    expect(readFileSync(join(dir, "int:fuse-linux.log"), "utf8")).toContain(
      "build=unset transport=fuse3",
    );
    expect(readFileSync(join(dir, "int:nfs-mac.log"), "utf8")).toContain(
      "build=unset transport=nfs3",
    );
  });

  it("a unit that another live run holds does not start and leaves that run's files alone", () => {
    writeFileSync(join(dir, "t:held.lock"), `${process.pid}\n`);
    writeFileSync(join(dir, "t:held.xml"), "OTHER REPORT");
    writeFileSync(join(dir, "t:held.log"), "OTHER LOG");
    const results = drive(`
      const list = [{ id: "t:held", phase: 1, lane: "a", argv: [${node}, "-e", "0"] }];
      const results = await r.runLanes(list);
      console.log(JSON.stringify(Object.fromEntries(results)));
    `);
    expect(results["t:held"]).toMatchObject({ exit: 1, locked: true });
    expect(readFileSync(join(dir, "t:held.xml"), "utf8")).toBe("OTHER REPORT");
    expect(readFileSync(join(dir, "t:held.log"), "utf8")).toBe("OTHER LOG");
  });

  it("the lock of a run that ended is stale: the unit runs and frees its lock", () => {
    const ended = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], {
      encoding: "utf8",
    });
    writeFileSync(join(dir, "t:stale.lock"), ended.stdout);
    const results = drive(`
      const list = [{ id: "t:stale", phase: 1, lane: "a", argv: [${node}, "-e", "0"] }];
      const results = await r.runLanes(list);
      console.log(JSON.stringify(Object.fromEntries(results)));
    `);
    expect(results["t:stale"]?.exit).toBe(0);
    expect(existsSync(join(dir, "t:stale.lock"))).toBe(false);
  });

  it("a reader of a file that writeWhole rewrites sees the whole text or no file, never a part", async () => {
    const path = join(dir, "u.exit");
    const text = `${"7".repeat(1 << 20)}\n`;
    const writer = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { writeWhole } from ${JSON.stringify(RUNNER)};
         const text = "7".repeat(1 << 20) + "\\n";
         for (let i = 0; i < 300; i++) writeWhole(${JSON.stringify(path)}, text);`,
      ],
      { cwd: ROOT, env: { ...process.env, CHECK_UNITS_DIR: dir }, stdio: "ignore" },
    );
    let done = false;
    writer.on("exit", () => {
      done = true;
    });
    let whole = 0;
    const parts: number[] = [];
    while (!done) {
      if (existsSync(path)) {
        try {
          const seen = readFileSync(path, "utf8");
          if (seen === text) whole++;
          else parts.push(seen.length);
        } catch {
          // renamed away between the check and the read
        }
      }
      await new Promise((r) => setImmediate(r));
    }
    expect(parts).toEqual([]);
    expect(whole).toBeGreaterThan(0);
  });

  it("the integration files include nested folders and leave out node_modules and the e2e file", () => {
    const root = join(dir, "repo");
    const base = join(root, "tests/integration");
    mkdirSync(join(base, "nested/deeper"), { recursive: true });
    mkdirSync(join(base, "node_modules/pkg"), { recursive: true });
    for (const name of [
      "a.test.ts",
      "nested/b.test.ts",
      "nested/deeper/c.test.ts",
      "nested/helper.ts",
      "node_modules/pkg/d.test.ts",
      "cloud-sandboxes.test.ts",
    ]) {
      writeFileSync(join(base, name), "");
    }
    expect(integrationFiles(root)).toEqual([
      "tests/integration/a.test.ts",
      "tests/integration/nested/b.test.ts",
      "tests/integration/nested/deeper/c.test.ts",
    ]);
  });
});

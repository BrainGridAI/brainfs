import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FV_NEXT } from "../support/fv-next-counts.js";
import { fsckEveryWorkspace } from "./helpers/fsck.js";
import {
  ensurePosixImage,
  LinuxFuseHarness,
  LOCAL_BRAINFS_BIN,
  POSIX_DIR,
  setMountDatabase,
  withMount,
} from "./helpers/fuse-container.js";
import {
  type Bucket,
  classify,
  type Entry,
  FINDINGS,
  GROUPS,
  groupScript,
  parseGroupOutput,
  type Verdict,
} from "./helpers/posix-verdict.js";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-51 R3: fsx and the pjdfstest groups of K3 on the Linux FUSE3 mount, in the POSIX image of
// tests/integration/posix. Each pjdfstest file gets one verdict from its TAP output, and the
// verdicts are classified against tests/integration/posix/expected.json. POSIX_WRITE_EXPECTED=1
// writes a draft of that file from the run (each failing file then needs a reason or a FINDING).

const EXPECTED_FILE = join(POSIX_DIR, "expected.json");
/** The FUSE3 container runs only in an integration run, as the other mount tests do. */
const enabled = process.env.RUN_INTEGRATION === "1" && process.platform !== "win32";

let testDb: TestDatabase | null = null;
let databaseUrl = "";
let harness = new LinuxFuseHarness();
const verdicts = new Map<string, Verdict>();

describe.skipIf(!enabled)("BFS-51 POSIX on the Linux FUSE3 mount", { timeout: 3_600_000 }, () => {
  beforeAll(async () => {
    const image = await ensurePosixImage();
    harness = new LinuxFuseHarness({ image });
    testDb = await startTestPostgresContainer();
    databaseUrl = testDb.url;
    setMountDatabase(databaseUrl);
    await new Promise<void>((resolveMigrate, rejectMigrate) => {
      execFile(
        LOCAL_BRAINFS_BIN,
        ["migrate", "--database-url", databaseUrl],
        { encoding: "utf8", timeout: 60_000 },
        (err) => (err ? rejectMigrate(err) : resolveMigrate()),
      );
    });
    await harness.start();
  }, 2_400_000);

  afterAll(async () => {
    await harness.stop();
    await dropTestDatabase(testDb);
  });

  it(`BFS-51 AC6: fsx runs ${FV_NEXT.fsxSeeds.length} seeds, then the SDK reads the good copy`, async () => {
    await withMount(harness, "fsx", {}, async (m) => {
      let ran = 0;
      for (const seed of FV_NEXT.fsxSeeds) {
        const name = `fsx-${seed}.dat`;
        const fsx = await harness.sh(
          'mkdir -p /tmp/fsx-good && cd /tmp && fsx -N 2000 -l 300000 -R -W -S "$2" -P /tmp/fsx-good "$1/$3"',
          m.env,
          [m.dir, String(seed), name],
          600_000,
        );
        expect(fsx.code, `fsx seed ${seed}: ${fsx.stdout.slice(-2000)}${fsx.stderr}`).toBe(0);
        const flush = await m.cli("flush", m.dir);
        expect(flush.code, flush.stderr).toBe(0);
        const good = await harness.sh('base64 "/tmp/fsx-good/$1.fsxgood"', m.env, [name]);
        expect(good.code, good.stderr).toBe(0);
        const goodBytes = Buffer.from(good.stdout.replace(/\s+/g, ""), "base64");
        const stored = await m.hostFs.readFile(name);
        expect(stored.length, `seed ${seed}: size`).toBe(goodBytes.length);
        expect(stored.equals(goodBytes), `seed ${seed}: the SDK reads the good copy`).toBe(true);
        ran += 1;
      }
      expect(ran).toBe(FV_NEXT.fsxSeeds.length);
    });
  });

  it("BFS-51 AC5: the pjdfstest groups give the six counts", async () => {
    await withMount(harness, "posix", {}, async (m) => {
      for (const group of GROUPS) {
        const res = await harness.sh(groupScript(), m.env, [m.dir, group], 1_800_000);
        // The files must run inside the mount: a failed mkdir or cd stops the group (R3).
        expect(res.code, `group ${group}: ${res.stdout.slice(-2000)}${res.stderr}`).toBe(0);
        const parsed = parseGroupOutput(res.stdout, `${m.dir}/pjd-${group}`);
        expect(parsed.cwdOk, `group ${group} ran in ${parsed.cwd}`).toBe(true);
        for (const { file, block, verdict } of parsed.files) {
          verdicts.set(file, verdict);
          // POSIX_RAW_DIR keeps each file's TAP output, to read why a file fails.
          const rawDir = process.env.POSIX_RAW_DIR;
          if (rawDir) {
            mkdirSync(rawDir, { recursive: true });
            writeFileSync(join(rawDir, file.replace("/", "_")), block);
          }
        }
      }
    });
    expect(verdicts.size).toBeGreaterThan(200);

    if (process.env.POSIX_WRITE_EXPECTED === "1" || !existsSync(EXPECTED_FILE)) {
      const draft: Record<string, unknown> = {};
      for (const [file, v] of [...verdicts].sort()) {
        draft[file] =
          v.verdict === "pass"
            ? { status: "supported" }
            : { status: "todo", why: v.why, plan: v.plan, notOk: v.notOk };
      }
      writeFileSync(EXPECTED_FILE, `${JSON.stringify(draft, null, 2)}\n`);
    }
    const expected = JSON.parse(readFileSync(EXPECTED_FILE, "utf8")) as Record<string, Entry>;
    const { buckets, findings, badReasons } = classify(verdicts, expected);
    const counts = Object.fromEntries(
      Object.entries(buckets).map(([k, v]) => [k, v.length]),
    ) as Record<Bucket, number>;
    const report = `[POSIX] supported ${counts.supported}, failed ${counts.failed}, unsupported ${counts.unsupported}, newly passing ${counts.newlyPassing}, unlisted ${counts.unlisted}, stale ${counts.stale}; of the unsupported, ${findings.length} known differences`;
    // Each file is in exactly one bucket (R3).
    const placed = Object.values(buckets).flat();
    expect(new Set(placed).size, "a file in two buckets").toBe(placed.length);
    expect(placed.length).toBe(new Set([...verdicts.keys(), ...Object.keys(expected)]).size);
    process.stdout.write(`${report}\n`);
    const detail = (b: Bucket) =>
      buckets[b].map((f) => `${f} (${verdicts.get(f)?.why ?? "no file"})`).join("; ");
    expect(buckets.failed, `failed: ${detail("failed")}`).toEqual([]);
    expect(buckets.newlyPassing, `newly passing: ${detail("newlyPassing")}`).toEqual([]);
    expect(buckets.unlisted, `unlisted: ${detail("unlisted")}`).toEqual([]);
    expect(buckets.stale, `stale: ${detail("stale")}`).toEqual([]);
    expect(
      badReasons,
      "each unsupported file names a reason of K6, outside the core groups",
    ).toEqual([]);
  });

  for (const [name, f] of Object.entries(FINDINGS)) {
    it(`BFS-51 AC5 FINDING ${name}: ${f.what}`, async () => {
      await withMount(harness, "finding", {}, async (m) => {
        const res = await harness.sh(`cd "$1" && { ${f.script}; }`, m.env, [m.dir]);
        expect(res.stdout.trim(), res.stderr).toBe(f.today);
      });
    });
  }

  it("BFS-51 AC5 fsck: every workspace this file keeps is clean", async () => {
    const { checked, failures } = await fsckEveryWorkspace(databaseUrl);
    expect(checked.length).toBeGreaterThan(0);
    expect(failures).toEqual([]);
  });
});

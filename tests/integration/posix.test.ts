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
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-51 R3: fsx and the pjdfstest groups of K3 on the Linux FUSE3 mount, in the POSIX image of
// tests/integration/posix. Each pjdfstest file gets one verdict from its TAP output, and the
// verdicts are classified against tests/integration/posix/expected.json. POSIX_WRITE_EXPECTED=1
// writes a draft of that file from the run (each failing file then needs a reason or a FINDING).

/** K3: the pjdfstest groups. */
const GROUPS = [
  "open",
  "unlink",
  "rename",
  "mkdir",
  "rmdir",
  "symlink",
  "truncate",
  "ftruncate",
  "chmod",
  "chown",
  "link",
  "mkfifo",
  "mknod",
  "utimensat",
] as const;
/** K6: a failing file of these groups is a difference, never an unsupported case. */
const CORE_GROUPS = new Set([
  "open",
  "unlink",
  "rename",
  "mkdir",
  "rmdir",
  "symlink",
  "truncate",
  "ftruncate",
]);
/** K6: the reasons an unsupported file may name. */
const K6_REASONS = [
  "no hard links",
  "no special files (FIFO, device, socket)",
  "no owners (chown)",
  "mode bits beyond what a workspace stores",
  "timestamps that a workspace does not store",
  "RENAME_EXCHANGE",
] as const;

type Entry =
  | { status: "supported" }
  | { status: "unsupported"; reason: (typeof K6_REASONS)[number] }
  | { status: "finding"; finding: string };
const EXPECTED_FILE = join(POSIX_DIR, "expected.json");

const PJD = "/opt/pjdfstest/pjdfstest";
/**
 * K6: the known differences of the core groups. Each one is a FINDING test below that pins today's
 * behaviour with the pjdfstest binary, and each `finding` entry of expected.json names one or more
 * of them, joined by " + ".
 */
const FINDINGS: Record<string, { what: string; script: string; today: string }> = {
  "other-users": {
    what: "a user other than the one that mounted gets EACCES (files show the mounting user as owner)",
    script: `${PJD} create f 0644; ${PJD} -u 65534 -g 65534 open f O_RDONLY`,
    today: "0\nEACCES",
  },
  "special-files": {
    what: "mkfifo, mknod and bind of a socket return ENOSYS",
    script: `${PJD} mkfifo p 0644; ${PJD} mknod c c 0644 1 2; ${PJD} bind s`,
    today: "ENOSYS\nENOSYS\nENOSYS",
  },
  "hard-links": {
    what: "link returns EPERM",
    script: `${PJD} create f 0644; ${PJD} link f g`,
    today: "0\nEPERM",
  },
  "mode-bits": {
    what: "a new file does not keep the mode that open or create asked for",
    script: `${PJD} create f 0600; ${PJD} lstat f mode; ${PJD} open g O_CREAT,O_WRONLY 0; ${PJD} lstat g mode`,
    today: "0\n0644\n0\n0644",
  },
  "directory-nlink": {
    what: "the link count of a directory is 2, whatever subdirectories it has",
    script: `${PJD} mkdir d 0755; ${PJD} mkdir d/s 0755; ${PJD} lstat d nlink`,
    today: "0\n0\n2",
  },
  "open-unlinked": {
    what: "fstat of an open file after its unlink returns ENOENT",
    script: `${PJD} create f 0644; ${PJD} open f O_RDONLY : unlink f : fstat 0 nlink`,
    today: "0\n0\n0\nENOENT",
  },
};

type Verdict = { verdict: "pass" | "fail"; why: string };

/** One file's verdict from `prove -v` output and its exit status (R3). */
function verdictOf(output: string, exit: number): Verdict {
  const plan = /^1\.\.(\d+)/m.exec(output);
  const asserts = [...output.matchAll(/^(not ok|ok)\s+(\d+)(.*)$/gm)];
  // TAP: a `# SKIP` assertion counts as ok (R3), and so does a `# TODO` one: pjdfstest marks with
  // TODO a result that POSIX leaves open (unlink of a directory: EPERM, Linux gives EISDIR).
  const notOk = asserts.filter((m) => m[1] === "not ok" && !/#\s*(SKIP|TODO)/i.test(m[3] ?? ""));
  if (!plan) return { verdict: "fail", why: "no plan" };
  if (asserts.length !== Number(plan[1])) {
    return { verdict: "fail", why: `plan ${plan[1]}, ran ${asserts.length}` };
  }
  if (notOk.length > 0) {
    return { verdict: "fail", why: `not ok ${notOk.map((m) => m[2]).join(",")}` };
  }
  if (exit !== 0) return { verdict: "fail", why: `exit ${exit}` };
  return { verdict: "pass", why: "" };
}

type Bucket = "supported" | "failed" | "unsupported" | "newlyPassing" | "unlisted" | "stale";

/** R3: the bucket of each file, and of each entry with no file. */
function classify(
  verdicts: Map<string, Verdict>,
  expected: Record<string, Entry>,
): { buckets: Record<Bucket, string[]>; findings: string[]; badReasons: string[] } {
  const buckets: Record<Bucket, string[]> = {
    supported: [],
    failed: [],
    unsupported: [],
    newlyPassing: [],
    unlisted: [],
    stale: [],
  };
  const findings: string[] = [];
  const badReasons: string[] = [];
  for (const [file, v] of verdicts) {
    const entry = expected[file];
    if (!entry) buckets.unlisted.push(file);
    else if (entry.status === "supported") {
      (v.verdict === "pass" ? buckets.supported : buckets.failed).push(file);
    } else if (entry.status === "unsupported") {
      if (!(K6_REASONS as readonly string[]).includes(entry.reason)) badReasons.push(file);
      if (CORE_GROUPS.has(file.split("/")[0] ?? "")) badReasons.push(file);
      (v.verdict === "pass" ? buckets.newlyPassing : buckets.unsupported).push(file);
    } else if (entry.status !== "finding") {
      // A draft entry (`todo`) or a typo: the file has no verdict yet.
      badReasons.push(file);
      buckets.failed.push(file);
    } else {
      // A known difference of a core group, pinned by the FINDING tests it names.
      if (!entry.finding.split(" + ").every((f) => f in FINDINGS)) badReasons.push(file);
      (v.verdict === "pass" ? buckets.newlyPassing : findings).push(file);
    }
  }
  for (const file of Object.keys(expected)) {
    if (!verdicts.has(file)) buckets.stale.push(file);
  }
  return { buckets, findings, badReasons };
}

let testDb: TestDatabase | null = null;
let databaseUrl = "";
let harness = new LinuxFuseHarness();
const verdicts = new Map<string, Verdict>();

describe("BFS-51 POSIX on the Linux FUSE3 mount", { timeout: 3_600_000 }, () => {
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
        const res = await harness.sh(
          [
            'mkdir -p "$1/pjd-$2" && cd "$1/pjd-$2"',
            'for t in /opt/pjdfstest/tests/"$2"/*.t; do',
            '  echo "=== FILE $2/$(basename "$t")"',
            '  timeout 120 prove -v "$t" 2>&1',
            '  echo "=== EXIT $?"',
            // timeout kills prove only; a test script it leaves must not run into the next file.
            '  pkill -9 -f "^/bin/sh /opt/pjdfstest/tests/" 2>/dev/null',
            "done",
          ].join("\n"),
          m.env,
          [m.dir, group],
          1_800_000,
        );
        for (const block of res.stdout.split("=== FILE ").slice(1)) {
          const file = block.slice(0, block.indexOf("\n")).trim();
          const exit = Number(/=== EXIT (\d+)/.exec(block)?.[1] ?? "1");
          verdicts.set(file, verdictOf(block, exit));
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
          v.verdict === "pass" ? { status: "supported" } : { status: "todo", why: v.why };
      }
      writeFileSync(EXPECTED_FILE, `${JSON.stringify(draft, null, 2)}\n`);
    }
    const expected = JSON.parse(readFileSync(EXPECTED_FILE, "utf8")) as Record<string, Entry>;
    const { buckets, findings, badReasons } = classify(verdicts, expected);
    const counts = Object.fromEntries(
      Object.entries(buckets).map(([k, v]) => [k, v.length]),
    ) as Record<Bucket, number>;
    const report = `[POSIX] supported ${counts.supported}, failed ${counts.failed}, unsupported ${counts.unsupported}, newly passing ${counts.newlyPassing}, unlisted ${counts.unlisted}, stale ${counts.stale}; findings ${findings.length}`;
    console.info(report);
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

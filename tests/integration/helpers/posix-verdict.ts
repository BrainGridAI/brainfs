// BFS-51 R3: the verdict of one pjdfstest file from its TAP output, and the classification of the
// verdicts against tests/integration/posix/expected.json. tests/integration/posix.test.ts runs the
// files on the mount; tests/unit/posix-verdict.test.ts pins these rules on fixed TAP output.

/** K3: the pjdfstest groups. */
export const GROUPS = [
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
export const CORE_GROUPS = new Set([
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
export const K6_REASONS = [
  "no hard links",
  "no special files (FIFO, device, socket)",
  "no owners (chown)",
  "mode bits beyond what a workspace stores",
  "timestamps that a workspace does not store",
  "RENAME_EXCHANGE",
] as const;

export type Entry =
  | { status: "supported" }
  | { status: "unsupported"; reason: (typeof K6_REASONS)[number] }
  | { status: "finding"; finding: string; plan: number; notOk: number[] };

export const PJD = "/opt/pjdfstest/pjdfstest";
/**
 * K6: the known differences of the core groups. Each one is a FINDING test below that pins today's
 * behaviour with the pjdfstest binary, and each `finding` entry of expected.json names one or more
 * of them, joined by " + ".
 */
export const FINDINGS: Record<string, { what: string; script: string; today: string }> = {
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
  "unlink-directory": {
    what: "unlink of a directory returns EISDIR (Linux), where POSIX names EPERM",
    script: `${PJD} mkdir d 0755; ${PJD} unlink d`,
    today: "0\nEISDIR",
  },
  "open-unlinked": {
    what: "fstat of an open file after its unlink returns ENOENT",
    script: `${PJD} create f 0644; ${PJD} open f O_RDONLY : unlink f : fstat 0 nlink`,
    today: "0\n0\n0\nENOENT",
  },
};

export type Verdict = {
  verdict: "pass" | "fail";
  why: string;
  /** The plan count, or null with no plan. */
  plan: number | null;
  /** The numbers of the `not ok` assertions that count as failures. */
  notOk: number[];
  /** The plan is there, every planned assertion ran, and prove ended by itself (exit 0 or 1). */
  complete: boolean;
};

/** One file's verdict from `prove -v` output and its exit status (R3). */
export function verdictOf(output: string, exit: number): Verdict {
  const planMatch = /^1\.\.(\d+)/m.exec(output);
  const plan = planMatch ? Number(planMatch[1]) : null;
  const asserts = [...output.matchAll(/^(not ok|ok)\s+(\d+)(.*)$/gm)];
  // TAP: only a `# SKIP` assertion counts as ok (R3). A `not ok # TODO` is a failure: pjdfstest
  // marks with TODO a result that POSIX leaves open, and that is still a difference to list.
  const notOk = asserts
    .filter((m) => m[1] === "not ok" && !/#\s*SKIP/i.test(m[3] ?? ""))
    .map((m) => Number(m[2]));
  const complete = plan !== null && asserts.length === plan && (exit === 0 || exit === 1);
  const base = { plan, notOk, complete };
  if (plan === null) return { ...base, verdict: "fail", why: "no plan" };
  if (asserts.length !== plan) {
    return { ...base, verdict: "fail", why: `plan ${plan}, ran ${asserts.length}` };
  }
  if (notOk.length > 0) return { ...base, verdict: "fail", why: `not ok ${notOk.join(",")}` };
  if (exit !== 0) return { ...base, verdict: "fail", why: `exit ${exit}` };
  return { ...base, verdict: "pass", why: "" };
}

/** A finding entry holds only when the file failed exactly as that entry pins it. */
function matchesFinding(v: Verdict, entry: { plan: number; notOk: number[] }): boolean {
  const want = [...entry.notOk].sort((a, b) => a - b).join(",");
  const got = [...v.notOk].sort((a, b) => a - b).join(",");
  return v.verdict === "fail" && v.complete && v.plan === entry.plan && got === want && want !== "";
}

export type Bucket = "supported" | "failed" | "unsupported" | "newlyPassing" | "unlisted" | "stale";

/**
 * R3: the bucket of each file, and of each entry with no file. Each file lands in exactly one of
 * the six buckets. A file of a core group that fails exactly as its `finding` entry pins it (the
 * plan count and the set of failing assertions) is unsupported, with a FINDING test as its reason
 * in place of a reason of K6; `findings` lists these files, a part of the unsupported count. Any
 * other failure of such a file (a missing or short plan, a timeout, another assertion) is failed.
 */
export function classify(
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
      const pinned = Array.isArray(entry.notOk) && typeof entry.plan === "number";
      if (!pinned) badReasons.push(file);
      if (v.verdict === "pass") buckets.newlyPassing.push(file);
      else if (pinned && matchesFinding(v, entry)) {
        buckets.unsupported.push(file);
        findings.push(file);
      } else buckets.failed.push(file);
    }
  }
  for (const file of Object.keys(expected)) {
    if (!verdicts.has(file)) buckets.stale.push(file);
  }
  return { buckets, findings, badReasons };
}

/**
 * The shell that runs one group: `$1` is the mount, `$2` the group. It stops with exit 3 when it
 * cannot make or enter the group's directory on the mount, so no file runs elsewhere, and it
 * prints the directory it runs in.
 */
export function groupScript(): string {
  return [
    'mkdir -p "$1/pjd-$2" || { echo "=== SETUP mkdir failed"; exit 3; }',
    'cd "$1/pjd-$2" || { echo "=== SETUP cd failed"; exit 3; }',
    'echo "=== CWD $(pwd)"',
    'for t in /opt/pjdfstest/tests/"$2"/*.t; do',
    '  echo "=== FILE $2/$(basename "$t")"',
    '  timeout 120 prove -v "$t" 2>&1',
    '  echo "=== EXIT $?"',
    // timeout kills prove only; a test script it leaves must not run into the next file.
    '  pkill -9 -f "^/bin/sh /opt/pjdfstest/tests/" 2>/dev/null || true',
    "done",
  ].join("\n");
}

/** The verdict of each file in the output of `groupScript`, and the directory it ran in. */
export function parseGroupOutput(
  stdout: string,
  wantCwd: string,
): {
  cwd: string | null;
  cwdOk: boolean;
  files: { file: string; block: string; verdict: Verdict }[];
} {
  const cwd = /^=== CWD (.*)$/m.exec(stdout)?.[1]?.trim() ?? null;
  const files = stdout
    .split("=== FILE ")
    .slice(1)
    .map((block) => {
      const file = block.slice(0, block.indexOf("\n")).trim();
      const exit = Number(/=== EXIT (\d+)/.exec(block)?.[1] ?? "-1");
      return { file, block, verdict: verdictOf(block, exit) };
    });
  return { cwd, cwdOk: cwd === wantCwd && !/^=== SETUP /m.test(stdout), files };
}

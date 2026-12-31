import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  classify,
  type Entry,
  groupScript,
  parseGroupOutput,
  verdictOf,
} from "../integration/helpers/posix-verdict.js";

// BFS-51 R3: the rules that turn pjdfstest TAP output into the six counts, on fixed output, so a
// change to them fails here without the FUSE3 container.

const finding = (plan: number, notOk: number[]): Entry => ({
  status: "finding",
  finding: "mode-bits",
  plan,
  notOk,
});

describe("BFS-51 AC5 regressions of the POSIX verdict", () => {
  it("a not ok # TODO assertion is a failure, and a # SKIP one is not", () => {
    expect(verdictOf("1..1\nnot ok 1 # TODO POSIX allows EPERM\n", 0)).toMatchObject({
      verdict: "fail",
      notOk: [1],
    });
    expect(verdictOf("1..2\nok 1\nnot ok 2 # SKIP no root\n", 0)).toMatchObject({
      verdict: "pass",
      notOk: [],
    });
  });

  it("a finding entry holds only for its exact plan and failing set", () => {
    const expected = { "open/02.t": finding(3, [2]) };
    const at = (out: string, exit: number) =>
      classify(new Map([["open/02.t", verdictOf(out, exit)]]), expected);

    const known = at("1..3\nok 1\nnot ok 2\nok 3\n", 1);
    expect(known.findings).toEqual(["open/02.t"]);
    // A known difference is counted: it is in the unsupported bucket, and in no other.
    expect(known.buckets.unsupported).toEqual(["open/02.t"]);
    expect(Object.values(known.buckets).flat()).toEqual(["open/02.t"]);
    // A missing plan, a timeout, a short run, another failing assertion: each one is failed.
    expect(at("ok 1\nnot ok 2\nok 3\n", 1).buckets.failed).toEqual(["open/02.t"]);
    expect(at("1..3\nok 1\nnot ok 2\nok 3\n", 124).buckets.failed).toEqual(["open/02.t"]);
    expect(at("1..3\nok 1\nnot ok 2\n", 1).buckets.failed).toEqual(["open/02.t"]);
    expect(at("1..3\nnot ok 1\nnot ok 2\nok 3\n", 1).buckets.failed).toEqual(["open/02.t"]);
    expect(at("1..3\nok 1\nok 2\nok 3\n", 0).buckets.newlyPassing).toEqual(["open/02.t"]);
  });

  it("a finding entry with no plan or failing set is a bad entry", () => {
    const loose = { "open/02.t": { status: "finding", finding: "mode-bits" } as unknown as Entry };
    const r = classify(new Map([["open/02.t", verdictOf("1..1\nnot ok 1\n", 1)]]), loose);
    expect(r.badReasons).toEqual(["open/02.t"]);
    expect(r.findings).toEqual([]);
    expect(r.buckets.failed).toEqual(["open/02.t"]);
  });

  it("the group script stops when it cannot make its directory on the mount", () => {
    const res = spawnSync("sh", ["-c", groupScript(), "sh", "/dev/null/no-mount", "open"], {
      encoding: "utf8",
    });
    expect(res.status).toBe(3);
    expect(res.stdout).not.toContain("=== FILE ");
    const parsed = parseGroupOutput(res.stdout, "/dev/null/no-mount/pjd-open");
    expect(parsed.cwdOk).toBe(false);
    expect(parsed.files).toEqual([]);
  });

  it("output that ran in another directory does not count", () => {
    const out = "=== CWD /root\n=== FILE open/00.t\n1..1\nok 1\n=== EXIT 0\n";
    expect(parseGroupOutput(out, "/mnt/w/pjd-open").cwdOk).toBe(false);
    expect(parseGroupOutput(out.replace("/root", "/mnt/w/pjd-open"), "/mnt/w/pjd-open").cwdOk).toBe(
      true,
    );
  });
});

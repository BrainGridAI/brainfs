import { describe, expect, it } from "vitest";
import type { ProbeEntry } from "../integration/rls-probes.js";

// BFS-51 R8: the judgment of one scoped RLS probe, on known-bad answers. The module loads inside
// each test, so this file loads at a commit whose module has no such judgment.
const verdict = () => import("../integration/rls-probes.js");

const BLOB_REFUSAL = /blob|authori[sz]|not.?found|sha256/i;
const entry = (extra: Partial<ProbeEntry> = {}): ProbeEntry => ({
  name: "app_probe",
  args: "p_workspace_id text, p_sha256 text",
  kind: "scoped",
  call: (ws, r) => [ws, r.sha],
  success: () => true,
  ...extra,
});

describe("BFS-51 R8 the verdict of a scoped RLS probe", () => {
  it("BFS-51 AC16 FND116: a probe that gives workspace A a hold on B's digest fails", async () => {
    const { probeProblems } = await verdict();
    const out = { rows: [{}], holdsBefore: [], holdsAfter: ["fs_workspace_blobs"] };
    expect(probeProblems(entry({ refusal: BLOB_REFUSAL }), out, [])).toEqual([
      "app_probe: gave kernos-a a hold on kernos-b's digest (fs_workspace_blobs)",
    ]);
    // A hold that A had before the call is no new hold, and an entry may name why it allows one.
    expect(probeProblems(entry(), { ...out, holdsBefore: ["fs_workspace_blobs"] }, [])).toEqual([]);
    expect(probeProblems(entry({ holdsDigest: "the call carries the bytes" }), out, [])).toEqual(
      [],
    );
  });

  it("BFS-51 AC16 FND117: a jsonb {ok: false} answer is a refusal, judged by the entry's refusal", async () => {
    const { jsonRefusal, probeProblems } = await verdict();
    const refused = [{ app_pin_blobs: '{"ok":false,"code":"blob_not_found","sha256s":["bb"]}' }];
    expect(jsonRefusal(refused)).toMatch(/^blob_not_found /);
    expect(jsonRefusal([{ r: { ok: false, code: "conflict" } }])).toMatch(/^conflict /);
    expect(jsonRefusal([{ r: '{"ok":true}' }])).toBeUndefined();
    const out = { rows: refused, holdsBefore: [], holdsAfter: [] };
    expect(probeProblems(entry({ refusal: BLOB_REFUSAL }), out, ["bb"])).toEqual([]);
    expect(probeProblems(entry(), out, [])).toEqual([
      'app_probe: probe refused with blob_not_found {"ok":false,"code":"blob_not_found","sha256s":["bb"]}',
    ]);
    // An {ok: true} answer that names a marker of B still leaks it.
    const leak = {
      rows: [{ r: '{"ok":true,"path":"b-only.txt"}' }],
      holdsBefore: [],
      holdsAfter: [],
    };
    expect(probeProblems(entry({ refusal: BLOB_REFUSAL }), leak, ["b-only.txt"])).toEqual([
      "app_probe: returned rows of kernos-b (b-only.txt)",
    ]);
  });

  it("BFS-51 AC15 FND120: a comment or quotes between FROM and a tenant table hide no read", async () => {
    const { rowAccess, sqlForScan } = await verdict();
    const reads = (sql: string) => rowAccess("fs_files").test(sqlForScan(sql));
    expect(reads("SELECT EXISTS (SELECT 1 FROM/**/fs_files)")).toBe(true);
    expect(reads('SELECT EXISTS (SELECT 1 FROM "fs_files")')).toBe(true);
    expect(reads("SELECT EXISTS (SELECT 1 FROM --x\nfs_files)")).toBe(true);
    expect(reads("SELECT 1 FROM /* a /* nested */ comment */ public.fs_files")).toBe(true);
    // A catalog read of the name, as in _brainfs_assert_rls_consistent, is no row access.
    expect(reads("SELECT relrowsecurity FROM pg_class WHERE relname = 'fs_files'")).toBe(false);
    expect(reads("SELECT 1 -- FROM fs_files")).toBe(false);
  });

  it("BFS-51 AC16 FND122: B's digest stays a leak marker when the probe names it", async () => {
    const { leakMarkers, probeProblems } = await verdict();
    const b = {
      ws: "kernos-b",
      path: "b-only.txt",
      sha: "bbbb",
      content: Buffer.from("kernos-b secret bbb"),
      size: 19,
      commitId: 7,
      claimId: "claim-b",
      sessionId: "session-b",
      turnId: "turn-b",
      scope: "scope-b",
    };
    const markers = leakMarkers(b, JSON.stringify([{ params: ["kernos-a", "bbbb"] }]));
    expect(markers).toContain("bbbb");
    const inspect = {
      rows: [{ sha256: "bbbb", byte_size: 19, inline_bytes: 19, storage_key: null, ws_refs: 1 }],
      holdsBefore: [],
      holdsAfter: [],
    };
    expect(probeProblems(entry({ refusal: BLOB_REFUSAL }), inspect, markers)).toEqual([
      "app_probe: returned rows of kernos-b (bbbb)",
    ]);
    // A refusal that lists the digest is no leak.
    const refused = {
      rows: [{ r: '{"ok":false,"code":"blob_not_found","sha256s":["bbbb"]}' }],
      holdsBefore: [],
      holdsAfter: [],
    };
    expect(probeProblems(entry({ refusal: BLOB_REFUSAL }), refused, markers)).toEqual([]);
  });

  it("BFS-51 AC15 FND123: a comment or quotes before ( hide no function call", async () => {
    const { calledNames, sqlForScan } = await verdict();
    expect(calledNames(sqlForScan("SELECT kernos_read_all/**/() > 0"))).toContain(
      "kernos_read_all",
    );
    expect(calledNames(sqlForScan('SELECT "kernos_read_all"() > 0'))).toContain("kernos_read_all");
    expect(calledNames(sqlForScan("SELECT kernos_read_all --x\n() > 0"))).toContain(
      "kernos_read_all",
    );
  });

  it("BFS-51 AC15 FND124: a tenant table or a helper in another case is still found", async () => {
    const { schemaCallees, sqlForScan, tenantNamed } = await verdict();
    const tenant = ["fs_files", "fs_commits"];
    expect(tenantNamed(sqlForScan("SELECT EXISTS (SELECT 1 FROM FS_FILES)"), tenant, false)).toBe(
      "fs_files",
    );
    expect(tenantNamed(sqlForScan("SELECT 1 FROM Fs_Commits"), tenant, true)).toBe("fs_commits");
    expect(tenantNamed(sqlForScan("SELECT relname FROM pg_class"), tenant, false)).toBeUndefined();
    const fns = new Set(["kernos_leak", "app_glob_matches"]);
    expect(schemaCallees(sqlForScan('SELECT "Kernos_Leak"() > 0'), fns)).toEqual(["kernos_leak"]);
    expect(schemaCallees(sqlForScan("SELECT KERNOS_LEAK() > 0"), fns)).toEqual(["kernos_leak"]);
  });
});

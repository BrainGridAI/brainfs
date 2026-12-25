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
});

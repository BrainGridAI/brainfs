import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ensurePosixImage,
  LinuxFuseHarness,
  LOCAL_BRAINFS_BIN,
  type MountedWorkspace,
  setMountDatabase,
  sleep,
  withMount,
} from "./helpers/fuse-container.js";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-51 R4: rename flags, fsync, fdatasync and close on the Linux FUSE3 mount give the POSIX
// result. The calls go through the renameat2 helper of the POSIX image (tests/integration/posix).

const RENAME_NOREPLACE = 1 << 0;
const RENAME_EXCHANGE = 1 << 1;
const RENAME_WHITEOUT = 1 << 2;
const HELPER = "/usr/local/bin/renameat2";
const RACE_ROUNDS = 200;

const enabled = process.env.RUN_INTEGRATION === "1" && process.platform !== "win32";

describe.skipIf(!enabled)("BFS-51 R4 Linux FUSE3 rename flags, fsync and flush", () => {
  let db: TestDatabase;
  let databaseUrl = "";
  // The staging directory of a mount is under TMPDIR; /stage is a 1 MiB tmpfs for AC9.
  let h: LinuxFuseHarness;

  beforeAll(async () => {
    h = new LinuxFuseHarness({
      image: await ensurePosixImage(),
      dockerArgs: ["--tmpfs", "/stage:size=1m"],
    });
    db = await startTestPostgresContainer();
    databaseUrl = db.url;
    setMountDatabase(databaseUrl);
    execFileSync(LOCAL_BRAINFS_BIN, ["migrate", "--database-url", databaseUrl], {
      stdio: "pipe",
    });
    await h.start();
  }, 1_800_000);

  afterAll(async () => {
    await h.stop();
    await dropTestDatabase(db);
  });

  async function helper(m: MountedWorkspace, ...args: string[]): Promise<string> {
    const res = await m.h.sh(`exec ${HELPER} "$@"`, m.env, args, 120_000);
    if (res.code !== 0) throw new Error(`renameat2 ${args.join(" ")}: ${res.stderr}`);
    return res.stdout.trim();
  }

  const AC7_ROWS: Array<{
    name: string;
    flag: number;
    result: string;
    a: string | null;
    b: string;
  }> = [
    { name: "0", flag: 0, result: "0", a: null, b: "one" },
    { name: "RENAME_NOREPLACE", flag: RENAME_NOREPLACE, result: "EEXIST", a: "one", b: "two" },
    { name: "RENAME_EXCHANGE", flag: RENAME_EXCHANGE, result: "EINVAL", a: "one", b: "two" },
    { name: "RENAME_WHITEOUT", flag: RENAME_WHITEOUT, result: "EINVAL", a: "one", b: "two" },
    {
      name: "RENAME_NOREPLACE | RENAME_EXCHANGE",
      flag: RENAME_NOREPLACE | RENAME_EXCHANGE,
      result: "EINVAL",
      a: "one",
      b: "two",
    },
    { name: "bit 8", flag: 1 << 8, result: "EINVAL", a: "one", b: "two" },
  ];

  for (const [i, row] of AC7_ROWS.entries()) {
    it(`BFS-51 AC7.${i + 1}: renameat2 a b with ${row.name} returns ${row.result}`, async () => {
      await withMount(h, "ac7", { seed: { a: "one", b: "two" } }, async (m) => {
        expect(await helper(m, "rename", `${m.dir}/a`, `${m.dir}/b`, String(row.flag))).toBe(
          row.result,
        );
        expect(await m.read("a")).toBe(row.a);
        expect(await m.read("b")).toBe(row.b);
      });
    }, 120_000);
  }

  it(`BFS-51 AC33 RENAME_NOREPLACE never replaces a b created at the same time (${RACE_ROUNDS} rounds)`, async () => {
    await withMount(h, "ac33", { mountFlags: ["--auto-sync-ms", "0"] }, async (m) => {
      await m.h.sh('mkdir -p "$1/race"', m.env, [m.dir]);
      const out = await helper(m, "race", `${m.dir}/race`, String(RACE_ROUNDS));
      const rows = out.split("\n").filter(Boolean);
      expect(rows).toHaveLength(RACE_ROUNDS);
      let createWon = 0;
      for (const line of rows) {
        const [round, create, rename, b, a] = line.split(" ");
        const wins = [create, rename].filter((r) => r === "0").length;
        expect(wins, `round ${round}: ${line}`).toBe(1);
        if (create === "0") {
          createWon++;
          expect(rename, `round ${round}: ${line}`).toBe("EEXIST");
          expect(b, `round ${round}: ${line}`).toBe("created");
          expect(a, `round ${round}: ${line}`).toBe("source");
        } else {
          expect(create, `round ${round}: ${line}`).toBe("EEXIST");
          expect(b, `round ${round}: ${line}`).toBe("source");
          expect(a, `round ${round}: ${line}`).toBe("-");
        }
      }
      console.info(`[AC33] create won ${createWon} of ${RACE_ROUNDS} rounds`);
    });
  }, 600_000);

  it("BFS-51 AC8 RENAME_NOREPLACE onto a free name renames", async () => {
    await withMount(h, "ac8", { seed: { a: "one" } }, async (m) => {
      expect(await helper(m, "rename", `${m.dir}/a`, `${m.dir}/c`, String(RENAME_NOREPLACE))).toBe(
        "0",
      );
      expect(await m.read("c")).toBe("one");
      expect(await m.read("a")).toBeNull();
    });
  }, 120_000);

  for (const [i, call] of (["fsync", "fdatasync", "close"] as const).entries()) {
    it(`BFS-51 AC9.${i + 1}: a full staging disk reaches ${call} once`, async () => {
      await withMount(h, "ac9", { mountFlags: null }, async (m) => {
        // The staging directory and the daemon files go to the 1 MiB tmpfs.
        m.env.TMPDIR = "/stage";
        await m.h.sh("rm -rf /stage/*", m.env);
        await m.mount(["--auto-sync-ms", "0"]);
        const out = await helper(m, "enospc", `${m.dir}/big.bin`, call);
        expect(out, await m.daemonLog()).toBe(`write ENOSPC first ENOSPC second 0`);
      });
    }, 120_000);
  }

  it("BFS-51 AC10 fsync and close commit nothing; brainfs flush commits", async () => {
    await withMount(h, "ac10", { mountFlags: ["--auto-sync-ms", "0"] }, async (m) => {
      const before = await m.head();
      const res = await m.h.sh('printf "%s" "$2" | dd of="$1/a" conv=fsync 2>/dev/null', m.env, [
        m.dir,
        "fsynced",
      ]);
      expect(res.code, res.stderr).toBe(0);
      await sleep(2000);
      expect(await m.head()).toBe(before);
      expect(await m.workspaceText("a")).toBeNull();
      const flushed = await m.cli("flush", m.dir);
      expect(flushed.code, flushed.stderr).toBe(0);
      expect(await m.head()).toBeGreaterThan(before);
      expect(await m.workspaceText("a")).toBe("fsynced");
    });
  }, 120_000);
});

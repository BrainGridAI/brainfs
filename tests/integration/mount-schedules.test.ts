import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FV_NEXT } from "../support/fv-next-counts.js";
import {
  ensurePosixImage,
  LinuxFuseHarness,
  LOCAL_BRAINFS_BIN,
  type MountedWorkspace,
  setMountDatabase,
  sleep,
  waitUntil,
  withMount,
} from "./helpers/fuse-container.js";
import {
  dropTestDatabase,
  startTestPostgresContainer,
  type TestDatabase,
} from "./helpers/postgres-container.js";

// BFS-51 R9: seeded schedules of local edits, remote commits, held replies and dropped event
// streams on a Linux FUSE3 mount keep every edit and never roll a path back. The gateway traffic
// of the mount passes the pausable proxy; the remote commits go to the database directly.

const enabled = process.env.RUN_INTEGRATION === "1" && process.platform !== "win32";

const PATHS = ["a.txt", "b.txt"] as const;
type PathName = (typeof PATHS)[number];
const AUTO_SYNC = ["--auto-sync-ms", "500"];
/** The catch-up reads the tree; a save ends with its commit. */
const CATCH_UP = "/v1/tree";
const SAVE = "/v1/commits";
/** R9: a hold that sees no reply in this time is cancelled and recorded. */
const HOLD_LIMIT_MS = 5000;
const STABLE_MS = 5000;
/** Both paths exist at the start, so a rename or a remote commit has a source. */
const SEED = { "a.txt": "seed a\n", "b.txt": "seed b\n" };

type ScheduleEvent =
  | { kind: "write"; path: PathName; delayMs: number }
  | { kind: "rename"; from: PathName; to: PathName; delayMs: number }
  | { kind: "remote"; path: PathName; same: boolean; delayMs: number }
  | { kind: "hold"; reply: "catch-up" | "save"; delayMs: number }
  | { kind: "release"; delayMs: number }
  | { kind: "drop"; delayMs: number };

/** mulberry32: a small seeded generator, so a schedule replays from its seed alone. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * R9: the events of K5, a release only after a hold, at most one hold outstanding, and a release
 * of the held reply before the end.
 */
function generateSchedule(seed: number, maxEvents: number): ScheduleEvent[] {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const n = 1 + Math.floor(r() * maxEvents);
  const events: ScheduleEvent[] = [];
  let holding = false;
  let lastLocal: PathName = pick(PATHS);
  for (let i = 0; i < n; i++) {
    const delayMs = Math.floor(r() * 900);
    // A hold needs a later slot for its release: no hold in the last slot, and a hold that is
    // still out at the last slot is released there.
    const lastSlot = i === maxEvents - 1;
    const kinds = holding
      ? ["write", "rename", "remote", "release", "drop"]
      : lastSlot
        ? ["write", "write", "rename", "remote", "drop"]
        : ["write", "write", "rename", "remote", "hold", "drop"];
    const kind = holding && lastSlot ? "release" : pick(kinds);
    if (kind === "write") {
      lastLocal = pick(PATHS);
      events.push({ kind, path: lastLocal, delayMs });
    } else if (kind === "rename") {
      const from = pick(PATHS);
      const to = PATHS.find((p) => p !== from) as PathName;
      lastLocal = to;
      events.push({ kind, from, to, delayMs });
    } else if (kind === "remote") {
      const same = r() < 0.6;
      const path = same ? lastLocal : (PATHS.find((p) => p !== lastLocal) as PathName);
      events.push({ kind, path, same, delayMs });
    } else if (kind === "hold") {
      holding = true;
      events.push({ kind, reply: r() < 0.5 ? "catch-up" : "save", delayMs });
    } else if (kind === "release") {
      holding = false;
      events.push({ kind, delayMs });
    } else {
      events.push({ kind: "drop", delayMs });
    }
  }
  if (holding) {
    events.push({ kind: "release", delayMs: 0 });
  }
  return events;
}

/**
 * The commit id and the dirty flag of `rel` on the mount, or null when it does not exist. A
 * dirty file that no save has written yet has no commit id.
 */
type Xattrs = { dirty: false; commitId: number } | { dirty: true; commitId: number | null };

async function xattrs(m: MountedWorkspace, rel: string): Promise<Xattrs | null> {
  const res = await m.h.sh(
    [
      // Only ENOENT is a missing path: any other stat error of the mount is a failure. One stat
      // decides: a catch-up can create the path between two calls.
      'if ! e=$(stat -- "$1/$2" 2>&1); then case "$e" in *"No such file"*) exit 3;; esac; echo "stat: $e" >&2; exit 4; fi',
      'd=$(getfattr --only-values -n user.brainfs.dirty "$1/$2") || exit 4',
      'if ! c=$(getfattr --only-values -n user.brainfs.commit_id "$1/$2" 2>/dev/null); then',
      '  [ "$d" = true ] || { getfattr -n user.brainfs.commit_id "$1/$2"; exit 4; }',
      "  c=none",
      "fi",
      'printf "%s %s" "$c" "$d"',
    ].join("\n"),
    m.env,
    [m.dir, rel],
  );
  if (res.code === 3) {
    return null;
  }
  // A path that exists and gives no attribute is a failure of the mount, never a missing path.
  const [c, d] = res.stdout.trim().split(" ");
  const known = /^\d+$/.test(c ?? "");
  if (res.code !== 0 || (!known && !(c === "none" && d === "true"))) {
    throw new Error(`${rel}: no commit_id or dirty attribute (exit ${res.code}) ${res.stderr}`);
  }
  if (d === "true") {
    return { dirty: true, commitId: known ? Number(c) : null };
  }
  if (d !== "false") {
    throw new Error(`${rel}: the dirty attribute is ${JSON.stringify(d)}`);
  }
  return { dirty: false, commitId: Number(c) };
}

/** The bytes of `rel` on the mount, or null for ENOENT only: any other read error fails. */
async function readOrMissing(m: MountedWorkspace, rel: string): Promise<string | null> {
  const res = await m.h.sh('cat "$1/$2"', m.env, [m.dir, rel]);
  if (res.code === 0) {
    return res.stdout;
  }
  if (res.stderr.includes("No such file")) {
    return null;
  }
  throw new Error(`read ${rel} failed (exit ${res.code}) ${res.stderr}`);
}

/** The contents of every conflict backup of `rel`, on the mount and in the runtime directory. */
async function backups(m: MountedWorkspace, rel: string): Promise<string[]> {
  const res = await m.h.sh(
    [
      'base=$(basename "$3")',
      'find "$1" "$2" -name "$base.*brainfs-conflict" -type f 2>/dev/null | while read -r f; do',
      '  base64 "$f" | tr -d "\\n"',
      "  echo",
      "done",
    ].join("\n"),
    m.env,
    [m.dir, await m.runtimeDir(), rel],
  );
  return res.stdout
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => Buffer.from(l, "base64").toString("utf8"));
}

/**
 * A commit of `rel` by the host, through the database. A save of the mount that lands between
 * the start of the turn and its commit refuses the turn (stale base), so it is retried. Returns
 * the workspace content of `rel` that the commit replaced.
 */
async function remoteCommit(
  m: MountedWorkspace,
  rel: string,
  text: string,
  tag: string,
): Promise<string | null> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const turn = m.hostFs.beginTurn({ sessionId: "remote", turnId: `${tag}-${attempt}` });
    const before = await m.workspaceText(rel);
    await turn.writeFile(rel, text);
    try {
      await turn.commit("remote");
      return before;
    } catch (err) {
      lastError = err;
      await sleep(150);
    }
  }
  throw new Error(`remote commit of ${rel} failed 8 times: ${String(lastError)}`);
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * The commits that the mount made: every commit of the paths that the test did not make. Each
 * version (a path and its bytes) that the mount wrote is in `perVersion`, with the number of
 * mount commits that wrote it.
 */
async function mountCommits(
  m: MountedWorkspace,
): Promise<{ count: number; perVersion: Map<string, number> }> {
  const ids = new Set<number>();
  const perVersion = new Map<string, number>();
  for (const p of PATHS) {
    for (const rev of await m.hostFs.fileHistory(p, 500)) {
      if (rev.message !== "seed" && rev.message !== "remote") {
        ids.add(rev.commitId);
        if (rev.sha256 !== null && rev.path === p) {
          const key = `${p} ${rev.sha256}`;
          perVersion.set(key, (perVersion.get(key) ?? 0) + 1);
        }
      }
    }
  }
  return { count: ids.size, perVersion };
}

interface Expectation {
  text: string;
  /** true: a local closed version; false: the remote version that replaced it. */
  local: boolean;
}

async function runSchedule(m: MountedWorkspace, n: number, events: ScheduleEvent[]) {
  const log: string[] = [];
  const expected = new Map<PathName, Expectation>();
  /** The last commit id seen on a path while it had no pending local edit. */
  const lastClean = new Map<PathName, number>();
  let localVersions = 0;
  /** Each local version that a rename found only in a conflict backup: it must stay there. */
  const mustKeep: Array<{ p: PathName; text: string }> = [];
  /** Each closed local version, as `<path> <sha256>`, and how many times the test closed it. */
  const closed = new Map<string, number>();
  const close = (p: PathName, text: string) => {
    const key = `${p} ${sha256(text)}`;
    closed.set(key, (closed.get(key) ?? 0) + 1);
    localVersions += 1;
  };
  let version = 0;
  /** The armed hold: it stays armed across later events, as a slow reply would. */
  let hold: {
    label: string;
    reply: string;
    armedAt: number;
    held: boolean;
    heldAt: number;
  } | null = null;
  let held = 0;

  /** R9: a hold that sees no reply in 5 s from its event is cancelled and recorded. */
  const settleHold = async () => {
    const h = hold;
    if (h === null) {
      return;
    }
    hold = null;
    const left = h.armedAt + HOLD_LIMIT_MS - Date.now();
    if (!h.held && left > 0) {
      await waitUntil(() => h.held, left).catch(() => undefined);
    }
    if (h.held && h.heldAt - h.armedAt > HOLD_LIMIT_MS) {
      // A reply that came after the limit is no hold of the schedule: it goes on, uncounted.
      m.proxy.releaseNextResponse();
      log.push(`${h.label}: released, the ${h.reply} reply came ${h.heldAt - h.armedAt} ms late`);
    } else if (h.held) {
      held += 1;
      m.proxy.releaseNextResponse();
    } else {
      m.proxy.cancelNextResponse();
      log.push(`${h.label}: cancelled, no ${h.reply} reply in ${HOLD_LIMIT_MS} ms`);
    }
  };

  const observe = async (after: string) => {
    for (const p of PATHS) {
      const x = await xattrs(m, p);
      if (x === null || x.dirty) {
        continue;
      }
      const prev = lastClean.get(p);
      if (prev !== undefined && x.commitId < prev) {
        throw new Error(`${p}: commit id went from ${prev} to ${x.commitId} after ${after}`);
      }
      lastClean.set(p, x.commitId);
    }
  };

  await observe("the mount");
  for (const [i, e] of events.entries()) {
    await sleep(e.delayMs);
    const label = `event ${i} ${JSON.stringify(e)}`;
    if (e.kind === "write") {
      version += 1;
      const text = `sched-${n} local v${version} of ${e.path}\n`;
      await m.write(e.path, text);
      expected.set(e.path, { text, local: true });
      close(e.path, text);
    } else if (e.kind === "rename") {
      const source = await readOrMissing(m, e.from);
      if (source === null) {
        log.push(`${label}: skipped, ${e.from} does not exist`);
        await observe(label);
        continue;
      }
      // A closed local version is on the mount until the mount saves it or a remote version
      // replaces it: the mount must still show it to the rename, or keep it in a backup after a
      // conflict.
      const was = expected.get(e.from);
      if (was?.local === true && source !== was.text) {
        if (!(await backups(m, e.from)).includes(was.text)) {
          throw new Error(
            `${e.from}: the mount shows ${JSON.stringify(source)} before ${label}, not the local version ${JSON.stringify(was.text)}`,
          );
        }
        // The rename moves what the mount shows; the local version must stay in its backup.
        mustKeep.push({ p: e.from, text: was.text });
      }
      if (was?.local === false && source !== was.text) {
        // The mount has not caught up with the remote version: a rename now would make the
        // model expect bytes that no rule explains, so the schedule skips it.
        log.push(`${label}: skipped, ${e.from} has not caught up with its remote version`);
        await observe(label);
        continue;
      }
      const res = await m.h.sh('mv "$1/$2" "$1/$3"', m.env, [m.dir, e.from, e.to]);
      if (res.code !== 0) {
        throw new Error(`${label}: mv failed (exit ${res.code}) ${res.stderr}`);
      }
      const moved = await m.read(e.to);
      if (moved !== source) {
        throw new Error(
          `${label}: ${e.to} holds ${JSON.stringify(moved)}, not the source ${JSON.stringify(source)}`,
        );
      }
      // POSIX rename replaces the destination: it holds the source's bytes as a closed local
      // version, and the source holds no expectation after it.
      expected.delete(e.from);
      expected.set(e.to, { text: source, local: true });
      lastClean.delete(e.from);
      lastClean.delete(e.to);
      close(e.to, source);
    } else if (e.kind === "remote") {
      version += 1;
      const text = `sched-${n} remote v${version} of ${e.path}\n`;
      const before = await remoteCommit(m, e.path, text, `s${n}-e${i}`);
      const exp = expected.get(e.path);
      // A remote commit that completes after the save of the local version replaces it.
      if (exp === undefined || before === exp.text) {
        expected.set(e.path, { text, local: false });
      }
    } else if (e.kind === "hold") {
      const armed = { label, reply: e.reply, armedAt: Date.now(), held: false, heldAt: 0 };
      hold = armed;
      void m.proxy.holdNextResponse(e.reply === "catch-up" ? CATCH_UP : SAVE).then(() => {
        armed.heldAt = Date.now();
        armed.held = true;
      });
    } else if (e.kind === "release") {
      await settleHold();
    } else {
      log.push(`${label}: dropped ${m.proxy.dropStreams("/v1/events")} stream(s)`);
    }
    await observe(label);
  }
  await settleHold();

  // The end: no dirty file, then every path settles, then the commit count holds for 5 s.
  await waitUntil(async () => (await m.status()).dirtyFiles === 0, 30_000);
  // The stability window starts at the first idle status: a commit after it fails the run.
  const idleAt = Date.now();
  const head = await m.head();
  await observe("the end");
  for (const p of PATHS) {
    const exp = expected.get(p);
    if (exp !== undefined) {
      await waitUntil(
        async () =>
          (await m.workspaceText(p)) === exp.text || (await backups(m, p)).includes(exp.text),
        10_000,
      ).catch(() => undefined);
      const ws = await m.workspaceText(p);
      const kept = await backups(m, p);
      if (ws !== exp.text && !kept.includes(exp.text)) {
        throw new Error(
          `${p}: lost ${JSON.stringify(exp.text)}; workspace ${JSON.stringify(ws)}, backups ${JSON.stringify(kept)}`,
        );
      }
    }
    if ((await backups(m, p)).length === 0) {
      await waitUntil(async () => (await m.read(p)) === (await m.workspaceText(p)), 10_000).catch(
        () => undefined,
      );
      const onMount = await m.read(p);
      const inWorkspace = await m.workspaceText(p);
      if (onMount !== inWorkspace) {
        throw new Error(
          `${p}: mount ${JSON.stringify(onMount)} and workspace ${JSON.stringify(inWorkspace)} differ`,
        );
      }
    }
  }
  for (const { p, text } of mustKeep) {
    if (!(await backups(m, p)).includes(text)) {
      throw new Error(`${p}: the backup of ${JSON.stringify(text)} is gone at the end`);
    }
  }
  const { count: made, perVersion } = await mountCommits(m);
  if (made > localVersions) {
    throw new Error(`the mount made ${made} commits for ${localVersions} closed local versions`);
  }
  // Each version is saved at most as many times as the test closed it.
  for (const [key, commits] of perVersion) {
    const times = closed.get(key) ?? 0;
    if (commits > times) {
      throw new Error(
        `the mount committed ${key} ${commits} times; the test closed it ${times} times`,
      );
    }
  }
  await sleep(Math.max(0, idleAt + STABLE_MS - Date.now()));
  const later = await m.head();
  if (later !== head) {
    throw new Error(
      `the head moved from ${head} to ${later} after the mount was idle (${STABLE_MS} ms window)`,
    );
  }
  return { log, made, localVersions, held };
}

describe.skipIf(!enabled)("BFS-51 R9 seeded mount schedules", () => {
  let db: TestDatabase;
  let h: LinuxFuseHarness;

  beforeAll(async () => {
    h = new LinuxFuseHarness({ image: await ensurePosixImage() });
    db = await startTestPostgresContainer();
    setMountDatabase(db.url);
    execFileSync(LOCAL_BRAINFS_BIN, ["migrate", "--database-url", db.url], { timeout: 60_000 });
    await h.start();
  }, 1_800_000);

  afterAll(async () => {
    await h?.stop();
    await dropTestDatabase(db);
  });

  it("BFS-51 AC17.generator: a schedule replays from its seed and keeps the hold rules", () => {
    for (let n = 0; n < FV_NEXT.schedules; n++) {
      const seed = FV_NEXT.seed + n;
      const events = generateSchedule(seed, FV_NEXT.scheduleMaxEvents);
      expect(generateSchedule(seed, FV_NEXT.scheduleMaxEvents)).toEqual(events);
      let holding = false;
      for (const e of events) {
        if (e.kind === "hold") {
          expect(holding, `schedule ${n}: a second hold`).toBe(false);
          holding = true;
        }
        if (e.kind === "release") {
          expect(holding, `schedule ${n}: a release with no hold`).toBe(true);
          holding = false;
        }
      }
      expect(holding, `schedule ${n}: a hold not released`).toBe(false);
      expect(events.length, `schedule ${n}: events`).toBeLessThanOrEqual(FV_NEXT.scheduleMaxEvents);
    }
  });

  const schedules = Array.from({ length: FV_NEXT.schedules }, (_, n) => n);
  let executed = 0;
  it.each(
    schedules,
  )("BFS-51 AC17.%i: a seeded schedule of saves and catch-ups keeps every edit", async (n) => {
    const seed = FV_NEXT.seed + n;
    const events = generateSchedule(seed, FV_NEXT.scheduleMaxEvents);
    await withMount(h, `sched-${n}`, { seed: SEED, mountFlags: AUTO_SYNC }, async (m) => {
      try {
        const out = await runSchedule(m, n, events);
        executed += 1;
        process.stdout.write(
          `[SCHED] ${n} seed ${seed}: ${events.length} events, ${out.held} held replies, ${out.made} mount commits for ${out.localVersions} local versions${out.log.length > 0 ? `; ${out.log.join("; ")}` : ""}\n`,
        );
      } catch (err) {
        throw new Error(
          `schedule ${n} failed at seed ${seed}\nevents ${JSON.stringify(events)}\n${
            err instanceof Error ? err.message : String(err)
          }\nrequests ${JSON.stringify(m.proxy.requests())}\n${await m.daemonLog()}`,
        );
      }
    });
  }, 120_000);

  it("BFS-51 AC17.count: every seeded schedule ran", () => {
    expect(executed).toBe(FV_NEXT.schedules);
  });

  it("BFS-51 AC18: a late catch-up reply after a save does not roll the path back", async () => {
    await withMount(
      h,
      "sched-ac18",
      { seed: { "a.txt": "version 1\n" }, mountFlags: AUTO_SYNC },
      async (m) => {
        await waitUntil(async () => (await m.read("a.txt")) === "version 1\n", 10_000);
        const start = await xattrs(m, "a.txt");
        expect(start?.dirty).toBe(false);
        let floor = start?.commitId ?? 0;

        // A dropped event stream makes the mount reconnect and catch up; the proxy holds the
        // reply of that catch-up, a tree at version 1.
        const held = m.proxy.holdNextResponse(CATCH_UP);
        expect(m.proxy.dropStreams("/v1/events")).toBeGreaterThan(0);
        await Promise.race([
          held,
          sleep(8000).then(() => {
            throw new Error(`no catch-up reply held\n${JSON.stringify(m.proxy.requests())}`);
          }),
        ]);

        await m.write("a.txt", "version 2\n");
        const savedWhileHeld = await waitUntil(
          async () => (await m.workspaceText("a.txt")) === "version 2\n",
          5000,
        ).then(
          () => true,
          () => false,
        );
        // AC18 is the order save, then the late catch-up reply: the save must land first.
        expect(m.proxy.nextResponseHeld, "the catch-up reply is still held").toBe(true);
        expect(
          savedWhileHeld,
          `version 2 saved while the catch-up reply was held\n${await m.daemonLog()}`,
        ).toBe(true);
        // The saved commit id is on the mount before the stale tree comes: it is the floor.
        await waitUntil(async () => {
          const x = await xattrs(m, "a.txt");
          return x !== null && !x.dirty && x.commitId > (start?.commitId ?? 0);
        }, 5000);
        const saved = await xattrs(m, "a.txt");
        expect(saved?.dirty).toBe(false);
        floor = saved?.commitId ?? floor;
        m.proxy.releaseNextResponse();

        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          const x = await xattrs(m, "a.txt");
          expect(await m.read("a.txt"), await m.daemonLog()).toBe("version 2\n");
          if (x !== null && !x.dirty) {
            expect(x.commitId, await m.daemonLog()).toBeGreaterThanOrEqual(floor);
            floor = x.commitId;
          }
          await sleep(100);
        }
        await waitUntil(async () => (await m.workspaceText("a.txt")) === "version 2\n", 10_000);
        const end = await xattrs(m, "a.txt");
        expect(end?.dirty).toBe(false);
        expect(end?.commitId).toBeGreaterThan(start?.commitId ?? 0);
        process.stdout.write(
          `[SCHED] AC18: saved while the catch-up reply was held: ${savedWhileHeld}\n`,
        );
      },
    );
  }, 120_000);
});

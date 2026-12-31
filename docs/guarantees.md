# What brainfs guarantees

This page lists what brainfs guarantees, what it does not guarantee, and the test that proves each
guarantee. Each test runs in the check run of every change. To run the same checks against your
own application, use [`@braingrid/brainfs/testing`](#check-your-application).

## Guarantees

| Id | Guarantee | Proved by |
|---|---|---|
| P1 | **No lost update.** A commit is refused when a path that it writes changed after the turn saw it: after a read (by hash), with `expectedHash`, or after a blind write (by the commit of the turn's base). A write that brainfs acknowledged stays until a later commit replaces it. | [`tests/integration/turn-orders.test.ts`](../tests/integration/turn-orders.test.ts) `BFS-44 AC7` |
| P2 | **Atomic commit.** All changes of one commit apply, or none apply. An error late in the commit rolls back the whole commit. | [`tests/integration/turn-orders.test.ts`](../tests/integration/turn-orders.test.ts) `BFS-44 AC9` |
| P3 | **Checkpoints are commits.** `turn.checkpoint()` makes a real commit that other readers see at once. | [`tests/integration/commit-model.test.ts`](../tests/integration/commit-model.test.ts) `BFS-44 AC3` |
| P4 | **Idempotent retry.** A retry with the same session, turn and checkpoint returns the first commit and changes nothing, also after the reply of the first try was lost. A retry with other changes is refused. | [`tests/integration/turn-orders.test.ts`](../tests/integration/turn-orders.test.ts) `BFS-44 AC10`, [`tests/integration/fault-runs.test.ts`](../tests/integration/fault-runs.test.ts) `BFS-51 AC29` |
| P5 | **No file names a missing object.** After a failed object put, a lost reply or a closed connection, every object that a file or a kept change names is in the object store. | [`tests/integration/fault-runs.test.ts`](../tests/integration/fault-runs.test.ts) `BFS-51 AC3` |
| P6 | **Accounting.** The byte count of a workspace equals the sum of its file sizes and stays under `maxBytes`. The reference count of a blob equals the files, the changes and the pins that name it. | [`tests/integration/fsck.test.ts`](../tests/integration/fsck.test.ts) `BFS-44 AC13.2` |
| P7 | **Namespace rules.** No path is a file and a directory. Paths are normalized. A symlink cannot leave the workspace root. The Postgres store and the in-memory store apply the same glob, overlap and symlink rules. | [`tests/integration/sql-twins.test.ts`](../tests/integration/sql-twins.test.ts) `BFS-51 AC11` |
| P8 | **A rename checks both ends.** A rename is refused when its source changed after the turn saw it, and when its target must be absent and another turn created it. | [`tests/integration/turn-orders.test.ts`](../tests/integration/turn-orders.test.ts) `BFS-44 AC8`, [`tests/integration/turn-orders.test.ts`](../tests/integration/turn-orders.test.ts) `BFS-44 AC25` |
| P9 | **Claims.** A claim is refused while another session holds a claim whose pattern matches a path that the new pattern matches. The Postgres store and the in-memory store give the same result. | [`tests/integration/sql-twins.test.ts`](../tests/integration/sql-twins.test.ts) `BFS-51 AC12` |
| P11 | **Workspace isolation with row-level security.** With `--with-rls`, every tenant table has its policies, and no `app_*` function that the application role may call reads or changes the rows of another workspace. | [`tests/integration/rls-catalog.test.ts`](../tests/integration/rls-catalog.test.ts) `BFS-51 AC16` |
| P13 | **Mount coherence.** On a Linux mount, a late catch-up reply never rolls back a newer commit, and saves and catch-ups in any order keep the last local version of each file in the workspace or in a conflict backup, until a remote commit made after that version was saved replaces it. | [`tests/integration/mount-schedules.test.ts`](../tests/integration/mount-schedules.test.ts) `BFS-51 AC18`, [`tests/integration/mount-schedules.test.ts`](../tests/integration/mount-schedules.test.ts) `BFS-51 AC17` |
| P14 | **The POSIX table.** On a Linux FUSE3 mount, the pjdfstest files that the table below lists as supported pass, and `fsx` runs clean. | [`tests/integration/posix.test.ts`](../tests/integration/posix.test.ts) `BFS-51 AC5` |

## What brainfs does not guarantee

- **Write skew.** Two turns that each read one path and write another can both commit. brainfs
  checks the paths that a turn writes, not the paths that it only reads.
- **A change and its undo.** When a path changes from A to B and back to A, a turn that read A
  sees no conflict.
- **What a checkpoint leaves.** When the final commit of a turn is refused, the checkpoints of
  that turn stay: they are commits.
- **Local `fsync` is not a commit.** On a Linux FUSE3 mount, `fsync` makes a file safe on the
  local disk; `close` does not. On a macOS NFSv3 mount, neither does: a file written there and
  not yet saved can be lost when the machine fails. On every mount, the file is in the workspace
  only after the background save or `brainfs flush`.
- **The unsupported POSIX cases** in the table below.

## The POSIX table

The table counts the pjdfstest files that run on a Linux FUSE3 mount
(`tests/integration/posix/expected.json`). A supported file passes. An unsupported file fails for
one of the reasons below. A known difference is a case that brainfs could support and does not
support yet. The test counts both columns as unsupported (90 files) and prints the known
differences as a part of that count.

| Group | Supported | Unsupported | Known difference |
|---|---|---|---|
| `chmod` | 7 | 6 | 0 |
| `chown` | 5 | 6 | 0 |
| `ftruncate` | 13 | 0 | 2 |
| `link` | 9 | 9 | 0 |
| `mkdir` | 8 | 0 | 5 |
| `mkfifo` | 6 | 7 | 0 |
| `mknod` | 4 | 8 | 0 |
| `open` | 16 | 0 | 11 |
| `rename` | 13 | 0 | 12 |
| `rmdir` | 11 | 0 | 5 |
| `symlink` | 10 | 0 | 3 |
| `truncate` | 14 | 0 | 1 |
| `unlink` | 9 | 0 | 6 |
| `utimensat` | 1 | 9 | 0 |
| **All** | **126** | **45** | **45** |

The reasons for an unsupported file:

| Reason | Files |
|---|---|
| No owners (`chown`): a workspace stores no owner. | 16 |
| No special files (FIFO, device, socket). | 12 |
| Timestamps that a workspace does not store. | 9 |
| No hard links. | 6 |
| Mode bits beyond what a workspace stores. | 2 |

The known differences come from seven causes: the mount checks no permission for other users, it
cannot create special files, it refuses hard links with `EPERM`, it keeps only some mode bits, a
directory reports a link count of 2, a file that is open and then unlinked cannot be read, and
`unlink` of a directory returns `EISDIR` where POSIX names `EPERM`. A pjdfstest result marked
`TODO` counts as a failure. A known difference holds only while the file fails at exactly the
assertions that `expected.json` lists for it.
`fsx` with the seeds 20261224, 20261225 and 20261226 runs clean on the same mount.

## Check your application

The subpath `@braingrid/brainfs/testing` gives your tests the checks that brainfs runs on itself:
the model runner (`runModel`), the history recorder and checker (`recordHistory`,
`checkHistory`), fault wrappers for `dbAdapter` and `objectStore` (`faultyDbAdapter`,
`faultyObjectStore`), and `fsck`. Install `fast-check` as a dev dependency for `runModel`:

```sh
pnpm add -D fast-check
```

```ts
import { BrainFs } from "@braingrid/brainfs";
import { fsck, runModel } from "@braingrid/brainfs/testing";

const databaseUrl = process.env.DATABASE_URL!;
const report = await runModel({
  open: (workspaceId) => BrainFs.open({ workspaceId, databaseUrl }),
  runs: 20,
});
if (!report.ok) throw new Error(JSON.stringify(report.failure, null, 2));

const audit = await fsck({ databaseUrl, workspaceId: "kernos" });
if (!audit.ok) throw new Error(JSON.stringify(audit.broken, null, 2));
```

A failing run gives its seed, the smallest failing steps and a `replay` call. The full API is in
[docs/sdk.md](sdk.md#testing-your-application-braingridbrainfstesting).

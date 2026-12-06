import { BrainFs } from "brainfs";
import { describe, expect, it } from "vitest";

describe("BrainFS SDK and core unit contracts", () => {
  it("BFS-1 AC8: Projected domain files read and write through their provider without writing raw fs_blobs rows", async () => {
    const hostMap = new Map<string, Buffer>([
      ["task-1.md", Buffer.from("# Task 1\nstatus: open\n")],
    ]);
    const writeCalls: Array<{ subPath: string; text: string }> = [];

    const fs = await BrainFs.open({
      workspaceId: "kernos",
      projections: [
        {
          kind: "provider",
          prefix: "/.domain/tasks",
          writable: true,
          list: () =>
            Array.from(hostMap.entries()).map(([sub, buf]) => ({
              path: `/.domain/tasks/${sub}`,
              byteSize: buf.byteLength,
              mode: 0o644,
              writable: true,
              executable: false,
            })),
          read: (subPath) => hostMap.get(subPath) ?? null,
          write: (subPath, bytes) => {
            hostMap.set(subPath, Buffer.from(bytes));
            writeCalls.push({ subPath, text: bytes.toString("utf8") });
          },
        },
      ],
    });

    const initial = await fs.readText("/.domain/tasks/task-1.md");
    expect(initial).toBe("# Task 1\nstatus: open\n");

    const commitOutcome = await fs.writeFile(
      "/.domain/tasks/task-1.md",
      "# Task 1\nstatus: in_progress\n",
    );
    expect(commitOutcome).toBeNull();
    expect(writeCalls).toEqual([{ subPath: "task-1.md", text: "# Task 1\nstatus: in_progress\n" }]);

    const updated = await fs.readText("/.domain/tasks/task-1.md");
    expect(updated).toBe("# Task 1\nstatus: in_progress\n");

    const persistedFiles = await fs.listFiles();
    const underDomain = persistedFiles.filter((f) => f.path.startsWith(".domain/tasks"));
    expect(underDomain).toHaveLength(0);
  });
});

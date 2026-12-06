import { BrainFs } from "brainfs";
import { describe, expect, it } from "vitest";

async function seedVirtualShellWorkspace() {
  const fs = await BrainFs.open({ workspaceId: "kernos" });
  const seed = fs.beginTurn({ sessionId: "seed", turnId: "seed-shell" });
  const rows = ["id,name,score"];
  for (let i = 1; i <= 50; i += 1) {
    rows.push(`${i},item-${i},${i * 10}`);
  }
  await seed.writeFile("data.csv", `${rows.join("\n")}\n`);
  await seed.writeFile("src/main.ts", 'export const greeting = "hello";\n');
  await seed.commit("seed shell workspace");
  return fs;
}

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

  describe("R4: Virtual Bash pipelines and K5 execution caps", () => {
    it("BFS-1 AC6.1: rg -n \"export\" src/ | awk -F':' '{print $1}'", async () => {
      const fs = await seedVirtualShellWorkspace();
      const turn = fs.beginTurn({ sessionId: "s1", turnId: "ac6-1" });
      const res = await turn.exec(`rg -n "export" src/ | awk -F':' '{print $1}'`);
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe("src/main.ts");
    });

    it("BFS-1 AC6.2: jq -c '.items | length' <<< '{\"items\":[1,2,3]}'", async () => {
      const fs = await seedVirtualShellWorkspace();
      const turn = fs.beginTurn({ sessionId: "s1", turnId: "ac6-2" });
      const res = await turn.exec(`jq -c '.items | length' <<< '{"items":[1,2,3]}'`);
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe("3");
    });

    it("BFS-1 AC6.3: while true; do :; done", async () => {
      const fs = await seedVirtualShellWorkspace();
      const turn = fs.beginTurn({ sessionId: "s1", turnId: "ac6-3" });
      const res = await turn.exec("while true; do :; done");
      expect(res.exitCode).toBe(124);
      expect(res.stderr.toLowerCase()).toMatch(/loop|fuel|limit/);
    });

    it('BFS-1 AC6.4: yes "x" | head -c 20000000', async () => {
      const fs = await seedVirtualShellWorkspace();
      const turn = fs.beginTurn({ sessionId: "s1", turnId: "ac6-4" });
      const res = await turn.exec('yes "x" | head -c 20000000');
      expect(res.exitCode).toBe(124);
      expect(res.stderr.toLowerCase()).toMatch(/output|memory|limit/);
    });
  });

  it("BFS-1 AC9: Executable projected tool prints --help locally and runs on the host with zero secret leakage", async () => {
    const secret = "HOST_ONLY_TOKEN_99";
    const invocations: Array<Record<string, unknown>> = [];

    const fs = await BrainFs.open({
      workspaceId: "kernos",
      projections: [
        {
          kind: "tool",
          prefix: "/.tools/search_docs",
          description: "Search internal product docs on the host",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", description: "Search query string" },
              limit: { type: "integer", description: "Maximum results" },
            },
            required: ["query"],
          },
          invoke: (args) => {
            invocations.push(args);
            // Host closure uses `secret` on the host side without returning or exposing it.
            const authOk = secret.startsWith("HOST_ONLY");
            return {
              status: "json",
              output: {
                authenticatedOnHost: authOk,
                args,
                matches: ["docs/streaming.md"],
              },
            };
          },
        },
      ],
    });

    const turn = fs.beginTurn({ sessionId: "s1", turnId: "ac9" });

    const envRes = await turn.exec("env");
    expect(envRes.exitCode).toBe(0);
    expect(envRes.stdout).not.toContain(secret);

    const fileRes = await turn.readText("/.tools/search_docs");
    expect(fileRes).not.toContain(secret);

    const helpRes = await turn.exec("/.tools/search_docs --help");
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("Usage: /.tools/search_docs");
    expect(helpRes.stdout).toContain("--query");
    expect(helpRes.stdout).toContain("--limit");
    expect(invocations).toHaveLength(0);

    const callRes = await turn.exec("/.tools/search_docs --query 'streaming' --limit=1");
    expect(callRes.exitCode).toBe(0);
    expect(invocations).toEqual([{ query: "streaming", limit: 1 }]);
    const parsed = JSON.parse(callRes.stdout.trim()) as {
      args: Record<string, unknown>;
      matches: string[];
    };
    expect(parsed.args).toEqual({ query: "streaming", limit: 1 });
    expect(parsed.matches).toEqual(["docs/streaming.md"]);
    expect(callRes.stdout).not.toContain(secret);
  });
});

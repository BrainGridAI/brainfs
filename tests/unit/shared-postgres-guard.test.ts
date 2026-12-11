import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  externalServerUrl,
  MIGRATIONS_DIR,
  templateNameFor,
  waitForServer,
} from "../integration/helpers/global-setup-postgres.js";

// BFS-36: the integration suite shares one Postgres server. These checks need no server.

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");

function walk(dir: string, keep: (path: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "target" || entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path, keep));
    else if (keep(path)) out.push(path);
  }
  return out;
}

describe("BFS-36 R1: no test file starts its own Postgres container", () => {
  it("BFS-36 AC1: no test file starts its own Postgres container", async () => {
    const { startsPgContainer } = await import("./helpers/pg-container-guard.js");
    const helpers = join(REPO_ROOT, "tests/integration/helpers");
    const files = [
      ...walk(join(REPO_ROOT, "tests/integration"), (p) => p.endsWith(".test.ts")),
      ...walk(join(REPO_ROOT, "crates"), (p) => p.endsWith(".rs")),
    ].filter((p) => !p.startsWith(helpers));
    expect(files.length).toBeGreaterThan(10);
    const offenders = files
      .filter((p) => {
        const src = readFileSync(p, "utf8");
        const language = p.endsWith(".rs") ? "rs" : "ts";
        return startsPgContainer(src, language) || src.includes("TEST_DATABASE_URL");
      })
      .map((p) => relative(REPO_ROOT, p));
    expect(offenders).toEqual([]);
    // The guard sees the form it refuses.
    expect(startsPgContainer(`["run", "-d", "pgvector/pgvector:pg17"]`)).toBe(true);
    expect(startsPgContainer(`["container", "run", "-d", "pgvector/pgvector:pg17"]`)).toBe(true);
    expect(
      startsPgContainer(`["--debug", "container", "run", "-d", "pgvector/pgvector:pg17"]`),
    ).toBe(true);
    expect(
      startsPgContainer(`["--context", "colima", "run", "-d", "pgvector/pgvector:pg17"]`),
    ).toBe(true);
    expect(
      startsPgContainer(
        `["--host", "tcp://[::1]:2375", "container", "run", "-d", "pgvector/pgvector:pg17"]`,
      ),
    ).toBe(true);
    expect(
      startsPgContainer(
        `[\n  "run",\n  "-d",\n  "--name",\n  name,\n  "pgvector/pgvector:pg17",\n]`,
      ),
    ).toBe(true);
    expect(startsPgContainer(`["run", /* managed image */ "pgvector/pgvector:pg17"]`)).toBe(true);
    expect(
      startsPgContainer(`[\n  "run", // start it\n  "-d",\n  "pgvector/pgvector:pg17",\n]`),
    ).toBe(true);
    expect(startsPgContainer(`["image", "inspect", "run", "pgvector/pgvector:pg17"]`)).toBe(false);
    expect(
      startsPgContainer(
        `[/* first */ "image", "inspect", /* second */ "run", "pgvector/pgvector:pg17"]`,
      ),
    ).toBe(false);
    expect(
      startsPgContainer(`["run", "--cpus", cpuQuota / cpuPeriod, "pgvector/pgvector:pg17"]`),
    ).toBe(true);
    expect(
      startsPgContainer(
        `Command::new("docker").args(["run", "-d", "pgvector/pgvector:pg17"])`,
        "rs",
      ),
    ).toBe(true);
    expect(
      startsPgContainer(
        `fn f<'a>(x: &'a str) { let q = '['; let r = r#"a "]" b"#; ["run", "pgvector/pgvector:pg17"]; }`,
        "rs",
      ),
    ).toBe(true);
    // rustc ends a line comment only at LF; a byte string is no command argument.
    expect(startsPgContainer(`// note\r["run", "pgvector/pgvector:pg17"]\n`, "rs")).toBe(false);
    expect(startsPgContainer(`// note\n["run", "pgvector/pgvector:pg17"]`, "rs")).toBe(true);
    expect(startsPgContainer(`[b"run", b"pgvector/pgvector:pg17"]`, "rs")).toBe(false);
    expect(startsPgContainer(`[br"run", br#"pgvector/pgvector:pg17"#]`, "rs")).toBe(false);
    // TypeScript is read by its own parser: a quote in a regex literal and any line terminator.
    expect(
      startsPgContainer(
        `const quoted = /"/;\nexecFileSync("docker", ["run", "pgvector/pgvector:pg17"]);`,
      ),
    ).toBe(true);
    expect(
      startsPgContainer(
        `// comment\u2028execFileSync("docker", ["run", "pgvector/pgvector:pg17"]);`,
      ),
    ).toBe(true);
    expect(startsPgContainer(`["ps", "--filter", "ancestor=pgvector/pgvector:pg16"]`)).toBe(false);
  });
});

describe("BFS-36 R2: the template follows the migration files", () => {
  it("BFS-36 AC3: the template name follows the bytes of the migration files", () => {
    const dir = mkdtempSync(join(tmpdir(), "brainfs-tpl-name-"));
    try {
      cpSync(MIGRATIONS_DIR, dir, { recursive: true });
      const base = templateNameFor(dir);
      expect(base).toMatch(/^brainfs_tpl_[0-9a-f]{12}$/);
      expect(templateNameFor(dir)).toBe(base);
      expect(templateNameFor(MIGRATIONS_DIR)).toBe(base);
      const first = readdirSync(dir)
        .filter((f) => f.endsWith(".sql"))
        .sort()[0] as string;
      const bytes = readFileSync(join(dir, first));
      bytes[bytes.length - 1] = bytes[bytes.length - 1] === 0x20 ? 0x0a : 0x20;
      writeFileSync(join(dir, first), bytes);
      expect(templateNameFor(dir)).not.toBe(base);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("BFS-36 R6: which variable names the server", () => {
  const cases: Array<[string, NodeJS.ProcessEnv, string | null, string | null]> = [
    [
      "1",
      { BRAINFS_TEST_PG_URL: "postgres://a/x" },
      "TEST_DATABASE_URL=postgres://b/x",
      "postgres://a/x",
    ],
    ["2", { BRAINFS_TEST_PG_URL: "", TEST_DATABASE_URL: "postgres://c/x" }, null, "postgres://c/x"],
    ["3", {}, "BRAINFS_TEST_PG_URL=postgres://d/x", "postgres://d/x"],
    [
      "4",
      { TEST_DATABASE_URL: "postgres://e/x" },
      "BRAINFS_TEST_PG_URL=postgres://f/x",
      "postgres://e/x",
    ],
    ["5", {}, 'BRAINFS_TEST_PG_URL="postgres://g/x"', "postgres://g/x"],
    ["6", {}, null, null],
  ];
  for (const [row, env, file, result] of cases) {
    it(`BFS-36 AC12.${row}: the setup uses ${result ?? "Docker"}`, () => {
      expect(externalServerUrl(env, file)).toBe(result);
    });
  }
});

describe("BFS-36 R6: release preflight and a stalled server", () => {
  it("BFS-36 AC12: release preflight counts an empty assignment as unset", () => {
    const dir = mkdtempSync(join(tmpdir(), "brainfs-preflight-"));
    try {
      mkdirSync(join(dir, "tests/integration"), { recursive: true });
      writeFileSync(join(dir, ".env.test.local"), "BRAINFS_TEST_PG_URL=\n# a comment\n");
      const run = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/release-preflight.mjs")], {
        cwd: dir,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          DOCKER_HOST: "unix:///nonexistent/brainfs-preflight.sock",
        },
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("no BRAINFS_TEST_PG_URL set");
      // A file saved with a byte order mark still names the server, in preflight and the setup.
      writeFileSync(join(dir, ".env.test.local"), "\uFEFFBRAINFS_TEST_PG_URL=postgres://h/x\n");
      const bom = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/release-preflight.mjs")], {
        cwd: dir,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          DOCKER_HOST: "unix:///nonexistent/brainfs-preflight.sock",
        },
      });
      expect(bom.stderr).not.toContain("no BRAINFS_TEST_PG_URL set");
      expect(externalServerUrl({}, "\uFEFFBRAINFS_TEST_PG_URL=postgres://h/x\n")).toBe(
        "postgres://h/x",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("BFS-36 AC11: a server that accepts and never answers fails within the deadline", async () => {
    const server = createServer(() => {
      // accept the socket and say nothing
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const started = Date.now();
    try {
      const err = await waitForServer(
        `postgres://postgres:s3cret@127.0.0.1:${port}/postgres`,
        2_000,
      ).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain(`127.0.0.1:${port}`);
      expect((err as Error).message).not.toContain("s3cret");
      expect(Date.now() - started).toBeLessThan(4_000);
    } finally {
      server.close();
    }
  });
});

describe("BFS-36 R9: the integration project runs files one at a time", () => {
  it("BFS-36 AC16: the integration project runs files one at a time", async () => {
    const config = (await import("../../vitest.config.js")).default as {
      test?: { projects?: Array<{ test?: Record<string, unknown> }> };
    };
    const integration = config.test?.projects?.find((p) => p.test?.name === "integration");
    expect(integration?.test?.fileParallelism).toBe(false);
    expect(integration?.test?.globalSetup).toEqual([
      "tests/integration/helpers/global-setup-postgres.ts",
    ]);
  });
});

describe("BFS-36 R6: CI runs the shared Postgres file on a service", () => {
  it("BFS-36 AC17: the verify job runs shared-postgres.test.ts with BRAINFS_TEST_PG_URL on its service", async () => {
    const { verifyJobStep } = await import("./helpers/ci-workflow.js");
    const { parse, stringify } = await import("yaml");
    const STEP = "integration (shared Postgres)";
    const URL = "postgres://postgres:postgres@localhost:5432/postgres";
    const RUN =
      /^pnpm exec vitest run --project integration tests\/integration\/shared-postgres\.test\.ts(\s|$)/;
    const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/checks.yml"), "utf8");
    const { job, step } = verifyJobStep(workflow, STEP);
    const services = job?.services as { postgres?: { image?: unknown; ports?: unknown } };
    expect(services?.postgres?.image).toBe("pgvector/pgvector:pg17");
    expect(services?.postgres?.ports).toContain("5432:5432");
    expect(step?.env?.BRAINFS_TEST_PG_URL).toBe(URL);
    expect(String(step?.run)).toMatch(RUN);

    // The same step moved to another job does not count for the verify job.
    const moved = parse(workflow);
    const verifySteps = moved.jobs.verify.steps as Array<{ name?: string }>;
    const at = verifySteps.findIndex((s) => s.name === STEP);
    moved.jobs.elsewhere = { "runs-on": "ubuntu-latest", steps: verifySteps.splice(at, 1) };
    expect(verifyJobStep(stringify(moved), STEP).step).toBeNull();

    // The step's text printed by a run block of the verify job is no step.
    const printed = parse(workflow);
    printed.jobs.verify.steps = (printed.jobs.verify.steps as Array<{ name?: string }>).filter(
      (s) => s.name !== STEP,
    );
    printed.jobs.verify.steps.push({
      run: `cat <<'YAML'\n- name: ${STEP}\n  env:\n    BRAINFS_TEST_PG_URL: ${URL}\n  run: pnpm exec vitest run --project integration tests/integration/shared-postgres.test.ts\nYAML\n`,
    });
    expect(verifyJobStep(stringify(printed), STEP).step).toBeNull();

    // A comment at column 0 inside the jobs map changes nothing, with LF or CRLF line endings.
    const { withCommentAfterJobs } = await import("./helpers/ci-workflow.js");
    const lf = workflow.replace(/\r\n/g, "\n");
    for (const text of [lf, lf.replace(/\n/g, "\r\n")]) {
      const commented = withCommentAfterJobs(text);
      expect(commented).not.toBe(text);
      expect(commented).toContain("# a comment at column 0");
      expect(verifyJobStep(commented, STEP).step?.env?.BRAINFS_TEST_PG_URL).toBe(URL);
    }

    // A workflow with no verify job gives neither.
    expect(verifyJobStep("jobs:\n  native:\n    steps: []\n", STEP)).toEqual({
      job: null,
      step: null,
    });
  });
});

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");

function stripFencedCodeBlocks(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, "");
}

function githubHeadingSlug(rawHeading: string): string {
  return rawHeading
    .trim()
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/[^\w -]/g, "")
    .replace(/ /g, "-");
}

function extractHeadingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>();
  const counts = new Map<string, number>();
  const stripped = stripFencedCodeBlocks(markdown);
  for (const line of stripped.split(/\r?\n/)) {
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (match?.[2]) {
      const baseSlug = githubHeadingSlug(match[2]);
      const seen = counts.get(baseSlug) ?? 0;
      counts.set(baseSlug, seen + 1);
      slugs.add(seen === 0 ? baseSlug : `${baseSlug}-${seen}`);
    }
  }
  return slugs;
}

function extractRelativeLinks(markdown: string): string[] {
  const links: string[] = [];
  const stripped = stripFencedCodeBlocks(markdown);
  const re = /\[[^\]]+\]\(([^)]+)\)/g;
  for (let match = re.exec(stripped); match !== null; match = re.exec(stripped)) {
    const href = match[1]?.trim();
    if (
      !href ||
      href.startsWith("http://") ||
      href.startsWith("https://") ||
      href.startsWith("mailto:")
    ) {
      continue;
    }
    links.push(href);
  }
  return links;
}

function extractHeadingSection(markdown: string, level: 2 | 3 | 4, headingText: string): string {
  const lines = markdown.split(/\r?\n/);
  const hashes = "#".repeat(level);
  const target = `${hashes} ${headingText}`.toLowerCase();
  const stopRe = new RegExp(`^#{2,${level}}\\s+`);
  let startIdx = -1;
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.trimStart().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && line.trim().toLowerCase() === target) {
      startIdx = i;
      break;
    }
  }
  if (startIdx === -1) {
    return "";
  }
  inFence = false;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.trimStart().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && stopRe.test(line)) {
      return lines.slice(startIdx, i).join("\n");
    }
  }
  return lines.slice(startIdx).join("\n");
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function expectExactMetricToken(cell: string, token: string): void {
  const re = new RegExp(`(^|[^\\d.])${escapeRegExp(token)}(?![\\d.])`);
  expect(cell, `expected exact token '${token}' in cell '${cell}'`).toMatch(re);
}

function parseMarkdownTableRows(markdown: string): string[][] {
  const rows: string[][] = [];
  for (const rawLine of stripFencedCodeBlocks(markdown).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) {
      continue;
    }
    const cells = trimmed
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim());
    if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) {
      continue;
    }
    rows.push(cells);
  }
  return rows;
}

describe("R15: README.md and docs completeness and link integrity", () => {
  const readmePath = resolve(REPO_ROOT, "README.md");

  it("BFS-1 AC27.1: top 5 Postgres providers (Supabase, Neon, AWS Aurora/RDS, Google Cloud SQL/AlloyDB, Railway/Docker)", () => {
    const readme = readFileSync(readmePath, "utf8");

    const providers = [
      { name: "Supabase", marker: /###\s+1\.\s+Supabase/i },
      { name: "Neon", marker: /###\s+2\.\s+Neon/i },
      { name: "AWS Aurora and RDS", marker: /###\s+3\.\s+AWS Aurora and RDS for PostgreSQL/i },
      {
        name: "Google Cloud SQL and AlloyDB",
        marker: /###\s+4\.\s+Google Cloud SQL and AlloyDB/i,
      },
      {
        name: "Railway and self-hosted PostgreSQL",
        marker: /###\s+5\.\s+Railway and self-hosted PostgreSQL/i,
      },
    ];

    for (const p of providers) {
      expect(readme, `missing section for ${p.name}`).toMatch(p.marker);
    }

    expect(readme).toContain("pg_advisory_xact_lock");
    expect(readme).toContain("LISTEN");
    expect(readme).toContain("dbAdapter");
    expect(readme).toContain("pgvector");
    expect(readme).toContain("256 KiB");
    expect(readme).toContain("objectStore");
  });

  it("BFS-1 AC27.2: top 5 sandbox providers (Modal, Vercel Sandbox, E2B, Daytona, Fly Machines/Sprites)", () => {
    const readme = readFileSync(readmePath, "utf8");

    const sandboxes = [
      { name: "Modal Sandboxes", marker: /###\s+1\.\s+Modal Sandboxes/i },
      { name: "Vercel Sandbox", marker: /###\s+2\.\s+Vercel Sandbox/i },
      { name: "E2B", marker: /###\s+3\.\s+E2B/i },
      { name: "Daytona", marker: /###\s+4\.\s+Daytona/i },
      {
        name: "Fly Machines and Sprites",
        marker: /###\s+5\.\s+Fly Machines and Sprites/i,
      },
    ];

    for (const s of sandboxes) {
      expect(readme, `missing section for ${s.name}`).toMatch(s.marker);
    }

    expect(readme).toContain("--auto");
    expect(readme).toContain("CLONE_NEWUSER");
    expect(readme).toContain("mintGatewayToken");
    expect(readme).toContain("brainfs mount");
  });

  it("BFS-1 AC27.3: deep comparison (turso/agentfs, just-bash, bashkit, openai/mcpfs, native/S3 volumes)", () => {
    const readme = readFileSync(readmePath, "utf8");

    expect(readme).toContain("turso/agentfs");
    expect(readme).toContain("just-bash");
    expect(readme).toContain("bashkit");
    expect(readme).toContain("openai/mcpfs");
    expect(readme).toMatch(/S3|native.*volume/i);
    expect(readme).toMatch(/##\s+When not to use brainfs/i);
  });

  it("BFS-1 AC27.4: relative markdown links from README.md to docs/architecture.md, docs/sdk.md, docs/cli.md, and docs/changelog.md", () => {
    const readme = readFileSync(readmePath, "utf8");
    const requiredTargets = [
      "docs/architecture.md",
      "docs/sdk.md",
      "docs/cli.md",
      "docs/changelog.md",
    ];
    const readmeLinks = extractRelativeLinks(readme);

    for (const required of requiredTargets) {
      expect(
        readmeLinks.some((href) => href === required || href.startsWith(`${required}#`)),
        `README.md must link to ${required}`,
      ).toBe(true);
    }

    const docFiles = [
      readmePath,
      ...readdirSync(resolve(REPO_ROOT, "docs"))
        .filter((f) => f.endsWith(".md"))
        .map((f) => resolve(REPO_ROOT, "docs", f)),
    ];

    for (const sourceFile of docFiles) {
      const content = readFileSync(sourceFile, "utf8");
      const links = extractRelativeLinks(content);
      for (const rawHref of links) {
        const [relPathPart, anchorPart] = rawHref.split("#");
        const targetFile = relPathPart ? resolve(dirname(sourceFile), relPathPart) : sourceFile;
        expect(
          existsSync(targetFile),
          `broken link '${rawHref}' in ${sourceFile}: target file ${targetFile} does not exist`,
        ).toBe(true);

        if (anchorPart) {
          const targetMarkdown = readFileSync(targetFile, "utf8");
          const slugs = extractHeadingSlugs(targetMarkdown);
          expect(
            slugs.has(anchorPart.toLowerCase()),
            `broken anchor '#${anchorPart}' in '${rawHref}' from ${sourceFile} (available: ${[...slugs].join(", ")})`,
          ).toBe(true);
        }
      }
    }
  });
});

describe("BFS-14 R1: README.md performance and scale benchmarks", () => {
  const readmePath = resolve(REPO_ROOT, "README.md");

  const EXPECTED_25K_AB_ROWS: ReadonlyArray<readonly string[]> = [
    [
      "W1",
      "100-File Turn Write + Commit (25,000 files)",
      "1698.89",
      "48.45",
      "**35.1x**",
      "49.11",
      "2063.8 files/s",
      "1503 -> 2",
    ],
    [
      "W2",
      "Single-File Read + Edit + CAS (25,000 files)",
      "30.18",
      "2.86",
      "**10.5x**",
      "4.12",
      "349.5 turns/s",
      "27 -> 2",
    ],
    [
      "W3",
      "100-File Point Read Burst (25,000 files)",
      "200.71",
      "50.59",
      "**4.0x**",
      "56.03",
      "1976.5 reads/s",
      "600 -> 100",
    ],
    [
      "W4",
      "25x Subtree listFiles (25,000 files)",
      "108.70",
      "20.92",
      "**5.2x**",
      "32.80",
      "1195.3 lists/s",
      "75 -> 25",
    ],
    [
      "W5",
      "VirtualShell 10-Cmd Turn (25,000 files)",
      "1245.49",
      "10.89",
      "**114.4x**",
      "11.40",
      "918.3 cmds/s",
      "189 -> 17",
    ],
    [
      "W6",
      "Hybrid Search Index (100 Chunks) + 5 Queries",
      "148.18",
      "49.06",
      "**3.0x**",
      "55.63",
      "2140.1 ops/s",
      "359 -> 9",
    ],
    [
      "W7",
      "Gateway Delta Tree + 50 Blob GETs (25,000 files)",
      "187.64",
      "83.86",
      "**2.2x**",
      "91.50",
      "608.1 reqs/s",
      "480 -> 55",
    ],
    [
      "W8",
      "Gateway 25-File Commit + 120-Commit SSE Replay",
      "725.57",
      "105.85",
      "**6.9x**",
      "114.66",
      "1369.8 events/s",
      "1122 -> 14",
    ],
    [
      "W9",
      "8-Agent Concurrent Burst 8x25 (25,000 files)",
      "2533.47",
      "161.11",
      "**15.7x**",
      "166.21",
      "1241.4 files/s",
      "3024 -> 16",
    ],
    [
      "B1",
      "100-File Batch Read `fs.readFiles` (vs W3 Base)",
      "200.71",
      "2.66",
      "**75.5x**",
      "2.91",
      "37594.0 reads/s",
      "600 -> 1",
    ],
  ];

  const EXPECTED_5K_AB_ROWS: ReadonlyArray<readonly string[]> = [
    [
      "W1",
      "100-File Turn Write + Commit (5,000 files)",
      "786.93",
      "52.36",
      "**15.0x**",
      "68.46",
      "1909.9 files/s",
      "1503 -> 2",
    ],
    [
      "W2",
      "Single-File Read + Edit + CAS (5,000 files)",
      "15.03",
      "1.80",
      "**8.4x**",
      "2.00",
      "555.6 turns/s",
      "27 -> 2",
    ],
    [
      "W3",
      "100-File Point Read Burst (5,000 files)",
      "206.39",
      "45.12",
      "**4.6x**",
      "61.45",
      "2216.4 reads/s",
      "600 -> 100",
    ],
    [
      "W4",
      "25x Subtree listFiles (5,000 files)",
      "58.95",
      "20.54",
      "**2.9x**",
      "21.23",
      "1217.3 lists/s",
      "75 -> 25",
    ],
    [
      "W5",
      "VirtualShell 10-Cmd Turn (5,000 files)",
      "576.25",
      "10.04",
      "**57.4x**",
      "11.14",
      "996.4 cmds/s",
      "189 -> 17",
    ],
    [
      "W6",
      "Hybrid Search Index (100 Chunks) + 5 Queries",
      "149.82",
      "52.02",
      "**2.9x**",
      "55.45",
      "2018.4 ops/s",
      "359 -> 9",
    ],
    [
      "W7",
      "Gateway Delta Tree + 50 Blob GETs (5,000 files)",
      "179.76",
      "36.47",
      "**4.9x**",
      "42.91",
      "1398.4 reqs/s",
      "480 -> 55",
    ],
    [
      "W8",
      "Gateway 25-File Commit + 120-Commit SSE Replay",
      "437.65",
      "32.92",
      "**13.3x**",
      "35.12",
      "4404.9 events/s",
      "1122 -> 12",
    ],
    [
      "W9",
      "8-Agent Concurrent Burst 8x25 (5,000 files)",
      "783.29",
      "75.34",
      "**10.4x**",
      "86.83",
      "2654.6 files/s",
      "3024 -> 16",
    ],
    [
      "B1",
      "100-File Batch Read `fs.readFiles` (vs W3 Base)",
      "206.39",
      "2.43",
      "**84.9x**",
      "2.71",
      "41152.3 reads/s",
      "600 -> 1",
    ],
  ];

  const EXPECTED_SCALE_ROWS: ReadonlyArray<readonly string[]> = [
    ["W1", "100-File Turn Write + Commit", "23.24", "51.20", "48.33", "2", "2.08x"],
    ["W2", "Single-File Read + Edit + CAS", "1.62", "1.79", "2.48", "2", "1.53x"],
    ["W3", "100-File Point Read Burst", "42.42", "41.31", "49.89", "100", "1.18x"],
    ["W4", "25x Subtree listFiles", "13.63", "25.59", "28.44", "25", "2.09x"],
    ["W5", "VirtualShell 10-Cmd Turn", "12.81", "10.14", "11.12", "17", "0.87x"],
    ["W6", "Hybrid Search Index (100 Chunks) + 5 Queries", "47.36", "52.82", "50.76", "9", "1.07x"],
    ["W7", "Gateway Delta Tree + 50 Blob GETs", "27.52", "38.00", "76.27", "55", "2.77x"],
    [
      "W8",
      "Gateway 25-File Commit + 120-Commit SSE Replay",
      "23.63",
      "39.24",
      "103.62",
      "14",
      "4.39x",
    ],
    ["W9", "8-Agent Concurrent Burst 8x25", "79.09", "74.53", "164.46", "16", "2.08x"],
    ["B1", "100-File Batch Read `fs.readFiles`", "2.27", "2.43", "2.66", "1", "1.17x"],
    [
      "B2",
      "100-File Batch Write `turn.writeFiles` + Commit",
      "29.68",
      "56.76",
      "49.75",
      "2",
      "1.68x",
    ],
    ["B3", "VirtualShell Root & Package Skip-Scan `ls`", "3.16", "3.36", "4.22", "5", "1.34x"],
  ];

  it("BFS-14 AC1.1: 25,000-file and 5,000-file same-window alternating A/B tables (W1..W9, B1)", () => {
    const readme = readFileSync(readmePath, "utf8");
    const archIdx = readme.indexOf("## Architecture at a glance");
    const perfIdx = readme.indexOf("## Performance and scale benchmarks");
    const sdkIdx = readme.indexOf("## TypeScript SDK, AI tools, and Mount Gateway");

    expect(perfIdx, "README.md must include '## Performance and scale benchmarks'").toBeGreaterThan(
      archIdx,
    );
    expect(
      sdkIdx,
      "'## Performance and scale benchmarks' must appear before '## TypeScript SDK, AI tools, and Mount Gateway'",
    ).toBeGreaterThan(perfIdx);

    const perfSection = extractHeadingSection(readme, 2, "Performance and scale benchmarks");
    const perfIntro = perfSection.slice(0, perfSection.indexOf("### "));
    for (const headlineFigure of [
      "180,728.3 ms -> 3,295.1 ms",
      "54.8x",
      "7,587 files/s",
      "3,303.0 ms",
      "7,569 files/s",
      "12,426.3 ms -> 1,007.5 ms",
      "12.3x",
      "4,963 files/s",
      "250.8 ms",
      "3,987 files/s",
      "1,245.49 ms -> 10.89 ms",
      "114.4x",
      "189 -> 17",
      "576.25 ms -> 10.04 ms",
      "57.4x",
      "996.4 cmds/s",
      "2.43 ms",
      "84.9x",
      "41,152.3 reads/s",
      "600 -> 1",
      "2.66 ms",
      "75.5x",
      "37,594.0 reads/s",
      "48.45 ms",
      "35.1x",
      "1,503 -> 2",
      "1.80 ms",
      "2.86 ms",
      "10.5x",
      "27 -> 2",
      "7,379 -> 238",
      "31.0x",
      "7,379 -> 240",
      "30.7x",
    ]) {
      expect(perfIntro, `missing headline figure '${headlineFigure}'`).toContain(headlineFigure);
    }

    const assertAbArithmetic = (rows: string[][], expectedNowRttSum: number) => {
      let baseRttSum = 0;
      let nowRttSum = 0;
      for (const row of rows) {
        const [id, , baseStr, nowStr, speedupStr, , , rttStr] = row;
        const baseMs = Number(baseStr);
        const nowMs = Number(nowStr);
        const speedup = Number(speedupStr?.replace(/^\*\*|\*\*$/g, "").replace(/x$/, ""));
        expect(Math.abs(speedup - baseMs / nowMs), `speedup mismatch on ${id}`).toBeLessThan(0.11);
        const [rttBase, rttNow] = (rttStr ?? "").split("->").map((s) => Number(s.trim()));
        if (id?.startsWith("W")) {
          baseRttSum += rttBase ?? 0;
          nowRttSum += rttNow ?? 0;
        }
      }
      expect(baseRttSum).toBe(7379);
      expect(nowRttSum).toBe(expectedNowRttSum);
    };

    const ab25k = extractHeadingSection(
      perfSection,
      3,
      "25,000-file workspace (same-window alternating A/B, 2 rounds)",
    );
    expect(ab25k).toContain("7317cd4");
    expect(ab25k).toContain("7,587 files/s");
    expect(Math.round((25000 * 1000) / 3295.1)).toBe(7587);
    const ab25kRows = parseMarkdownTableRows(ab25k);
    expect(ab25kRows[0]).toEqual([
      "ID",
      "Workload",
      "Base p50 (ms)",
      "Now p50 (ms)",
      "Speedup",
      "Now p95 (ms)",
      "Throughput",
      "SQL RTTs (Base -> Now)",
    ]);
    expect(ab25kRows.slice(1)).toEqual(EXPECTED_25K_AB_ROWS);
    assertAbArithmetic(ab25kRows.slice(1), 240);

    const ab5k = extractHeadingSection(
      perfSection,
      3,
      "5,000-file workspace (same-window alternating A/B, 2 rounds)",
    );
    expect(ab5k).toContain("7317cd4");
    expect(ab5k).toContain("4,963 files/s");
    expect(Math.round((5000 * 1000) / 1007.5)).toBe(4963);
    const ab5kRows = parseMarkdownTableRows(ab5k);
    expect(ab5kRows[0]).toEqual([
      "ID",
      "Workload",
      "Base p50 (ms)",
      "Now p50 (ms)",
      "Speedup",
      "Now p95 (ms)",
      "Throughput",
      "SQL RTTs (Base -> Now)",
    ]);
    expect(ab5kRows.slice(1)).toEqual(EXPECTED_5K_AB_ROWS);
    assertAbArithmetic(ab5kRows.slice(1), 238);
  });

  it("BFS-14 AC1.2: 1,000 -> 5,000 -> 25,000 multi-scale latency and SQL round-trip table (W1..B3)", () => {
    const readme = readFileSync(readmePath, "utf8");
    const perfSection = extractHeadingSection(readme, 2, "Performance and scale benchmarks");

    expect(perfSection).toContain("docs/sdk.md#batch-reads-and-writes-readfiles-and-writefiles");

    const scaleSub = extractHeadingSection(perfSection, 3, "Scaling from 1,000 to 25,000 files");
    expect(scaleSub).toContain("250.8 ms");
    expect(scaleSub).toContain("3,987 files/s");
    expect(Math.round((1000 * 1000) / 250.8)).toBe(3987);
    expect(scaleSub).toContain("981.6 ms");
    expect(scaleSub).toContain("5,094 files/s");
    expect(Math.round((5000 * 1000) / 981.6)).toBe(5094);
    expect(scaleSub).toContain("3,303.0 ms");
    expect(scaleSub).toContain("7,569 files/s");
    expect(Math.round((25000 * 1000) / 3303.0)).toBe(7569);

    const scaleRows = parseMarkdownTableRows(scaleSub);
    expect(scaleRows[0]).toEqual([
      "ID",
      "Workload",
      "1,000 Files p50 (ms)",
      "5,000 Files p50 (ms)",
      "25,000 Files p50 (ms)",
      "25,000 SQL RTTs",
      "25x Tree Drift",
    ]);
    expect(scaleRows.slice(1)).toEqual(EXPECTED_SCALE_ROWS);
    for (const row of scaleRows.slice(1)) {
      const [id, , p50_1k, , p50_25k, , driftStr] = row;
      expect(
        `${(Number(p50_25k) / Number(p50_1k)).toFixed(2)}x`,
        `drift ratio mismatch on ${id}`,
      ).toBe(driftStr);
    }

    for (const driftBound of ["0.87x", "2.09x", "1.53x", "1.68x", "2.77x", "4.39x"]) {
      expect(scaleSub).toContain(driftBound);
    }
    expect(scaleSub).toMatch(/skip-scan/i);
    expect(scaleSub).toContain("list_dir_entries");
    expect(scaleSub).toContain("UNNEST");
    expect(scaleSub).toContain("app_stage_and_commit_fs_turn");

    const storeRs = readFileSync(resolve(REPO_ROOT, "crates/brainfs-core/src/store.rs"), "utf8");
    expect(storeRs).toContain("fn list_dir_entries");
    const perfSql = readFileSync(
      resolve(REPO_ROOT, "migrations/20261206221023_perf_bulk_ops.sql"),
      "utf8",
    );
    expect(perfSql).toContain("app_stage_and_commit_fs_turn");
  });

  it("BFS-14 AC1.3: testbed methodology and reproducible benchmark commands", () => {
    const readme = readFileSync(readmePath, "utf8");
    const perfSection = extractHeadingSection(readme, 2, "Performance and scale benchmarks");

    expect(perfSection).toContain("pgvector/pgvector:pg17");
    expect(perfSection).toContain("--release");
    expect(perfSection).toContain("SimpleQuery");
    expect(perfSection).toContain("Sync");
    expect(perfSection).toContain("SHA-256");

    const reproSub = extractHeadingSection(perfSection, 3, "Reproduce these numbers locally");
    expect(reproSub).toMatch(/^pnpm bench$/m);
    expect(reproSub).toMatch(/^pnpm bench:scale$/m);
    expect(reproSub).toMatch(/^pnpm bench:ab$/m);
    expect(reproSub).toContain("BRAINFS_BENCH_DATABASE_URL");
    expect(reproSub).toContain(
      "node scripts/bench-postgres.mjs --ab --ab-ref 7317cd4 --tree-files 5000",
    );
    expect(reproSub).toContain(
      "node scripts/bench-postgres.mjs --ab --ab-ref 7317cd4 --tree-files 25000 --scale 0.5",
    );
    expect(reproSub).toContain("origin/dev");
    expect(reproSub).toContain("~1.0x");
    expect(reproSub).toMatch(/--ab.*W1.*W9/);
    expect(reproSub).toMatch(/B1.*W3/);

    const rootPkg = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    expect(rootPkg.scripts?.bench).toBe("node scripts/bench-postgres.mjs");
    expect(rootPkg.scripts?.["bench:scale"]).toBe(
      "node scripts/bench-postgres.mjs --scale-list 1000,5000,25000",
    );
    expect(rootPkg.scripts?.["bench:ab"]).toBe(
      "node scripts/bench-postgres.mjs --ab --ab-rounds 2",
    );

    const benchRunner = readFileSync(resolve(REPO_ROOT, "scripts/bench-postgres.mjs"), "utf8");
    for (const flag of ["--ab", "--ab-ref", "--tree-files", "--scale", "--scale-list"]) {
      expect(benchRunner).toContain(`"${flag}"`);
    }
    expect(benchRunner).toContain('abRef: "origin/dev"');
    expect(benchRunner).toContain("abRounds: 2");
    expect(benchRunner).toContain('"pgvector/pgvector:pg17"');
  });

  it("BFS-14 AC1.4: prose hygiene and relative markdown link integrity across README.md and docs/", () => {
    const readme = readFileSync(readmePath, "utf8");
    const perfSection = extractHeadingSection(readme, 2, "Performance and scale benchmarks");
    expect(readme, "README.md must contain zero em dashes").not.toContain("\u2014");
    expect(readme, "never call workspace_id a sandbox tenant").not.toMatch(/sandbox_id/i);
    expect(perfSection).not.toMatch(/sandbox[ -](workspace|tenant)/i);
    expect(perfSection).not.toMatch(/\bbattery\b/i);

    const docFiles = [
      readmePath,
      ...readdirSync(resolve(REPO_ROOT, "docs"))
        .filter((f) => f.endsWith(".md"))
        .map((f) => resolve(REPO_ROOT, "docs", f)),
    ];

    for (const sourceFile of docFiles) {
      const content = readFileSync(sourceFile, "utf8");
      const links = extractRelativeLinks(content);
      for (const rawHref of links) {
        const [relPathPart, anchorPart] = rawHref.split("#");
        const targetFile = relPathPart ? resolve(dirname(sourceFile), relPathPart) : sourceFile;
        expect(
          existsSync(targetFile),
          `broken link '${rawHref}' in ${sourceFile}: target file ${targetFile} does not exist`,
        ).toBe(true);

        if (anchorPart) {
          const targetMarkdown = readFileSync(targetFile, "utf8");
          const slugs = extractHeadingSlugs(targetMarkdown);
          expect(
            slugs.has(anchorPart.toLowerCase()),
            `broken anchor '#${anchorPart}' in '${rawHref}' from ${sourceFile} (available: ${[...slugs].join(", ")})`,
          ).toBe(true);
        }
      }
    }
  });
});

describe("BFS-14 R2: README.md cloud sandbox benchmarks vs Modal and Vercel Sandbox", () => {
  const readmePath = resolve(REPO_ROOT, "README.md");

  it("BFS-14 AC2.1: host SDK attach, single-file, and 100-file R/W", () => {
    const readme = readFileSync(readmePath, "utf8");
    const perfSection = extractHeadingSection(readme, 2, "Performance and scale benchmarks");
    const cloudSub = extractHeadingSection(
      perfSection,
      3,
      "Cloud sandbox filesystems: brainfs vs Modal and Vercel Sandbox",
    );
    expect(
      cloudSub.length,
      "missing '### Cloud sandbox filesystems: brainfs vs Modal and Vercel Sandbox'",
    ).toBeGreaterThan(0);

    const hostSub = extractHeadingSection(
      cloudSub,
      4,
      "1. Host orchestrator / AI turn read and write",
    );
    expect(hostSub).toContain("loopback TCP");
    expect(hostSub).toContain("WAN");

    const hostRows = parseMarkdownTableRows(hostSub);
    expect(hostRows[0]).toEqual([
      "Operation",
      "`brainfs` Host SDK (Postgres CAS)",
      "Vercel Sandbox SDK (`sandbox.fs` / `writeFiles`)",
      "Modal Sandbox SDK (`sb.filesystem` on `/mnt/vol`)",
      "Observed Ratio (local PG vs WAN API)",
    ]);

    const expectedHostMetrics = [
      {
        op: "Workspace attach + `beginTurn`",
        brainfsMs: 4.54,
        brainfsP95: "p95 5.02 ms",
        vercelMs: 345.62,
        vercelP95: null,
        modalMs: 302.65,
        modalP95: null,
        vsVercel: "76.1x",
        vsModal: "66.7x",
      },
      {
        op: "Read 1 file (`4 KiB`)",
        brainfsMs: 0.39,
        brainfsP95: "p95 1.13 ms",
        vercelMs: 158.29,
        vercelP95: "p95 198.32 ms",
        modalMs: 210.72,
        modalP95: "p95 212.62 ms",
        vsVercel: "405.9x",
        vsModal: "540.3x",
      },
      {
        op: "Read 1 file (`256 KiB`)",
        brainfsMs: 3.38,
        brainfsP95: "p95 4.41 ms",
        vercelMs: 155.42,
        vercelP95: "p95 191.63 ms",
        modalMs: 213.7,
        modalP95: "p95 277.39 ms",
        vsVercel: "46.0x",
        vsModal: "63.2x",
      },
      {
        op: "Read 100 files (`100 x 4 KiB`)",
        brainfsMs: 4.01,
        brainfsP95: "p95 7.71 ms",
        vercelMs: 1166.44,
        vercelP95: "p95 1,283.22 ms",
        modalMs: 1570.86,
        modalP95: "p95 1,592.50 ms",
        vsVercel: "290.9x",
        vsModal: "391.7x",
      },
      {
        op: "Write 1 file (`4 KiB`)",
        brainfsMs: 2.74,
        brainfsP95: "p95 3.23 ms",
        vercelMs: 165.55,
        vercelP95: "p95 193.49 ms",
        modalMs: 146.69,
        modalP95: "p95 147.28 ms",
        vsVercel: "60.4x",
        vsModal: "53.5x",
      },
      {
        op: "Write 1 file (`256 KiB`)",
        brainfsMs: 6.8,
        brainfsP95: "p95 6.91 ms",
        vercelMs: 138.82,
        vercelP95: "p95 255.17 ms",
        modalMs: 154.68,
        modalP95: "p95 283.84 ms",
        vsVercel: "20.4x",
        vsModal: "22.7x",
      },
      {
        op: "Write 100 files (`100 x 4 KiB`)",
        brainfsMs: 19.94,
        brainfsP95: "p95 20.43 ms",
        vercelMs: 179.83,
        vercelP95: "p95 233.27 ms",
        modalMs: 1052.18,
        modalP95: "p95 1,066.75 ms",
        vsVercel: "9.0x",
        vsModal: "52.8x",
      },
    ];

    expect(hostRows.slice(1)).toHaveLength(expectedHostMetrics.length);
    expect(hostRows[1]?.[1]).toContain("BrainFs.open");
    for (const [i, exp] of expectedHostMetrics.entries()) {
      const row = hostRows[i + 1] ?? [];
      expect(row[0]).toBe(exp.op);
      // Every repeated cell comes from one unified run without semicolon split-run disclaimers
      for (const cell of row.slice(1, 4)) {
        expect(cell).not.toContain(";");
      }
      expectExactMetricToken(row[1] ?? "", `${exp.brainfsMs.toFixed(2)} ms`);
      expectExactMetricToken(row[1] ?? "", exp.brainfsP95);
      expectExactMetricToken(
        row[2] ?? "",
        exp.vercelMs >= 1000
          ? `${exp.vercelMs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ms`
          : `${exp.vercelMs.toFixed(2)} ms`,
      );
      if (exp.vercelP95) {
        expectExactMetricToken(row[2] ?? "", exp.vercelP95);
      }
      expectExactMetricToken(
        row[3] ?? "",
        exp.modalMs >= 1000
          ? `${exp.modalMs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ms`
          : `${exp.modalMs.toFixed(2)} ms`,
      );
      if (exp.modalP95) {
        expectExactMetricToken(row[3] ?? "", exp.modalP95);
      }
      expect(`${(exp.vercelMs / exp.brainfsMs).toFixed(1)}x`).toBe(exp.vsVercel);
      expect(`${(exp.modalMs / exp.brainfsMs).toFixed(1)}x`).toBe(exp.vsModal);
      expectExactMetricToken(row[4] ?? "", exp.vsVercel);
      expectExactMetricToken(row[4] ?? "", exp.vsModal);
    }
  });

  it("BFS-14 AC2.2: in-sandbox Vercel FUSE3 and Modal sync --watch vs native", () => {
    const readme = readFileSync(readmePath, "utf8");
    const perfSection = extractHeadingSection(readme, 2, "Performance and scale benchmarks");
    const cloudSub = extractHeadingSection(
      perfSection,
      3,
      "Cloud sandbox filesystems: brainfs vs Modal and Vercel Sandbox",
    );

    const assertCellMetric = (cell: string, expected: string) => {
      if (/\d\s+ms$/.test(expected)) {
        expectExactMetricToken(cell, expected);
      } else {
        expect(cell).toContain(expected);
      }
    };

    const vercelSub = extractHeadingSection(
      cloudSub,
      4,
      "2. Inside live Vercel Sandbox (Firecracker microVM)",
    );
    expect(vercelSub).toContain("579.03 ms");
    expect(vercelSub).toContain("write-back cache");
    const vercelRows = parseMarkdownTableRows(vercelSub);
    expect(vercelRows[0]).toEqual([
      "In-VM Operation (`node:fs`)",
      "Native Vercel `/tmp` ext4",
      "`brainfs` FUSE3 (`76.96 ms` WAN tunnel)",
      "`brainfs` Co-located Gateway (`< 0.2 ms` macOS `NFSv3`)",
    ]);
    const expectedVercelRows: ReadonlyArray<
      readonly [string, string, string | null, string, string | null, string, string | null]
    > = [
      [
        "Warm read 1 file (`4 KiB`)",
        "0.02 ms",
        "p95 0.03 ms",
        "0.20 ms",
        "p95 0.21 ms",
        "0.36 ms",
        "p95 0.78 ms",
      ],
      [
        "Warm read 1 file (`256 KiB`)",
        "0.21 ms",
        "p95 0.63 ms",
        "0.53 ms",
        "p95 0.88 ms",
        "0.59 ms",
        "p95 0.91 ms",
      ],
      [
        "Warm read 100 files (`100 x 4 KiB`)",
        "1.73 ms",
        "p95 3.30 ms",
        "27.63 ms",
        "p95 27.87 ms",
        "54.81 ms",
        "p95 76.95 ms",
      ],
      [
        "Cold first-open read (`4 KiB`)",
        "requires pre-upload",
        null,
        "77.71 ms",
        null,
        "5.52 ms",
        null,
      ],
      [
        "Local write 1 file (`4 KiB`)",
        "0.36 ms",
        "p95 0.44 ms",
        "0.49 ms",
        "p95 1.16 ms",
        "local write-back cache",
        null,
      ],
      [
        "Local write 1 file (`256 KiB`)",
        "0.49 ms",
        "p95 0.75 ms",
        "0.60 ms",
        "p95 0.81 ms",
        "local write-back cache",
        null,
      ],
      [
        "Local write 100 files (`100 x 4 KiB`)",
        "47.63 ms",
        "p95 51.61 ms",
        "49.99 ms",
        "p95 53.60 ms",
        "local write-back cache",
        null,
      ],
      [
        "Durable commit 1 file (`4 KiB`)",
        "5,331.03 ms",
        null,
        "169.83 ms",
        "p95 171.37 ms",
        "32.96 ms",
        "p95 35.72 ms",
      ],
      [
        "Durable commit 1 file (`256 KiB`)",
        "5,331.03 ms",
        null,
        "206.02 ms",
        "p95 214.90 ms",
        "35.26 ms",
        "p95 36.21 ms",
      ],
      [
        "Durable commit 100 files (`100 x 4 KiB`)",
        "5,331.03 ms",
        null,
        "288.97 ms",
        "p95 299.56 ms",
        "334.49 ms",
        "p95 362.98 ms",
      ],
      ["Sandbox A -> Sandbox B handoff", "5,889.39 ms", null, "826.57 ms", null, "32.96 ms", null],
    ];
    expect(Number((169.83 + 579.03 + 77.71).toFixed(2))).toBe(826.57);
    expect(vercelRows.slice(1)).toHaveLength(expectedVercelRows.length);
    for (const [
      i,
      [op, ext4Cell, ext4P95, fuseCell, fuseP95, colocCell, colocP95],
    ] of expectedVercelRows.entries()) {
      const row = vercelRows[i + 1] ?? [];
      expect(row).toHaveLength(4);
      expect(row[0]).toBe(op);
      assertCellMetric(row[1] ?? "", ext4Cell);
      if (ext4P95) expectExactMetricToken(row[1] ?? "", ext4P95);
      assertCellMetric(row[2] ?? "", fuseCell);
      if (fuseP95) {
        expectExactMetricToken(row[2] ?? "", fuseP95);
        expect(row[2] ?? "").not.toContain(";");
      }
      assertCellMetric(row[3] ?? "", colocCell);
      if (colocP95) expectExactMetricToken(row[3] ?? "", colocP95);
    }
    expectExactMetricToken(vercelRows[11]?.[2] ?? "", "362.21 ms");

    const modalSub = extractHeadingSection(
      cloudSub,
      4,
      "3. Inside live Modal Sandbox (gVisor + Modal Volume)",
    );
    expect(modalSub).toContain("sync --watch");
    expect(modalSub).toContain("brainfs mount --auto --daemon --auto-sync-ms 0 /workspace");
    expect(modalSub).toContain("CLONE_NEWUSER");
    expect(modalSub).toContain("geteuid() != 0");
    expect(modalSub).not.toMatch(/--auto[^\n]*kernel FUSE3/i);
    expect(modalSub).not.toContain("16.5x");
    expect(modalSub).not.toContain("5.9x");

    const modalRows = parseMarkdownTableRows(modalSub);
    expect(modalRows[0]).toEqual([
      "In-Sandbox Operation (`python3`)",
      "Modal `/tmp` OverlayFS (ephemeral)",
      "Modal `Volume` (`/mnt/vol`, persistent)",
      "`brainfs mount --auto` (`sync --watch`)",
    ]);
    const expectedModalRows: ReadonlyArray<
      readonly [string, string, string | null, string, string | null, string, string | null]
    > = [
      ["Initial attach / hydration", "0 ms", null, "302.65 ms", null, "848.09 ms", null],
      [
        "Warm read 1 file (`4 KiB`)",
        "0.03 ms",
        "p95 0.04 ms",
        "0.10 ms",
        "p95 0.10 ms",
        "0.03 ms",
        "p95 0.04 ms",
      ],
      [
        "Warm read 1 file (`256 KiB`)",
        "0.05 ms",
        "p95 0.28 ms",
        "0.12 ms",
        "p95 0.14 ms",
        "0.04 ms",
        "p95 0.26 ms",
      ],
      [
        "Warm read 100 files (`100 x 4 KiB`)",
        "2.76 ms",
        "p95 3.03 ms",
        "9.69 ms",
        "p95 9.77 ms",
        "2.51 ms",
        "p95 2.54 ms",
      ],
      [
        "Local write 1 file (`4 KiB`)",
        "0.03 ms",
        "p95 0.08 ms",
        "0.35 ms",
        "p95 0.40 ms",
        "0.03 ms",
        "p95 0.06 ms",
      ],
      [
        "Local write 1 file (`256 KiB`)",
        "0.08 ms",
        "p95 0.10 ms",
        "0.62 ms",
        "p95 0.72 ms",
        "0.10 ms",
        "p95 1.45 ms",
      ],
      [
        "Local write 100 files (`100 x 4 KiB`)",
        "5.13 ms",
        "p95 7.69 ms",
        "29.91 ms",
        "p95 32.34 ms",
        "6.38 ms",
        "p95 6.45 ms",
      ],
      [
        "Durable commit 1 file (`4 KiB`)",
        "lost when sandbox exits",
        null,
        "> 6,000 ms",
        null,
        "185.50 ms",
        "p95 203.43 ms",
      ],
      [
        "Durable commit 1 file (`256 KiB`)",
        "lost when sandbox exits",
        null,
        "> 6,000 ms",
        null,
        "263.09 ms",
        "p95 299.05 ms",
      ],
      [
        "Durable commit 100 files (`100 x 4 KiB`)",
        "lost when sandbox exits",
        null,
        "> 6,000 ms",
        null,
        "296.20 ms",
        "p95 321.02 ms",
      ],
    ];
    expect(modalRows.slice(1)).toHaveLength(expectedModalRows.length);
    for (const [
      i,
      [op, overlayCell, overlayP95, volCell, volP95, autoCell, autoP95],
    ] of expectedModalRows.entries()) {
      const row = modalRows[i + 1] ?? [];
      expect(row).toHaveLength(4);
      expect(row[0]).toBe(op);
      assertCellMetric(row[1] ?? "", overlayCell);
      if (overlayP95) expectExactMetricToken(row[1] ?? "", overlayP95);
      assertCellMetric(row[2] ?? "", volCell);
      if (volP95) expectExactMetricToken(row[2] ?? "", volP95);
      assertCellMetric(row[3] ?? "", autoCell);
      if (autoP95) expectExactMetricToken(row[3] ?? "", autoP95);
    }
    expect(`${(0.1 / 0.03).toFixed(1)}x`).toBe("3.3x");
    expect(`${(0.12 / 0.04).toFixed(1)}x`).toBe("3.0x");
    expect(`${(9.69 / 2.51).toFixed(1)}x`).toBe("3.9x");
    expect(modalRows[2]?.[3]).toContain("3.3x");
    expect(modalRows[3]?.[3]).toContain("3.0x");
    expect(modalRows[4]?.[3]).toContain("3.9x");
    expect(modalRows[5]?.[3]).toContain("staged write");
    expect(modalRows[6]?.[3]).toContain("staged write");
    expect(modalRows[7]?.[3]).toContain("staged write");
    for (const durableRow of [modalRows[8], modalRows[9], modalRows[10]]) {
      expect(durableRow?.[2]).toContain("no JS `commit()`");
      expect(durableRow?.[2]).not.toContain("`reload()`");
      expect(durableRow?.[2]).toContain("`reloadVolumes()`");
      expectExactMetricToken(durableRow?.[2] ?? "", "1,559.81 ms");
    }
    expect(modalSub).toContain("sandbox.reloadVolumes()");
    expect(modalSub).toContain("allowBackgroundCommits");
  });

  it("BFS-14 AC2.3: testbed RTT disclosures, trade-offs, and script wiring", () => {
    const readme = readFileSync(readmePath, "utf8");
    const perfSection = extractHeadingSection(readme, 2, "Performance and scale benchmarks");
    const cloudSub = extractHeadingSection(
      perfSection,
      3,
      "Cloud sandbox filesystems: brainfs vs Modal and Vercel Sandbox",
    );
    const reproSub = extractHeadingSection(perfSection, 3, "Reproduce these numbers locally");

    for (const disclosure of [
      "@vercel/sandbox@1.10.2",
      "modal@0.12.0",
      "new sandbox backend",
      "76.96 ms",
      "154.02 ms",
      "< 0.2 ms",
      "NFSv3",
      "5.52 ms",
      "32.96 ms",
      "35.26 ms",
      "334.49 ms",
      ".brainfsignore",
      "node_modules",
      ".next",
      "target",
      ".git/objects/pack/tmp_*",
    ]) {
      expect(cloudSub, `missing cloud disclosure '${disclosure}'`).toContain(disclosure);
    }

    const cacheRs = readFileSync(resolve(REPO_ROOT, "crates/brainfs-mount/src/cache.rs"), "utf8");
    for (const builtIn of [
      "node_modules",
      ".next",
      "target",
      ".git/objects/pack/tmp_*",
      ".brainfs.tmp.*",
      "*.brainfs-conflict",
      "._*",
    ]) {
      expect(cacheRs).toContain(`"${builtIn}"`);
      expect(cloudSub).toContain(builtIn);
    }
    expect(cacheRs).not.toContain('".git",');
    expect(cloudSub).not.toMatch(/ignore defaults[^.\n]*`\.git`/i);

    const cliDoc = readFileSync(resolve(REPO_ROOT, "docs/cli.md"), "utf8");
    expect(cliDoc).toContain("`.next`");
    expect(cliDoc).toContain("unmount [--force]");
    expect(cliDoc).not.toMatch(/defaults always ignore `\.git`/i);

    const cloudBenchSrc = readFileSync(
      resolve(REPO_ROOT, "scripts/bench-cloud-sandboxes.mjs"),
      "utf8",
    );
    const cloudTestSrc = readFileSync(
      resolve(REPO_ROOT, "tests/integration/cloud-sandboxes.test.ts"),
      "utf8",
    );
    expect(cloudBenchSrc).not.toMatch(/\b(team_[A-Za-z0-9]+|prj_[A-Za-z0-9]+)\b/);
    expect(cloudBenchSrc).toMatch(
      /"mount",\s*"--auto",\s*"--daemon",\s*"--auto-sync-ms",\s*"0",\s*"\/workspace"/,
    );
    expect(cloudTestSrc).not.toMatch(/\b(team_[A-Za-z0-9]+|prj_[A-Za-z0-9]+)\b/);

    expect(reproSub).toContain("pnpm bench:sandboxes");
    expect(reproSub).toContain("--dry-run");

    const rootPkg = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    expect(rootPkg.scripts?.["bench:sandboxes"]).toBe("node scripts/bench-cloud-sandboxes.mjs");
    expect(existsSync(resolve(REPO_ROOT, "scripts/bench-cloud-sandboxes.mjs"))).toBe(true);
  });
});

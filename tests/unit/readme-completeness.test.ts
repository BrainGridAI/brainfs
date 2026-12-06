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
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

function extractHeadingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>();
  const stripped = stripFencedCodeBlocks(markdown);
  for (const line of stripped.split(/\r?\n/)) {
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (match?.[2]) {
      slugs.add(githubHeadingSlug(match[2]));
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

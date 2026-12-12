import type { ChangelogEntry } from "../changelog-data.ts";

export default {
  slug: "install-from-npm",
  kind: "feature",
  title: "Install brainfs from npm",
  date: "2026-12-10",
  body: [
    "**Install brainfs from npm.** Run `npm install @braingrid/brainfs` on Linux (x64 and arm64 with",
    "glibc, and x64 with musl) or macOS (Apple Silicon and Intel). npm installs the prebuilt native",
    "addon of your machine, so you need no Rust toolchain. Each release also attaches the static",
    "`brainfs` CLI for Linux x64 and macOS, with SHA-256 checksums.",
  ],
} satisfies ChangelogEntry;

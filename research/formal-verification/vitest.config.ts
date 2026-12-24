import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// The prototype runs outside the check run:
//   pnpm exec vitest run --config research/formal-verification/vitest.config.ts --maxWorkers=4
// It reuses the integration project's shared test Postgres (one container, one database a file).
const REPO_ROOT = resolve(import.meta.dirname, "../..");

export default defineConfig({
  test: {
    root: REPO_ROOT,
    include: ["research/formal-verification/prototype/**/*.test.ts"],
    environment: "node",
    // The check run's budget of vitest workers for this machine (`kit check workers`).
    maxWorkers: Number(process.env.KIT_TEST_WORKERS) || undefined,
    globalSetup: ["tests/integration/helpers/global-setup-postgres.ts"],
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 180_000,
  },
});

import { defineConfig } from "vitest/config";
import { generateChangelogIndex } from "./scripts/gen-changelog-index.mjs";

/**
 * The changelog's entry list is GENERATED and gitignored. `pnpm verify`, `pnpm test:*` and a bare
 * `vitest run` start vitest directly, so the list is written here on every load; it is skipped
 * when unchanged. Lenient: a misnamed entry file is skipped with a warning, so the index test
 * fails on it instead of the whole run dying at config load.
 */
generateChangelogIndex({ lenient: true });

export default defineConfig({
  test: {
    passWithNoTests: true,
    // The check run's budget of vitest workers for this machine (`kit check workers`).
    maxWorkers: Number(process.env.KIT_TEST_WORKERS) || undefined,
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["packages/**/src/**/*.test.ts", "tests/unit/**/*.test.ts"],
          exclude: ["tests/integration/**", "**/node_modules/**", "**/target/**"],
          environment: "node",
          testTimeout: 15_000,
          hookTimeout: 15_000,
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          // The e2e project runs the console e2e file, one flow at a time (scripts/check-units.mjs).
          exclude: [
            "tests/integration/cloud-sandboxes.test.ts",
            "**/node_modules/**",
            "**/target/**",
          ],
          environment: "node",
          // One shared Postgres server for the run; each file gets its own database from it.
          globalSetup: ["tests/integration/helpers/global-setup-postgres.ts"],
          // One file at a time, so perf-and-battle never shares the server with another file.
          fileParallelism: false,
          testTimeout: 180_000,
          hookTimeout: 180_000,
        },
      },
      {
        extends: true,
        test: {
          name: "e2e",
          include: ["tests/integration/cloud-sandboxes.test.ts"],
          exclude: ["**/node_modules/**", "**/target/**"],
          environment: "node",
          globalSetup: ["tests/integration/helpers/global-setup-postgres.ts"],
          fileParallelism: false,
          testTimeout: 180_000,
          hookTimeout: 180_000,
        },
      },
    ],
  },
});

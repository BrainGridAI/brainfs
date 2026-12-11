import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    passWithNoTests: true,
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
          exclude: ["**/node_modules/**", "**/target/**"],
          environment: "node",
          // One shared Postgres server for the run; each file gets its own database from it.
          globalSetup: ["tests/integration/helpers/global-setup-postgres.ts"],
          // One file at a time, so perf-and-battle never shares the server with another file.
          fileParallelism: false,
          testTimeout: 180_000,
          hookTimeout: 180_000,
        },
      },
    ],
  },
});

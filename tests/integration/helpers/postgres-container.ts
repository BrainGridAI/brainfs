import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

export const DOCKER_ENV = {
  ...process.env,
  PATH: `/usr/local/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
};

/**
 * Start a throwaway `pgvector/pgvector:pg17` container and wait until it accepts queries.
 * `maxConnections` raises the server's `max_connections` (default 100) for a suite that keeps
 * many handles open: a `BrainFs` handle has no close, so its idle pool connections stay until
 * the process exits.
 */
export function startTestPostgresContainer(
  namePrefix = "brainfs-cli-it",
  opts: { maxConnections?: number } = {},
): {
  containerId: string;
  url: string;
} {
  const name = `${namePrefix}-${randomUUID().slice(0, 8)}`;
  const cid = execFileSync(
    "docker",
    [
      "run",
      "-d",
      "--rm",
      "--name",
      name,
      "-e",
      "POSTGRES_USER=postgres",
      "-e",
      "POSTGRES_PASSWORD=postgres",
      "-e",
      "POSTGRES_DB=brainfs_cli_test",
      "-p",
      "127.0.0.1::5432",
      "pgvector/pgvector:pg17",
      ...(opts.maxConnections ? ["-c", `max_connections=${opts.maxConnections}`] : []),
    ],
    { encoding: "utf8", env: DOCKER_ENV },
  ).trim();

  const portLine = execFileSync("docker", ["port", cid, "5432/tcp"], {
    encoding: "utf8",
    env: DOCKER_ENV,
  }).trim();
  const hostPort = portLine.split(":").pop()?.trim();
  if (!hostPort) {
    throw new Error(`failed to resolve mapped port for container ${cid}: ${portLine}`);
  }

  const deadline = Date.now() + 25_000;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline) {
    try {
      execFileSync(
        "docker",
        ["exec", cid, "pg_isready", "-U", "postgres", "-d", "brainfs_cli_test"],
        { stdio: "ignore", env: DOCKER_ENV },
      );
      execFileSync(
        "docker",
        ["exec", cid, "psql", "-U", "postgres", "-d", "brainfs_cli_test", "-c", "SELECT 1"],
        { stdio: "ignore", env: DOCKER_ENV },
      );
      return {
        containerId: cid,
        url: `postgres://postgres:postgres@127.0.0.1:${hostPort}/brainfs_cli_test`,
      };
    } catch {
      Atomics.wait(sleepBuf, 0, 0, 200);
    }
  }
  throw new Error("Timed out waiting for pgvector/pgvector:pg17 container");
}

/** Remove a container and ignore errors (it may already be gone). */
export function removeContainer(containerId: string): void {
  try {
    execFileSync("docker", ["rm", "-f", "-v", containerId], { stdio: "ignore", env: DOCKER_ENV });
  } catch {
    // the container is already gone
  }
}

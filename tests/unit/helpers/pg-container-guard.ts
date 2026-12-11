// BFS-36 R1: the literal form of a Postgres container start that the AC1 guard refuses.

/**
 * A docker argument list that starts a container of the Postgres image (the literal form). Before
 * "run" come only global options, each with an optional value, and "container"; a command such as
 * `image inspect run` does not count. The elements are read as strings, so a value that holds a
 * bracket (an IPv6 host) does not end the list.
 */
const ELEMENT = String.raw`(?:"[^"]*"|'[^']*'|\x60[^\x60]*\x60|[^,"'\x60\[\]]+)`;
const GLOBAL_OPTION = String.raw`"-[^"]*"(?:\s*,\s*"[^"-][^"]*")?`;
export const RUNS_PG_CONTAINER = new RegExp(
  String.raw`\[\s*(?:${GLOBAL_OPTION}\s*,\s*)*(?:"container"\s*,\s*)?"run"(?:\s*,\s*${ELEMENT})*?\s*,\s*"[^"]*pgvector\/pgvector[^"]*"`,
  "s",
);

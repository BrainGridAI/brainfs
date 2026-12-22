import { parse } from "yaml";

/**
 * Reads the CI workflow with a YAML parser and finds what the verify job runs. A step counts only
 * when it is an entry of the verify job's own `steps` list. Comments, block scalars (the text of a
 * `run:` heredoc) and the steps of other jobs never count.
 */

export interface WorkflowStep {
  name?: unknown;
  env?: Record<string, unknown>;
  run?: unknown;
  [key: string]: unknown;
}

export interface VerifyJob {
  /** The verify job's parsed value, or null when the workflow has no `verify` job. */
  job: Record<string, unknown> | null;
  /** The entry of the verify job's `steps` list whose name is `stepName`, or null. */
  step: WorkflowStep | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Finds the `verify` job of `workflow` and, in its steps, the one step called `stepName`. */
export function verifyJobStep(workflow: string, stepName: string): VerifyJob {
  const doc: unknown = parse(workflow);
  const jobs = isRecord(doc) ? doc.jobs : undefined;
  const job = isRecord(jobs) && isRecord(jobs.verify) ? jobs.verify : null;
  if (!job) return { job: null, step: null };
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const named = steps.filter((s): s is WorkflowStep => isRecord(s) && s.name === stepName);
  // Two steps of one name are no single answer.
  return { job, step: named.length === 1 ? (named[0] as WorkflowStep) : null };
}

/**
 * A fixture for the reader: `workflow` with a comment at column 0 right after `jobs:`, in the
 * file's own line ending (LF or CRLF). Throws when the workflow has no `jobs:` line.
 */
export function withCommentAfterJobs(
  workflow: string,
  comment = "# a comment at column 0",
): string {
  const match = /^jobs:(\r?\n)/m.exec(workflow);
  if (!match) throw new Error("the workflow has no jobs: line");
  const eol = match[1] as string;
  const at = match.index + match[0].length;
  return `${workflow.slice(0, at)}${comment}${eol}${workflow.slice(at)}`;
}

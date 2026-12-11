/**
 * Reads the CI workflow as text and finds what the verify job runs. A step counts only when it
 * sits inside the verify job's own `steps:` list, never in another job of the same file.
 */

/** The lines of the YAML block that starts at `start`: that line and every deeper-indented line. */
function block(lines: string[], start: number): string[] {
  const first = lines[start] as string;
  const indent = first.search(/\S/);
  const out = [first];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && line.search(/\S/) <= indent) break;
    out.push(line);
  }
  return out;
}

export interface VerifyJob {
  /** The verify job's whole text, or null when the workflow has no `verify:` job. */
  job: string | null;
  /** The named step's text inside the verify job's `steps:` list, or null. */
  step: string | null;
}

/** Finds the `verify` job of `workflow` and, inside its steps, the step called `stepName`. */
export function verifyJobStep(workflow: string, stepName: string): VerifyJob {
  const lines = workflow.split("\n");
  const jobsAt = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (jobsAt < 0) return { job: null, step: null };
  const jobs = block(lines, jobsAt);
  const verifyAt = jobs.findIndex((l) => /^ {2}verify:\s*$/.test(l));
  if (verifyAt < 0) return { job: null, step: null };
  const job = block(jobs, verifyAt);
  const stepsAt = job.findIndex((l) => /^ {4}steps:\s*$/.test(l));
  if (stepsAt < 0) return { job: job.join("\n"), step: null };
  const steps = block(job, stepsAt);
  const escaped = stepName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const named = new RegExp(`^\\s*- name: ${escaped}\\s*$`);
  const stepAt = steps.findIndex((l) => named.test(l));
  return {
    job: job.join("\n"),
    step: stepAt < 0 ? null : block(steps, stepAt).join("\n"),
  };
}

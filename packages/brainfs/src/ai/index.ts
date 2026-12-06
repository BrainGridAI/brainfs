import type { BrainFsTurn, ShellExecOutput, ShellLimits } from "../index.js";

export interface JsonSchemaProperty {
  type: string;
  description?: string;
}

export interface JsonObjectSchema {
  type: "object";
  properties: Record<string, JsonSchemaProperty>;
  required?: string[];
  additionalProperties?: boolean;
}

/**
 * Structural tool contract compatible with Vercel AI SDK v5/v6/v7 (`ToolSet`)
 * without introducing any runtime npm dependency on `ai` or `zod`.
 */
export interface Tool<TInput = Record<string, unknown>, TOutput = unknown> {
  description: string;
  inputSchema: { jsonSchema: JsonObjectSchema };
  parameters: JsonObjectSchema;
  execute: (input: TInput, options?: unknown) => Promise<TOutput>;
}

export interface BashToolInput {
  command: string;
}

export interface ReadFileToolInput {
  path: string;
  startLine?: number;
  endLine?: number;
}

export interface WriteFileToolInput {
  path: string;
  content: string;
  mode?: number;
}

export interface EditFileToolInput {
  path: string;
  oldText: string;
  newText: string;
}

export interface BrainFsAiTools {
  bash: Tool<BashToolInput, ShellExecOutput>;
  read_file: Tool<ReadFileToolInput, { path: string; content: string }>;
  write_file: Tool<WriteFileToolInput, { path: string; byteLength: number }>;
  edit_file: Tool<EditFileToolInput, { path: string; updated: boolean }>;
}

export const K2_AUTO_CHECKPOINT_INTERVAL_MS = 3_000;

export function createBrainFsTools(
  turn: BrainFsTurn,
  opts: { shellLimits?: ShellLimits; autoCheckpointIntervalMs?: number } = {},
): BrainFsAiTools {
  const intervalMs = opts.autoCheckpointIntervalMs ?? K2_AUTO_CHECKPOINT_INTERVAL_MS;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const clearTimer = (): void => {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
  };

  turn._onCommitCleanup(() => {
    closed = true;
    clearTimer();
  });

  const scheduleOrFlushCheckpoint = async (): Promise<void> => {
    if (closed || intervalMs <= 0) {
      return;
    }
    try {
      const flushed = await turn.checkpoint(false);
      if (flushed) {
        clearTimer();
        return;
      }
    } catch {
      // Non-fatal mid-turn checkpoint check; final commit surfaces any hard error.
    }
    if (pendingTimer === null && !closed) {
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        if (!closed) {
          void turn.checkpoint(false).catch(() => {});
        }
      }, intervalMs);
      if (typeof pendingTimer.unref === "function") {
        pendingTimer.unref();
      }
    }
  };

  const bashSchema: JsonObjectSchema = {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "Virtual Bash command or pipeline to run against the workspace turn.",
      },
    },
    required: ["command"],
    additionalProperties: false,
  };

  const readFileSchema: JsonObjectSchema = {
    type: "object",
    properties: {
      path: { type: "string", description: "Workspace file path to read." },
      startLine: { type: "number", description: "Optional 1-indexed inclusive start line." },
      endLine: { type: "number", description: "Optional 1-indexed inclusive end line." },
    },
    required: ["path"],
    additionalProperties: false,
  };

  const writeFileSchema: JsonObjectSchema = {
    type: "object",
    properties: {
      path: { type: "string", description: "Workspace file path to create or overwrite." },
      content: { type: "string", description: "UTF-8 file content to stage in this turn." },
      mode: { type: "number", description: "Optional POSIX mode such as 0o644 or 0o755." },
    },
    required: ["path", "content"],
    additionalProperties: false,
  };

  const editFileSchema: JsonObjectSchema = {
    type: "object",
    properties: {
      path: { type: "string", description: "Workspace file path to edit." },
      oldText: { type: "string", description: "Exact existing text span to replace once." },
      newText: { type: "string", description: "Replacement text span." },
    },
    required: ["path", "oldText", "newText"],
    additionalProperties: false,
  };

  return {
    bash: {
      description:
        "Execute a bounded virtual Bash command or pipeline (rg, jq, yq, awk, sed, find, xargs, xan, sqlite3, html-to-markdown, changes) in Rust memory against the current workspace turn.",
      inputSchema: { jsonSchema: bashSchema },
      parameters: bashSchema,
      execute: async ({ command }) => {
        const out = await turn.exec(command, opts.shellLimits);
        await scheduleOrFlushCheckpoint();
        return out;
      },
    },
    read_file: {
      description: "Read a workspace file (whole file or 1-indexed inclusive line range).",
      inputSchema: { jsonSchema: readFileSchema },
      parameters: readFileSchema,
      execute: async ({ path, startLine, endLine }) => {
        if (startLine !== undefined || endLine !== undefined) {
          const from = startLine ?? 1;
          const to = endLine ?? Number.MAX_SAFE_INTEGER;
          const content = await turn.readLines(path, from, to);
          return { path, content };
        }
        const content = await turn.readText(path);
        return { path, content };
      },
    },
    write_file: {
      description: "Stage a file write in the current workspace turn.",
      inputSchema: { jsonSchema: writeFileSchema },
      parameters: writeFileSchema,
      execute: async ({ path, content, mode }) => {
        await turn.writeFile(path, content, mode !== undefined ? { mode } : {});
        await scheduleOrFlushCheckpoint();
        return { path, byteLength: Buffer.byteLength(content, "utf8") };
      },
    },
    edit_file: {
      description: "Replace one exact text occurrence in a workspace file within the current turn.",
      inputSchema: { jsonSchema: editFileSchema },
      parameters: editFileSchema,
      execute: async ({ path, oldText, newText }) => {
        await turn.editFile(path, oldText, newText);
        await scheduleOrFlushCheckpoint();
        return { path, updated: true };
      },
    },
  };
}

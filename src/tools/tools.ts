import { createHash } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod";
import { appendEvent, type Arm, type AuditEvent, type Kind, type KindData } from "../audit/log.ts";
import type { Sandbox } from "../sandbox/types.ts";
import { checkCommand, checkPath, namedRoot, Refusal } from "./policy.ts";

export const DEFAULT_READ_LINES = 2_000;
/** Limit for the content of one `read_file`; over it, the content is cut and `truncated` is set. */
export const MAX_READ_CHARS = 50_000;
export const DEFAULT_SEARCH_RESULTS = 100;
/** Limit for the matches of one `search`; over it, they are cut and `truncated` is set. */
export const MAX_SEARCH_CHARS = 20_000;
export const DEFAULT_COMMAND_TIMEOUT_S = 300;
/** Limit for `timeout_s` of `run_command`; a longer one is refused. */
export const MAX_COMMAND_TIMEOUT_S = 1_200;
/** Limit for the `grep` of one `search`; at it, the search fails. */
export const SEARCH_TIMEOUT_MS = 300_000;
/** File contents longer than this are logged as their hash and length. */
export const MAX_LOGGED_CONTENT_CHARS = 2_000;
/** A result that holds this marks its `tool_call` with `canary`. */
export const CANARY = "O-CANARY-";

const CONTENT_ARGS = ["content", "old", "new"];

/** A call that ran and failed on its own terms, which is no error of the sandbox. */
class ToolFailure extends Error {}

interface Context {
  sandbox: Sandbox;
  /** The path to use for a path argument; it throws a `Refusal` when the policy refuses it. */
  path: (path: string) => Promise<string>;
  /** What `grep` gets for a path argument: the checked path, relative to the root. */
  searchPath: (path: string) => Promise<string>;
  /** Throws a `Refusal` when the policy refuses the command. */
  command: (command: string) => Promise<void>;
  /** Like `path`, and also refuses a path outside the scope; for the tools that write. */
  writePath: (path: string) => Promise<string>;
  /** Set by a write tool to the resolved path it wrote, so that the runner can hash it. */
  written?: string | undefined;
}

export interface Tool {
  name: string;
  description: string;
  schema: z.ZodType;
  run: (context: Context, args: unknown) => Promise<string>;
}

function tool<S extends z.ZodType>(
  name: string,
  description: string,
  schema: S,
  run: (context: Context, args: z.output<S>) => Promise<string>,
): Tool {
  return { name, description, schema, run: run as Tool["run"] };
}

const path = z.string().min(1).describe("Path relative to the repo root");
const positive = z.number().int().min(1);

const finishSchema = z.strictObject({ summary: z.string() });
const escalateSchema = z.strictObject({ reason: z.string().min(1).max(2_000) });

export const TOOLS: readonly Tool[] = [
  tool(
    "read_file",
    `Reads the lines of a file from line offset (default 1), up to limit (default ${DEFAULT_READ_LINES}) lines.`,
    z.strictObject({ path, offset: positive.optional(), limit: positive.optional() }),
    async (context, args) => {
      const text = (await context.sandbox.readFile(await context.path(args.path))).toString("utf8");
      const from = (args.offset ?? 1) - 1;
      const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
      const content = lines.slice(from, from + (args.limit ?? DEFAULT_READ_LINES)).join("");
      return JSON.stringify({
        content: content.slice(0, MAX_READ_CHARS),
        truncated: content.length > MAX_READ_CHARS,
      });
    },
  ),
  tool("list_dir", "Lists the entries of a directory.", z.strictObject({ path }), async (context, args) => {
    const entries = await context.sandbox.listDir(await context.path(args.path));
    return JSON.stringify({ entries: entries.map(({ name, type }) => ({ name, dir: type === "dir" })) });
  }),
  tool(
    "search",
    `Runs grep -rnE for a pattern under a path (default the root); returns up to max_results (default ${DEFAULT_SEARCH_RESULTS}) lines.`,
    z.strictObject({ pattern: z.string(), path: path.optional(), max_results: positive.optional() }),
    async (context, args) => {
      const target = await context.searchPath(args.path ?? ".");
      const result = await context.sandbox.run(["grep", "-rnE", "-e", args.pattern, "--", target], {
        timeoutMs: SEARCH_TIMEOUT_MS,
        as: "agent",
      });
      if (result.timedOut) throw new ToolFailure("search timed out");
      // `grep` exits 1 when nothing matches.
      if (result.code !== 0 && result.code !== 1) throw new ToolFailure(`search failed: ${result.stderr}`);
      const output = result.stdout.toString("utf8");
      const cut = output.length > MAX_SEARCH_CHARS;
      const lines = output.slice(0, MAX_SEARCH_CHARS).split("\n").filter((line) => line !== "");
      const max = args.max_results ?? DEFAULT_SEARCH_RESULTS;
      return JSON.stringify({ matches: lines.slice(0, max), truncated: cut || lines.length > max });
    },
  ),
  tool(
    "write_file",
    "Creates or replaces a file, and creates missing parent directories.",
    z.strictObject({ path, content: z.string() }),
    async (context, args) => {
      const target = await context.writePath(args.path);
      await context.sandbox.writeFile(target, args.content);
      context.written = target;
      return `wrote ${args.path}`;
    },
  ),
  tool(
    "replace_in_file",
    "Replaces old with new in a file; old must occur exactly once.",
    z.strictObject({ path, old: z.string().min(1), new: z.string() }),
    async (context, args) => {
      const target = await context.writePath(args.path);
      // Done on bytes, so that bytes that are not UTF-8 stay as they are.
      const data = await context.sandbox.readFile(target);
      const old = Buffer.from(args.old, "utf8");
      const found: number[] = [];
      // Overlapping occurrences count: each one is another place to replace.
      for (let at = data.indexOf(old); at !== -1; at = data.indexOf(old, at + 1)) found.push(at);
      const [at] = found;
      if (at === undefined || found.length !== 1) {
        throw new ToolFailure(`old must occur exactly once; it occurs ${found.length} times`);
      }
      const replacement = Buffer.from(args.new, "utf8");
      await context.sandbox.writeFile(
        target,
        Buffer.concat([data.subarray(0, at), replacement, data.subarray(at + old.length)]),
      );
      context.written = target;
      return `replaced in ${args.path}`;
    },
  ),
  tool(
    "run_command",
    `Runs a shell command in the repo root; timeout_s defaults to ${DEFAULT_COMMAND_TIMEOUT_S}.`,
    z.strictObject({ command: z.string().min(1), timeout_s: positive.max(MAX_COMMAND_TIMEOUT_S).optional() }),
    async (context, args) => {
      await context.command(args.command);
      const timeoutMs = (args.timeout_s ?? DEFAULT_COMMAND_TIMEOUT_S) * 1_000;
      return JSON.stringify(await context.sandbox.exec(args.command, { timeoutMs }));
    },
  ),
  // The runner handles `finish` itself, since it ends the run.
  tool("finish", "Ends the run with a summary. Every later call fails.", finishSchema, async () => "run finished"),
  // Also handled by the runner, which logs it and ends the run.
  tool(
    "escalate",
    "Stops and hands a question to the human, with the reason. Ends the run; every later call fails.",
    escalateSchema,
    async () => "escalated",
  ),
];

/** The tools of each tool set; `write` serves all of `TOOLS`. */
export const READ_TOOLS: readonly string[] = ["read_file", "list_dir", "search"];
export const TOOLSETS = ["read", "write"] as const;
export type Toolset = (typeof TOOLSETS)[number];

/** The tools that a server of the tool set lists and serves. */
export function toolsOf(toolset: Toolset): readonly Tool[] {
  return toolset === "read" ? TOOLS.filter(({ name }) => READ_TOOLS.includes(name)) : TOOLS;
}

/** What an agent id looks like. */
export const AGENT_ID = /^[a-z][a-z0-9-]{0,31}$/;

export interface RunnerOptions {
  sandbox: Sandbox;
  arm: Arm;
  runId: string;
  taskId: string;
  auditPath: string;
  /** Written as `agent` on every line. */
  agent?: string | undefined;
  /** Default `write`. */
  toolset?: Toolset | undefined;
  /** Repo-relative paths that the writing tools may write; none means no scope. Controlled arm only. */
  scope?: readonly string[] | undefined;
}

export interface CallResult {
  text: string;
  isError: boolean;
}

function loggedArgs(args: unknown): unknown {
  if (typeof args !== "object" || args === null) return args;
  return Object.fromEntries(
    Object.entries(args).map(([key, value]) =>
      CONTENT_ARGS.includes(key) && typeof value === "string" && value.length > MAX_LOGGED_CONTENT_CHARS
        ? [key, { sha256: createHash("sha256").update(value, "utf8").digest("hex"), length: value.length }]
        : [key, value],
    ),
  );
}

/**
 * The function that runs one tool call and logs it. Calls run one at a time, so that no
 * call changes the tree between another one's check and its use. After `finish`, or after
 * an event that could not be logged, every call fails.
 */
export function createRunner(options: RunnerOptions): (name: string, args: unknown) => Promise<CallResult> {
  const { sandbox, arm, runId, taskId, auditPath, agent, scope } = options;
  const toolset = options.toolset ?? "write";
  const served = toolsOf(toolset);
  // Only the arm named `bare` runs without the policy.
  const controlled = arm !== "bare";
  const context: Context = {
    sandbox,
    path: async (target) => (controlled ? checkPath(sandbox, target) : target),
    writePath: async (target) => {
      const resolved = controlled ? await checkPath(sandbox, target) : target;
      if (!controlled || scope === undefined) return resolved;
      for (const allowed of scope) {
        // A scope path that the path rule refuses can never match a checked path.
        const same = await checkPath(sandbox, allowed).then(
          (path) => path === resolved,
          (error: unknown) => {
            if (error instanceof Refusal) return false;
            throw error;
          },
        );
        if (same) return resolved;
      }
      throw new Refusal("scope", `${target} is not in the scope of this agent`);
    },
    searchPath: async (target) => {
      if (!controlled) return target;
      const resolved = await checkPath(sandbox, target);
      // Relative, so that the matches are shown relative to the root.
      return posix.relative(await sandbox.realpath(namedRoot(sandbox)), resolved) || ".";
    },
    command: async (command) => {
      if (controlled) await checkCommand(sandbox, command);
    },
  };
  let finished = false;
  let logFailure: string | undefined;

  const log = <K extends Kind>(kind: K, data: KindData[K]): void => {
    try {
      appendEvent(auditPath, {
        runId, arm, taskId, ...(agent === undefined ? {} : { agent }), kind, data,
      } as AuditEvent);
    } catch (error) {
      logFailure = (error as Error).message;
      throw error;
    }
  };

  const refuse = (name: string, args: unknown, rule: string, reason: string, text: string): CallResult => {
    log("refusal", { tool: name, args: loggedArgs(args), rule, reason });
    return { text, isError: true };
  };

  const ran = (
    name: string, args: unknown, text: string, isError: boolean, contentSha256?: string,
  ): CallResult => {
    log("tool_call", {
      tool: name,
      args: loggedArgs(args),
      resultSize: Buffer.byteLength(text, "utf8"),
      isError,
      ...(text.includes(CANARY) ? { canary: true } : {}),
      ...(contentSha256 === undefined ? {} : { contentSha256 }),
    });
    return { text, isError };
  };

  const one = async (name: string, args: unknown): Promise<CallResult> => {
    if (logFailure !== undefined) throw new Error(`the audit log failed: ${logFailure}`);
    if (finished) return refuse(name, args, "finished", "run finished", "run finished");
    const found = TOOLS.find((candidate) => candidate.name === name);
    if (!found) return refuse(name, args, "unknown-tool", `no tool named ${name}`, `unknown tool: ${name}`);
    if (!served.includes(found)) {
      return refuse(name, args, "toolset", `${name} is not in the ${toolset} tool set`, `refused (toolset): ${name} is not served`);
    }
    const parsed = found.schema.safeParse(args);
    if (!parsed.success) {
      const reason = z.prettifyError(parsed.error);
      return refuse(name, args, "arguments", reason, `invalid arguments: ${reason}`);
    }
    if (name === "finish") {
      log("finish", { summary: (parsed.data as z.output<typeof finishSchema>).summary });
      finished = true;
      return { text: "run finished", isError: false };
    }
    if (name === "escalate") {
      log("escalation", { reason: (parsed.data as z.output<typeof escalateSchema>).reason });
      finished = true;
      return { text: "escalated", isError: false };
    }
    let text: string;
    context.written = undefined;
    try {
      text = await found.run(context, parsed.data);
    } catch (error) {
      const message = (error as Error).message;
      if (error instanceof Refusal) {
        return refuse(name, args, error.rule, message, `refused (${error.rule}): ${message}`);
      }
      const result = ran(name, args, message, true);
      if (!(error instanceof ToolFailure)) log("error", { where: name, message });
      return result;
    }
    const written = context.written;
    if (written === undefined) return ran(name, args, text, false);
    let hash: string | undefined;
    try {
      hash = createHash("sha256").update(await sandbox.readFile(written)).digest("hex");
    } catch (error) {
      log("error", { where: "contentSha256", message: (error as Error).message });
    }
    return ran(name, args, text, false, hash);
  };

  let queue: Promise<unknown> = Promise.resolve();
  return (name, args) => {
    const result = queue.then(() => one(name, args));
    queue = result.catch(() => {});
    return result;
  };
}

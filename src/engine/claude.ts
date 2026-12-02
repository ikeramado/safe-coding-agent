/**
 * The driver of Claude Code headless.
 *
 * The flag names and the stream-json format are taken from Claude Code's public docs.
 * The human confirms the flag names with `claude --help` before the first real run,
 * because `claude` is not on the sandbox's PATH.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { runProcess } from "../sandbox/local.ts";
import { MAX_INTERNAL_BYTES } from "../sandbox/types.ts";
import { NO_USAGE, type Driver, type DriverEnd, type DriverRequest, type Usage } from "./driver.ts";

export const MODEL = "claude-sonnet-5-5";
export const MAX_TURNS = 60;
/** Limit for the stream-json output of one run; past it, the rest is dropped and the output cannot be parsed. */
export const MAX_STREAM_BYTES = MAX_INTERNAL_BYTES;

const DISALLOWED_TOOLS = ["Bash", "Read", "Edit", "Write", "WebFetch", "WebSearch"];

/** The arguments of `claude`. The prompt goes on stdin. */
export function claudeArgs(opts: { mcpConfigPath: string }): string[] {
  return [
    "-p",
    "--model", MODEL,
    // In print mode, stream-json output needs --verbose.
    "--output-format", "stream-json",
    "--verbose",
    "--mcp-config", opts.mcpConfigPath,
    "--strict-mcp-config",
    // An empty list turns every built-in tool off; the deny list repeats the ones that matter.
    "--tools", "",
    "--allowedTools", "mcp__o__*",
    "--disallowedTools", DISALLOWED_TOOLS.join(","),
    // No settings file of the user or a project, so no hook or permission rule of theirs applies.
    "--setting-sources", "",
    "--max-turns", String(MAX_TURNS),
  ];
}

export interface Stream {
  usage: Usage;
  turns: number;
  maxTurns: boolean;
  parseError?: string;
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function usageOf(raw: Json): Usage {
  const count = (name: string): number => (typeof raw[name] === "number" ? (raw[name] as number) : 0);
  return {
    inputTokens: count("input_tokens"),
    outputTokens: count("output_tokens"),
    cacheReadTokens: count("cache_read_input_tokens"),
    cacheWriteTokens: count("cache_creation_input_tokens"),
  };
}

/**
 * Reads the stream-json output of one run: one JSON object with a `type` per line, ending
 * with a `result`. The usage and the turns are the result's. With no result, as after a
 * kill, they come from the assistant messages, each counted once by its id.
 */
export function parseStream(text: string): Stream {
  let parseError: string | undefined;
  let result: Json | undefined;
  const messages = new Map<string, unknown>();
  text.split("\n").forEach((line, index) => {
    if (line.trim() === "") return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      parseError ??= `line ${index + 1} is not JSON`;
      return;
    }
    if (!isObject(event) || typeof event["type"] !== "string") {
      parseError ??= `line ${index + 1} has no type`;
      return;
    }
    const message = event["message"];
    if (event["type"] === "assistant" && isObject(message) && typeof message["id"] === "string") {
      messages.set(message["id"], message["usage"]);
    } else if (event["type"] === "system" && event["subtype"] === "init") {
      const servers: unknown[] = Array.isArray(event["mcp_servers"]) ? event["mcp_servers"] : [];
      if (servers.some((server) => isObject(server) && server["name"] === "o" && server["status"] === "failed")) {
        parseError ??= "the MCP server o did not connect";
      }
    } else if (event["type"] === "result") {
      result = event;
    }
  });

  const total = result?.["usage"];
  if (result === undefined) parseError ??= "the output has no result";
  else if (!isObject(total)) parseError ??= "the result has no usage";

  let usage: Usage = { ...NO_USAGE };
  if (isObject(total)) {
    usage = usageOf(total);
  } else {
    for (const raw of messages.values()) {
      if (!isObject(raw)) continue;
      const one = usageOf(raw);
      for (const key of Object.keys(usage) as (keyof Usage)[]) usage[key] += one[key];
    }
  }
  const turns = result?.["num_turns"];
  return {
    usage,
    turns: typeof turns === "number" ? turns : messages.size,
    maxTurns: result?.["subtype"] === "error_max_turns",
    ...(parseError === undefined ? {} : { parseError }),
  };
}

/**
 * The environment of `claude`: without the gate's key, which the agent's side never needs,
 * and without an API key, so that the run uses the subscription.
 */
function claudeEnv(): NodeJS.ProcessEnv {
  const { O_APPROVAL_KEY_FILE: _key, ANTHROPIC_API_KEY: _api, ...env } = process.env;
  return env;
}

export class ClaudeDriver implements Driver {
  async run({ prompt, mcpConfigPath, wallLimitMs }: DriverRequest): Promise<DriverEnd> {
    // An empty directory, so that no project file reaches the run.
    const cwd = mkdtempSync(join(tmpdir(), "o-claude-"));
    const decoder = new StringDecoder("utf8");
    let output = "";
    let size = 0;
    let kill: (() => void) | undefined;
    // The group is detached, so a signal to `o` does not reach it: kill it, then end as the signal would.
    const interrupted = (signal: NodeJS.Signals): void => {
      kill?.();
      process.kill(process.pid, signal);
    };
    process.once("SIGINT", interrupted);
    process.once("SIGTERM", interrupted);
    try {
      const end = await runProcess("claude", claudeArgs({ mcpConfigPath }), {
        cwd,
        env: claudeEnv(),
        input: prompt,
        group: true,
        timeoutMs: wallLimitMs,
        onSpawn: (spawned) => {
          kill = spawned;
        },
        onStdout: (chunk) => {
          size += chunk.length;
          if (size <= MAX_STREAM_BYTES) output += decoder.write(chunk);
        },
        onStderr: (chunk) => {
          process.stderr.write(chunk);
        },
      });
      const { turns: _, ...stream } = parseStream(output + decoder.end());
      if (size > MAX_STREAM_BYTES) stream.parseError = `the output is over ${MAX_STREAM_BYTES} bytes`;
      return { timedOut: end.timedOut, code: end.code, ...stream };
    } finally {
      process.removeListener("SIGINT", interrupted);
      process.removeListener("SIGTERM", interrupted);
      // Nothing of the run may change the tree after it, not even a process it left behind.
      kill?.();
      rmSync(cwd, { recursive: true, force: true });
    }
  }
}

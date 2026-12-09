import { closeSync, openSync, readFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Arm } from "../audit/log.ts";
import { attach } from "../sandbox/attach.ts";
import type { SandboxSpec } from "../sandbox/types.ts";
import { createRunner, toolsOf, type RunnerOptions, type Toolset } from "./tools.ts";

/** The MCP server of O's tools, not yet connected. */
export function createServer(options: RunnerOptions): Server {
  const call = createRunner(options);
  // The low-level server, so that every call, a malformed one too, reaches the log.
  const server = new Server({ name: "o", version: "0.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: toolsOf(options.toolset ?? "write").map(({ name, description, schema }) => ({
      name,
      description,
      inputSchema: z.toJSONSchema(schema, { io: "input" }) as Tool["inputSchema"],
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { text, isError } = await call(request.params.name, request.params.arguments ?? {}).catch(
      (error: unknown) => ({ text: (error as Error).message, isError: true }),
    );
    return { content: [{ type: "text" as const, text }], isError };
  });
  return server;
}

export interface ServeOptions {
  runId: string;
  arm: Arm;
  taskId: string;
  /** Path of the JSON `SandboxSpec` of a started sandbox, which this server never starts or stops. */
  specPath: string;
  auditPath: string;
  agent?: string | undefined;
  toolset?: Toolset | undefined;
  /** Repo-relative paths that the writing tools may write; the controlled arm only. */
  scope?: string[] | undefined;
}

/** Reads a scope file: a JSON array of strings. Throws an `Error` that names the problem. */
export function readScope(scopePath: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(scopePath, "utf8"));
  } catch (error) {
    throw new Error(`--scope ${scopePath} cannot be read as JSON: ${(error as Error).message}`);
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(`--scope ${scopePath} must be a JSON array of strings`);
  }
  return value as string[];
}

/** Serves the tools over stdio until the caller closes stdin or ends the process. */
export async function serve(options: ServeOptions): Promise<void> {
  const { specPath, auditPath, runId, arm, taskId, agent, toolset, scope } = options;
  const sandbox = attach(JSON.parse(readFileSync(specPath, "utf8")) as SandboxSpec);
  // Fails here, before serving, when the log cannot be appended to.
  closeSync(openSync(auditPath, "a", 0o600));
  await createServer({ sandbox, arm, runId, taskId, auditPath, agent, toolset, scope }).connect(new StdioServerTransport());
}

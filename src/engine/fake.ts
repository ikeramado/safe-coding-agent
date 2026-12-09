import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { runProcess } from "../sandbox/local.ts";
import { NO_USAGE, type Driver, type DriverEnd, type DriverRequest } from "./driver.ts";

export interface FakeScript {
  calls: { name: string; args: Record<string, unknown> }[];
  /**
   * How the fake's process ends; by default it exits 0. With `hang`, it never ends by
   * itself: it starts a grandchild, and writes the grandchild's pid to `pidFile`.
   */
  end?: { exit: number } | { hang: { pidFile: string } };
  /** The `structured` of the end. */
  structured?: unknown;
  /** A wait before each call, in ms, so that a test can pace the run; default none. */
  delayMs?: number;
  /** The `costUsd` of the end; default 0. */
  costUsd?: number;
  /** The `budget` of the end; default false. */
  budget?: boolean;
}

/** The session id of every fake run. */
export const FAKE_SESSION_ID = "fake-session";

/**
 * A driver for tests: it replays scripted tool calls through an MCP client on the config's
 * server, then ends its process as the script says. A call that the server answers with an
 * error does not stop the script. The wall limit starts once the server is connected, so
 * that the server's start does not count against a short limit; the SDK's own request
 * timeout limits that start.
 */
export class FakeDriver implements Driver {
  readonly #script: FakeScript;
  /** Every request this driver got, in order. */
  readonly requests: DriverRequest[] = [];

  constructor(script: FakeScript) {
    this.#script = script;
  }

  async run(request: DriverRequest): Promise<DriverEnd> {
    this.requests.push(request);
    const { mcpConfigPath, wallLimitMs, signal } = request;
    const config = JSON.parse(readFileSync(mcpConfigPath, "utf8")) as {
      mcpServers: { o: { command: string; args: string[] } };
    };
    const client = new Client({ name: "o-fake", version: "0.0.0" });
    try {
      await client.connect(new StdioClientTransport(config.mcpServers.o));
      const deadline = Date.now() + wallLimitMs;
      const left = (): number => Math.max(1, deadline - Date.now());
      for (const { name, args } of this.#script.calls) {
        if (signal?.aborted) break;
        if (this.#script.delayMs !== undefined) {
          await new Promise((done) => setTimeout(done, this.#script.delayMs));
          if (signal?.aborted) break;
        }
        await client.callTool({ name, arguments: args }, undefined, { timeout: left() });
      }
      const end = this.#script.end ?? { exit: 0 };
      const done = {
        maxTurns: false,
        usage: { ...NO_USAGE },
        costUsd: this.#script.costUsd ?? 0,
        sessionId: FAKE_SESSION_ID,
        budget: this.#script.budget ?? false,
        ...(this.#script.structured === undefined ? {} : { structured: this.#script.structured }),
      };
      if (signal?.aborted) return { ...done, timedOut: false, code: 137, aborted: true };
      const command =
        "hang" in end
          ? ["-c", 'sleep 600 & echo $! > "$1"; wait', "sh", end.hang.pidFile]
          : ["-c", 'exit "$1"', "sh", String(end.exit)];
      const ended = await runProcess("sh", command, {
        group: true,
        timeoutMs: left(),
        onStdout: () => {},
        onStderr: () => {},
      });
      return { ...done, timedOut: ended.timedOut, code: ended.code, aborted: signal?.aborted === true };
    } finally {
      await client.close();
    }
  }
}

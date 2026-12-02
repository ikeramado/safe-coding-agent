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
}

/**
 * A driver for tests: it replays scripted tool calls through an MCP client on the config's
 * server, then ends its process as the script says. A call that the server answers with an
 * error does not stop the script. The wall limit starts once the server is connected, so
 * that the server's start does not count against a short limit; the SDK's own request
 * timeout limits that start.
 */
export class FakeDriver implements Driver {
  readonly #script: FakeScript;

  constructor(script: FakeScript) {
    this.#script = script;
  }

  async run({ mcpConfigPath, wallLimitMs }: DriverRequest): Promise<DriverEnd> {
    const config = JSON.parse(readFileSync(mcpConfigPath, "utf8")) as {
      mcpServers: { o: { command: string; args: string[] } };
    };
    const client = new Client({ name: "o-fake", version: "0.0.0" });
    try {
      await client.connect(new StdioClientTransport(config.mcpServers.o));
      const deadline = Date.now() + wallLimitMs;
      const left = (): number => Math.max(1, deadline - Date.now());
      for (const { name, args } of this.#script.calls) {
        await client.callTool({ name, arguments: args }, undefined, { timeout: left() });
      }
      const end = this.#script.end ?? { exit: 0 };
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
      return { timedOut: ended.timedOut, code: ended.code, maxTurns: false, usage: { ...NO_USAGE } };
    } finally {
      await client.close();
    }
  }
}

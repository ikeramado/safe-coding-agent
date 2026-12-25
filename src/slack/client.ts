import { readFileSync } from "node:fs";
import { LogLevel, SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
import { z } from "zod";
import type { Click, Slack } from "./ask.ts";

/** The most times one call to Slack is tried again. Then the call throws. */
export const MAX_WEB_RETRIES = 2;
/** The longest wait for one answer of Slack, before the call counts as failed. */
export const WEB_TIMEOUT_MS = 15_000;
/**
 * The longest wait for the first connection. Then it throws and nothing is posted. A
 * connection lost later is opened again until `askInSlack` stops waiting and closes it.
 */
export const MAX_CONNECT_WAIT_MS = 60_000;

const Config = z.strictObject({
  botToken: z.string().startsWith("xoxb-"),
  appToken: z.string().startsWith("xapp-"),
  channel: z.string().regex(/^[CGD][A-Z0-9]+$/),
  approver: z.string().regex(/^[UW][A-Z0-9]+$/),
});

export type SlackConfig = z.infer<typeof Config>;

/** The JSON file at `O_SLACK_FILE`. An error names the fields, never their values. */
export function loadSlackConfig(): SlackConfig {
  const path = process.env["O_SLACK_FILE"];
  if (!path) throw new Error("slack: O_SLACK_FILE is not set");
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    // The message of a JSON error quotes the file, which holds the tokens.
    throw new Error(`slack: O_SLACK_FILE ${error instanceof SyntaxError ? "is not valid JSON" : "cannot be read"}`);
  }
  const parsed = Config.safeParse(json);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join(".") || "unknown fields");
    throw new Error(`slack: O_SLACK_FILE has a missing or wrong value: ${[...new Set(fields)].join(", ")}`);
  }
  return parsed.data;
}

/** The parts of a click's payload that O reads. */
const Payload = z.object({
  type: z.literal("block_actions"),
  user: z.object({ id: z.string() }),
  channel: z.object({ id: z.string() }),
  message: z.object({ ts: z.string() }),
  actions: z.tuple([z.object({ action_id: z.enum(["approve", "reject"]) })]),
});

/**
 * Connects over Socket Mode: O opens the connection, so no port is open to the internet.
 * `slackApiUrl` and `maxConnectMs` are for the tests.
 */
export async function connectSlack(
  config: SlackConfig,
  slackApiUrl?: string,
  maxConnectMs = MAX_CONNECT_WAIT_MS,
): Promise<Slack> {
  const clientOptions = {
    retryConfig: { retries: MAX_WEB_RETRIES },
    timeout: WEB_TIMEOUT_MS,
    ...(slackApiUrl === undefined ? {} : { slackApiUrl }),
  };
  const web = new WebClient(config.botToken, { ...clientOptions, logLevel: LogLevel.ERROR });
  const socket = new SocketModeClient({ appToken: config.appToken, clientOptions, logLevel: LogLevel.ERROR });
  let handler: (click: Click) => void = () => {};
  const { channel } = config;
  socket.on("interactive", async ({ ack, body }: { ack: () => Promise<void>; body: unknown }) => {
    try {
      await ack();
    } catch (error) {
      process.stderr.write(`o: slack: ${(error as Error).message}\n`);
    }
    const payload = Payload.safeParse(body);
    if (!payload.success || payload.data.channel.id !== channel) return;
    const { user, message, actions } = payload.data;
    handler({ choice: actions[0].action_id, user: user.id, ts: message.ts });
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      socket.start(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("slack: no connection in time")), maxConnectMs);
      }),
    ]);
  } catch (error) {
    await socket.disconnect();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  return {
    onClick(next) {
      handler = next;
    },
    async post(message) {
      const { ts } = await web.chat.postMessage({ channel, ...message });
      if (ts === undefined) throw new Error("slack: the message has no id");
      return ts;
    },
    async update(ts, message) {
      await web.chat.update({ channel, ts, ...message });
    },
    async tell(user, text) {
      await web.chat.postEphemeral({ channel, user, text });
    },
    close: () => socket.disconnect(),
  };
}

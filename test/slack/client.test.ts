// The real Slack SDK against a small Slack on this machine: the HTTP calls and the socket.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { test, type TestContext } from "node:test";
import type { Click } from "../../src/slack/ask.ts";
import { connectSlack } from "../../src/slack/client.ts";

/** One unmasked text frame, as a server sends it. */
function frame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value));
  const head = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, 0, 0]);
  if (body.length >= 126) head.writeUInt16BE(body.length, 2);
  return Buffer.concat([head, body]);
}

/** The short masked frames in `data`, as a client sends them: one read can hold several. */
function unmask(data: Buffer): { opcode: number; text: string }[] {
  const frames = [];
  for (let at = 0; at < data.length;) {
    const length = (data[at + 1] as number) & 0x7f;
    assert.ok(length < 126, "a frame of the client is longer than this test reads");
    const mask = data.subarray(at + 2, at + 6);
    const body = data.subarray(at + 6, at + 6 + length).map((byte, i) => byte ^ (mask[i % 4] as number));
    frames.push({ opcode: (data[at] as number) & 0x0f, text: Buffer.from(body).toString("utf8") });
    at += 6 + length;
  }
  return frames;
}

async function slackServer(t: TestContext, hello = true) {
  const calls: { method: string; auth: string | undefined; body: URLSearchParams }[] = [];
  const acks: string[] = [];
  let socket: Socket | undefined;
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => { text += chunk; });
    request.on("end", () => {
      const method = (request.url as string).split("/").pop() as string;
      calls.push({ method, auth: request.headers.authorization, body: new URLSearchParams(text) });
      const { port } = server.address() as AddressInfo;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true, ts: "111.222", url: `ws://127.0.0.1:${port}/socket` }));
    });
  });
  server.on("upgrade", (request, upgraded: Socket) => {
    socket = upgraded;
    const accept = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    upgraded.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    if (hello) upgraded.write(frame({ type: "hello" }));
    upgraded.on("error", () => {});
    upgraded.on("data", (data: Buffer) => {
      for (const { opcode, text } of unmask(data)) {
        if (opcode === 1) acks.push(JSON.parse(text).envelope_id);
        if (opcode === 8) upgraded.end(Buffer.from([0x88, 0]));
      }
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  t.after(() => {
    socket?.destroy();
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/api/`, calls, acks, send: (value: unknown) => socket?.write(frame(value)) };
}

test("the SDK posts, takes a click of the channel, acknowledges it and closes", { timeout: 20_000 }, async (t) => {
  const server = await slackServer(t);
  const bot = "xoxb-" + "test";
  const app = "xapp-" + "test";
  const slack = await connectSlack({ botToken: bot, appToken: app, channel: "C1", approver: "U1" }, server.url);
  const clicks: Click[] = [];
  const click = new Promise<void>((resolve) => {
    slack.onClick((next) => {
      clicks.push(next);
      resolve();
    });
  });

  assert.equal(await slack.post({ text: "hello", blocks: [] }), "111.222");
  const payload = (channel: string, action: string) => ({
    type: "block_actions", user: { id: "U1" }, channel: { id: channel }, message: { ts: "111.222" },
    actions: [{ action_id: action }],
  });
  server.send({ type: "interactive", envelope_id: "e1", payload: payload("C2", "approve") });
  server.send({ type: "interactive", envelope_id: "e2", payload: payload("C1", "delete") });
  server.send({ type: "interactive", envelope_id: "e3", payload: payload("C1", "reject") });
  await click;
  assert.deepEqual(clicks, [{ choice: "reject", user: "U1", ts: "111.222" }]);

  await slack.update("111.222", { text: "done", blocks: [] });
  await slack.tell("U9", "no");
  await slack.close();
  assert.deepEqual(server.acks, ["e1", "e2", "e3"]);
  assert.deepEqual(
    server.calls.map(({ method, auth }) => [method, auth]),
    [
      ["apps.connections.open", `Bearer ${app}`],
      ["chat.postMessage", `Bearer ${bot}`],
      ["chat.update", `Bearer ${bot}`],
      ["chat.postEphemeral", `Bearer ${bot}`],
    ],
  );
  assert.deepEqual(server.calls.slice(1).map(({ body }) => body.get("channel")), ["C1", "C1", "C1"]);
  assert.equal(server.calls[3]?.body.get("user"), "U9");
});

test("a Slack that never says hello ends the connection attempt in time", { timeout: 20_000 }, async (t) => {
  const server = await slackServer(t, false);
  const config = { botToken: "xoxb-" + "test", appToken: "xapp-" + "test", channel: "C1", approver: "U1" };
  await assert.rejects(connectSlack(config, server.url, 300), /no connection in time/);
  assert.deepEqual(server.calls.map(({ method }) => method), ["apps.connections.open"]);
});

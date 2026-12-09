import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseStream } from "../../src/engine/claude.ts";
import { exitReasonOf, type DriverEnd } from "../../src/engine/driver.ts";
import { FakeDriver } from "../../src/engine/fake.ts";

/** The fixture holds one transcript after another, each from its `init` line. */
const [finished, limited] = readFileSync(new URL("../fixtures/claude-stream.jsonl", import.meta.url), "utf8")
  .split(/^(?=\{"type":"system","subtype":"init")/m) as [string, string];
const ended = (text: string, code: number): DriverEnd => ({ timedOut: false, code, ...parseStream(text) });

test("a transcript gives the result's usage and turns", () => {
  assert.deepEqual(parseStream(finished), {
    usage: { inputTokens: 12, outputTokens: 85, cacheReadTokens: 1900, cacheWriteTokens: 1100 },
    turns: 3,
    maxTurns: false,
    costUsd: 0.012,
    sessionId: "s-1",
    budget: false,
  });
});

const budgeted = readFileSync(new URL("../fixtures/claude-stream-budget.jsonl", import.meta.url), "utf8");

test("a budget transcript gives budget, the cost and the session id; a cut one has no cost", () => {
  const stream = parseStream(budgeted);
  assert.equal(stream.budget, true);
  assert.equal(stream.costUsd, 0.0039);
  assert.equal(stream.sessionId, "s-budget");
  assert.equal(stream.parseError, undefined);
  const cut = parseStream(budgeted.split("\n").slice(0, 2).join("\n"));
  assert.equal(cut.costUsd, null);
  assert.equal(cut.budget, false);
  assert.equal(cut.sessionId, "s-budget");
});

test("structured_output of the result is read; a result without it leaves structured undefined", () => {
  const withOutput = budgeted.replace('"num_turns":1', '"structured_output":{"verdict":"pass"},"num_turns":1');
  assert.notEqual(withOutput, budgeted);
  assert.deepEqual(parseStream(withOutput).structured, { verdict: "pass" });
  assert.equal(parseStream(budgeted).structured, undefined);
});

test("exitReasonOf gives killed and budget, and timeout wins over both", () => {
  const base = ended(finished, 0);
  assert.equal(exitReasonOf({ ...base, aborted: true }, false), "killed");
  assert.equal(exitReasonOf({ ...base, budget: true }, false), "budget");
  assert.equal(exitReasonOf({ ...base, aborted: true, budget: true }, true), "killed");
  assert.equal(exitReasonOf({ ...base, budget: true, maxTurns: true }, true), "budget");
  assert.equal(exitReasonOf({ ...base, timedOut: true, aborted: true, budget: true }, true), "timeout");
  // A missing budget or aborted reads as false.
  const { budget: _b, ...old } = base;
  assert.equal(exitReasonOf(old, false), "no_finish");
});

/** An MCP server of one tool, `ping`, that logs each call to the file in argv and then waits. */
const SERVER = `
import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
const log = process.argv[1];
const server = new Server({ name: "o", version: "0.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [{ name: "ping", inputSchema: { type: "object" } }] }));
server.setRequestHandler(CallToolRequestSchema, async () => {
  appendFileSync(log, "x\\n");
  await new Promise((resolve) => setTimeout(resolve, 600));
  return { content: [{ type: "text", text: "ok" }] };
});
await server.connect(new StdioServerTransport());
`;

test("a FakeDriver whose signal aborts after its first call makes no second call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "o-fake-abort-"));
  try {
    const log = join(dir, "calls.log");
    writeFileSync(log, "");
    const config = join(dir, "mcp.json");
    writeFileSync(config, JSON.stringify({ mcpServers: { o: { command: process.execPath, args: ["--input-type=module", "-e", SERVER, log] } } }));
    const controller = new AbortController();
    const driver = new FakeDriver({
      calls: [{ name: "ping", args: {} }, { name: "ping", args: {} }],
      structured: { ok: true },
      costUsd: 0.5,
    });
    const request = { prompt: "p", mcpConfigPath: config, wallLimitMs: 20_000, signal: controller.signal };
    const running = driver.run(request);
    // The first call is logged as it starts and then waits, so the abort lands before the second.
    const until = Date.now() + 10_000;
    while (readFileSync(log, "utf8") === "" && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    assert.equal(readFileSync(log, "utf8"), "x\n", "the first call reached the server");
    controller.abort();
    const end = await running;
    assert.equal(readFileSync(log, "utf8"), "x\n", "no second call");
    assert.equal(end.aborted, true);
    assert.equal(exitReasonOf(end, false), "killed");
    assert.equal(end.sessionId, "fake-session");
    assert.equal(end.costUsd, 0.5);
    assert.deepEqual(end.structured, { ok: true });
    assert.equal(end.budget, false);
    assert.equal(driver.requests.length, 1);
    assert.equal(driver.requests[0], request);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a max-turns transcript maps to max_turns, even after finish and a non-zero exit", () => {
  const stream = parseStream(limited);
  assert.equal(stream.turns, 61);
  assert.equal(stream.parseError, undefined);
  assert.equal(exitReasonOf(ended(limited, 1), true), "max_turns");
  assert.equal(exitReasonOf({ ...ended(limited, 137), timedOut: true }, true), "timeout");
});

test("output that cannot be parsed is a driver_error without finish", () => {
  const cut = finished.split("\n").slice(0, 3).join("\n");
  const stream = parseStream(cut);
  assert.match(stream.parseError ?? "", /no result/);
  // With no result, each message counts once, with its last usage.
  assert.deepEqual(stream.usage, { inputTokens: 4, outputTokens: 42, cacheReadTokens: 0, cacheWriteTokens: 900 });
  assert.equal(stream.turns, 1);
  const failed = finished.replace('"connected"', '"failed"');
  for (const text of [cut, `not json\n${finished}`, `{}\n${finished}`, "", failed]) {
    assert.equal(exitReasonOf(ended(text, 0), false), "driver_error", text.slice(0, 40));
  }
  assert.equal(exitReasonOf(ended(cut, 0), true), "finished");
  assert.equal(exitReasonOf(ended(finished, 0), false), "no_finish");
});

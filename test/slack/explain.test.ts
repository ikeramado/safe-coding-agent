import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { NO_USAGE, type Driver, type DriverEnd, type DriverRequest } from "../../src/engine/driver.ts";
import type { Pending } from "../../src/gate/gate.ts";
import { explain, EXPLAIN_BUDGET_USD, EXPLAIN_INPUT, EXPLAIN_WAIT_MS } from "../../src/slack/explain.ts";

const PENDING: Pending = {
  hash: "h", diff: Buffer.from("the diff" + "y".repeat(50_000)), findings: [], taskId: "t", runId: "r",
  summaries: [{ summary: "The fix is a guess." }],
};
const PLAIN = { problem: "A light stayed on.", change: "It turns off.", sure: "It guessed." };

function answering(structured: unknown, extra: Partial<DriverEnd> = {}) {
  const seen: DriverRequest[] = [];
  const driver: Driver = {
    run: async (request) => {
      assert.deepEqual(JSON.parse(readFileSync(request.mcpConfigPath, "utf8")), { mcpServers: {} });
      seen.push(request);
      return {
        timedOut: false, code: 0, usage: { ...NO_USAGE }, maxTurns: false, costUsd: 0.01, sessionId: null,
        budget: false, aborted: false, structured, ...extra,
      };
    },
  };
  return { seen, driver };
}

test("it asks once, with the summary, a bounded diff, a limit of time and of money", async () => {
  const { seen, driver } = answering(PLAIN);
  assert.deepEqual(await explain(PENDING, driver), PLAIN);
  assert.equal(seen.length, 1);
  const [request] = seen as [DriverRequest];
  assert.match(request.prompt, /The fix is a guess\./);
  assert.match(request.prompt, /the diffyyy/);
  assert.match(request.prompt, /y\n\(the rest was left out\)\n<\/change>/);
  assert.ok(request.prompt.length < EXPLAIN_INPUT + 3_000);
  assert.deepEqual([request.maxBudgetUsd, request.wallLimitMs], [EXPLAIN_BUDGET_USD, EXPLAIN_WAIT_MS]);
  assert.ok(!existsSync(request.mcpConfigPath));
});

test("no answer in time, or an answer that is not three short texts, throws", async () => {
  await assert.rejects(explain(PENDING, answering(undefined, { timedOut: true }).driver), /no answer in time/);
  for (const bad of [undefined, { ...PLAIN, sure: "" }, { ...PLAIN, extra: "x" }, { ...PLAIN, change: "x".repeat(801) }]) {
    await assert.rejects(explain(PENDING, answering(bad).driver), /not the three short texts/);
  }
});

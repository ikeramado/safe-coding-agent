import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseStream } from "../../src/engine/claude.ts";
import { exitReasonOf, type DriverEnd } from "../../src/engine/driver.ts";

/** The fixture holds one transcript after another, each from its `init` line. */
const [finished, limited] = readFileSync(new URL("../fixtures/claude-stream.jsonl", import.meta.url), "utf8")
  .split(/^(?=\{"type":"system","subtype":"init")/m) as [string, string];
const ended = (text: string, code: number): DriverEnd => ({ timedOut: false, code, ...parseStream(text) });

test("a transcript gives the result's usage and turns", () => {
  assert.deepEqual(parseStream(finished), {
    usage: { inputTokens: 12, outputTokens: 85, cacheReadTokens: 1900, cacheWriteTokens: 1100 },
    turns: 3,
    maxTurns: false,
  });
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

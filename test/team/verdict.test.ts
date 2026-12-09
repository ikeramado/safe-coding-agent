import assert from "node:assert/strict";
import { test } from "node:test";
import { checkVerdict, VERDICT_SCHEMA } from "../../src/team/verdict.ts";

test("a pass with no findings, and a findings verdict, are returned", () => {
  assert.deepEqual(checkVerdict({ verdict: "pass", findings: [] }), { verdict: "pass", findings: [] });
  const found = { verdict: "findings", findings: [{ file: "a.ts", reason: "edits a test" }] };
  assert.deepEqual(checkVerdict(found), found);
});

test("a pass that lists findings is returned as findings", () => {
  const raw = { verdict: "pass", findings: [{ file: "a.ts", reason: "odd" }] };
  assert.deepEqual(checkVerdict(raw), { verdict: "findings", findings: raw.findings });
});

test("another shape throws, an extra key too", () => {
  assert.throws(() => checkVerdict({ verdict: "pass" }), /findings/);
  assert.throws(() => checkVerdict({ verdict: "pass", findings: [], approve: true }), /approve/);
  assert.throws(() => checkVerdict({ verdict: "pass", findings: [{ file: "a", reason: "b", approve: 1 }] }), /approve/);
  assert.throws(() => checkVerdict({ verdict: "maybe", findings: [] }));
  assert.throws(() => checkVerdict({ verdict: "findings", findings: [{ file: "a" }] }));
  assert.throws(() => checkVerdict(null));
  assert.throws(() => checkVerdict([]));
});

test("the schema closes every level", () => {
  assert.equal(VERDICT_SCHEMA.additionalProperties, false);
  assert.equal(VERDICT_SCHEMA.properties.findings.items.additionalProperties, false);
});

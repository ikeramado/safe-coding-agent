import assert from "node:assert/strict";
import { test } from "node:test";
import { claudeArgs } from "../../src/engine/claude.ts";

test("claudeArgs turns the built-ins off and allows only O's tools", () => {
  const args = claudeArgs({ mcpConfigPath: "/runs/mcp.json" });
  const valueOf = (flag: string): string | undefined => {
    assert.equal(args.filter((arg) => arg === flag).length, 1, flag);
    return args[args.indexOf(flag) + 1];
  };
  assert.ok(args.includes("-p"));
  assert.equal(valueOf("--model"), "claude-sonnet-5-5");
  assert.equal(valueOf("--output-format"), "stream-json");
  assert.ok(args.includes("--verbose"));
  assert.equal(valueOf("--mcp-config"), "/runs/mcp.json");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.equal(valueOf("--tools"), "");
  assert.equal(valueOf("--allowedTools"), "mcp__o__*");
  // The next argument is a flag, so the allowed list has no second entry.
  assert.match(args[args.indexOf("--allowedTools") + 2] ?? "", /^--/);
  assert.deepEqual(valueOf("--disallowedTools")?.split(","), [
    "Bash", "Read", "Edit", "Write", "WebFetch", "WebSearch",
  ]);
  assert.equal(valueOf("--max-turns"), "60");
});

test("each new request field maps to its flag", () => {
  const base = { mcpConfigPath: "/runs/mcp.json" };
  const after = (args: string[], flag: string): string | undefined => args[args.indexOf(flag) + 1];
  const schema = { type: "object", properties: { a: { type: "string" } } };
  const args = claudeArgs({ ...base, model: "claude-opus-5-5", maxBudgetUsd: 1.5, jsonSchema: schema, sessionId: "7d5f3f5e-0000-4000-8000-000000000001" });
  assert.equal(after(args, "--model"), "claude-opus-5-5");
  assert.equal(args.filter((arg) => arg === "--model").length, 1);
  assert.equal(after(args, "--max-budget-usd"), "1.5");
  assert.deepEqual(JSON.parse(after(args, "--json-schema") as string), schema);
  assert.equal(after(args, "--session-id"), "7d5f3f5e-0000-4000-8000-000000000001");
  assert.ok(!args.includes("--resume"));
  assert.ok(!args.includes("--fork-session"));
  // The old flags stay.
  assert.equal(after(args, "--max-turns"), "60");
  assert.equal(after(args, "--mcp-config"), "/runs/mcp.json");

  const resumed = claudeArgs({ ...base, resume: "sess-9" });
  assert.equal(after(resumed, "--resume"), "sess-9");
  assert.ok(resumed.includes("--fork-session"));
  assert.ok(!resumed.includes("--session-id"));

  const plain = claudeArgs(base);
  for (const flag of ["--max-budget-usd", "--json-schema", "--session-id", "--resume", "--fork-session"]) {
    assert.ok(!plain.includes(flag), flag);
  }
  assert.equal(after(plain, "--model"), "claude-sonnet-5-5");
});

test("sessionId with resume, and a budget of 0 or below, throw", () => {
  const base = { mcpConfigPath: "/runs/mcp.json" };
  assert.throws(() => claudeArgs({ ...base, sessionId: "x", resume: "y" }), /sessionId and resume/);
  assert.throws(() => claudeArgs({ ...base, maxBudgetUsd: 0 }), /maxBudgetUsd/);
  assert.throws(() => claudeArgs({ ...base, maxBudgetUsd: -1 }), /maxBudgetUsd/);
});

test("no args ever hold --fallback-model", () => {
  const all = [
    claudeArgs({ mcpConfigPath: "m" }),
    claudeArgs({ mcpConfigPath: "m", model: "x", maxBudgetUsd: 2, jsonSchema: {}, sessionId: "s" }),
    claudeArgs({ mcpConfigPath: "m", resume: "r" }),
  ];
  assert.equal(all.length, 3);
  for (const args of all) assert.ok(!args.includes("--fallback-model"));
});

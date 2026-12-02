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

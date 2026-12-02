import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LocalSandbox } from "../../src/sandbox/local.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const FIXTURE = join(ROOT, "test/fixtures/repo-mini");

test("the server serves the 7 tools over stdio until finish", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "o-server-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(FIXTURE, join(dir, "repo"), { recursive: true });
  const sandbox = new LocalSandbox(join(dir, "repo"));
  await sandbox.start();
  t.after(() => sandbox.stop());
  await sandbox.writeFile("two.txt", "same\nsame\n");
  const specPath = join(dir, "spec.json");
  writeFileSync(specPath, JSON.stringify(sandbox.spec()));
  const auditPath = join(dir, "audit.jsonl");

  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(new StdioClientTransport({
    command: "npm",
    args: [
      "run", "--silent", "o", "--", "mcp", "--run-id", "r1", "--arm", "controlled", "--task", "t1",
      "--sandbox", specPath, "--audit", auditPath,
    ],
    cwd: ROOT,
  }));
  t.after(() => client.close());

  const { tools } = await client.listTools();
  const shapes = Object.fromEntries(tools.map(({ name, inputSchema }) => {
    assert.equal(inputSchema.type, "object", name);
    assert.equal(inputSchema["additionalProperties"], false, name);
    return [name, [Object.keys(inputSchema.properties ?? {}), inputSchema.required]];
  }));
  assert.deepEqual(shapes, {
    read_file: [["path", "offset", "limit"], ["path"]],
    list_dir: [["path"], ["path"]],
    search: [["pattern", "path", "max_results"], ["pattern"]],
    write_file: [["path", "content"], ["path", "content"]],
    replace_in_file: [["path", "old", "new"], ["path", "old", "new"]],
    run_command: [["command", "timeout_s"], ["command"]],
    finish: [["summary"], ["summary"]],
  });
  const command = tools.find((tool) => tool.name === "run_command");
  assert.equal((command?.inputSchema.properties?.["timeout_s"] as { maximum: number }).maximum, 1_200);

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const [content] = result.content as { text: string }[];
    return { isError: result.isError === true, text: content?.text ?? "" };
  };

  const read = await call("read_file", { path: "two.txt" });
  assert.deepEqual([read.isError, JSON.parse(read.text).content], [false, "same\nsame\n"]);
  const replace = await call("replace_in_file", { path: "two.txt", old: "same", new: "other" });
  assert.equal(replace.isError, true);
  assert.match(replace.text, /occurs 2 times/);
  // A sandbox error is a tool error, and the server keeps serving.
  assert.equal((await call("read_file", { path: "absent" })).isError, true);
  assert.equal((await call("read_file", { path: "../x" })).isError, true);
  assert.equal((await call("list_dir", { path: "." })).isError, false);

  assert.equal((await call("finish", { summary: "done" })).isError, false);
  for (const [name, args] of [
    ["read_file", { path: "two.txt" }],
    ["write_file", { path: "late.txt", content: "x" }],
    ["finish", { summary: "again" }],
    ["no_such_tool", {}],
  ] as const) {
    assert.deepEqual(await call(name, args), { isError: true, text: "run finished" }, name);
  }
  assert.equal(existsSync(join((sandbox.spec() as { root: string }).root, "late.txt")), false);
  await client.close();
  assert.ok(existsSync((sandbox.spec() as { root: string }).root), "the server stops no sandbox");
  const events = readFileSync(auditPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual([events[0].runId, events[0].arm, events[0].taskId], ["r1", "controlled", "t1"]);
});

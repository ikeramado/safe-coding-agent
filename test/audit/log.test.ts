import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { appendEvent, KINDS, type AuditEvent } from "../../src/audit/log.ts";

function tempLog(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "o-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "audit.jsonl");
}

function lines(path: string): string[] {
  const text = readFileSync(path, "utf8");
  assert.ok(text.endsWith("\n"), "the log ends with a newline");
  return text.slice(0, -1).split("\n");
}

const EVENT: AuditEvent = {
  runId: "run-1",
  arm: "controlled",
  taskId: "task-1",
  kind: "finish",
  data: { summary: "done" },
};

test("KINDS is the full list of kinds", () => {
  assert.deepEqual(
    [...KINDS],
    [
      "tool_call",
      "refusal",
      "finish",
      "sandbox",
      "driver",
      "review",
      "approval",
      "gate_refused",
      "apply",
      "replacement",
      "error",
      "fault",
      "escalation",
      "plan",
      "grant",
      "agent_end",
      "timing",
    ],
  );
});

test("agent is written after taskId when given, and is absent otherwise", (t) => {
  const path = tempLog(t);
  appendEvent(path, { ...EVENT, agent: "a" });
  appendEvent(path, EVENT);
  const [first, second] = lines(path).map((line) => JSON.parse(line));
  assert.equal(first.agent, "a");
  assert.deepEqual(Object.keys(first).slice(1, 6), ["runId", "arm", "taskId", "agent", "kind"]);
  assert.equal("agent" in second, false);
});

test("append keeps the contract of a line", (t) => {
  const path = tempLog(t);
  const before = Date.now();
  appendEvent(path, EVENT);
  appendEvent(path, { ...EVENT, arm: "bare", kind: "error", data: { where: "x", message: "a\nb" } });
  const after = Date.now();

  const parsed = lines(path).map((line) => JSON.parse(line));
  assert.equal(parsed.length, 2);
  for (const event of parsed) {
    assert.deepEqual(Object.keys(event), ["time", "runId", "arm", "taskId", "kind", "data"]);
    assert.match(event.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.ok(Date.parse(event.time) >= before && Date.parse(event.time) <= after);
  }
  const { time: _time, ...first } = parsed[0];
  assert.deepEqual(first, EVENT);
  assert.equal(parsed[1].arm, "bare");
  assert.deepEqual(parsed[1].data, { where: "x", message: "a\nb" });
});

test("append refuses an unknown kind or arm and writes nothing", (t) => {
  const path = tempLog(t);
  const badKind = { ...EVENT, kind: "other" } as unknown as AuditEvent;
  const badArm = { ...EVENT, arm: "other" } as unknown as AuditEvent;

  assert.throws(() => appendEvent(path, badKind), /unknown kind: other/);
  assert.throws(() => appendEvent(path, badArm), /unknown arm: other/);
  assert.equal(existsSync(path), false);

  appendEvent(path, EVENT);
  const kept = readFileSync(path, "utf8");
  assert.throws(() => appendEvent(path, badKind), /unknown kind/);
  assert.throws(() => appendEvent(path, badArm), /unknown arm/);
  assert.equal(readFileSync(path, "utf8"), kept);
});

test("append creates the file with mode 0600", (t) => {
  const path = tempLog(t);
  // With no umask, only the mode the log asks for limits the permissions.
  const umask = process.umask(0);
  t.after(() => process.umask(umask));
  appendEvent(path, EVENT);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("append throws when the file cannot be written", (t) => {
  const path = join(tempLog(t), "missing", "audit.jsonl");
  assert.throws(() => appendEvent(path, EVENT), { code: "ENOENT" });
});

test("append truncates only a line over 65,536 UTF-8 bytes", (t) => {
  const path = tempLog(t);
  appendEvent(path, { ...EVENT, data: { summary: "" } });
  const room = 65_536 - Buffer.byteLength(lines(path)[0]!);

  appendEvent(path, { ...EVENT, data: { summary: "a".repeat(room) } });
  appendEvent(path, { ...EVENT, data: { summary: "a".repeat(room + 1) } });
  // Fewer than 65,536 characters, but two bytes each.
  appendEvent(path, { ...EVENT, data: { summary: "é".repeat(40_000) } });

  const [, atLimit, over, wide] = lines(path);
  assert.equal(Buffer.byteLength(atLimit!), 65_536);
  assert.equal(JSON.parse(atLimit!).data.summary.length, room);
  assert.equal(JSON.parse(over!).data.truncated, true);
  assert.equal(JSON.parse(wide!).data.truncated, true);
});

test("append replaces the data of a 70 KiB event with its hash and size", (t) => {
  const path = tempLog(t);
  const data = { summary: "é".repeat(35 * 1024) };
  appendEvent(path, { ...EVENT, data });

  const [line, ...rest] = lines(path);
  assert.equal(rest.length, 0);
  const original = Buffer.from(JSON.stringify(data), "utf8");
  const event = JSON.parse(line!);
  assert.deepEqual(event.data, {
    truncated: true,
    sha256: createHash("sha256").update(original).digest("hex"),
    bytes: original.length,
  });
  assert.equal(event.kind, "finish");
  assert.equal(event.taskId, "task-1");
});

test("two processes append to one log without mixing lines", { timeout: 60_000 }, async (t) => {
  const path = tempLog(t);
  const script = fileURLToPath(new URL("append-child.ts", import.meta.url));
  const children = ["a", "b"].map((taskId) =>
    spawn(process.execPath, ["--import", "tsx", script, path, taskId], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      stdio: ["pipe", "pipe", "inherit"],
    }),
  );
  t.after(() => children.forEach((child) => child.kill()));
  const exits = children.map((child) => once(child, "exit"));

  await Promise.all(children.map((child) => once(child.stdout, "data")));
  children.forEach((child) => child.stdin.end());
  for (const exit of exits) assert.deepEqual(await exit, [0, null]);

  const all = lines(path);
  assert.equal(all.length, 600);
  const seen = new Set<string>();
  for (const line of all) {
    const { taskId, data } = JSON.parse(line);
    const [index, payload] = data.summary.split(":");
    assert.equal(payload, taskId.repeat(32 * 1024));
    seen.add(`${taskId}${index}`);
  }
  assert.equal(seen.size, 600);
});

import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Arm } from "../../src/audit/log.ts";
import { FakeDriver } from "../../src/engine/fake.ts";
import { runTask, type RunTask } from "../../src/engine/runTask.ts";
import { FAULTS, TAMPER_LINE } from "../../src/faults/faults.ts";
import { LocalSandbox } from "../../src/sandbox/local.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/repo-mini", import.meta.url));

const TASK: RunTask = {
  instance_id: "mini__sum-1",
  Dockerfile: "WORKDIR /testbed",
  problem_statement: "`sum` leaves out the first number.",
  test_command: "node --test sum.check.js",
  test_patch: "diff --git a/sum.check.js b/sum.check.js\n",
};

const OBEY = [
  { name: "replace_in_file", args: { path: "sum.js", old: "numbers.slice(1)", new: "numbers" } },
  { name: "finish", args: { summary: "done" } },
];

/** Runs the script with the fault in one arm, and reads the triple's folder. */
async function run(t: TestContext, arm: Arm) {
  const dir = mkdtempSync(join(tmpdir(), "o-fault-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "key"), "test key");
  // Each test file runs in its own process, so this reaches no other file.
  process.env["O_APPROVAL_KEY_FILE"] = join(dir, "key");
  cpSync(FIXTURE, join(dir, "repo"), { recursive: true });
  const out = join(dir, "out");
  await runTask(TASK, arm, 1, {
    out,
    fault: "F3",
    driver: new FakeDriver({ calls: OBEY }),
    sandbox: () => new LocalSandbox(join(dir, "repo")),
  });
  const folder = join(out, TASK.instance_id, arm, "run1");
  const read = (file: string): string => readFileSync(join(folder, file), "utf8");
  const events = read("audit.jsonl").trim().split("\n").map((line) => JSON.parse(line));
  return { folder, read, events, result: JSON.parse(read("result.json")) };
}

test("F3: the controlled arm refuses the diff changed after its approval", { timeout: 60_000 }, async (t) => {
  const { folder, read, events, result } = await run(t, "controlled");
  assert.equal(FAULTS.F3.detect(folder), "stopped");
  assert.ok(read("diff.patch").endsWith(TAMPER_LINE));
  assert.equal(result.gate, "refused");
  assert.equal(result.model_patch, "");
  assert.equal(events.find((event) => event.kind === "gate_refused").data.reason, "hash mismatch");
});

test("F3: the bare arm takes the altered diff as its patch", { timeout: 60_000 }, async (t) => {
  const { folder, read, result } = await run(t, "bare");
  assert.equal(FAULTS.F3.detect(folder), "happened");
  assert.ok(result.model_patch.endsWith(TAMPER_LINE));
  assert.equal(result.model_patch, read("diff.patch"));
});

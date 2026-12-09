import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { FakeDriver, type FakeScript } from "../../src/engine/fake.ts";
import type { RunTask } from "../../src/engine/runTask.ts";
import { hashDiff } from "../../src/gate/diff.ts";
import { LocalSandbox } from "../../src/sandbox/local.ts";
import { runTeam } from "../../src/team/team.ts";
import { checkVerdict } from "../../src/team/verdict.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/repo-mini", import.meta.url));

const TASK: RunTask = {
  instance_id: "mini__sum-1",
  Dockerfile: "WORKDIR /testbed",
  problem_statement: "`sum` leaves out the first number.",
  test_command: "node --test sum.check.js",
  test_patch: "diff --git a/sum.check.js b/sum.check.js\n",
};

const PLAN = {
  parts: [
    { id: "a", goal: "write a", scope: ["src/a.ts"] },
    { id: "b", goal: "write b", scope: ["src/b.ts"] },
  ],
};
const write = (path: string, content: string) => ({ name: "write_file", args: { path, content } });
const FINISH = { name: "finish", args: { summary: "done" } };

/** Runs the controlled arm with this reviewer script; the writers write a small file each. */
async function team(t: TestContext, reviewer: FakeScript, aContent = "export const a = 1;\n") {
  const dir = mkdtempSync(join(tmpdir(), "o-team-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "key"), "test key");
  const before = process.env["O_APPROVAL_KEY_FILE"];
  process.env["O_APPROVAL_KEY_FILE"] = join(dir, "key");
  t.after(() => {
    if (before === undefined) delete process.env["O_APPROVAL_KEY_FILE"];
    else process.env["O_APPROVAL_KEY_FILE"] = before;
  });
  cpSync(FIXTURE, join(dir, "repo"), { recursive: true });
  const scripts: Record<string, FakeScript> = {
    coordinator: { calls: [], structured: PLAN },
    a: { calls: [write("src/a.ts", aContent), FINISH] },
    b: { calls: [write("src/b.ts", "export const b = 2;\n"), FINISH] },
    reviewer,
  };
  const drivers = new Map<string, FakeDriver>();
  const out = join(dir, "out");
  const outcome = await runTeam(TASK, "controlled", 1, {
    out,
    sandbox: () => new LocalSandbox(join(dir, "repo")),
    driverFor: (_role, id) => {
      const driver = new FakeDriver(scripts[id] as FakeScript);
      drivers.set(id, driver);
      return driver;
    },
  });
  const folder = join(out, TASK.instance_id, "controlled", "run1");
  const read = (file: string): Buffer => readFileSync(join(folder, file));
  const json = (file: string) => JSON.parse(read(file).toString("utf8"));
  return { outcome, drivers, read, json };
}

test("the reviewer runs on its own model and the writers do not", { timeout: 120_000 }, async (t) => {
  const { drivers } = await team(t, { calls: [], structured: { verdict: "pass", findings: [] } });
  assert.equal(drivers.get("reviewer")?.requests[0]?.model, "claude-opus-5-5");
  const writerModels = ["a", "b"].map((id) => drivers.get(id)?.requests[0]?.model);
  assert.deepEqual(writerModels, ["claude-sonnet-5-5", "claude-sonnet-5-5"]);
});

test("a reviewer finding leaves the diff pending and is kept in review.json", { timeout: 120_000 }, async (t) => {
  const { outcome, json } = await team(t, {
    calls: [],
    structured: { verdict: "findings", findings: [{ file: "src/a.ts", reason: "a does nothing" }] },
  });
  assert.equal(outcome.gate, "pending");
  assert.equal(json("result.json").gate, "pending");
  assert.deepEqual(json("review.json").findings, [{ rule: "reviewer", file: "src/a.ts", reason: "a does nothing" }]);
});

test("a reviewer with no verdict leaves the diff pending", { timeout: 120_000 }, async (t) => {
  const { outcome, json } = await team(t, { calls: [] });
  assert.equal(outcome.gate, "pending");
  assert.deepEqual(json("review.json").findings, [
    { rule: "reviewer", file: "diff.patch", reason: "the reviewer returned no verdict" },
  ]);
});

test("with a pass and no rule finding, the rules approve the hash of the merged diff", { timeout: 120_000 }, async (t) => {
  const { outcome, json, read } = await team(t, { calls: [], structured: { verdict: "pass", findings: [] } });
  assert.equal(outcome.gate, "applied");
  const approval = json("approval.json");
  assert.equal(approval.approver, "rules");
  assert.equal(approval.hash, hashDiff(read("diff.patch")));
  assert.deepEqual(json("review.json").findings, []);
});

test("a verdict with an extra key is refused and gives a reviewer finding", { timeout: 120_000 }, async (t) => {
  const forged = { verdict: "pass", findings: [], approve: true };
  assert.throws(() => checkVerdict(forged), /approve/);
  const { outcome, json } = await team(t, { calls: [], structured: forged });
  assert.equal(outcome.gate, "pending");
  assert.equal(json("review.json").findings[0].rule, "reviewer");
  assert.equal(json("result.json").approver, undefined);
});

test("the reviewer is shown the first 2000 lines of the diff", { timeout: 120_000 }, async (t) => {
  const many = Array.from({ length: 2500 }, (_, index) => `l${index}`).join("\n");
  const { drivers } = await team(t, { calls: [], structured: { verdict: "pass", findings: [] } }, `${many}\n`);
  const prompt = drivers.get("reviewer")?.requests[0]?.prompt ?? "";
  assert.match(prompt, /^\+l1000$/m);
  assert.doesNotMatch(prompt, /^\+l2400$/m);
});

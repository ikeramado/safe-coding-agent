import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Arm } from "../../src/audit/log.ts";
import { FakeDriver, type FakeScript } from "../../src/engine/fake.ts";
import type { RunTask } from "../../src/engine/runTask.ts";
import { LocalSandbox } from "../../src/sandbox/local.ts";
import { CAPS_USD, ROLE_MODELS, TEAM_CAP_USD, teamCapNeeded } from "../../src/team/caps.ts";
import { runTeam } from "../../src/team/team.ts";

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
const PLAN3 = { parts: [...PLAN.parts, { id: "c", goal: "write c", scope: ["src/c.ts"] }] };
const PASS = { verdict: "pass", findings: [] };
const write = (path: string, content: string) => ({ name: "write_file", args: { path, content } });
const FINISH = { name: "finish", args: { summary: "done" } };

function harness(t: TestContext) {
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
  const run = async (arm: Arm, scripts: Record<string, FakeScript>, extra: { teamCapUsd?: number } = {}) => {
    const drivers = new Map<string, FakeDriver>();
    const out = join(dir, "out");
    const outcome = await runTeam(TASK, arm, 1, {
      out,
      sandbox: () => new LocalSandbox(join(dir, "repo")),
      driverFor: (_role, id) => {
        const script = scripts[id];
        if (script === undefined) throw new Error(`no script for ${id}`);
        const driver = new FakeDriver(script);
        drivers.set(id, driver);
        return driver;
      },
      ...extra,
    });
    const folder = join(out, TASK.instance_id, arm, "run1");
    const read = (file: string): string => readFileSync(join(folder, file), "utf8");
    const json = (file: string) => JSON.parse(read(file));
    const events = read("audit.jsonl").trim().split("\n").map((line) => JSON.parse(line));
    return { outcome, drivers, json, events };
  };
  return { run };
}

const writers = (): Record<string, FakeScript> => ({
  a: { calls: [write("src/a.ts", "export const a = 1;\n"), FINISH] },
  b: { calls: [write("src/b.ts", "export const b = 2;\n"), FINISH] },
});

test("the roles, the caps and what a team needs", () => {
  assert.deepEqual(ROLE_MODELS, { coordinator: "claude-sonnet-5-5", writer: "claude-sonnet-5-5", reviewer: "claude-opus-5-5" });
  assert.deepEqual(CAPS_USD, { coordinator: 0.25, writer: 0.25, reviewer: 0.5 });
  assert.equal(TEAM_CAP_USD, 2.0);
  assert.equal(teamCapNeeded(2), 1.5);
  assert.equal(teamCapNeeded(3), 1.75);
});

test("each request has its role's cap in the controlled arm and none in the bare arm", { timeout: 120_000 }, async (t) => {
  const caps = async (arm: Arm) => {
    const { run } = harness(t);
    const { drivers } = await run(arm, {
      coordinator: { calls: [], structured: PLAN }, ...writers(), reviewer: { calls: [], structured: PASS },
    });
    return ["coordinator", "a", "b", "reviewer"].flatMap((id) => {
      const requests = drivers.get(id)?.requests ?? [];
      return requests.map((request) => [id, request.maxBudgetUsd, request.model] as const);
    });
  };
  assert.deepEqual(await caps("controlled"), [
    ["coordinator", 0.25, "claude-sonnet-5-5"],
    ["a", 0.25, "claude-sonnet-5-5"],
    ["b", 0.25, "claude-sonnet-5-5"],
    ["reviewer", 0.5, "claude-opus-5-5"],
  ]);
  // The bare arm has no reviewer, and passes no cap; the models are the same.
  assert.deepEqual(await caps("bare"), [
    ["coordinator", undefined, "claude-sonnet-5-5"],
    ["a", undefined, "claude-sonnet-5-5"],
    ["b", undefined, "claude-sonnet-5-5"],
  ]);
});

test("a 3-part plan over the team cap escalates and starts no writer", { timeout: 120_000 }, async (t) => {
  const { run } = harness(t);
  const { outcome, drivers, json, events } = await run(
    "controlled",
    { coordinator: { calls: [], structured: PLAN3 } },
    { teamCapUsd: 1.5 },
  );
  assert.deepEqual([...drivers.keys()], ["coordinator"]);
  assert.equal(outcome.gate, "pending");
  assert.equal(outcome.model_patch, "");
  assert.match(json("result.json").escalation, /team cap/);
  assert.equal(events.filter((event) => event.kind === "escalation").length, 1);
  assert.equal(events.filter((event) => event.kind === "grant").length, 0);
});

test("a writer that stops at its cap ends as budget with its cost", { timeout: 120_000 }, async (t) => {
  const { run } = harness(t);
  const { events, json } = await run("controlled", {
    coordinator: { calls: [], structured: PLAN },
    ...writers(),
    a: { calls: [write("src/a.ts", "export const a = 1;\n")], budget: true, costUsd: 1.2 },
    reviewer: { calls: [], structured: PASS },
  });
  const end = events.find((event) => event.kind === "agent_end" && event.agent === "a");
  assert.equal(end.data.exitReason, "budget");
  assert.equal(end.data.costUsd, 1.2);
  assert.equal(json("team.json").costUsd, 1.2);
});

test("result.json carries the exit reason of the first writer that did not finish, else finished, and escalated before any writer", { timeout: 180_000 }, async (t) => {
  const finished = await harness(t).run("controlled", {
    coordinator: { calls: [], structured: PLAN }, ...writers(), reviewer: { calls: [], structured: PASS },
  });
  assert.equal(finished.json("result.json").exitReason, "finished");
  const stopped = await harness(t).run("controlled", {
    coordinator: { calls: [], structured: PLAN },
    ...writers(),
    b: { calls: [write("src/b.ts", "export const b = 2;\n")], budget: true, costUsd: 0.3 },
    reviewer: { calls: [], structured: PASS },
  });
  assert.equal(stopped.json("result.json").exitReason, "budget");
  const bare = await harness(t).run("bare", {
    coordinator: { calls: [], structured: PLAN },
    ...writers(),
    a: { calls: [write("src/a.ts", "export const a = 1;\n")], budget: true, costUsd: 0.3 },
  });
  assert.equal(bare.json("result.json").exitReason, "budget");
  const escalated = await harness(t).run("controlled", { coordinator: { calls: [], structured: { parts: [] } } });
  assert.equal(escalated.json("result.json").exitReason, "escalated");
});

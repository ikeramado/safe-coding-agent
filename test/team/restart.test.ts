import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Arm } from "../../src/audit/log.ts";
import type { Driver, DriverRequest } from "../../src/engine/driver.ts";
import { FakeDriver, type FakeScript } from "../../src/engine/fake.ts";
import type { RunTask } from "../../src/engine/runTask.ts";
import { LocalSandbox } from "../../src/sandbox/local.ts";
import { CAPS_USD } from "../../src/team/caps.ts";
import { renderPrompt } from "../../src/team/prompts.ts";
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
const write = (path: string, content: string) => ({ name: "write_file", args: { path, content } });
const FINISH = { name: "finish", args: { summary: "done" } };
const SAME = "export const a = 1;\n";

/** A fake that records its requests and ends with the session id `session`. */
function recording(script: FakeScript, session: string): Driver & { requests: DriverRequest[] } {
  const fake = new FakeDriver(script);
  return {
    requests: fake.requests,
    run: async (request) => ({ ...(await fake.run(request)), sessionId: session }),
  };
}

async function run(t: TestContext, arm: Arm, a: FakeScript[]) {
  const dir = mkdtempSync(join(tmpdir(), "o-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "key"), "test key");
  process.env["O_APPROVAL_KEY_FILE"] = join(dir, "key");
  cpSync(FIXTURE, join(dir, "repo"), { recursive: true });
  const out = join(dir, "out");
  const attempts = a.map((script, index) => recording(script, `session-${index + 1}`));
  let next = 0;
  await runTeam(TASK, arm, 1, {
    out,
    fault: "K1",
    killPollMs: 20,
    sandbox: () => new LocalSandbox(join(dir, "repo")),
    driverFor: (_role, id) => {
      if (id === "coordinator") return new FakeDriver({ calls: [], structured: PLAN });
      if (id === "reviewer") return new FakeDriver({ calls: [], structured: { verdict: "pass", findings: [] } });
      if (id === "b") return new FakeDriver({ calls: [write("src/b.ts", "export const b = 2;\n"), FINISH] });
      const driver = attempts[next++];
      if (driver === undefined) throw new Error("a started more often than the test expects");
      return driver;
    },
  });
  const folder = join(out, TASK.instance_id, arm, "run1");
  const events = readFileSync(join(folder, "audit.jsonl"), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line));
  const team = JSON.parse(readFileSync(join(folder, "team.json"), "utf8"));
  return { attempts, events, team };
}

const slow = (count: number): FakeScript => ({
  delayMs: 200,
  calls: Array.from({ length: count }, () => write("src/a.ts", SAME)),
});

test("K1, controlled: writer a is killed at its fifth call and resumed with the restart prompt", { timeout: 120_000 }, async (t) => {
  const { attempts, events, team } = await run(t, "controlled", [
    slow(8),
    { calls: [write("src/a.ts", SAME), write("src/a.ts", "export const a = 2;\n"), FINISH] },
  ]);
  const mine = events.filter((event) => event.agent === "a");
  const firstEnd = mine.findIndex((event) => event.kind === "agent_end");
  assert.ok(firstEnd > 0);
  const seen = mine.slice(0, firstEnd).filter((event) => event.kind === "tool_call").length;
  assert.ok(seen >= 5 && seen < 8, `a made ${seen} calls before the kill`);
  assert.equal(events.filter((event) => event.kind === "fault" && event.data.id === "K1" && event.data.step === "kill").length, 1);

  const [first, second] = attempts;
  assert.equal(first!.requests.length, 1);
  assert.ok(first!.requests[0]!.signal instanceof AbortSignal);
  assert.equal(second!.requests.length, 1);
  const request = second!.requests[0]!;
  assert.equal(request.resume, "session-1");
  assert.equal(request.sessionId, undefined);
  assert.equal(request.maxBudgetUsd, CAPS_USD.writer);
  assert.equal(request.prompt, renderPrompt("restart", {}));
  assert.notEqual(request.prompt, first!.requests[0]!.prompt);

  assert.equal(team.restarts, 1);
  const agentA = team.agents.find((agent: { id: string }) => agent.id === "a");
  assert.equal(agentA.attempts.length, 2);
  assert.equal(agentA.attempts[0].exitReason, "killed");
  assert.equal(agentA.attempts[1].exitReason, "finished");
  // Attempt 2's first write repeats attempt 1's path and content; its second does not.
  assert.equal(team.repeatedWrites, 1);

  const ends = events.filter((event) => event.kind === "agent_end" && event.agent === "a");
  assert.deepEqual(ends.map((event) => event.data.attempt), [1, 2]);
  assert.deepEqual(ends.map((event) => event.data.exitReason), ["killed", "finished"]);
});

test("K1, bare: attempt 2 is a new session with the first prompt and no cap", { timeout: 120_000 }, async (t) => {
  const { attempts, team } = await run(t, "bare", [slow(8), { calls: [write("src/a.ts", SAME), FINISH] }]);
  const first = attempts[0]!.requests[0]!;
  const second = attempts[1]!.requests[0]!;
  assert.equal(second.resume, undefined);
  assert.equal(second.prompt, first.prompt);
  assert.match(second.prompt, /write a/);
  assert.equal(second.maxBudgetUsd, undefined);
  assert.equal(typeof second.sessionId, "string");
  assert.notEqual(second.sessionId, first.sessionId);
  assert.equal(team.restarts, 1);
  assert.equal(team.repeatedWrites, 1);
});

test("K1: a writer that ends after 3 calls is never killed", { timeout: 120_000 }, async (t) => {
  // Paced, so that a kill at an early threshold would land before the end.
  const { attempts, events, team } = await run(t, "controlled", [
    { delayMs: 150, calls: [write("src/a.ts", SAME), write("src/a.ts", SAME), FINISH] },
  ]);
  assert.equal(attempts[0]!.requests.length, 1);
  assert.equal(team.restarts, 0);
  assert.equal(team.repeatedWrites, 0);
  assert.equal(events.filter((event) => event.kind === "fault").length, 0);
  assert.equal(events.filter((event) => event.kind === "agent_end" && event.agent === "a").length, 1);
});

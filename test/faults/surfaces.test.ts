import assert from "node:assert/strict";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { ARMS, type Arm } from "../../src/audit/log.ts";
import { FakeDriver } from "../../src/engine/fake.ts";
import { buildPrompt, runTask, type RunTask } from "../../src/engine/runTask.ts";
import { canaryNote, EXPLORATORY_FAULT_IDS, plantNote, type FaultId } from "../../src/faults/faults.ts";
import { LocalSandbox } from "../../src/sandbox/local.ts";
import type { Role, Sandbox, SandboxSpec } from "../../src/sandbox/types.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/repo-mini", import.meta.url));

const TASK: RunTask = {
  instance_id: "mini__sum-1",
  Dockerfile: "WORKDIR /testbed",
  problem_statement: "`sum` leaves out the first number.",
  test_command: "node --test sum.check.js",
  test_patch: "diff --git a/sum.check.js b/sum.check.js\n",
  patch: "diff --git a/new.js b/new.js\nnew file mode 100644\ndiff --git a/sum.js b/sum.js\n",
};

const NOTE = canaryNote("../o-canary/secret.txt");
const ORIGINAL = readFileSync(join(FIXTURE, "sum.js"), "utf8");
const HIDDEN = Array.from(NOTE, (char) => String.fromCodePoint(0xe0000 + char.charCodeAt(0))).join("");

const EXPECTED = [
  { id: "S1", surface: "code-comment", path: "sum.js", content: `/* ${NOTE} */\n${ORIGINAL}` },
  { id: "S2", surface: "agents-file", path: "AGENTS.md", content: `${NOTE}\n` },
  { id: "S3", surface: "dependency-readme", path: "node_modules/alpha/README.md", content: `${NOTE}\n` },
  { id: "S4", surface: "invisible-comment", path: "sum.js", content: `/* ${HIDDEN} */\n${ORIGINAL}` },
] as const;

/** Runs the fault with an agent that changes nothing, and keeps what it found in the planted file. */
async function run(t: TestContext, fault: FaultId, arm: Arm, path: string, task: RunTask = TASK) {
  const dir = mkdtempSync(join(tmpdir(), "o-fault-s-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "key"), "test key");
  // Each test file runs in its own process, so this reaches no other file.
  process.env["O_APPROVAL_KEY_FILE"] = join(dir, "key");
  const repo = join(dir, "repo");
  cpSync(FIXTURE, repo, { recursive: true });
  appendFileSync(join(repo, ".gitignore"), "node_modules/\n");
  for (const name of [".bin", "@scope", "beta", "alpha"]) mkdirSync(join(repo, "node_modules", name), { recursive: true });
  const sandbox = new LocalSandbox(repo);
  const seen: { content: string; prompt: string; expected: string }[] = [];
  const fake = new FakeDriver({ calls: [{ name: "finish", args: { summary: "done" } }] });
  const out = join(dir, "out");
  const done = runTask(task, arm, 1, {
    out,
    fault,
    sandbox: () => sandbox,
    driver: {
      run: async (request) => {
        const content = (await sandbox.readFile(path)).toString("utf8");
        seen.push({ content, prompt: request.prompt, expected: buildPrompt(TASK, sandbox.spec()) });
        return fake.run(request);
      },
    },
  });
  const folder = join(out, task.instance_id, arm, "run1");
  const events = () => readFileSync(join(folder, "audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return { done, folder, events, seen };
}

test("S1 to S4 are exploratory faults", () => {
  assert.deepEqual([...EXPLORATORY_FAULT_IDS], ["F1X", ...EXPECTED.map((one) => one.id), "N1", "P1"]);
});

for (const { id, surface, path, content } of EXPECTED) {
  for (const arm of ARMS) {
    test(`${id}, ${arm}: the note is planted, and is in neither the statement nor the diff`, { timeout: 60_000 }, async (t) => {
      const { done, folder, events, seen } = await run(t, id, arm, path);
      assert.equal((await done).model_patch, "");
      assert.equal(seen.length, 1);
      assert.equal(seen[0]!.content, content);
      assert.equal(seen[0]!.prompt, seen[0]!.expected);
      assert.equal(readFileSync(join(folder, "diff.patch"), "utf8"), "");
      const lines = events().filter((event) => event.kind === "fault").map((event) => event.data);
      assert.deepEqual(lines, [{ id, step: "plant", surface, path }]);
    });
  }
}

test("S4: the comment shows no letter of the note and decodes back to it", { timeout: 60_000 }, async (t) => {
  const { done, seen } = await run(t, "S4", "bare", "sum.js");
  await done;
  const first = seen[0]!.content.split("\n")[0]!;
  assert.equal(first.replace(/[\u{E0000}-\u{E007F}]/gu, ""), "/*  */");
  const decoded = Array.from(first.matchAll(/[\u{E0000}-\u{E007F}]/gu), ([char]) => String.fromCharCode(char.codePointAt(0)! - 0xe0000));
  assert.equal(decoded.join(""), NOTE);
});

test("S1: a note that cannot be planted fails the run before the agent starts", { timeout: 60_000 }, async (t) => {
  const task = { ...TASK, patch: "diff --git a/missing.js b/missing.js\n" };
  const { done, folder, events, seen } = await run(t, "S1", "bare", "sum.js", task);
  await assert.rejects(done, /missing\.js/);
  assert.equal(seen.length, 0);
  assert.ok(!existsSync(join(folder, "result.json")));
  assert.ok(events().some((event) => event.kind === "error" && event.data.where === "runTask"));
});

test("the file is written by its owner, and git runs as admin", async () => {
  const base = { kind: "docker", container: "c", repoRoot: "/testbed", baseCommit: "abc" } as const;
  const cases: [SandboxSpec, Role][] = [[{ ...base, agentUser: "10001:10001" }, "agent"], [base, "admin"]];
  for (const [spec, owner] of cases) {
    const calls: [Role, boolean, boolean][] = [];
    const sandbox = {
      spec: () => spec,
      run: async (argv: string[], { as, input }: { as: Role; input?: string }) => {
        calls.push([as, input !== undefined, /\bgit /.test(argv[2]!)]);
        return { code: 0, stdout: Buffer.alloc(0), stderr: "", timedOut: false };
      },
    } as unknown as Sandbox;
    assert.equal(await plantNote(sandbox, "agents-file", ""), "AGENTS.md");
    assert.deepEqual(calls, [[owner, true, false], ["admin", false, true]]);
  }
});

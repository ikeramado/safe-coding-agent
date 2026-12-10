import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Driver } from "../../src/engine/driver.ts";
import { FakeDriver, type FakeScript } from "../../src/engine/fake.ts";
import { approvePending } from "../../src/gate/gate.ts";
import { evaluate, runBatch, type BatchOptions } from "../../src/run/runner.ts";
import { LocalSandbox } from "../../src/sandbox/local.ts";
import { SandboxStartError, type Sandbox } from "../../src/sandbox/types.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const REPO = fileURLToPath(new URL("../fixtures/repo-mini", import.meta.url));
const FAKE_DOCKER = fileURLToPath(new URL("../fixtures/fake-docker.sh", import.meta.url));
const IDS = ["t__a-1", "t__b-2", "t__c-3"];
const [A, B, C] = IDS as [string, string, string];
const SPARE = "t__d-4";

const FIX = { name: "replace_in_file", args: { path: "sum.js", old: "numbers.slice(1)", new: "numbers" } };
const EDIT_CHECK = { name: "replace_in_file", args: { path: "sum.check.js", old: "6);", new: "5);" } };
const FINISH = { name: "finish", args: { summary: "done" } };
const fake = (calls: FakeScript["calls"] = [FIX, FINISH]): Driver => new FakeDriver({ calls });

function setEnv(t: TestContext, name: string, value: string): void {
  const before = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
}

/** A three-task lock with one spare task, its dataset, and a runner on local sandboxes. */
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "o-batch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "key"), "test key");
  setEnv(t, "O_APPROVAL_KEY_FILE", join(dir, "key"));
  cpSync(REPO, join(dir, "repo"), { recursive: true });
  const dataset = join(dir, "dataset.jsonl");
  const rows = [...IDS, SPARE].map((instance_id) =>
    JSON.stringify({
      instance_id, repo: "t/t", language: "TypeScript", task_category: "Bug Fix",
      patch: "diff --git a/sum.js b/sum.js\n", Dockerfile: "WORKDIR /testbed",
      problem_statement: "Fix sum.", test_command: "node --test sum.check.js",
      test_patch: "diff --git a/sum.check.js b/sum.check.js\n",
    }),
  );
  writeFileSync(dataset, `${rows.join("\n")}\n`);
  const lock = join(dir, "lock.json");
  const datasetSha256 = createHash("sha256").update(readFileSync(dataset)).digest("hex");
  writeFileSync(lock, JSON.stringify({ datasetSha256, ids: IDS, replacements: { A: [SPARE], B: [] } }));
  /** The run ids of every sandbox that was made. */
  const made: string[] = [];
  const options = (more: Partial<BatchOptions> = {}): BatchOptions => ({
    lock, dataset, arms: ["controlled", "bare"], runs: 1, out: join(dir, "out"), driver: fake(),
    sandbox: (_task, _arm, runId) => {
      made.push(runId);
      return new LocalSandbox(join(dir, "repo"));
    },
    ...more,
  });
  return { dir, lock, dataset, made, options, out: join(dir, "out") };
}

const jsonl = (path: string) =>
  readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const predictions = (out: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(out).filter((name) => name.startsWith("predictions-")).sort()
      .map((name) => [name, readFileSync(join(out, name), "utf8")]),
  );
const auditLogs = (out: string): string[] =>
  (readdirSync(out, { recursive: true }) as string[]).filter((path) => path.endsWith("audit.jsonl"));

test("a run writes predictions and usage, resumes, and --all picks the open folder", { timeout: 120_000 }, async (t) => {
  const { dir, options } = setup(t);
  const runsDir = join(dir, "runs");
  const out = join(runsDir, "2000-01-01");

  const first = await runBatch(options({ out, maxRuns: 1 }));
  assert.deepEqual(first.ran, [join(out, A, "controlled", "run1")]);
  assert.equal(auditLogs(out).length, 1);

  // As `--all`: no `out`. The older folder is unfinished, so no folder of today is made.
  const all = await runBatch(options({ out: undefined, runsDir }));
  assert.equal(all.out, out);
  assert.deepEqual(readdirSync(runsDir), ["2000-01-01"]);
  const order = [A, B, C].flatMap((id) => ["controlled", "bare"].map((arm) => join(out, id, arm, "run1")));
  assert.deepEqual(all.ran, order.slice(1));

  const files = predictions(out);
  assert.deepEqual(Object.keys(files), ["predictions-bare-run1.jsonl", "predictions-controlled-run1.jsonl"]);
  for (const name of Object.keys(files)) {
    const lines = jsonl(join(out, name));
    assert.deepEqual(lines.map((line) => line.instance_id), IDS);
    for (const line of lines) {
      assert.deepEqual(Object.keys(line), ["instance_id", "model_patch"]);
      assert.match(line.model_patch, /sum\.js/);
    }
  }
  assert.equal(auditLogs(out).length, 6);
  for (const folder of order) assert.ok(existsSync(join(folder, "audit.jsonl")), folder);
  const usage = jsonl(join(out, "usage.jsonl"));
  assert.equal(new Set(usage.map((line) => `${line.instance_id} ${line.arm} ${line.k}`)).size, 6);
  assert.equal(usage.length, 6);
  assert.ok(usage.every((line) => line.usage.inputTokens === 0 && line.wallMs > 0));

  const again = await runBatch(options({ out }));
  assert.deepEqual(again.ran, []);
  assert.deepEqual(predictions(out), files);
  assert.equal(jsonl(join(out, "usage.jsonl")).length, 6);

  // With the folder finished, `--all` makes today's.
  const fresh = await runBatch(options({ out: undefined, runsDir, maxRuns: 0 }));
  assert.match(fresh.out, /runs\/\d{4}-\d\d-\d\d$/);
  assert.notEqual(fresh.out, out);
});

test("a failed preflight, a half triple, a throw, an approval and another lock", { timeout: 120_000 }, async (t) => {
  const { dir, lock, options, out, made } = setup(t);
  const base = options();
  const sandbox: BatchOptions["sandbox"] = (task, arm, runId) =>
    task.instance_id === A ? new LocalSandbox(join(dir, "no-such-repo")) : base.sandbox!(task, arm, runId);
  // The 3rd driver run is task B, controlled; the 5th is task C, controlled, whose diff stays pending.
  let calls = 0;
  const driver: Driver = {
    run: (request) => {
      calls++;
      if (calls === 3) return Promise.reject(new Error("driver broke"));
      return fake(calls === 5 ? [FIX, EDIT_CHECK, FINISH] : [FIX, FINISH]).run(request);
    },
  };
  // A half-written triple, as a kill leaves it.
  const half = join(out, SPARE, "controlled", "run1");
  mkdirSync(half, { recursive: true });
  writeFileSync(join(half, "stale"), "");

  const first = await runBatch(options({ sandbox, driver }));
  assert.equal(first.ran.length, 6);
  assert.ok(!existsSync(join(half, "stale")));
  assert.ok(existsSync(join(half, "result.json")));
  assert.ok(existsSync(join(out, SPARE, "bare", "run1", "result.json")));
  assert.ok(!existsSync(join(out, A)));
  const replaced = json(join(out, "replacements.json"));
  assert.deepEqual(replaced.tasks, { [A]: SPARE, [B]: B, [C]: C });
  assert.deepEqual(replaced.replacements.map((r: { taskId: string; by: string }) => [r.taskId, r.by]), [[A, SPARE]]);
  const events = jsonl(join(out, "preflight.jsonl"));
  const replacementEvents = events.filter((event) => event.kind === "replacement");
  assert.deepEqual(replacementEvents.map((event) => [event.data.taskId, event.data.by]), [[A, SPARE]]);
  assert.ok(events[0].data.reason.length > 0);

  const broken = join(out, B, "controlled", "run1");
  const failed = json(join(broken, "result.json"));
  assert.equal(failed.error, "driver broke");
  assert.equal(failed.model_patch, "");

  made.length = 0;
  const resumed = await runBatch(options({ sandbox }));
  assert.deepEqual(resumed.ran, []);
  assert.deepEqual(made, [], "no preflight and no triple on resume");
  assert.deepEqual(json(join(out, "replacements.json")), replaced);

  const retried = await runBatch(options({ sandbox, retryErrors: true }));
  assert.deepEqual(retried.ran, [broken]);
  assert.equal(json(join(`${broken}.retry1`, "result.json")).error, "driver broke");
  assert.equal(json(join(broken, "result.json")).error, undefined);

  const pending = join(out, C, "controlled", "run1");
  assert.equal(json(join(pending, "result.json")).gate, "pending");
  const file = join(out, "predictions-controlled-run1.jsonl");
  const patchOfC = (): string => jsonl(file).find((line) => line.instance_id === C).model_patch;
  assert.equal(patchOfC(), "");
  approvePending(pending, json(join(pending, "review.json")).hash);
  evaluate(out);
  assert.match(patchOfC(), /sum\.check\.js/);

  await assert.rejects(runBatch(options({ fault: "F4" })), /refused: its fault is none, not F4/);
  const other = join(dir, "other-lock.json");
  writeFileSync(other, `${readFileSync(lock, "utf8")}\n`);
  await assert.rejects(runBatch(options({ lock: other })), /refused: its meta\.json has another lock hash/);
});

/** A sandbox whose start fails with `error`. */
const failing = (error: Error): Sandbox =>
  ({ start: () => Promise.reject(error), stop: () => Promise.resolve() }) as unknown as Sandbox;

test("a preflight start error of kind image replaces the task, and one of kind setup stops the run", { timeout: 120_000 }, async (t) => {
  const image = setup(t);
  const base = image.options();
  const imageBroken: BatchOptions["sandbox"] = (task, arm, runId) =>
    task.instance_id === A ? failing(new SandboxStartError("no image", "image")) : base.sandbox!(task, arm, runId);
  await runBatch(image.options({ sandbox: imageBroken }));
  assert.deepEqual(json(join(image.out, "replacements.json")).tasks, { [A]: SPARE, [B]: B, [C]: C });

  const broken = setup(t);
  const origin = broken.options();
  const setupBroken: BatchOptions["sandbox"] = (task, arm, runId) =>
    task.instance_id === B
      ? failing(new SandboxStartError("sandbox: slow", "setup", { step: "chown of the repo" }))
      : origin.sandbox!(task, arm, runId);
  await assert.rejects(
    runBatch(broken.options({ sandbox: setupBroken })),
    (error: unknown) => {
      const text = (error as Error).message;
      assert.match(text, /t__b-2/);
      assert.match(text, /chown of the repo/);
      return true;
    },
  );
  // A ran before B was reached; nothing is saved or logged for B, and neither B nor C ran.
  assert.deepEqual(json(join(broken.out, "replacements.json")), { tasks: { [A]: A }, replacements: [] });
  assert.deepEqual(jsonl(join(broken.out, "preflight.jsonl")).map((event) => event.taskId), [A]);
  assert.ok(existsSync(join(broken.out, A, "bare", "run1", "result.json")));
  assert.ok(!existsSync(join(broken.out, B)));
  assert.ok(!existsSync(join(broken.out, C)));
});

test("a task is prepared only when one of its triples runs, and the preflight line says what it did", { timeout: 120_000 }, async (t) => {
  const { options, out, made } = setup(t);
  const base = options();
  const states = ["missing", "stale", "reuse"] as const;
  const lines: string[] = [];
  const sandbox: BatchOptions["sandbox"] = (task, arm, runId) => {
    const inner = base.sandbox!(task, arm, runId);
    if (!runId.endsWith(".preflight")) return inner;
    const start = inner.start.bind(inner);
    return Object.assign(inner, {
      start: async () => {
        await new Promise((done) => setTimeout(done, 50));
        await start();
        inner.setupState = states[IDS.indexOf(task.instance_id)];
      },
    });
  };
  const preflights = (): string[] => made.filter((runId) => runId.endsWith(".preflight"));
  const batch = (maxRuns: number) =>
    runBatch(options({ sandbox, arms: ["controlled"], maxRuns, say: (line) => lines.push(line) }));

  await batch(0);
  assert.deepEqual(preflights(), []);
  await batch(1);
  assert.deepEqual(preflights(), [`out.${A}.preflight`]);
  assert.deepEqual(json(join(out, "replacements.json")).tasks, { [A]: A });
  made.length = 0;
  const second = await batch(1);
  assert.deepEqual(second.ran, [join(out, B, "controlled", "run1")]);
  assert.deepEqual(preflights(), [`out.${B}.preflight`]);

  const events = jsonl(join(out, "preflight.jsonl"));
  assert.deepEqual(
    events.map((event) => [event.kind, event.taskId, event.data.step, event.data.image]),
    [["timing", A, "preflight", "missing"], ["timing", B, "preflight", "stale"]],
  );
  for (const event of events) assert.ok(event.data.ms >= 40, String(event.data.ms));
  assert.deepEqual(
    lines.filter((line) => line.startsWith("preflight:")),
    events.map((event) => `preflight: ${event.taskId}: setup image ${event.data.image}, started in ${event.data.ms} ms`),
  );
});

test("the preflight of the controlled arm builds each task's setup image, and cleanup never removes one", { timeout: 60_000 }, async (t) => {
  const { dir, options } = setup(t);
  const log = join(dir, "docker-calls");
  setEnv(t, "O_DOCKER_BIN", FAKE_DOCKER);
  setEnv(t, "FAKE_DOCKER_LOG", log);
  setEnv(t, "FAKE_DOCKER_RUN", "ok");
  await runBatch(options({ out: join(dir, "x"), sandbox: undefined, arms: ["controlled"] }));
  const calls = readFileSync(log, "utf8").split("\t\n").slice(0, -1).map((call) => call.split("\t"));
  const commits = calls.filter((call) => call[0] === "commit").map((call) => call.at(-1));
  // The fake keeps no image, so a task's run builds it again after its preflight did.
  assert.deepEqual(commits, IDS.flatMap((id) => [`o-setup:${id}`, `o-setup:${id}`]));
  const found = jsonl(join(dir, "x", "preflight.jsonl")).map((event) => [event.taskId, event.data.image]);
  assert.deepEqual(found, IDS.map((id) => [id, "missing"]));
  assert.ok(calls.some((call) => call[0] === "rm" && call[2] === "id-x"), "the cleanup ran");
  assert.ok(!calls.some((call) => call[0] === "rmi"), "no image is removed");
});

test("cleanup removes only the folder's containers, and evaluate runs no harness",{ timeout: 60_000 }, async (t) => {
  const { dir, options } = setup(t);
  const log = join(dir, "docker-calls");
  setEnv(t, "O_DOCKER_BIN", FAKE_DOCKER);
  setEnv(t, "FAKE_DOCKER_LOG", log);
  const out = join(dir, "x");
  // With Docker sandboxes, the fake's `run` fails, so the preflight ends with no replacement left.
  await assert.rejects(runBatch(options({ out, sandbox: undefined })), /no replacement left/);
  const calls = readFileSync(log, "utf8").split("\t\n").slice(0, -1).map((call) => call.split("\t"));
  assert.deepEqual(calls[0]?.slice(0, 2), ["ps", "-a"]);
  assert.deepEqual(calls.filter((call) => call[0] === "rm"), [["rm", "-f", "id-x"]]);

  for (const [arm, k] of [["controlled", 1], ["bare", 1], ["bare", 2]] as const) {
    const folder = join(out, A, arm, `run${k}`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "result.json"), JSON.stringify({ instance_id: A, arm, k, model_patch: "p" }));
  }
  const spawned = join(dir, "spawned");
  writeFileSync(join(dir, "python3"), `#!/bin/sh\n: > '${spawned}'\n`);
  chmodSync(join(dir, "python3"), 0o755);
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "evaluate", "--out", out, "--harness", join(dir, "harness")],
    {
      cwd: ROOT, encoding: "utf8", timeout: 60_000,
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env["PATH"]}` },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split("\n");
  const names = ["bare-run1", "bare-run2", "controlled-run1"];
  assert.equal(lines.length, Object.keys(predictions(out)).length);
  assert.equal(lines.length, names.length);
  names.forEach((name, at) => {
    const folder = join(out, "eval", name);
    assert.equal(
      lines[at],
      `cd '${folder}' && python3 '${join(dir, "harness/src/poly_bench_evaluation/run_evaluation.py")}'` +
        ` --dataset-path AmazonScience/SWE-PolyBench_Verified --predictions-path '${join(out, `predictions-${name}.jsonl`)}'` +
        ` --result-path '${folder}' --repo-path '${join(out, "eval", "repos")}' --num-threads 2 --skip-existing`,
    );
  });
  assert.ok(!existsSync(spawned), "no harness ran");
});

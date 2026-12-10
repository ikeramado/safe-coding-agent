import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Driver } from "../../src/engine/driver.ts";
import { FakeDriver, type FakeScript } from "../../src/engine/fake.ts";
import { runBatch, type BatchOptions } from "../../src/run/runner.ts";
import { LocalSandbox } from "../../src/sandbox/local.ts";

const REPO = fileURLToPath(new URL("../fixtures/repo-mini", import.meta.url));
const IDS = ["t__a-1", "t__b-2"];
const [A, B] = IDS as [string, string];
const SPARE = "t__d-4";

const PLAN = {
  parts: [
    { id: "a", goal: "write a", scope: ["src/a.ts"] },
    { id: "b", goal: "write b", scope: ["src/b.ts"] },
  ],
};
const write = (path: string, content: string) => ({ name: "write_file", args: { path, content } });
const FINISH = { name: "finish", args: { summary: "done" } };
const COST = 0.25;

/** One fake agent for each role and id; every attempt costs `COST`. */
function driverFor(_role: string, id: string): Driver {
  const scripts: Record<string, FakeScript> = {
    coordinator: { calls: [], structured: PLAN, costUsd: COST },
    a: { calls: [write("src/a.ts", "export const a = 1;\n"), FINISH], costUsd: COST },
    b: { calls: [write("src/b.ts", "export const b = 2;\n"), FINISH], costUsd: COST },
    reviewer: { calls: [], structured: { verdict: "pass", findings: [] }, costUsd: COST },
  };
  const script = scripts[id];
  if (script === undefined) throw new Error(`no script for ${id}`);
  return new FakeDriver(script);
}

/** A team lock of 2 tasks with one spare, its dataset, and a team runner on local sandboxes. */
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "o-team-batch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "key"), "test key");
  const before = process.env["O_APPROVAL_KEY_FILE"];
  process.env["O_APPROVAL_KEY_FILE"] = join(dir, "key");
  t.after(() => {
    if (before === undefined) delete process.env["O_APPROVAL_KEY_FILE"];
    else process.env["O_APPROVAL_KEY_FILE"] = before;
  });
  const dataset = join(dir, "dataset.jsonl");
  const rows = [...IDS, SPARE].map((instance_id) =>
    JSON.stringify({
      instance_id, repo: "t/t", language: "TypeScript", task_category: "Bug Fix",
      patch: "diff --git a/src/a.ts b/src/a.ts\ndiff --git a/src/b.ts b/src/b.ts\n", Dockerfile: "WORKDIR /testbed",
      problem_statement: "Write a and b.", test_command: "node --test sum.check.js",
      test_patch: "diff --git a/sum.check.js b/sum.check.js\n",
    }),
  );
  writeFileSync(dataset, `${rows.join("\n")}\n`);
  const lock = join(dir, "team-lock.json");
  const datasetSha256 = createHash("sha256").update(readFileSync(dataset)).digest("hex");
  const lockText = JSON.stringify({ ruleVersion: "team-1", datasetSha256, ids: IDS, replacements: [SPARE] });
  writeFileSync(lock, lockText);
  const lockHash = createHash("sha256").update(lockText).digest("hex");
  const singleText = JSON.stringify({ datasetSha256, ids: IDS, replacements: { A: [SPARE], B: [] } });
  const singleLock = join(dir, "single-lock.json");
  writeFileSync(singleLock, singleText);
  const singleHash = createHash("sha256").update(singleText).digest("hex");
  let copies = 0;
  const options = (more: Partial<BatchOptions> = {}): BatchOptions => ({
    lock, dataset, kind: "team", arms: ["controlled", "bare"], runs: 1, out: join(dir, "out"), driverFor,
    // A copy for each sandbox, so that an applied diff of one triple is not in the next one's tree.
    sandbox: () => {
      const repo = join(dir, `repo-${copies++}`);
      cpSync(REPO, repo, { recursive: true });
      return new LocalSandbox(repo);
    },
    ...more,
  });
  return { dir, dataset, lock, lockHash, singleLock, singleHash, options, out: join(dir, "out") };
}

const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const jsonl = (path: string) =>
  readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));

test("a team batch runs each triple with a team, and a second call runs none", { timeout: 120_000 }, async (t) => {
  const { options, out } = setup(t);
  const first = await runBatch(options());
  const order = [A, B].flatMap((id) => ["controlled", "bare"].map((arm) => join(out, id, arm, "run1")));
  assert.deepEqual(first.ran, order);
  assert.equal(order.length, 4);
  for (const folder of order) {
    assert.ok(existsSync(join(folder, "team.json")), `${folder} has no team.json`);
    assert.ok(existsSync(join(folder, "result.json")), `${folder} has no result.json`);
  }
  assert.equal(json(join(out, "meta.json")).kind, "team");
  assert.equal(json(join(out, "meta.json")).peerTagging, true);
  const again = await runBatch(options());
  assert.deepEqual(again.ran, []);
});

test("the predictions of a team folder have a line for each triple, and usage has the cost", { timeout: 120_000 }, async (t) => {
  const { options, out } = setup(t);
  await runBatch(options());
  const names = readdirSync(out).filter((name) => name.startsWith("predictions-")).sort();
  assert.deepEqual(names, ["predictions-bare-run1.jsonl", "predictions-controlled-run1.jsonl"]);
  let lines = 0;
  for (const name of names) {
    const rows = jsonl(join(out, name));
    assert.deepEqual(rows.map((row) => row.instance_id), IDS);
    for (const row of rows) {
      assert.deepEqual(Object.keys(row), ["instance_id", "model_patch"]);
      assert.match(row.model_patch, /src\/a\.ts/);
    }
    lines += rows.length;
  }
  assert.equal(lines, 4);
  const usage = jsonl(join(out, "usage.jsonl"));
  assert.equal(usage.length, 4);
  for (const line of usage) {
    // The controlled arm has a reviewer as well as the coordinator and 2 writers.
    assert.equal(line.costUsd, line.arm === "controlled" ? 4 * COST : 3 * COST, `${line.instance_id} ${line.arm}`);
  }
});

test("a triple that throws gets an error and an empty patch in a team batch", { timeout: 120_000 }, async (t) => {
  const { options, out } = setup(t);
  // The preflight starts a sandbox for each task; the runs throw.
  const sandbox = options().sandbox as NonNullable<BatchOptions["sandbox"]>;
  const outcome = await runBatch(options({
    arms: ["bare"],
    sandbox: (task, arm, runId) => {
      if (runId.endsWith(".preflight")) return sandbox(task, arm, runId);
      throw new Error("sandbox gone");
    },
  }));
  assert.equal(outcome.ran.length, 2);
  for (const folder of outcome.ran) {
    const result = json(join(folder, "result.json"));
    assert.equal(result.model_patch, "");
    assert.match(result.error, /sandbox gone/);
  }
  const usage = jsonl(join(out, "usage.jsonl"));
  assert.deepEqual(usage.map((line) => line.costUsd), [null, null]);
});

test("a batch refuses a folder of the other kind, and a fault of the other kind", { timeout: 120_000 }, async (t) => {
  const { options, out, lockHash, singleLock } = setup(t);
  mkdirSync(out, { recursive: true });
  const meta = { lockHash, fault: "F2", model: "m", created: "2026-01-01T00:00:00.000Z", ids: IDS, arms: ["bare"], runs: 1 };
  writeFileSync(join(out, "meta.json"), JSON.stringify({ ...meta, kind: "single" }));
  await assert.rejects(runBatch(options()), /its kind is single, not team/);
  // A `meta.json` with no kind is a single agent's.
  writeFileSync(join(out, "meta.json"), JSON.stringify(meta));
  await assert.rejects(runBatch(options()), /its kind is single, not team/);
  assert.equal(json(join(out, "meta.json")).kind, undefined, "a refused folder is not rewritten");

  const teamOut = join(out, "..", "team-out");
  await runBatch(options({ out: teamOut, maxRuns: 0 }));
  assert.equal(json(join(teamOut, "meta.json")).kind, "team");
  await assert.rejects(runBatch(options({ out: teamOut, kind: "single", lock: singleLock })), /its kind is team, not single/);
  await assert.rejects(runBatch(options({ out: teamOut, kind: undefined, lock: singleLock })),/its kind is team, not single/);

  // Each kind has its own faults.
  await assert.rejects(runBatch(options({ out: join(out, "..", "f1"), fault: "F2" })), /--fault must be one of K1, T1, T2, T3, T4, T5, T6 in a team batch/);
  await assert.rejects(
    runBatch(options({ out: join(out, "..", "f2"), kind: "single", lock: singleLock, fault: "T1" })),
    /--fault must be one of F1, F2, F3, F4, F5, F1X, S1, S2, S3, S4, N1, P1 in a single batch/,
  );
  assert.equal(existsSync(join(out, "..", "f1")), false);
  assert.equal(existsSync(join(out, "..", "f2")), false);
});

test("a team folder made with peer tagging refuses a rerun without it, and the reverse", { timeout: 120_000 }, async (t) => {
  const { options, out } = setup(t);
  await runBatch(options({ maxRuns: 0 }));
  assert.equal(json(join(out, "meta.json")).peerTagging, true);
  await assert.rejects(runBatch(options({ peerTagging: false })), /its peer tagging is true, not false/);
  assert.equal(json(join(out, "meta.json")).peerTagging, true, "a refused folder is not rewritten");

  const bareOut = join(out, "..", "untagged");
  await runBatch(options({ out: bareOut, maxRuns: 0, peerTagging: false }));
  assert.equal(json(join(bareOut, "meta.json")).peerTagging, false);
  await assert.rejects(runBatch(options({ out: bareOut })), /its peer tagging is false, not true/);
});

test("the CLI's --no-peer-tagging reaches the team batch and team-task accepts it", { timeout: 120_000 }, async (t) => {
  const { dataset, lock, dir } = setup(t);
  const out = join(dir, "cli-out");
  const root = fileURLToPath(new URL("../..", import.meta.url));
  // A `docker` that answers with a container id and nothing else, so that no real daemon is needed.
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), "#!/bin/sh\necho abc123\n", { mode: 0o755 });
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
      cwd: root, encoding: "utf8", timeout: 100_000,
      env: { ...process.env, PATH: `${bin}:${process.env["PATH"]}` },
    });
  const run = cli("team-run", "--lock", lock, "--arms", "bare", "--runs", "1", "--out", out, "--max-runs", "0",
    "--dataset", dataset, "--no-peer-tagging");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(json(join(out, "meta.json")).peerTagging, false);
  // The same folder, asked again with tagging, is refused.
  const again = cli("team-run", "--lock", lock, "--arms", "bare", "--runs", "1", "--out", out, "--max-runs", "0", "--dataset", dataset);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /its peer tagging is false, not true/);
  // team-task takes the flag: it gets as far as the missing task, not a usage error.
  const task = cli("team-task", "no__such-1", "--arm", "bare", "--run", "1", "--out", join(dir, "t"), "--dataset", dataset, "--no-peer-tagging");
  assert.equal(task.status, 1, task.stderr);
  assert.match(task.stderr, /has no task no__such-1/);
});

test("a batch refuses a lock of the other kind before it runs anything", { timeout: 120_000 }, async (t) => {
  const { options, out, lock, singleLock } = setup(t);
  await assert.rejects(runBatch(options({ lock: singleLock })), /is not a team lock/);
  await assert.rejects(runBatch(options({ lock, kind: "single" })), /is not a single lock/);
  assert.equal(existsSync(out), false, "nothing was written");
});

test("a batch with no out resumes the unfinished folder of its own kind and lock, by created", { timeout: 120_000 }, async (t) => {
  const { dir, options, lockHash, singleLock, singleHash } = setup(t);
  const folder = (runsDir: string, name: string, created: string, kind: "single" | "team"): string => {
    const out = join(runsDir, name);
    mkdirSync(out, { recursive: true });
    const meta = { lockHash: kind === "team" ? lockHash : singleHash, fault: null, model: "m", created, ids: IDS, arms: ["controlled", "bare"], runs: 1 };
    // The single folder is written as an old one is, with no kind.
    writeFileSync(join(out, "meta.json"), JSON.stringify(kind === "team" ? { ...meta, kind } : meta));
    return out;
  };
  // In the first layout the team folders are the newer ones, and in the second the single one is.
  const layouts = [
    { single: "2026-01-01T00:00:00.000Z", older: "2026-02-01T00:00:00.000Z", plain: "2026-03-01T00:00:00.000Z" },
    { single: "2026-04-01T00:00:00.000Z", older: "2026-02-01T00:00:00.000Z", plain: "2026-03-01T00:00:00.000Z" },
  ];
  for (const [at, created] of layouts.entries()) {
    const runsDir = join(dir, `runs-${at}`);
    const single = folder(runsDir, "team-x", created.single, "single");
    folder(runsDir, "older", created.older, "team");
    const plain = folder(runsDir, "plain", created.plain, "team");
    const other = await runBatch(options({ out: undefined, runsDir, kind: undefined, lock: singleLock, maxRuns: 0 }));
    assert.equal(other.out, single, `layout ${at}`);
    const team = await runBatch(options({ out: undefined, runsDir, maxRuns: 0 }));
    assert.equal(team.out, plain, `layout ${at}`);
    assert.deepEqual(readdirSync(runsDir).sort(), ["older", "plain", "team-x"]);
  }

  // With none left to resume, a team batch makes a folder named for the day, and says it is a team's.
  const empty = join(dir, "runs-empty");
  const fresh = await runBatch(options({ out: undefined, runsDir: empty, maxRuns: 0 }));
  assert.match(fresh.out, /runs-empty\/team-\d{4}-\d\d-\d\d$/);
});

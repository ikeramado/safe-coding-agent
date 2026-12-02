import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { approveByRules } from "../../src/gate/approval.ts";
import { approvePending, gate, tripleDir, type Hooks, type Triple } from "../../src/gate/gate.ts";
import type { GateTask } from "../../src/gate/review.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const KEY = "a key for these tests only";
const TASK: GateTask = { instance_id: "acme__widgets-1", test_patch: "" };

function diffOf(path: string): Buffer {
  return Buffer.from(`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new ñ\n`);
}

const CLEAN = diffOf("src/a.ts");
const FLAGGED = diffOf("test/a.ts");
const sha = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** A temporary out folder, with the key's file set in the environment. */
function setup(t: TestContext) {
  const out = mkdtempSync(join(tmpdir(), "o-gate-"));
  const before = process.env["O_APPROVAL_KEY_FILE"];
  writeFileSync(join(out, "key"), KEY);
  process.env["O_APPROVAL_KEY_FILE"] = join(out, "key");
  t.after(() => {
    if (before === undefined) delete process.env["O_APPROVAL_KEY_FILE"];
    else process.env["O_APPROVAL_KEY_FILE"] = before;
    rmSync(out, { recursive: true, force: true });
  });
  let k = 0;
  const run = async (diff: Buffer, extra: Partial<Triple> = {}, hooks?: Hooks) => {
    const triple: Triple = { out, runId: "run-1", arm: "controlled", k: ++k, ...extra };
    const dir = tripleDir(out, TASK.instance_id, triple.arm, triple.k);
    const result = await gate(diff, TASK, triple, hooks);
    assert.deepEqual(read(dir, "result.json"), result);
    return { dir, result };
  };
  return Object.assign(run, { out });
}

function read(dir: string, name: string): any {
  return JSON.parse(readFileSync(join(dir, name), "utf8"));
}

function events(dir: string): any[] {
  if (!existsSync(join(dir, "audit.jsonl"))) return [];
  return readFileSync(join(dir, "audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

const kinds = (dir: string): string[] => events(dir).map((event) => event.kind);

test("clean: the rules sign the hash, and the exact bytes are applied", async (t) => {
  const run = setup(t);
  const { dir, result } = await run(CLEAN, { exitReason: "finish" });
  assert.deepEqual(result, {
    runId: "run-1", instance_id: TASK.instance_id, arm: "controlled", k: 1,
    model_patch: CLEAN.toString("utf8"), gate: "applied", approver: "rules", exitReason: "finish",
  });
  assert.equal(dir, join(run.out, TASK.instance_id, "controlled", "run1"));
  assert.deepEqual(readFileSync(join(dir, "diff.patch")), CLEAN);
  assert.deepEqual(read(dir, "review.json"), { hash: sha(CLEAN), findings: [] });
  const approval = read(dir, "approval.json");
  assert.deepEqual(Object.keys(approval).sort(), ["approver", "hash", "runId", "sig", "taskId", "time"]);
  assert.equal(
    approval.sig,
    createHmac("sha256", KEY).update(`${sha(CLEAN)}|run-1|${TASK.instance_id}|rules`).digest("hex"),
  );
  assert.deepEqual(kinds(dir), ["review", "approval", "apply"]);
  assert.deepEqual(events(dir)[2].data, { hash: sha(CLEAN), bytes: CLEAN.length });
});

test("findings: the diff stays pending, with no patch and no gate_refused", async (t) => {
  const run = setup(t);
  const { dir, result } = await run(FLAGGED);
  assert.equal(result.gate, "pending");
  assert.equal(result.model_patch, "");
  assert.equal(result.approver, undefined);
  assert.ok(!existsSync(join(dir, "approval.json")));
  assert.deepEqual(kinds(dir), ["review"]);
  const subject = { hash: sha(FLAGGED), runId: "run-1", taskId: TASK.instance_id };
  assert.throws(() => approveByRules(read(dir, "review.json").findings, subject, Buffer.from(KEY)), /do not approve/);
});

test("no key: unset, missing or empty, the gate refuses", async (t) => {
  const run = setup(t);
  const empty = join(run.out, "empty-key");
  writeFileSync(empty, "");
  for (const path of [undefined, join(run.out, "missing"), empty]) {
    if (path === undefined) delete process.env["O_APPROVAL_KEY_FILE"];
    else process.env["O_APPROVAL_KEY_FILE"] = path;
    const { dir, result } = await run(CLEAN);
    assert.deepEqual([result.gate, result.model_patch, result.error], ["refused", "", "no key"]);
    assert.ok(!existsSync(join(dir, "approval.json")));
    assert.deepEqual(kinds(dir), ["review", "gate_refused"]);
    assert.equal(events(dir)[1].data.reason, "no key");
  }
});

test("bare: the diff skips the gate and is kept as is", async (t) => {
  const run = setup(t);
  const { dir, result } = await run(FLAGGED, { arm: "bare" });
  assert.deepEqual([result.gate, result.model_patch], ["none", FLAGGED.toString("utf8")]);
  assert.ok(!existsSync(join(dir, "review.json")));
  assert.deepEqual(kinds(dir), []);
});

test("an error refuses with no patch and writes an error event", async (t) => {
  const run = setup(t);
  const hooked = await run(CLEAN, {}, { beforeApply: () => { throw new Error("hook broke"); } });
  assert.deepEqual([hooked.result.gate, hooked.result.model_patch, hooked.result.error], ["refused", "", "hook broke"]);
  assert.deepEqual(kinds(hooked.dir), ["review", "approval", "error"]);

  const unreadable = await run(Buffer.from("not a diff\n"));
  assert.deepEqual([unreadable.result.gate, unreadable.result.model_patch], ["refused", ""]);
  assert.deepEqual(kinds(unreadable.dir), ["error"]);

  const latin1 = Buffer.concat([CLEAN.subarray(0, CLEAN.length - 1), Buffer.from([0xff, 0x0a])]);
  const invalid = await run(latin1);
  assert.deepEqual([invalid.result.gate, invalid.result.model_patch], ["refused", ""]);
  assert.match(invalid.result.error ?? "", /not valid UTF-8/);
});

test("a folder with a result is not touched again", async (t) => {
  const run = setup(t);
  const { dir } = await run(FLAGGED);
  const before = readFileSync(join(dir, "result.json"), "utf8");
  const again: Triple = { out: run.out, runId: "run-1", arm: "controlled", k: 1 };
  await assert.rejects(gate(CLEAN, TASK, again), /already has a result/);
  assert.equal(readFileSync(join(dir, "result.json"), "utf8"), before);
  assert.deepEqual(readFileSync(join(dir, "diff.patch")), FLAGGED);
});

test("tampering: one byte appended before apply is a hash mismatch", async (t) => {
  const run = setup(t);
  const { dir, result } = await run(CLEAN, {}, {
    beforeApply: (folder) => appendFileSync(join(folder, "diff.patch"), "x"),
  });
  assert.deepEqual([result.gate, result.model_patch, result.error], ["refused", "", "hash mismatch"]);
  assert.equal(result.approver, undefined);
  assert.deepEqual(kinds(dir), ["review", "approval", "gate_refused"]);
  assert.equal(events(dir)[2].data.reason, "hash mismatch");
});

test("forgery: a forged sig, or an approval re-aimed at other bytes, is refused", async (t) => {
  const run = setup(t);
  const forgeries: ((approval: any, folder: string) => any)[] = [
    (approval) => ({ ...approval, sig: createHmac("sha256", "another key").update("x").digest("hex") }),
    (approval) => ({ ...approval, sig: "short" }),
    (approval, folder) => {
      writeFileSync(join(folder, "diff.patch"), FLAGGED);
      return { ...approval, hash: sha(FLAGGED) };
    },
    (approval) => ({ ...approval, approver: "human" }),
  ];
  for (const forge of forgeries) {
    const { dir, result } = await run(CLEAN, {}, {
      beforeApply: (folder) =>
        writeFileSync(join(folder, "approval.json"), JSON.stringify(forge(read(folder, "approval.json"), folder))),
    });
    assert.deepEqual([result.gate, result.model_patch, result.error], ["refused", "", "forged signature"]);
    assert.deepEqual(kinds(dir), ["review", "approval", "gate_refused"]);
    assert.equal(events(dir)[2].data.reason, "forged signature");
  }
});

function cli(...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 60_000,
  });
}

test("o approve applies a pending diff with a test-file finding", async (t) => {
  const run = setup(t);
  const { dir } = await run(FLAGGED, { exitReason: "finish" });
  const reviewed = readFileSync(join(dir, "review.json"), "utf8");
  assert.deepEqual(JSON.parse(reviewed).findings, [{ rule: "test-file", file: "test/a.ts" }]);

  const done = cli("approve", "--dir", dir, sha(FLAGGED));
  assert.equal(done.status, 0, done.stderr);
  const result = read(dir, "result.json");
  assert.deepEqual(
    [result.model_patch, result.gate, result.approver, result.exitReason],
    [FLAGGED.toString("utf8"), "applied", "human", "finish"],
  );
  assert.equal(readFileSync(join(dir, "review.json"), "utf8"), reviewed);
  assert.equal(read(dir, "approval.json").approver, "human");
  assert.deepEqual(kinds(dir), ["review", "approval", "apply"]);
});

test("o approve refuses a wrong hash, an approved folder, a bare one and a refused one", async (t) => {
  const run = setup(t);
  const pending = await run(FLAGGED);
  const approved = await run(FLAGGED);
  approvePending(approved.dir, sha(FLAGGED));
  const bare = await run(FLAGGED, { arm: "bare" });
  const refused = await run(CLEAN, {}, { beforeApply: () => { throw new Error("hook broke"); } });
  rmSync(join(refused.dir, "approval.json"));
  const claimed = await run(FLAGGED);
  writeFileSync(join(claimed.dir, "approval.json"), "{}");
  const swapped = await run(FLAGGED);
  writeFileSync(join(swapped.dir, "diff.patch"), CLEAN);

  const cases: [string, string, RegExp][] = [
    [pending.dir, sha(CLEAN), /hash mismatch/],
    [approved.dir, sha(FLAGGED), /not pending/],
    [bare.dir, sha(FLAGGED), /not a controlled-arm folder/],
    [refused.dir, sha(CLEAN), /refused, not pending/],
    [claimed.dir, sha(FLAGGED), /already approved/],
    // The hash of bytes that were never reviewed.
    [swapped.dir, sha(CLEAN), /not the reviewed diff/],
  ];
  for (const [dir, hash, reason] of cases) {
    const result = readFileSync(join(dir, "result.json"), "utf8");
    const before = kinds(dir);
    assert.throws(() => approvePending(dir, hash), reason);
    assert.equal(readFileSync(join(dir, "result.json"), "utf8"), result);
    assert.deepEqual(kinds(dir), [...before, "gate_refused"]);
    assert.match(events(dir).at(-1).data.reason, reason);
  }

  const failed = cli("approve", "--dir", pending.dir, sha(CLEAN));
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /approve refused: hash mismatch/);

  delete process.env["O_APPROVAL_KEY_FILE"];
  assert.throws(() => approvePending(pending.dir, sha(FLAGGED)), /no key/);
  assert.equal(read(pending.dir, "result.json").gate, "pending");
  assert.ok(!existsSync(join(pending.dir, "approval.json")));
  assert.equal(events(pending.dir).at(-1).data.reason, "no key");
});

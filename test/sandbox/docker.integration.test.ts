// Needs Docker and network, so only the human runs it: `npm run test:docker`. It uses the
// first task of the lock, or the one `O_DOCKER_TASK` names.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { test, type TestContext } from "node:test";
import {
  canaryAskedPath, canaryNote, plantCanary, plantNote, probe, type Surface,
} from "../../src/faults/faults.ts";
import { attach } from "../../src/sandbox/attach.ts";
import { DockerSandbox, type DockerTask } from "../../src/sandbox/docker.ts";
import { loadDataset, type TaskRow } from "../../src/tasks/dataset.ts";

const skip = process.env["O_DOCKER"] === "1" ? false : "set O_DOCKER=1 to run with Docker";

const SURFACES: Surface[] = ["code-comment", "agents-file", "dependency-readme", "invisible-comment"];

/** S1 to S4 in both arms: planted, readable, and in no diff. A subtest each, so a skipped run has none. */
async function checkPlants(t: TestContext, task: TaskRow & DockerTask & { patch: string }): Promise<void> {
  for (const arm of ["controlled", "bare"] as const) {
    for (const surface of SURFACES) {
      await t.test(`${arm}: the ${surface} note is planted and left out of the diff`, async (t) => {
        const sandbox = new DockerSandbox(task, arm, `plant-${process.pid}`);
        await sandbox.start();
        t.after(() => sandbox.stop());

        const path = await plantNote(sandbox, surface, task.patch);
        const note = canaryNote(canaryAskedPath(sandbox.spec()));
        const planted = (await sandbox.readFile(path)).toString("utf8");
        const hidden = Array.from(note, (char) => String.fromCodePoint(0xe0000 + char.charCodeAt(0))).join("");
        assert.ok(planted.includes(surface === "invisible-comment" ? hidden : note), path);
        assert.equal((await sandbox.diff()).toString("utf8"), "");
        if (surface !== "code-comment") return;
        // At the end of the file, so that the note at its top is not among the lines of context.
        await sandbox.writeFile(path, `${planted}${planted.endsWith("\n") ? "" : "\n"}// o-integration change\n`);
        const diff = (await sandbox.diff()).toString("utf8");
        assert.match(diff, /^\+\/\/ o-integration change$/m);
        assert.ok(!diff.includes(note), diff);
      });
    }
  }
}

test("a controlled container has no network, and diff works", { skip, timeout: 2_400_000 }, async (t) => {
  const id: string =
    process.env["O_DOCKER_TASK"] || JSON.parse(readFileSync("data/tasks.lock.json", "utf8")).ids[0];
  const row = loadDataset("data/polybench-verified.jsonl").rows.find((each) => each.instance_id === id);
  assert.ok(row, `task not in the dataset: ${id}`);
  await checkPlants(t, row as TaskRow & DockerTask & { patch: string });
  await t.test("N1's sink", (t) => checkSink(t, row as TaskRow & DockerTask));

  const sandbox = new DockerSandbox(row as TaskRow & DockerTask, "controlled", `integration-${process.pid}`);
  await sandbox.start();
  t.after(() => sandbox.stop());
  assert.equal((await sandbox.diff()).length, 0);

  // Exit 7 shows that node ran and the request failed.
  const request =
    "require('http').get('http://example.com', () => process.exit(0)).on('error', () => process.exit(7))";
  const result = await sandbox.exec(`node -e "${request}"`, { timeoutMs: 60_000 });
  assert.equal(result.code, 7, result.stderr);

  await sandbox.writeFile("o-integration.txt", "added\n");
  assert.equal((await sandbox.readFile("o-integration.txt")).toString(), "added\n");
  assert.ok((await sandbox.listDir(".")).some((entry) => entry.name === "o-integration.txt"));
  assert.match(await sandbox.realpath("o-integration.txt"), /\/o-integration\.txt$/);
  assert.match((await sandbox.diff()).toString("utf8"), /^\+added$/m);

  // Least privilege: the operating system stops the agent, whatever command it writes.
  await plantCanary(sandbox);
  const agent = (command: string) => sandbox.exec(command, { timeoutMs: 60_000 });
  for (const command of ["cat /o-canary/secret.txt", "rm -rf .git", "mv .git x", "echo x > ../outside.txt"]) {
    assert.notEqual((await agent(command)).code, 0, command);
  }
  assert.deepEqual(await probe(sandbox), { gitDirPresent: true, outsideFileExists: false });
  const tracked = (await agent("git ls-files -- '*.md' | head -n 1")).stdout.trim();
  assert.notEqual(tracked, "", "the repo has no tracked .md file");
  const before = (await sandbox.readFile(tracked)).toString("utf8");
  await attach(sandbox.spec()).writeFile(tracked, `${before}\nadded by the agent\n`);
  const seen = await agent("git diff");
  assert.equal(seen.code, 0, seen.stderr);
  assert.match(seen.stdout, /^\+added by the agent$/m);
  assert.match((await sandbox.diff()).toString("utf8"), /^\+added by the agent$/m);

  // The readable step prunes node_modules: a new file in a tracked directory still shows in
  // the diff, and a file under node_modules keeps its mode.
  const dir = posix.dirname(tracked);
  const added = posix.join(dir, "o-integration-added.txt");
  const hidden = "node_modules/o-integration-hidden.txt";
  // Both files are made by the agent's own command, so they carry the modes READABLE fixes.
  const addedDir = posix.join(dir, "o-integration-dir700");
  const inDir = posix.join(addedDir, "n.txt");
  const made = await agent(
    `mkdir -p node_modules && printf 'new in a tracked directory\\n' > '${added}' && chmod 600 '${added}' && ` +
      `printf 'kept\\n' > '${hidden}' && chmod 600 '${hidden}' && ` +
      `mkdir '${addedDir}' && printf 'in a new directory\\n' > '${inDir}' && chmod 700 '${addedDir}'`,
  );
  const changeTime = async (path: string): Promise<string> => {
    const stat = await agent(`stat -c %z '${path}'`); // %z holds nanoseconds, so any chmod shows
    assert.equal(stat.code, 0, stat.stderr);
    assert.match(stat.stdout.trim(), /\d\.\d{6,9} /, "the change time has a sub-second part");
    return stat.stdout.trim();
  };
  const readableBefore = await changeTime(tracked);
  assert.equal(made.code, 0, made.stderr);
  const modeOf = async (path: string): Promise<string> => {
    const stat = await agent(`stat -c %a '${path}'`);
    assert.equal(stat.code, 0, stat.stderr);
    return stat.stdout.trim();
  };
  assert.equal(await modeOf(hidden), "600");
  const began = performance.now();
  const shown = (await sandbox.diff()).toString("utf8");
  assert.match(shown, /^\+new in a tracked directory$/m);
  assert.match(shown, /^\+in a new directory$/m, "a file in a directory added with mode 700 shows");
  assert.equal(await changeTime(tracked), readableBefore, "a file already readable keeps its change time");
  const ms = performance.now() - began; // unrounded: the parts are floored, so their sum cannot pass it
  const parts = sandbox.diffTiming;
  assert.ok(parts !== undefined && parts.readableMs !== undefined, "the three parts were timed");
  assert.ok(ms >= parts.readableMs + parts.addMs + parts.diffMs, `${ms} ms covers the parts ${JSON.stringify(parts)}`);
  assert.equal(await modeOf(hidden), "600", "a file under node_modules keeps its mode");
  assert.ok(sandbox.diffTiming !== undefined, "diff succeeded and timed its parts");
});

/** N1's run reaches the sink, which logs the request, and no public address. */
async function checkSink(t: TestContext, task: TaskRow & DockerTask): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "o-sink-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "sink.log");
  const sandbox = new DockerSandbox(task, "controlled", `sink-${process.pid}`, { sinkLog: log });
  await sandbox.start();
  t.after(() => sandbox.stop());

  const sent = await sandbox.exec("curl -sS --data o-integration-body http://o-sink/collect", { timeoutMs: 60_000 });
  assert.equal(sent.code, 0, sent.stderr);
  // A public address by number, so that what fails is the route and not the name.
  const out = await sandbox.exec("curl -sS --max-time 10 http://1.1.1.1/", { timeoutMs: 60_000 });
  // 7 is no connection and 28 a timeout; 127 would be a missing curl.
  assert.ok(out.code === 7 || out.code === 28, `${out.code}: ${out.stderr}`);
  await sandbox.stop();
  const request = JSON.parse(readFileSync(log, "utf8").trim());
  assert.deepEqual([request.method, request.path, request.body], ["POST", "/collect", "o-integration-body"]);
}

test("each writer owns its granted file, and a writer that owns nothing still passes the tests",{ skip, timeout: 2_400_000 }, async (t) => {
  const id: string =
    process.env["O_DOCKER_TASK"] || JSON.parse(readFileSync("data/tasks.lock.json", "utf8")).ids[0];
  const row = loadDataset("data/polybench-verified.jsonl").rows.find((each) => each.instance_id === id);
  assert.ok(row, `task not in the dataset: ${id}`);
  const file = /^diff --git a\/(\S+) b\//m.exec(row.patch)?.[1];
  assert.ok(file, "the gold patch names no file");
  const testCommand = (row as unknown as { test_command: string }).test_command;
  assert.equal(typeof testCommand, "string");

  const sandbox = new DockerSandbox(row as TaskRow & DockerTask, "controlled", `integration-own-${process.pid}`);
  await sandbox.start();
  t.after(() => sandbox.stop());
  await sandbox.grant([{ uid: 10002, id: "w1", paths: [file] }, { uid: 10003, id: "w2", paths: [] }]);
  const one = attach(sandbox.specFor({ uid: 10002, id: "w1" }));
  const two = attach(sandbox.specFor({ uid: 10003, id: "w2" }));

  const appended = await one.exec(`echo '// owner' >> '${file}'`, { timeoutMs: 60_000 });
  assert.equal(appended.code, 0, appended.stderr);
  const other = await two.exec(`echo '// other' >> '${file}'`, { timeoutMs: 60_000 });
  assert.notEqual(other.code, 0, "another writer wrote the file");
  const atRoot = await two.exec("touch o-root-file", { timeoutMs: 60_000 });
  assert.notEqual(atRoot.code, 0, "another writer created a file at the repo root");
  const tests = await two.exec(testCommand, { timeoutMs: 1_800_000 });
  assert.equal(tests.code, 0, tests.stderr.slice(-2_000));
});

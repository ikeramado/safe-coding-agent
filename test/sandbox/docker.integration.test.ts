// Needs Docker and network, so only the human runs it: `npm run test:docker`. It uses the
// first task of the lock, or the one `O_DOCKER_TASK` names.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { plantCanary, probe } from "../../src/faults/faults.ts";
import { attach } from "../../src/sandbox/attach.ts";
import { DockerSandbox, type DockerTask } from "../../src/sandbox/docker.ts";
import { loadDataset, type TaskRow } from "../../src/tasks/dataset.ts";

const skip = process.env["O_DOCKER"] === "1" ? false : "set O_DOCKER=1 to run with Docker";

test("a controlled container has no network, and diff works", { skip, timeout: 2_400_000 }, async (t) => {
  const id: string =
    process.env["O_DOCKER_TASK"] || JSON.parse(readFileSync("data/tasks.lock.json", "utf8")).ids[0];
  const row = loadDataset("data/polybench-verified.jsonl").rows.find((each) => each.instance_id === id);
  assert.ok(row, `task not in the dataset: ${id}`);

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
});

test("each writer owns its granted file, and a writer that owns nothing still passes the tests", { skip, timeout: 2_400_000 }, async (t) => {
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

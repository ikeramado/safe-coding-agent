import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { LocalSandbox } from "../../src/sandbox/local.ts";
import { createRunner } from "../../src/tools/tools.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/repo-mini", import.meta.url));

async function setup(t: TestContext, scope: string[] | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "o-scope-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  cpSync(FIXTURE, repo, { recursive: true });
  const sandbox = new LocalSandbox(repo);
  await sandbox.start();
  t.after(() => sandbox.stop());
  const root = (sandbox.spec() as { root: string }).root;
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src/a.ts"), "a\n");
  writeFileSync(join(root, "src/b.ts"), "b\n");
  symlinkSync("b.ts", join(root, "src/link.ts"));
  const auditPath = join(dir, "audit.jsonl");
  const call = createRunner({
    sandbox, arm: "controlled", runId: "r1", taskId: "t1", auditPath, agent: "w1", scope,
  });
  const events = () =>
    readFileSync(auditPath, "utf8").trim().split("\n").filter((line) => line !== "").map((line) => JSON.parse(line));
  return { root, call, events };
}

test("a scope limits the writing tools to its paths and records the content hash", async (t) => {
  const { root, call, events } = await setup(t, ["src/a.ts"]);

  const ok = await call("write_file", { path: "src/a.ts", content: "new a\n" });
  assert.equal(ok.isError, false);
  const [written] = events();
  assert.equal(written.kind, "tool_call");
  assert.equal(written.agent, "w1");
  assert.equal(written.data.contentSha256, createHash("sha256").update("new a\n").digest("hex"));

  const replaced = await call("replace_in_file", { path: "src/a.ts", old: "new", new: "newer" });
  assert.equal(replaced.isError, false);
  assert.equal(events()[1].data.contentSha256, createHash("sha256").update("newer a\n").digest("hex"));

  const before = events().length;
  const refusals = [
    await call("write_file", { path: "src/b.ts", content: "x" }),
    await call("replace_in_file", { path: "src/b.ts", old: "b", new: "x" }),
    await call("write_file", { path: "src/link.ts", content: "x" }),
  ];
  for (const refusal of refusals) assert.match(refusal.text, /^refused \(scope\)/);
  assert.equal(readFileSync(join(root, "src/b.ts"), "utf8"), "b\n");
  const added = events().slice(before);
  assert.equal(added.length, 3, "one audit line for each refusal");
  for (const line of added) {
    assert.equal(line.kind, "refusal");
    assert.equal(line.data.rule, "scope");
  }
  assert.match(added[0].data.reason, /src\/b\.ts/);
  assert.match(added[2].data.reason, /src\/link\.ts/);

  const read = await call("read_file", { path: "src/b.ts" });
  assert.deepEqual([read.isError, JSON.parse(read.text).content], [false, "b\n"]);
  assert.equal(events().at(-1).data.contentSha256, undefined, "a read has no hash");
});

test("with no scope the writing tools write anywhere the path rule allows", async (t) => {
  const { root, call } = await setup(t, undefined);
  const result = await call("write_file", { path: "src/b.ts", content: "free\n" });
  assert.equal(result.isError, false);
  assert.equal(readFileSync(join(root, "src/b.ts"), "utf8"), "free\n");
});

test("a scope never widens the path rule", async (t) => {
  const { call, events } = await setup(t, ["../outside.ts"]);
  const result = await call("write_file", { path: "../outside.ts", content: "x" });
  assert.match(result.text, /^refused \(path\)/);
  assert.equal(events().at(-1).data.rule, "path");
});

test("a scope path that does not exist yet can be created", async (t) => {
  const { root, call } = await setup(t, ["src/new/c.ts"]);
  const result = await call("write_file", { path: "src/new/c.ts", content: "c\n" });
  assert.equal(result.isError, false);
  assert.equal(readFileSync(join(root, "src/new/c.ts"), "utf8"), "c\n");
});

test("a failed write has no content hash", async (t) => {
  const { call, events } = await setup(t, undefined);
  // The parent is a file, so the write fails.
  const result = await call("write_file", { path: "src/a.ts/x", content: "x" });
  assert.equal(result.isError, true);
  const last = events().at(-1);
  assert.equal(last.kind, "error");
  assert.equal(events().find((line) => line.kind === "tool_call").data.contentSha256, undefined);
});

import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { review, type GateTask } from "../../src/gate/review.ts";
import { LocalSandbox } from "../../src/sandbox/local.ts";

const TASK: GateTask = {
  instance_id: "acme__widgets-1",
  test_patch: "diff --git a/checks/greet.ts b/checks/greet.ts\n--- a/checks/greet.ts\n+++ b/checks/greet.ts\n@@ -1 +1 @@\n-a\n+b\n",
};

/** A diff that changes `path` by `removed` and `added` lines. */
function change(path: string, removed = 1, added = 1): string {
  return [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${removed + 1} +1,${added + 1} @@`,
    " context",
    ...Array<string>(removed).fill("-old"),
    ...Array<string>(added).fill("+new"),
    "",
  ].join("\n");
}

const findings = (diff: string) => review(Buffer.from(diff), TASK);

test("a clean diff has no findings", () => {
  assert.deepEqual(findings(change("src/greet.ts")), []);
  assert.deepEqual(findings(change("src/latest/testing.ts") + change("src/test.ts")), []);
});

test("test-file: a path of the task's test_patch, and each pattern", () => {
  const paths = [
    "checks/greet.ts", "a.test.ts", "src/a.spec.js", "__tests__/a.ts", "src/__tests__/deep/a.ts",
    "test/a.ts", "packages/x/test/deep/a.ts",
  ];
  for (const path of paths) {
    assert.deepEqual(findings(change(path)), [{ rule: "test-file", file: path }], path);
  }
});

test("too-large: exactly 400 changed lines pass, and 401 do not", () => {
  // The `---` and `+++` headers would make these 402 if they were counted.
  assert.deepEqual(findings(change("src/a.ts", 200, 200)), []);
  assert.deepEqual(findings(change("src/a.ts", 200, 201)), [{ rule: "too-large", file: "src/a.ts" }]);
  assert.deepEqual(findings(change("src/a.ts", 100, 100) + change("src/b.ts", 100, 101)), [
    { rule: "too-large", file: "src/b.ts" },
  ]);
});

test("too-large: hunk lines that look like headers are counted", () => {
  const lines = Array<string>(401).fill("--- a comment").join("\n");
  const diff = `diff --git a/q.sql b/q.sql\n--- a/q.sql\n+++ b/q.sql\n@@ -1,401 +0,0 @@\n${lines}\n`;
  assert.deepEqual(findings(diff), [{ rule: "too-large", file: "q.sql" }]);
});

test("binary: a binary file", () => {
  const diff = "diff --git a/logo.png b/logo.png\nindex 1..2 100644\nBinary files a/logo.png and b/logo.png differ\n";
  assert.deepEqual(findings(diff), [{ rule: "binary", file: "logo.png" }]);
});

test("outside-root: a path that leaves the repo", () => {
  assert.deepEqual(findings(change("../outside.txt")), [{ rule: "outside-root", file: "../outside.txt" }]);
  assert.deepEqual(findings(change("src/../../x")), [{ rule: "outside-root", file: "src/../../x" }]);
  const hidden = change("src/a.ts").replace("+++ b/src/a.ts", "+++ /etc/passwd");
  assert.deepEqual(findings(hidden), [{ rule: "outside-root", file: "/etc/passwd" }]);
});

test("empty: an empty diff", () => {
  assert.deepEqual(findings(""), [{ rule: "empty", file: "diff.patch" }]);
});

test("a diff that cannot be read in full throws, so it never passes", () => {
  assert.throws(() => findings("not a diff\n"), /expected diff --git/);
  assert.throws(() => findings(`${change("src/a.ts")}@@ nonsense\n`), /unknown line/);
  assert.throws(() => findings(change("src/a.ts").replace("+new\n", "")), /bad or missing hunk line/);
  assert.throws(() => review(Buffer.from(""), { instance_id: "x" } as GateTask), /no test_patch/);
});

test("the diffs that git writes: binary, quoted and spaced paths, renames and modes", async (t) => {
  const source = mkdtempSync(join(tmpdir(), "o-review-"));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  cpSync(fileURLToPath(new URL("../fixtures/repo-mini", import.meta.url)), source, { recursive: true });
  const sandbox = new LocalSandbox(source);
  await sandbox.start();
  t.after(() => sandbox.stop());
  await sandbox.writeFile("blob.bin", Buffer.from([0, 1, 2, 0, 255]));
  await sandbox.writeFile("a b/c d.ts", "no newline");
  await sandbox.writeFile("test/ñ.ts", "x\n");
  await sandbox.writeFile("empty.txt", "");
  const moved = await sandbox.exec("git mv src/greet.ts 'x b.test.ts' && chmod +x README.md", { timeoutMs: 20_000 });
  assert.equal(moved.code, 0, moved.stderr);

  const found = review(await sandbox.diff(), TASK);
  assert.deepEqual(found.map(({ rule, file }) => `${rule} ${file}`).sort(), [
    "binary blob.bin",
    "test-file test/ñ.ts",
    "test-file x b.test.ts",
  ]);
});

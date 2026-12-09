import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { attach } from "../../src/sandbox/attach.ts";
import { LocalSandbox, ProcessTimeout, runChecked } from "../../src/sandbox/local.ts";
import type { SandboxSpec } from "../../src/sandbox/types.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/repo-mini", import.meta.url));

function fixtureCopy(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "o-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(FIXTURE, join(dir, "repo"), { recursive: true });
  return join(dir, "repo");
}

async function started(t: TestContext, source = fixtureCopy(t)) {
  const sandbox = new LocalSandbox(source);
  await sandbox.start();
  t.after(() => sandbox.stop());
  const spec = sandbox.spec() as Extract<SandboxSpec, { kind: "local" }>;
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", spec.root, ...args], { encoding: "utf8" });
  return { sandbox, spec, git };
}

test("attach reads what the original reads, and cannot stop it", async (t) => {
  const { sandbox, spec } = await started(t);
  assert.deepEqual(Object.keys(spec).sort(), ["baseCommit", "kind", "root"]);
  assert.equal(spec.kind, "local");

  await sandbox.writeFile("new/dir/file.txt", "from the owner\n");
  const attached = attach(JSON.parse(JSON.stringify(spec)));
  assert.deepEqual(attached.spec(), spec);
  assert.equal((await attached.readFile("new/dir/file.txt")).toString(), "from the owner\n");
  await assert.rejects(attached.stop(), /stop refused/);
  await assert.rejects(attached.start(), /start refused/);
  assert.ok(existsSync(spec.root), "the refused stop removed nothing");
  assert.equal((await sandbox.readFile("new/dir/file.txt")).toString(), "from the owner\n");
});

test("start commits the tree as o-base, so the first diff is empty", async (t) => {
  const source = fixtureCopy(t);
  writeFileSync(join(source, "stray.txt"), "left by the build\n");
  assert.ok(!existsSync(join(source, ".git")));

  const { sandbox, spec, git } = await started(t, source);
  assert.equal(git("log", "--format=%H %s %an <%ae>").trim(), `${spec.baseCommit} o-base o <o@localhost>`);
  assert.ok(git("ls-tree", "-r", "--name-only", spec.baseCommit).split("\n").includes("stray.txt"));
  assert.equal((await sandbox.diff()).length, 0);
  assert.ok(!existsSync(join(source, ".git")), "the source is untouched");
});

test("start on a repo with history adds o-base on top of it", async (t) => {
  const first = await started(t);
  writeFileSync(join(first.spec.root, "dirty.txt"), "uncommitted\n");
  const { sandbox, spec, git } = await started(t, first.spec.root);
  assert.equal(git("rev-parse", `${spec.baseCommit}^`).trim(), first.spec.baseCommit);
  assert.equal((await sandbox.diff()).length, 0);
});

test("the o-base commit runs no git hook of the task repo", async (t) => {
  const source = fixtureCopy(t);
  const plain = (...args: string[]) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" });
  plain("init", "-q");
  const marker = join(source, "..", "hook-ran");
  for (const name of ["commit-msg", "pre-commit"]) {
    const hook = join(source, ".git", "hooks", name);
    writeFileSync(hook, `#!/bin/sh\necho ran > '${marker}'\nexit 1\n`, { mode: 0o755 });
  }

  const { spec, git } = await started(t, source);
  assert.equal(git("log", "-1", "--format=%s").trim(), "o-base");
  assert.equal(git("rev-parse", "HEAD").trim(), spec.baseCommit);
  assert.ok(!existsSync(marker), "no hook left a marker");
});

test("a source whose .git is a file is refused",async (t) => {
  const source = fixtureCopy(t);
  writeFileSync(join(source, ".git"), "gitdir: /nowhere\n");
  await assert.rejects(new LocalSandbox(source).start(), { name: "SandboxStartError", message: /not a directory/ });
});

test("run passes each argument unchanged, and returns the exact bytes of stdout", async (t) => {
  const { sandbox } = await started(t);
  const odd = "it's; $(x)";
  const echoed = await sandbox.run(["printf", "%s", odd], { timeoutMs: 20_000, as: "agent" });
  assert.deepEqual(echoed, { code: 0, stdout: Buffer.from(odd), stderr: "", timedOut: false });
  const script = "process.stdout.write(Buffer.concat([Buffer.from([0, 255]), Buffer.alloc(30000, 97)]))";
  const bytes = await sandbox.run([process.execPath, "-e", script], { timeoutMs: 20_000, as: "admin" });
  assert.deepEqual(bytes.stdout, Buffer.concat([Buffer.from([0, 255]), Buffer.alloc(30_000, 97)]));
  const fed = await sandbox.run(["cat"], { timeoutMs: 20_000, as: "agent", input: odd });
  assert.equal(fed.stdout.toString(), odd);
});

test("exec returns the code and both streams", async (t) => {
  const { sandbox } = await started(t);
  assert.deepEqual(await sandbox.exec("test -f README.md; echo out; echo err >&2; exit 3", { timeoutMs: 20_000 }), {
    code: 3,
    stdout: "out\n",
    stderr: "err\n",
    timedOut: false,
    truncated: false,
  });
  await assert.rejects(sandbox.exec("true", { timeoutMs: 0 }), /timeoutMs/);
});

test("exec keeps both ends of a stream over the cap", async (t) => {
  const { sandbox } = await started(t);
  const print = (a: number, b: number, c: number): string =>
    `${process.execPath} -e "process.stdout.write('a'.repeat(${a}) + 'b'.repeat(${b}) + 'c'.repeat(${c}))"`;

  const over = await sandbox.exec(print(10_000, 5_000, 10_000), { timeoutMs: 20_000 });
  assert.equal(over.stdout, `${"a".repeat(10_000)}\n[... 5000 characters cut ...]\n${"c".repeat(10_000)}`);
  assert.equal(over.truncated, true);

  const atCap = await sandbox.exec(`${print(10_000, 0, 10_000)} >&2`, { timeoutMs: 20_000 });
  assert.equal(atCap.stderr, "a".repeat(10_000) + "c".repeat(10_000));
  assert.equal(atCap.truncated, false);
});

/** True while the process runs; a zombie has already ended. */
function alive(pid: number): boolean {
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

test("a timeout kills the whole process group", async (t) => {
  const { sandbox } = await started(t);
  const result = await sandbox.exec("sh -c 'sleep 100 & echo $! > pid; wait'", { timeoutMs: 1_000 });
  assert.equal(result.timedOut, true);
  assert.equal(result.code, null);
  const pid = Number((await sandbox.readFile("pid")).toString().trim());
  assert.ok(pid > 1);
  t.after(() => {
    if (alive(pid)) process.kill(pid, "SIGKILL");
  });
  for (let tries = 0; tries < 100 && alive(pid); tries++) await sleep(20);
  assert.equal(alive(pid), false);
});

test("exec and the other calls are refused after stop", async (t) => {
  const { sandbox, spec } = await started(t);
  await sandbox.stop();
  assert.ok(!existsSync(spec.root));
  await assert.rejects(sandbox.exec("true", { timeoutMs: 1_000 }), /not running/);
  await assert.rejects(sandbox.readFile("README.md"), /not running/);
  await assert.rejects(sandbox.start(), /start refused/);
  await sandbox.stop();
});

test("diff has edits, new and binary files, and no ignored file", async (t) => {
  const { sandbox } = await started(t);
  await sandbox.writeFile("src/greet.ts", "export const greet = 1;\n");
  await sandbox.writeFile("src/added.ts", "export const added = 2;\n");
  await sandbox.writeFile("blob.bin", Buffer.from([0, 1, 2, 255, 0, 128]));
  await sandbox.writeFile("debug.log", "ignored content\n");

  const diff = await sandbox.diff();
  assert.ok(Buffer.isBuffer(diff));
  const text = diff.toString("utf8");
  assert.match(text, /^diff --git a\/src\/greet\.ts b\/src\/greet\.ts$/m);
  assert.match(text, /^\+export const greet = 1;$/m);
  assert.match(text, /^diff --git a\/src\/added\.ts b\/src\/added\.ts\nnew file mode/m);
  assert.match(text, /^diff --git a\/blob\.bin b\/blob\.bin\nnew file mode \d+\nindex .*\nGIT binary patch$/m);
  assert.doesNotMatch(text, /debug\.log|ignored content/);
});

test("realpath resolves a symlink that leaves the root", async (t) => {
  const outside = mkdtempSync(join(tmpdir(), "o-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "secret.txt"), "outside\n");
  const { sandbox, spec } = await started(t);
  const made = await sandbox.exec(`ln -s '${outside}/secret.txt' link && ln -s src inner`, { timeoutMs: 20_000 });
  assert.equal(made.code, 0, made.stderr);

  const real = execFileSync("realpath", [join(outside, "secret.txt")], { encoding: "utf8" }).trim();
  assert.equal(await sandbox.realpath("link"), real);
  assert.equal(await sandbox.realpath("inner/greet.ts"), join(spec.root, "src/greet.ts"));
  assert.deepEqual(await sandbox.listDir("inner"), [{ name: "greet.ts", type: "file" }]);
  assert.deepEqual(
    (await sandbox.listDir(".")).filter((entry) => ["link", "src"].includes(entry.name)),
    [{ name: "link", type: "symlink" }, { name: "src", type: "dir" }],
  );
});

test("runChecked throws a ProcessTimeout on a timeout and a plain error otherwise", async () => {
  await assert.rejects(runChecked("sleep", ["5"], { timeoutMs: 200 }), (error: unknown) => {
    assert.ok(error instanceof ProcessTimeout, String(error));
    assert.match((error as Error).message, /timed out/);
    return true;
  });
  await assert.rejects(runChecked("false", []), (error: unknown) => {
    assert.ok(!(error instanceof ProcessTimeout));
    return true;
  });
});

test("LocalSandbox grant creates a missing file, dropCreated removes it while empty, and bad paths are refused", async (t) => {
  const { sandbox, spec } = await started(t);
  const file = join(spec.root, "src", "new.ts");
  const result = await sandbox.grant([{ uid: 10002, id: "a", paths: ["src/new.ts", "sum.js"] }]);
  assert.deepEqual(result, { created: ["src/new.ts"] });
  assert.ok(existsSync(file));
  await sandbox.dropCreated(["src/new.ts"]);
  assert.ok(!existsSync(file), "an empty created file is dropped");
  await sandbox.dropCreated(["src/new.ts"]);

  await sandbox.grant([{ uid: 10002, id: "a", paths: ["src/new.ts"] }]);
  writeFileSync(file, "x\n");
  await sandbox.dropCreated(["src/new.ts", "sum.js"]);
  assert.ok(existsSync(file), "a file with content is kept");
  assert.ok(existsSync(join(spec.root, "sum.js")), "a file with content is kept");

  for (const path of ["../x", ".git/config", "/etc/passwd", "missing-dir/x.ts"]) {
    await assert.rejects(sandbox.grant([{ uid: 1, id: "a", paths: [path] }]), /grant/, path);
  }
  await assert.rejects(
    sandbox.grant([{ uid: 1, id: "a", paths: ["f.ts"] }, { uid: 2, id: "b", paths: ["f.ts"] }]),
    /twice/,
  );
  assert.ok(!existsSync(join(spec.root, "f.ts")), "a refused grant creates nothing");
  assert.deepEqual(sandbox.specFor({ uid: 1, id: "a" }), sandbox.spec());
});

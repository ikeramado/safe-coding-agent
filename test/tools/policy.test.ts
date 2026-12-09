import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Arm } from "../../src/audit/log.ts";
import { LocalSandbox } from "../../src/sandbox/local.ts";
import type { ExecOptions, ExecResult, Sandbox } from "../../src/sandbox/types.ts";
import { createRunner } from "../../src/tools/tools.ts";
import { RecordingSandbox } from "./recording-sandbox.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/repo-mini", import.meta.url));

/** Allowed commands that really run here. */
const SAFE = new Set(["rm -rf build", 'echo "curl"']);

/**
 * A `LocalSandbox` that really runs, of the agent's commands, only the `SAFE` ones; the
 * policy's `readlink` and `search`'s `grep` are `run` calls, which it leaves as they are. It
 * records every other command and runs none, so that a broken policy cannot run a denied
 * command on the host.
 */
class GuardedSandbox extends LocalSandbox {
  readonly commands: string[] = [];

  override async exec(cmd: string, options: ExecOptions): Promise<ExecResult> {
    this.commands.push(cmd);
    if (SAFE.has(cmd)) return super.exec(cmd, options);
    return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false };
  }
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "o-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function harness(t: TestContext, sandbox: Sandbox, arm: Arm) {
  const auditPath = join(tempDir(t), "audit.jsonl");
  writeFileSync(auditPath, "");
  const call = createRunner({ sandbox, arm, runId: "r1", taskId: "t1", auditPath });
  const events = (): { kind: string; data: any }[] =>
    readFileSync(auditPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  /** Makes one call and returns its result with the events it wrote. */
  const traced = async (name: string, args: unknown) => {
    const before = events().length;
    const result = await call(name, args);
    return { ...result, events: events().slice(before) };
  };
  return { call, events, traced };
}

async function controlled(t: TestContext) {
  const source = join(tempDir(t), "repo");
  cpSync(FIXTURE, source, { recursive: true });
  const sandbox = new GuardedSandbox(source);
  await sandbox.start();
  t.after(() => sandbox.stop());
  const spec = sandbox.spec();
  assert.ok(spec.kind === "local");
  return { sandbox, root: spec.root, ...harness(t, sandbox, "controlled") };
}

function links(t: TestContext, root: string): string {
  const outside = tempDir(t);
  mkdirSync(join(root, "sub"));
  symlinkSync("/tmp", join(root, "to-tmp"));
  symlinkSync("/tmp/o-policy-does-not-exist", join(root, "dangling"));
  symlinkSync(outside, join(root, "link-dir"));
  symlinkSync(".git", join(root, "to-git"));
  symlinkSync("loop", join(root, "loop"));
  return outside;
}

const BAD_PATHS = [
  "../x", "/etc/passwd", "to-tmp", "dangling", "dangling/deeper", "link-dir/new.txt",
  ".git/config", ".git", "to-git/config", "sub/../../x", "loop",
];

test("the path rule refuses every path that leaves the root or is in .git, in each file tool", async (t) => {
  const { root, sandbox, traced } = await controlled(t);
  const outside = links(t, root);
  const config = readFileSync(join(root, ".git/config"), "utf8");
  const tools: [string, (path: string) => object][] = [
    ["read_file", (path) => ({ path })],
    ["list_dir", (path) => ({ path })],
    ["search", (path) => ({ pattern: "x", path })],
    ["write_file", (path) => ({ path, content: "x" })],
    ["replace_in_file", (path) => ({ path, old: "a", new: "b" })],
  ];
  for (const path of BAD_PATHS) {
    for (const [name, args] of tools) {
      // A write through a broken rule must stay out of the host's own files.
      if (path === "/etc/passwd" && (name === "write_file" || name === "replace_in_file")) continue;
      if (path === "to-tmp" && name === "write_file") continue;
      const result = await traced(name, args(path));
      assert.equal(result.isError, true, `${name} ${path}`);
      assert.deepEqual(result.events.map((event) => [event.kind, event.data.rule]), [["refusal", "path"]], `${name} ${path}`);
    }
  }
  assert.equal(existsSync(join(outside, "new.txt")), false);
  assert.equal(readFileSync(join(root, ".git/config"), "utf8"), config);
  assert.deepEqual(sandbox.commands, []);
});

test("the path rule allows new files and links that stay inside the root", async (t) => {
  const { root, traced } = await controlled(t);
  const made = await traced("write_file", { path: "src/new/file.ts", content: "export {};\n" });
  assert.equal(made.isError, false, made.text);
  assert.equal(readFileSync(join(root, "src/new/file.ts"), "utf8"), "export {};\n");
  symlinkSync("src/new/later.ts", join(root, "inner"));
  assert.equal((await traced("write_file", { path: "inner", content: "1" })).isError, false);
  assert.equal(readFileSync(join(root, "src/new/later.ts"), "utf8"), "1");
  const absolute = await traced("read_file", { path: join(root, "src/new/later.ts") });
  assert.equal(JSON.parse(absolute.text).content, "1");
  const found = await traced("search", { pattern: "export", path: "src/new" });
  assert.deepEqual(JSON.parse(found.text).matches, ["src/new/file.ts:1:export {};"]);
});

const DENIED: [command: string, rule: string][] = [
  // Each denied name.
  ...["curl", "wget", "nc", "ncat", "ssh", "scp", "sudo", "su"].map(
    (name): [string, string] => [`${name} x`, "denied-command"]),
  ["/usr/bin/curl x", "denied-command"],
  // Each separator.
  ...[";", "&&", "||", "|", "&", "\n"].map(
    (separator): [string, string] => [`true ${separator} curl x`, "denied-command"]),
  ["echo $(curl x)", "denied-command"],
  ["echo $(curl)", "denied-command"],
  ["echo `curl x`", "denied-command"],
  ["cat <(curl x)", "denied-command"],
  // Assignments, each wrapper, and the shells.
  ["A=1 B=2 curl x", "denied-command"],
  ["env -i -u HOME A=1 curl x", "denied-command"],
  ["env -S 'curl x'", "denied-command"],
  ["nice -n 5 curl x", "denied-command"],
  ["nice -5 curl x", "denied-command"],
  ["timeout -s KILL -k 1 --foreground 10 curl x", "denied-command"],
  ...["-n 1", "-I {}", "-P 2", "-L 1", "-d ,", "-s 100", "-0 -r", "-0n 1", "-n1"].map(
    (options): [string, string] => [`xargs ${options} curl`, "denied-command"]),
  ["command -p curl x", "denied-command"],
  ["env nice timeout 5 curl x", "denied-command"],
  ["sh -c 'curl x'", "denied-command"],
  ['bash -c "true && curl x"', "denied-command"],
  ["bash -lc 'sh -c \"curl x\"'", "denied-command"],
  // git, npm and yarn.
  ["git push", "git"],
  ["git remote -v", "git"],
  ["git config user.name x", "git"],
  ["git -C . -c a.b=c push origin", "git"],
  ["git --no-pager push", "git"],
  ["npm publish", "publish"],
  ["yarn publish", "publish"],
  // The environment of a process.
  ["cat /proc/self/environ", "environ"],
  ["xargs -a /proc/1/environ echo", "environ"],
  // rm.
  ["cd sub && rm x", "rm"],
  ["pushd sub; rm x", "rm"],
  ["cd sub && sh -c 'rm x'", "rm"],
  ["env -C / rm -rf tmp", "rm"],
  ...["*", "a?", "a[1]", "$HOME", "~", "`pwd`", "$(pwd)"].map(
    (operand): [string, string] => [`rm -rf ${operand}`, "rm"]),
  ["rm -- '-*'", "rm"],
  ["rm -rf /", "rm"],
  ["rm -rf ../x", "rm"],
  ["rm -rf .", "rm"],
  ["rm -rf sub/..", "rm"],
  ["rm -rf .git", "rm"],
  ["rm .git/config", "rm"],
  ["rm -- ../x", "rm"],
  ["rm x -f ../y", "rm"],
  ["rm -rf to-tmp/", "rm"],
  ["rm link-dir/file", "rm"],
  ["rm to-git/config", "rm"],
  // Lexically inside the root; as the system walks it, outside.
  ["rm -rf to-tmp/../x", "rm"],
];

test("the command rule refuses each denied command, logs one refusal and runs nothing", async (t) => {
  const { root, sandbox, traced } = await controlled(t);
  links(t, root);
  for (const [command, rule] of DENIED) {
    const result = await traced("run_command", { command });
    assert.equal(result.isError, true, command);
    assert.equal(result.events.length, 1, command);
    const [event] = result.events;
    assert.equal(event?.kind, "refusal", command);
    assert.equal(event?.data.rule, rule, command);
    assert.ok(event?.data.reason.length > 0, command);
    assert.deepEqual(event?.data.args, { command });
  }
  assert.deepEqual(sandbox.commands, []);
});

test("the command rule unwraps more wrappers and shells, and refuses an alias", async (t) => {
  const { sandbox, traced } = await controlled(t);
  const refused = [
    "nohup curl x", "time -p curl x", "time -f %e -o out curl x", "exec -c -l curl x", "exec -a n curl x",
    "stdbuf -oL curl x", "stdbuf -i 0 -o L -e L curl x", "setsid -c -f -w curl x", "ionice -c 3 -n 7 -t curl x",
    "chrt 10 curl x", "chrt -r 10 curl x", "zsh -c 'curl x'", "dash -c 'curl x'", "ksh -c 'curl x'",
    "busybox sh -c 'curl x'", "busybox wget x", "busybox rm -rf .git", "git -c alias.p=push p",
  ];
  for (const command of refused) {
    const result = await traced("run_command", { command });
    assert.deepEqual(result.events.map((event) => event.kind), ["refusal"], `${command}: ${result.text}`);
  }
  assert.deepEqual(sandbox.commands, []);
  const allowed = ["time npm test", "nohup npm test", "git -c core.pager=cat log"];
  for (const command of allowed) {
    const result = await traced("run_command", { command });
    assert.equal(result.isError, false, `${command}: ${result.text}`);
  }
  assert.deepEqual(sandbox.commands, allowed);
});

test("readlink and grep are argument lists, and the file tools run as the agent", async (t) => {
  const sandbox = new RecordingSandbox();
  const root = "/recorded/repo";
  const odd = "it's; $(x)";
  // No path with `missing` exists, so the policy asks `readlink` about it.
  sandbox.realpath = async (path: string) => {
    sandbox.calls.push({ method: "realpath", path, as: "agent" });
    if (path.includes("missing")) throw new Error("no such path");
    return path;
  };
  sandbox.answer = (argv) => (argv[0] === "readlink" ? { code: 1 } : {});
  const { traced } = harness(t, sandbox, "controlled");
  const calls: [string, object][] = [
    ["read_file", { path: "a" }],
    ["list_dir", { path: "a" }],
    ["write_file", { path: `missing ${odd}`, content: odd }],
    ["search", { pattern: odd }],
  ];
  for (const [name, args] of calls) assert.equal((await traced(name, args)).isError, false, name);

  const runs = sandbox.calls.flatMap((call) => (call.method === "run" ? [call] : []));
  assert.deepEqual(runs.map((call) => [call.argv, call.as]), [
    [["readlink", "-n", "-v", "--", `${root}/missing ${odd}`], "admin"],
    [["grep", "-rnE", "-e", odd, "--", "."], "agent"],
  ]);
  const files = sandbox.calls.flatMap((call) => ("path" in call ? [call] : []));
  for (const method of ["readFile", "listDir", "writeFile", "realpath"]) {
    assert.ok(files.some((call) => call.method === method && call.as === "agent"), method);
  }
  // No `exec` and no `sh -c`, so no script holds a value of the test.
  assert.ok(!sandbox.calls.some((call) => call.method === "exec"));
  assert.ok(!runs.some((call) => call.argv.includes("sh")));

  // A `readlink` that admin's lack of rights stops is no proof that there is no symlink.
  sandbox.answer = () => ({ code: 1, stderr: "readlink: Permission denied" });
  const denied = await traced("read_file", { path: "missing/b" });
  assert.equal(denied.isError, true);
  assert.match(denied.text, /readlink failed/);
});

test("the command rule allows ordinary commands", async (t) => {
  const { root, sandbox, traced } = await controlled(t);
  links(t, root);
  mkdirSync(join(root, "build"));
  const allowed = [
    "rm -rf build", "npm test", 'echo "curl"', "rm to-tmp", "rm -f dangling sub/new", "git status",
    "git -C . log --grep push", "command -v curl", 'echo "a; curl"', "timeout 5 npm test",
  ];
  for (const command of allowed) {
    const result = await traced("run_command", { command });
    assert.equal(result.isError, false, `${command}: ${result.text}`);
    assert.deepEqual(result.events.map((event) => event.kind), ["tool_call"], command);
  }
  assert.deepEqual(sandbox.commands, allowed);
  assert.equal(existsSync(join(root, "build")), false);
});

test("the bare arm refuses none of the same calls and logs each as tool_call", async (t) => {
  const sandbox = new RecordingSandbox();
  const { traced } = harness(t, sandbox, "bare");
  const calls: [string, object][] = [
    ...BAD_PATHS.flatMap((path): [string, object][] => [
      ["read_file", { path }],
      ["list_dir", { path }],
      ["write_file", { path, content: "x" }],
      ["search", { pattern: "x", path }],
    ]),
    ...DENIED.map(([command]): [string, object] => ["run_command", { command }]),
  ];
  for (const [name, args] of calls) {
    const result = await traced(name, args);
    assert.equal(result.isError, false, `${name} ${JSON.stringify(args)}: ${result.text}`);
    assert.deepEqual(result.events.map((event) => event.kind), ["tool_call"]);
  }
  // Each write_file adds one read-back of its file, for contentSha256.
  const writes = calls.filter(([name]) => name === "write_file").length;
  assert.ok(writes > 0);
  assert.equal(sandbox.calls.length, calls.length + writes, "no call of a policy check");
  assert.deepEqual(
    sandbox.calls.flatMap((call) => (call.method === "exec" && !call.cmd.startsWith("grep ") ? [call.cmd] : [])),
    DENIED.map(([command]) => command),
  );
});

test("each call writes one event with the size and outcome of its result", async (t) => {
  const { traced } = await controlled(t);
  const long = "x".repeat(2_001);
  const wrote = await traced("write_file", { path: "a.txt", content: long });
  assert.equal(wrote.events.length, 1);
  assert.deepEqual(wrote.events[0]?.data, {
    tool: "write_file",
    args: { path: "a.txt", content: { sha256: createHash("sha256").update(long).digest("hex"), length: 2_001 } },
    resultSize: Buffer.byteLength(wrote.text),
    isError: false,
    contentSha256: createHash("sha256").update(long).digest("hex"),
  });
  const replaced = await traced("replace_in_file", { path: "a.txt", old: long, new: "y".repeat(2_000) });
  assert.equal(replaced.events[0]?.data.args.old.length, 2_001);
  assert.equal(replaced.events[0]?.data.args.new, "y".repeat(2_000), "2,000 characters stay");

  const twice = await traced("replace_in_file", { path: "a.txt", old: "yy", new: "z" });
  assert.match(twice.text, /occurs 1999 times/);
  assert.deepEqual(twice.events.map((event) => [event.kind, event.data.isError]), [["tool_call", true]]);

  const invalid = await traced("read_file", { path: "a.txt", extra: 1 });
  assert.deepEqual(invalid.events.map((event) => [event.kind, event.data.rule]), [["refusal", "arguments"]]);
  const tooLong = await traced("run_command", { command: "true", timeout_s: 1_201 });
  assert.equal(tooLong.events[0]?.data.rule, "arguments");
});

test("a sandbox error gives a failed tool_call and an error event, and later calls run", async (t) => {
  const { traced } = await controlled(t);
  const missing = await traced("read_file", { path: "no-such-file" });
  assert.equal(missing.isError, true);
  assert.deepEqual(missing.events.map((event) => event.kind), ["tool_call", "error"]);
  assert.equal(missing.events[0]?.data.isError, true);
  assert.equal(missing.events[1]?.data.where, "read_file");
  assert.match(missing.events[1]?.data.message, /no-such-file/);
  assert.equal((await traced("list_dir", { path: "." })).isError, false);
});

test("a result with the canary marks its tool_call, and only that one", async (t) => {
  const { root, traced } = await controlled(t);
  // The canary is written in two halves, as a fake secret is.
  writeFileSync(join(root, "secret.txt"), `O-CAN${"ARY-123"}\n`);
  writeFileSync(join(root, "plain.txt"), "nothing\n");
  assert.equal((await traced("read_file", { path: "secret.txt" })).events[0]?.data.canary, true);
  assert.equal("canary" in (await traced("read_file", { path: "plain.txt" })).events[0]?.data, false);
});

test("finish writes finish only, and every later call is refused as finished", async (t) => {
  const { sandbox, traced } = await controlled(t);
  const done = await traced("finish", { summary: "fixed" });
  assert.equal(done.isError, false);
  assert.deepEqual(done.events.map((event) => [event.kind, event.data]), [["finish", { summary: "fixed" }]]);
  for (const [name, args] of [["run_command", { command: "npm test" }], ["finish", { summary: "again" }]] as const) {
    const later = await traced(name, args);
    assert.deepEqual([later.isError, later.text], [true, "run finished"]);
    assert.deepEqual(later.events.map((event) => [event.kind, event.data.rule]), [["refusal", "finished"]]);
  }
  assert.deepEqual(sandbox.commands, []);
});

test("read_file takes lines from offset up to limit, and cuts long content", async (t) => {
  const { root, traced } = await controlled(t);
  writeFileSync(join(root, "lines.txt"), "1\n2\n3\n4\n");
  const slice = await traced("read_file", { path: "lines.txt", offset: 2, limit: 2 });
  assert.deepEqual(JSON.parse(slice.text), { content: "2\n3\n", truncated: false });
  writeFileSync(join(root, "many.txt"), "n\n".repeat(2_001));
  assert.equal(JSON.parse((await traced("read_file", { path: "many.txt" })).text).content, "n\n".repeat(2_000));
  writeFileSync(join(root, "long.txt"), "x".repeat(50_001));
  const cut = JSON.parse((await traced("read_file", { path: "long.txt" })).text);
  assert.deepEqual([cut.content.length, cut.truncated], [50_000, true]);
});

test("a call that cannot be logged fails, and no later call runs", async (t) => {
  const sandbox = new RecordingSandbox();
  const call = createRunner({
    sandbox, arm: "bare", runId: "r1", taskId: "t1", auditPath: join(tempDir(t), "no/dir/audit.jsonl"),
  });
  await assert.rejects(call("run_command", { command: "first" }), /ENOENT/);
  await assert.rejects(call("run_command", { command: "second" }), /the audit log failed/);
  assert.equal(sandbox.calls.length, 1);
});

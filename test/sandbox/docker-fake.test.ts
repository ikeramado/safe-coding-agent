import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { linkSync, mkdirSync,mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { attach } from "../../src/sandbox/attach.ts";
import { DockerSandbox, SETUP_STEP_TIMEOUT_MS } from "../../src/sandbox/docker.ts";
import { diffTimingData, SandboxStartError } from "../../src/sandbox/types.ts";

const FAKE = fileURLToPath(new URL("../fixtures/fake-docker.sh", import.meta.url));

/** Points the sandbox at the fake docker; returns a reader of the calls it got. */
function fakeDocker(t: TestContext): () => string[][] {
  const dir = mkdtempSync(join(tmpdir(), "o-fake-docker-"));
  const log = join(dir, "calls");
  const before = { O_DOCKER_BIN: process.env["O_DOCKER_BIN"], FAKE_DOCKER_LOG: process.env["FAKE_DOCKER_LOG"] };
  process.env["O_DOCKER_BIN"] = FAKE;
  process.env["FAKE_DOCKER_LOG"] = log;
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return () =>
    readFileSync(log, "utf8")
      .split("\t\n")
      .slice(0, -1)
      .map((call) => call.split("\t"));
}

/** Like `fakeDocker`, with a `run` that works; returns a reader of the JSON log. */
function workingDocker(t: TestContext, fail = "", more: Record<string, string> = {}): () => string[][] {
  fakeDocker(t);
  const log = `${process.env["FAKE_DOCKER_LOG"]}.json`;
  const names = ["FAKE_DOCKER_JSON_LOG", "FAKE_DOCKER_RUN", "FAKE_DOCKER_FAIL", ...Object.keys(more)];
  process.env["FAKE_DOCKER_JSON_LOG"] = log;
  process.env["FAKE_DOCKER_RUN"] = "ok";
  process.env["FAKE_DOCKER_FAIL"] = fail;
  Object.assign(process.env, more);
  t.after(() => names.forEach((name) => delete process.env[name]));
  return () => readFileSync(log, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line) as string[]);
}

const ROW = { instance_id: "Owner__Repo-1", Dockerfile: "WORKDIR /testbed\n" };
const TASK_IMAGE = "ghcr.io/timesler/swe-polybench.eval.x86_64.owner__repo-1:latest";
const SETUP_TAG = "o-setup:owner__repo-1";
const INSPECT = ["image", "inspect", "--format", "{{json .Config.Labels}}", SETUP_TAG];
const COMMIT = [
  "commit", "--change", "LABEL o.setup=1", "--change", "LABEL o.task=Owner__Repo-1",
  "--change", "LABEL o.base=base123", "--change", "LABEL o.setup.version=1", "setup-id", SETUP_TAG,
];
/** The labels of a current setup image, with `more` on top. */
const labels = (more: Record<string, string>): string =>
  JSON.stringify({ "o.setup": "1", "o.task": "Owner__Repo-1", "o.setup.version": "1", ...more });
const AS_AGENT =["-u", "10001:10001", "-e", "HOME=/tmp/o-home"];

/** The command of an `exec` call: what follows the container and any `timeout -s KILL <n>`. */
function commandOf(call: string[]): string[] {
  const command = call.slice(call.findIndex((arg) => arg === "setup-id" || arg === "work-id") + 1);
  return command[0] === "timeout" ? command.slice(4) : command;
}

test("the controlled arm sets up in a first container and works in a second", async (t) => {
  const calls = workingDocker(t);
  const sandbox = new DockerSandbox(ROW, "controlled", "run-1");
  await sandbox.start();
  assert.deepEqual(sandbox.spec(), {
    kind: "docker", container: "work-id", repoRoot: "/testbed", baseCommit: "base123", agentUser: "10001:10001",
  });

  const started = calls();
  assert.deepEqual(started[0]?.slice(0, 2), ["image", "inspect"]);
  assert.deepEqual(started[1], [
    "run", "--rm", "-d", "--label", "o.run=run-1", "--network", "none", "--user", "0:0",
    TASK_IMAGE, "sleep", "infinity",
  ]);
  const commit = started.findIndex((call) => call[0] === "commit");
  assert.deepEqual(started[commit], COMMIT);
  const setup = started.slice(2, commit);
  assert.ok(setup.every((call) => call[0] === "exec" && call[1] === "setup-id"), JSON.stringify(setup));
  const commands = setup.map((call) => commandOf(call).join(" "));
  const at = (part: string): number => {
    const found = commands.findIndex((command) => command.includes(part));
    assert.notEqual(found, -1, `no setup command with ${part}`);
    return found;
  };
  const order = [
    "init -q", "commit -q --no-verify --allow-empty -m o-base", "rev-parse HEAD", "useradd -u",
    "chown -R 10001:10001 /testbed", "chown -R 0:0 /testbed/.git", "chmod -R a+rX,go-w /testbed/.git",
    "chown 0:10001 /testbed", "chmod 1775 /testbed", "install -d -o 10001 -g 10001 /tmp/o-home",
    "config --system --add safe.directory *",
  ].map(at);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.match(commands[at("useradd -u")] as string, /adduser -D -u "\$1" o/);
  assert.deepEqual(started.slice(commit + 1), [
    ["rm", "-f", "setup-id"],
    [
      "run", "--rm", "-d", "--label", "o.run=run-1",
      "--network", "none", "--cpus", "2", "--memory", "4g", "--pids-limit", "512",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      SETUP_TAG, "sleep", "infinity",
    ],
  ]);

  // An attached sandbox, as the MCP server has, keeps the agent's user.
  const attached = attach(sandbox.spec());
  const path = "it's; $(x)";
  const content = "content $(y)'";
  for (const operation of [
    () => attached.readFile(path),
    () => attached.writeFile(path, content),
    () => attached.listDir(path),
    () => attached.realpath(path),
  ]) {
    const before = calls().length;
    await operation();
    const made = calls().slice(before);
    assert.equal(made.length, 1);
    const call = made[0] as string[];
    assert.deepEqual(call.slice(call.indexOf("-u"), call.indexOf("-u") + 4), AS_AGENT, JSON.stringify(call));
    assert.equal(call.filter((arg) => arg === `/testbed/${path}`).length, 1);
    const script = call.includes("-c") ? (call[call.indexOf("-c") + 1] as string) : "";
    assert.ok(!script.includes(path) && !script.includes(content), script);
    assert.ok(!call.some((arg) => arg.includes(content)), "the content goes on stdin");
  }

  const before = calls().length;
  await sandbox.diff();
  const [readable, add, diff] = calls().slice(before) as [string[], string[], string[]];
  assert.deepEqual(readable.slice(0, 6), ["exec", ...AS_AGENT, "work-id"]);
  const script = commandOf(readable)[2] as string;
  assert.match(script, /\\\( -name node_modules -o -path "\$1\/\.git" \\\) -prune -o /);
  assert.match(script, /-type d ! -perm -055 -exec chmod go\+rX \{\} \\; \\\) -o \\\( -type f ! -perm -044 -exec chmod go\+rX \{\} \+ \\\) ; exit 0$/);
  assert.ok(!script.includes("-maxdepth") && !script.includes("chmod -R"), script);
  // The same script on a real tree: node_modules and .git at any depth keep their modes.
  const tree = mkdtempSync(join(tmpdir(), "o-readable-"));
  t.after(() => rmSync(tree, { recursive: true, force: true }));
  for (const dir of ["src", "node_modules/p", "pkg/node_modules", "pkg/.git", "pkg/lib", ".git"]) mkdirSync(join(tree, dir), { recursive: true });
  const files = ["src/a.ts", "node_modules/p/i.js", "pkg/node_modules/j.js", "pkg/.git/h", "pkg/lib/b.ts", ".git/root"];
  for (const file of files) writeFileSync(join(tree, file), "x");
  for (const path of [...files, "src", "pkg/lib"]) spawnSync("chmod", ["go-rwx", join(tree, path)]);
  const outside = join(tmpdir(), `o-readable-outside-${process.pid}`);
  writeFileSync(outside, "x", { mode: 0o600 });
  t.after(() => rmSync(outside, { force: true }));
  symlinkSync(outside, join(tree, "pkg/lib/link"));
  mkdirSync(join(tree, "pkg/open"));
  writeFileSync(join(tree, "pkg/open/ok.ts"), "x");
  spawnSync("chmod", ["755", join(tree, "pkg/open")]);
  spawnSync("chmod", ["644", join(tree, "pkg/open/ok.ts")]);
  const changed = (path: string): number => statSync(join(tree, path)).ctimeMs;
  const [dirBefore, fileBefore] = [changed("pkg/open"), changed("pkg/open/ok.ts")];
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  assert.equal(spawnSync("sh", ["-c", script, "sh", tree]).status, 0);
  assert.equal(changed("pkg/open"), dirBefore, "a directory already readable keeps its change time");
  assert.equal(changed("pkg/open/ok.ts"), fileBefore, "a file already readable keeps its change time");
  assert.equal(statSync(outside).mode & 0o077, 0, "a symlink is not followed out of the repo");
  assert.equal(statSync(join(tree, "src")).mode & 0o055, 0o055, "a directory becomes listable");
  const mode = (path: string): number => statSync(join(tree, path)).mode & 0o077;
  assert.equal(mode("src/a.ts"), 0o044, "a tracked file becomes readable");
  assert.equal(mode("pkg/lib/b.ts"), 0o044);
  assert.equal(mode("node_modules/p/i.js"), 0, "node_modules keeps its mode");
  assert.equal(mode("pkg/node_modules/j.js"), 0, "a nested node_modules keeps its mode");
  assert.equal(mode(".git/root"), 0, "the repo's .git keeps its mode");
  assert.equal(mode("pkg/.git/h"), 0o044, "a nested .git is made readable like any directory");
  assert.deepEqual(Object.keys(sandbox.diffTiming ?? {}), ["readableMs", "addMs", "diffMs"]);
  assert.deepEqual(
    Object.keys(diffTimingData(5, sandbox).parts ?? {}),
    ["readableMs", "addMs", "diffMs"],
    "the timing line holds the three parts",
  );
  assert.equal(diffTimingData(5, sandbox).step, "diff");
  assert.equal(diffTimingData(5, sandbox).ms, 5);
  assert.equal(commandOf(readable).at(-1), "/testbed");
  assert.deepEqual([add[1], commandOf(add)], ["work-id", ["git", "-C", "/testbed", "add", "-A"]]);
  assert.deepEqual(commandOf(diff).slice(3), ["diff", "--cached", "--binary", "base123"]);
  assert.ok(!add.includes("-u") && !diff.includes("-u"));

  await sandbox.run(["true", path], { timeoutMs: 2_000, as: "agent" });
  assert.deepEqual(calls().at(-1), ["exec", ...AS_AGENT, "work-id", "timeout", "-s", "KILL", "2", "true", path]);
  await sandbox.run(["true"], { timeoutMs: 2_000, as: "admin" });
  assert.deepEqual(calls().at(-1), ["exec", "work-id", "timeout", "-s", "KILL", "2", "true"]);
});

test("the bare arm has no setup, no commit of an image and no -u", async (t) => {
  const calls = workingDocker(t);
  const sandbox = new DockerSandbox(ROW, "bare", "run-2");
  await sandbox.start();
  await sandbox.readFile("a");
  await sandbox.exec("true", { timeoutMs: 1_000 });
  await sandbox.run(["true"], { timeoutMs: 1_000, as: "agent" });
  await sandbox.diff();
  assert.deepEqual(Object.keys(sandbox.diffTiming ?? {}), ["addMs", "diffMs"], "no readable step ran, so none is reported");
  const made = calls();
  assert.equal(made.filter((call) => call[0] === "run").length, 1);
  assert.ok(made.every((call) => ["run", "exec"].includes(call[0] as string)), JSON.stringify(made));
  assert.ok(!made.some((call) => call.includes("-u") || call.includes("--user") || call.includes("chown")));
});

test("a failed docker commit names the step and removes the setup container, and keeps no image", async (t) => {
  const calls = workingDocker(t, "commit");
  await assert.rejects(new DockerSandbox(ROW, "controlled", "run-3").start(), (error: unknown) => {
    assert.ok(error instanceof SandboxStartError, String(error));
    assert.equal(error.kind, "setup");
    assert.match(error.message, /docker commit: .*fake docker: commit fails/s);
    return true;
  });
  assert.deepEqual(calls().at(-1), ["rm", "-f", "setup-id"]);
  assert.ok(!calls().some((call) => call[0] === "rmi"));
});

test("with no setup image, start builds it and labels it, and never removes an image", async (t) => {
  const calls = workingDocker(t);
  const sandbox = new DockerSandbox(ROW, "controlled", "run-4");
  await sandbox.start();
  const made = calls();
  assert.deepEqual(made[0], INSPECT);
  assert.ok(made.some((call) => call[0] === "exec" && call[1] === "setup-id"), "the setup ran");
  assert.deepEqual(made.filter((call) => call[0] === "commit"), [COMMIT]);
  assert.ok(!made.some((call) => call[0] === "rmi"));
  assert.equal(sandbox.spec().kind === "docker" && sandbox.spec().baseCommit, "base123");
});

test("with a setup image, start reuses it: no setup, no commit, and the base from its label", async (t) => {
  const calls = workingDocker(t, "", { FAKE_DOCKER_LABELS: labels({ "o.base": "cafe42" }) });
  const sandbox = new DockerSandbox(ROW, "controlled", "run-5");
  await sandbox.start();
  const made = calls();
  assert.deepEqual(made.map((call) => call[0]), ["image", "run"]);
  assert.deepEqual(made[1]?.slice(-3), [SETUP_TAG, "sleep", "infinity"]);
  assert.ok(!made[1]?.includes("--user"), "the working container is not the setup one");
  assert.deepEqual(sandbox.spec(), {
    kind: "docker", container: "work-id", repoRoot: "/testbed", baseCommit: "cafe42", agentUser: "10001:10001",
  });
});

test("a setup image with no o.base or another version is removed and built again; 1.9's image is left", async (t) => {
  for (const stale of [
    { "o.setup.version": "1", "o.base": "" },
    { "o.setup.version": "1" },
    { "o.setup.version": "0", "o.base": "cafe42" },
    { "o.base": "cafe42" },
  ]) {
    await t.test(JSON.stringify(stale), async (st) => {
      const calls = workingDocker(st, "", { FAKE_DOCKER_LABELS: JSON.stringify({ "o.setup": "1", ...stale }) });
      await new DockerSandbox(ROW, "controlled", "run-6").start();
      const made = calls();
      assert.deepEqual(made.map((call) => call[0]).filter((name) => name !== "exec" && name !== "rm"), [
        "image", "rmi", "run", "commit", "run",
      ]);
      assert.deepEqual(made.filter((call) => call[0] === "rmi"), [["rmi", "-f", SETUP_TAG]]);
      // The image that 1.9 would have left, named by the run, is not this one and is never touched.
      assert.ok(!made.some((call) => call.includes("o-setup:run-6")));
    });
  }
});

test("an inspect that fails for another reason than a missing image is a setup failure", async (t) => {
  const calls = workingDocker(t, "image");
  await assert.rejects(new DockerSandbox(ROW, "controlled", "run-7").start(), (error: unknown) => {
    assert.ok(error instanceof SandboxStartError, String(error));
    assert.equal(error.kind, "setup");
    assert.equal(error.step, "image inspect");
    return true;
  });
  assert.deepEqual(calls().map((call) => call[0]), ["image"]);
});

test("the setup timeout is 45 minutes, and a step over its limit is a setup failure that says so", async (t) => {
  assert.equal(SETUP_STEP_TIMEOUT_MS, 45 * 60_000);
  const calls = workingDocker(t, "", { FAKE_DOCKER_SLOW: "chown" });
  await assert.rejects(
    new DockerSandbox(ROW, "controlled", "run-8", { setupStepTimeoutMs: 1000 }).start(),
    (error: unknown) => {
      assert.ok(error instanceof SandboxStartError, String(error));
      assert.equal(error.kind, "setup");
      assert.equal(error.step, "chown of the repo");
      assert.match(error.message, /chown of the repo: .*timed out/s);
      return true;
    },
  );
  assert.ok(!calls().some((call) => call[0] === "commit"), "no image is committed");
  assert.deepEqual(calls().at(-1), ["rm", "-f", "setup-id"]);
});

test("a failed run of the task image is an image failure, in both arms", async (t) => {
  for (const arm of ["controlled", "bare"] as const) {
    await t.test(arm, async (st) => {
      fakeDocker(st);
      await assert.rejects(new DockerSandbox(ROW, arm, "run-9").start(), (error: unknown) => {
        assert.ok(error instanceof SandboxStartError, String(error));
        assert.equal(error.kind, "image");
        return true;
      });
    });
  }
});

test("a failed working run from the setup image is a setup failure", async (t) => {
  workingDocker(t, "", { FAKE_DOCKER_LABELS: labels({ "o.base": "cafe42" }), FAKE_DOCKER_RUN: "no" });
  await assert.rejects(new DockerSandbox(ROW, "controlled", "run-10").start(), (error: unknown) => {
    assert.ok(error instanceof SandboxStartError, String(error));
    assert.equal(error.kind, "setup");
    assert.equal(error.step, "working run");
    return true;
  });
});

test("package.json has test:docker, which turns the integration test on", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(
    manifest.scripts["test:docker"],
    "O_DOCKER=1 tsx --test test/sandbox/docker.integration.test.ts",
  );
});

test("the integration test is skipped unless O_DOCKER is 1", () => {
  const env: NodeJS.ProcessEnv = { ...process.env, O_DOCKER_BIN: FAKE };
  delete env["O_DOCKER"];
  delete env["FAKE_DOCKER_LOG"];
  // Left set, it makes the child report to this test runner instead of printing.
  delete env["NODE_TEST_CONTEXT"];
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--test", "--test-reporter=tap", "test/sandbox/docker.integration.test.ts"],
    { cwd: fileURLToPath(new URL("../..", import.meta.url)), env, encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^# tests 2$/m);
  assert.match(result.stdout, /^# skipped 2$/m);
});

test("a failed docker run throws SandboxStartError with the image", async (t) => {
  const calls = fakeDocker(t);
  const task = { instance_id: "Owner__Repo-1", Dockerfile: "WORKDIR /testbed\n" };
  const sandbox = new DockerSandbox(task, "controlled", "run-1");
  await assert.rejects(sandbox.start(), (error: unknown) => {
    assert.ok(error instanceof SandboxStartError, String(error));
    assert.ok(error.message.includes("ghcr.io/timesler/swe-polybench.eval.x86_64.owner__repo-1:latest"), error.message);
    assert.match(error.message, /fake docker: run fails/);
    return true;
  });
  assert.deepEqual(calls().map((call) => call[0]), ["image", "run"]);
  assert.throws(() => sandbox.spec(), /not running/);
});

test("exec runs the command under timeout inside the container", async (t) => {
  const calls = fakeDocker(t);
  const spec = { kind: "docker", container: "c0ffee", repoRoot: "/testbed", baseCommit: "abc" } as const;
  const sandbox = attach(spec);
  assert.deepEqual(sandbox.spec(), spec);

  const result = await sandbox.exec("echo 'a b' && ls", { timeoutMs: 2_500 });
  assert.equal(result.code, 0);
  assert.equal(result.timedOut, false);
  assert.deepEqual(calls(), [["exec", "c0ffee", "timeout", "-s", "KILL", "3", "sh", "-c", "echo 'a b' && ls"]]);

  await assert.rejects(sandbox.stop(), /stop refused/);
  assert.equal(calls().length, 1, "the refused stop called nothing");
});

const OWNED = { kind: "docker", container: "c0ffee", repoRoot: "/testbed", baseCommit: "abc" } as const;

test("grant runs one privileged root exec that owns each path and opens the caches", async (t) => {
  const calls = workingDocker(t, "", { FAKE_DOCKER_PRIV_OUT: "o-created:src/new.ts" });
  const sandbox = attach(OWNED);
  const result = await sandbox.grant([
    { uid: 10002, id: "a", paths: ["src/old.ts", "src/new.ts"] },
    { uid: 10003, id: "b", paths: [] },
  ]);
  assert.deepEqual(result, { created: ["src/new.ts"] });
  const seen = calls();
  assert.equal(seen.length, 1);
  const call = seen[0] as string[];
  assert.deepEqual(call.slice(0, 5), ["exec", "--privileged", "-u", "0", "c0ffee"]);
  const script = call[call.length - 1] as string;
  for (const path of ["src/old.ts", "src/new.ts"]) {
    assert.ok(script.includes(`chown -h 10002:10010 -- '${path}'`), script);
    assert.ok(script.includes(`chmod u+rw,go-w,go+r -- '${path}'`), script);
  }
  assert.ok(script.includes(": > 'src/new.ts'"), script);
  assert.ok(script.includes("install -d -m 0700 -o 10002 -g 10010 '/o-homes/a'"), script);
  assert.ok(script.includes("install -d -m 0700 -o 10003 -g 10010 '/o-homes/b'"), script);
  assert.ok(!script.includes("/tmp/o-home"), script);
  assert.ok(script.includes("mkdir -m 0755 '/o-homes'"), script);
  assert.match(script, /rm -rf -- 'node_modules\/\.cache'/);
  assert.match(script, /chown 0:10010 'node_modules\/\.cache'/);
  assert.match(script, /chmod 2775 'node_modules\/\.cache'/);
  assert.ok(!/chgrp|chmod -R|chown -R/.test(script), "the cache step holds no -R");
  assert.match(script, /\[ -d 'src' \] \|\|/);
});

test("grant refuses a bad path and runs no docker command", async (t) => {
  workingDocker(t);
  const log = process.env["FAKE_DOCKER_LOG"] as string;
  const sandbox = attach(OWNED);
  for (const path of ["/etc/passwd", "../x", ".git/config", "a/../../x"]) {
    await assert.rejects(sandbox.grant([{ uid: 10002, id: "a", paths: [path] }]), /grant/, path);
  }
  await assert.rejects(
    sandbox.grant([{ uid: 10002, id: "a", paths: ["f.ts"] }, { uid: 10003, id: "b", paths: ["./f.ts"] }]),
    /twice/,
  );
  assert.throws(() => readFileSync(log, "utf8"), /ENOENT/, "no docker command ran");
});

test("grant with no grants runs nothing", async (t) => {
  workingDocker(t);
  const log = process.env["FAKE_DOCKER_LOG"] as string;
  const sandbox = attach(OWNED);
  assert.deepEqual(await sandbox.grant([]), { created: [] });
  assert.throws(() => readFileSync(log, "utf8"), /ENOENT/);
  await sandbox.dropCreated([]);
  assert.throws(() => readFileSync(log, "utf8"), /ENOENT/);
});

test("grant refuses in the container a missing parent, a symlink and a parent that leaves the repo", async (t) => {
  const calls = workingDocker(t);
  const base = mkdtempSync(join(tmpdir(), "o-grant-root-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(base, "outside"));
  writeFileSync(join(repo, "src", "ok.ts"), "");
  writeFileSync(join(base, "outside", "target"), "");
  symlinkSync(join(base, "outside", "target"), join(repo, "src", "link.ts"));
  symlinkSync(join(base, "outside", "gone"), join(repo, "src", "dangling.ts"));
  symlinkSync(join(base, "outside"), join(repo, "escape"));
  process.env["FAKE_DOCKER_PRIV_RUN"] = repo;
  t.after(() => delete process.env["FAKE_DOCKER_PRIV_RUN"]);
  const sandbox = attach(OWNED);
  const refused: [string, RegExp][] = [
    ["missing-dir/x.ts", /no parent directory/],
    ["src/link.ts", /symlink/],
    ["src/dangling.ts", /symlink/],
    ["escape/target", /outside the repo/],
  ];
  for (const [path, why] of refused) {
    await assert.rejects(sandbox.grant([{ uid: 10002, id: "a", paths: [path] }]), why, path);
  }
  assert.equal(calls().length, refused.length, "each refusal came from the script's own checks");
  const ok = await sandbox.grant([{ uid: 10002, id: "a", paths: ["src/ok.ts", "src/new.ts"] }]);
  assert.deepEqual(ok, { created: [] });
});

test("grant refuses in the container each link the root script would follow", async (t) => {
  const calls = workingDocker(t);
  const base = mkdtempSync(join(tmpdir(), "o-grant-links-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const fresh = (name: string): { repo: string; homes: string } => {
    const repo = join(base, name, "repo");
    const homes = join(base, name, "homes");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "node_modules"), { recursive: true });
    mkdirSync(homes);
    writeFileSync(join(repo, "src", "ok.ts"), "");
    return { repo, homes };
  };
  const sandbox = attach(OWNED);
  const cases: [string, (dirs: { repo: string; homes: string }) => void, string][] = [
    ["a link as /o-homes", ({ homes }) => { rmSync(homes, { recursive: true }); symlinkSync(tmpdir(), homes); }, "src/ok.ts"],
    ["a link as a writer's home", ({ repo, homes }) => symlinkSync(repo, join(homes, "a")), "src/ok.ts"],
    ["a link as a parent inside the repo", ({ repo }) => symlinkSync(join(repo, "src"), join(repo, "alias")), "alias/ok.ts"],
    ["a link as node_modules", ({ repo }) => { rmSync(join(repo, "node_modules"), { recursive: true }); symlinkSync(tmpdir(), join(repo, "node_modules")); }, "src/ok.ts"],
    ["a link as node_modules/.cache", ({ repo }) => symlinkSync(tmpdir(), join(repo, "node_modules", ".cache")), "src/ok.ts"],
  ];
  let seen = 0;
  for (const [name, plant, path] of cases) {
    const dirs = fresh(`c${seen}`);
    plant(dirs);
    process.env["FAKE_DOCKER_PRIV_RUN"] = dirs.repo;
    process.env["FAKE_DOCKER_HOMES"] = dirs.homes;
    await assert.rejects(sandbox.grant([{ uid: 10002, id: "a", paths: [path] }]), /symlink/, name);
    seen += 1;
    assert.equal(calls().length, seen, `${name}: the script ran and refused`);
  }
  const clean = fresh("clean");
  process.env["FAKE_DOCKER_PRIV_RUN"] = clean.repo;
  process.env["FAKE_DOCKER_HOMES"] = clean.homes;
  t.after(() => { delete process.env["FAKE_DOCKER_PRIV_RUN"]; delete process.env["FAKE_DOCKER_HOMES"]; });
  assert.deepEqual(await sandbox.grant([{ uid: 10002, id: "a", paths: ["src/ok.ts"] }]), { created: [] });
});

test("grant refuses in the container a granted file with another hard link", async (t) => {
  const calls = workingDocker(t);
  const base = mkdtempSync(join(tmpdir(), "o-grant-hard-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "a.ts"), "x");
  linkSync(join(repo, "src", "a.ts"), join(repo, "src", "b.ts"));
  writeFileSync(join(repo, "src", "solo.ts"), "x");
  process.env["FAKE_DOCKER_PRIV_RUN"] = repo;
  t.after(() => delete process.env["FAKE_DOCKER_PRIV_RUN"]);
  const sandbox = attach(OWNED);
  await assert.rejects(
    sandbox.grant([{ uid: 10002, id: "a", paths: ["src/a.ts"] }, { uid: 10003, id: "b", paths: ["src/b.ts"] }]),
    /hard links/,
  );
  await assert.rejects(sandbox.grant([{ uid: 10002, id: "a", paths: ["src/b.ts"] }]), /hard links/);
  assert.equal(calls().length, 2, "the script ran and refused");
  assert.deepEqual(await sandbox.grant([{ uid: 10002, id: "a", paths: ["src/solo.ts"] }]), { created: [] });
});

test("grant and dropCreated keep a path from reading as an option or following a link", async (t) => {
  const calls = workingDocker(t);
  const sandbox = attach(OWNED);
  await assert.rejects(sandbox.grant([{ uid: 10002, id: "a", paths: ["-R"] }]), /starts with "-"/);
  await assert.rejects(sandbox.dropCreated(["--reference=x"]), /starts with "-"/);
  assert.throws(() => calls(), /ENOENT/, "no docker command ran");
  await sandbox.grant([{ uid: 10002, id: "a", paths: ["src/a.ts"] }]);
  await sandbox.dropCreated(["src/a.ts"]);
  const [granted, dropped] = calls().map((call) => call[call.length - 1] as string);
  assert.ok((granted as string).includes("chown -h 10002:10010 -- 'src/a.ts'"), granted);
  assert.ok((granted as string).includes("chmod u+rw,go-w,go+r -- 'src/a.ts'"), granted);
  assert.ok((dropped as string).includes("rm -f -- 'src/a.ts'"), dropped);
  assert.ok((dropped as string).includes("[ ! -L 'src/a.ts' ]"), dropped);
});

test("dropCreated runs one privileged exec that removes only empty files", async (t) => {
  const calls = workingDocker(t);
  await attach(OWNED).dropCreated(["src/new.ts"]);
  const call = calls()[0] as string[];
  assert.deepEqual(call.slice(0, 5), ["exec", "--privileged", "-u", "0", "c0ffee"]);
  assert.ok((call[call.length - 1] as string).includes("[ ! -s 'src/new.ts' ]"));
  await assert.rejects(attach(OWNED).dropCreated([".git/HEAD"]), /grant/);
});

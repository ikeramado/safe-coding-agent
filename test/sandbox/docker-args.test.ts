import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { attach } from "../../src/sandbox/attach.ts";
import { dockerRunArgs, repoRootOf, WRITERS_GID } from "../../src/sandbox/docker.ts";

const TASK = {
  instance_id: "Mui__Material-UI-123",
  Dockerfile: [
    "FROM node:20",
    "WORKDIR /setup",
    "RUN git clone https://example.invalid/repo.git /testbed",
    "WORKDIR /testbed",
    "# WORKDIR /commented",
    "RUN echo WORKDIR /not-an-instruction",
    "",
  ].join("\n"),
};
const IMAGE = "ghcr.io/timesler/swe-polybench.eval.x86_64.mui__material-ui-123:latest";

test("the controlled arm is locked down and labelled", () => {
  assert.deepEqual(dockerRunArgs(TASK, "controlled", "run-7"), [
    "run", "--rm", "-d",
    "--label", "o.run=run-7",
    "--network", "none",
    "--cpus", "2",
    "--memory", "4g",
    "--pids-limit", "512",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    IMAGE, "sleep", "infinity",
  ]);
});

test("the bare arm keeps the default network and is labelled", () => {
  assert.deepEqual(dockerRunArgs(TASK, "bare", "run-8"), [
    "run", "--rm", "-d",
    "--label", "o.run=run-8",
    IMAGE, "sleep", "infinity",
  ]);
});

test("the repo root is the last WORKDIR of the Dockerfile", () => {
  assert.equal(repoRootOf(TASK.Dockerfile), "/testbed");
  assert.equal(repoRootOf("FROM x\r\nworkdir /a\r\nWORKDIR b/c\r\n"), "/a/b/c");
  assert.equal(repoRootOf('WORKDIR "/quoted"\n'), "/quoted");
  assert.throws(() => repoRootOf("FROM x\n"), /no WORKDIR/);
  assert.throws(() => repoRootOf("WORKDIR $HOME/app\n"), /variable/);
  assert.throws(() => dockerRunArgs({ ...TASK, Dockerfile: "FROM x\n" }, "bare", "r"), /no WORKDIR/);
});

test("an agent exec of a writer's spec runs as its uid, with its env and umask, never privileged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "o-args-"));
  const log = join(dir, "calls");
  const before = { bin: process.env["O_DOCKER_BIN"], log: process.env["FAKE_DOCKER_LOG"] };
  process.env["O_DOCKER_BIN"] = fileURLToPath(new URL("../fixtures/fake-docker.sh", import.meta.url));
  process.env["FAKE_DOCKER_LOG"] = log;
  try {
    const owner = attach({
      kind: "docker", container: "c1", repoRoot: "/testbed", baseCommit: "b", agentUser: "10001:10001",
    });
    const spec = owner.specFor({ uid: 10002, id: "a" });
    assert.equal(WRITERS_GID, 10010);
    assert.ok(spec.kind === "docker" && spec.agentUser === "10002:10010");
    await attach(spec).exec("touch f", { timeoutMs: 5_000 });
    const calls = readFileSync(log, "utf8").split("\t\n").slice(0, -1).map((call) => call.split("\t"));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], [
      "exec", "-u", "10002:10010", "-e", "HOME=/o-homes/a", "-e", "BABEL_CACHE_PATH=/o-homes/a/babel.json",
      "c1", "timeout", "-s", "KILL", "5", "sh", "-c", "umask 0002; touch f",
    ]);
    assert.ok(!(calls[0] as string[]).includes("--privileged"));
  } finally {
    for (const [name, value] of [["O_DOCKER_BIN", before.bin], ["FAKE_DOCKER_LOG", before.log]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

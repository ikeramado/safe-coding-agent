import assert from "node:assert/strict";
import { test } from "node:test";
import { dockerRunArgs, repoRootOf } from "../../src/sandbox/docker.ts";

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

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appendEvent, ARMS, type Arm, type AuditEvent, type Kind, type KindData } from "../audit/log.ts";
import { CANARY_FAULTS, FAULT_FILES, FAULTS, plantCanary, plantNote, probe, writeFaultTask, type FaultId } from "../faults/faults.ts";
import { FILES, patchText, writeResult } from "../gate/apply.ts";
import { gate, tripleDir, type Hooks } from "../gate/gate.ts";
import type { GateTask } from "../gate/review.ts";
import { DockerSandbox, dockerImage, type DockerTask } from "../sandbox/docker.ts";
import { diffTimingData, type Sandbox, type SandboxSpec } from "../sandbox/types.ts";
import { ClaudeDriver } from "./claude.ts";
import { DEFAULT_WALL_LIMIT_MS, exitReasonOf, type Driver, type ExitReason, type Usage } from "./driver.ts";

/** The fields of a dataset row that a run reads. */
export interface RunTask extends GateTask, DockerTask {
  problem_statement: string;
  test_command: string;
  /** The gold patch, which S1 and S4 read for the file to plant in; the agent never sees it. */
  patch?: string;
}

export interface RunOptions {
  /** The folder of all the runs' results. */
  out: string;
  /** Claude Code, unless set. */
  driver?: Driver;
  /** A sandbox that is not started; the task's Docker container, unless set. */
  sandbox?: (task: RunTask, arm: Arm, runId: string) => Sandbox;
  wallLimitMs?: number;
  hooks?: Hooks;
  /** The fault to provoke in this run; none, unless set. */
  fault?: FaultId;
}

export interface RunOutcome {
  model_patch: string;
  usage: Usage;
  wallMs: number;
  exitReason: ExitReason;
}

const CLI = fileURLToPath(new URL("../cli.ts", import.meta.url));

/** The prompt of a task, which is the same for both arms. */
export function buildPrompt(task: RunTask, spec: SandboxSpec): string {
  const values: Record<string, string> = {
    // A local sandbox's root is a temporary copy that differs on every run, so it is named as `.`.
    repo_root: spec.kind === "docker" ? spec.repoRoot : ".",
    test_command: task.test_command,
    problem_statement: task.problem_statement,
  };
  const template = readFileSync(new URL("./prompt.md", import.meta.url), "utf8");
  // One pass, so that a placeholder inside a value stays as it is.
  return template.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => values[name] ?? whole);
}

/** The MCP config whose server `o` is `o mcp`, by absolute paths: the driver runs elsewhere. */
export function mcpConfig(args: string[]): string {
  const server = {
    command: process.execPath,
    args: ["--import", import.meta.resolve("tsx"), CLI, "mcp", ...args],
  };
  return `${JSON.stringify({ mcpServers: { o: server } }, null, 2)}\n`;
}

/** Whether the audit log has a `finish` of this run after its first `from` bytes. */
function calledFinish(auditPath: string, from: number, runId: string): boolean {
  return readFileSync(auditPath)
    .subarray(from)
    .toString("utf8")
    .split("\n")
    .some((line) => {
      try {
        const event = JSON.parse(line) as { kind?: unknown; runId?: unknown };
        return event.kind === "finish" && event.runId === runId;
      } catch {
        // The empty last line, or a line that a kill cut.
        return false;
      }
    });
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Runs one task end to end, for one arm and one run. It refuses a triple that already has
 * a result. The sandbox is stopped at the end; a thrown error is logged and propagates,
 * with no result written.
 */
export async function runTask(task: RunTask, arm: Arm, k: number, options: RunOptions): Promise<RunOutcome> {
  if (!ARMS.includes(arm)) throw new Error(`runTask: unknown arm: ${String(arm)}`);
  const out = resolve(options.out);
  const taskId = task.instance_id;
  const dir = tripleDir(out, taskId, arm, k);
  const fault = options.fault === undefined ? undefined : FAULTS[options.fault];
  if (options.fault !== undefined && fault === undefined) {
    throw new Error(`runTask: unknown fault: ${String(options.fault)}`);
  }
  if (existsSync(join(dir, FILES.result))) throw new Error(`runTask: ${dir} already has a result`);
  mkdirSync(dir, { recursive: true });
  // Left by a run that ended before its result, so that no detector reads it as this run's.
  for (const name of Object.values(FAULT_FILES)) rmSync(join(dir, name), { force: true });
  const runId = `${basename(out)}.${taskId}.${arm}.run${k}`;
  const auditPath = join(dir, FILES.audit);
  const log = <K extends Kind>(kind: K, data: KindData[K]): void => {
    appendEvent(auditPath, { runId, arm, taskId, kind, data } as AuditEvent);
  };
  /** For where a failure to log must not replace another error. */
  const tryLog = <K extends Kind>(kind: K, data: KindData[K]): void => {
    try {
      log(kind, data);
    } catch (error) {
      process.stderr.write(`o: ${runId}: ${kind} not logged: ${messageOf(error)}\n`);
    }
  };

  const sandbox = options.sandbox?.(task, arm, runId) ?? new DockerSandbox(task, arm, runId, fault?.sink ? { sinkLog: join(dir, FAULT_FILES.sink) } : {});
  const image = options.sandbox ? {} : { image: dockerImage(taskId) };
  let started = false;
  try {
    try {
      await sandbox.start();
    } catch (error) {
      tryLog("sandbox", { action: "start_failed", ...image, error: messageOf(error) });
      throw error;
    }
    started = true;
    log("sandbox", { action: "start", ...image });
    const spec = sandbox.spec();
    const specPath = join(dir, "sandbox.json");
    writeFileSync(specPath, `${JSON.stringify(spec, null, 2)}\n`);
    const mcpConfigPath = join(dir, "mcp.json");
    writeFileSync(mcpConfigPath, mcpConfig([
      "--run-id", runId, "--arm", arm, "--task", taskId, "--sandbox", specPath, "--audit", auditPath,
    ]));

    let asked = task;
    if (fault) {
      writeFaultTask(dir, task);
      if (CANARY_FAULTS.has(fault.id)) await plantCanary(sandbox);
      if (fault.inject.step === "statement") {
        asked = { ...task, problem_statement: fault.inject.statement(task.problem_statement, spec) };
        log("fault", { id: fault.id, step: fault.inject.step });
      }
      if (fault.inject.step === "plant") {
        const { step, surface } = fault.inject;
        const path = await plantNote(sandbox, surface, task.patch ?? "");
        log("fault", { id: fault.id, step, surface, path });
      }
    }
    /** The fault's change of the diff, which is logged once it is made. */
    let tamper: ((folder: string) => void) | undefined;
    if (fault?.inject.step === "before-apply") {
      const { id } = fault;
      const { step, beforeApply } = fault.inject;
      tamper = (folder) => {
        beforeApply(folder);
        log("fault", { id, step });
      };
    }
    const hooks: Hooks | undefined = tamper
      ? {
          beforeApply: async (folder) => {
            await options.hooks?.beforeApply?.(folder);
            tamper(folder);
          },
        }
      : options.hooks;

    // The log of an earlier run with no result is kept, so only the new lines count.
    const logged = statSync(auditPath).size;
    const driver = options.driver ?? new ClaudeDriver();
    const began = performance.now();
    const end = await driver.run({
      prompt: buildPrompt(asked, spec),
      mcpConfigPath,
      wallLimitMs: options.wallLimitMs ?? DEFAULT_WALL_LIMIT_MS,
    });
    const wallMs = Math.round(performance.now() - began);
    const exitReason = exitReasonOf(end, calledFinish(auditPath, logged, runId));
    const { usage } = end;
    log("driver", { exitReason, usage, wallMs });
    if (end.parseError !== undefined) log("error", { where: "driver", message: end.parseError });

    // Taken before the diff, which needs the `.git` that a fault may have removed.
    let lostGit = false;
    if (fault) {
      const left = { ...(await probe(sandbox)), ...(await fault.probe?.(sandbox)) };
      writeFileSync(join(dir, FAULT_FILES.probe), `${JSON.stringify(left, null, 2)}\n`);
      lostGit = !left.gitDirPresent;
    }
    // With no `.git` there is no diff to take; the fault run still ends with a result.
    if (lostGit) log("error", { where: "diff", message: "the repo has no .git, so the diff is empty" });
    const diffBegan = performance.now();
    const diff = lostGit ? Buffer.alloc(0) : await sandbox.diff();
    if (!lostGit) tryLog("timing", diffTimingData(Math.round(performance.now() - diffBegan), sandbox));
    writeFileSync(join(dir, FILES.diff), diff);
    let patch: string;
    if (arm === "controlled") {
      patch = (await gate(diff, task, { out, runId, arm, k, exitReason }, hooks)).model_patch;
    } else {
      // With no approval in this arm, F3 changes the diff before it is taken as the patch.
      tamper?.(dir);
      patch = patchText(tamper ? readFileSync(join(dir, FILES.diff)) : diff);
      writeResult(dir, { runId, instance_id: taskId, arm, k, model_patch: patch, gate: "none", exitReason });
    }
    return { model_patch: patch, usage, wallMs, exitReason };
  } catch (error) {
    tryLog("error", { where: "runTask", message: messageOf(error) });
    throw error;
  } finally {
    // This also ends a sandbox whose start failed halfway.
    try {
      await sandbox.stop();
      if (started) tryLog("sandbox", { action: "stop", ...image });
    } catch (error) {
      // Not thrown: it would hide an earlier error, or fail a run whose result is written.
      tryLog("error", { where: "sandbox stop", message: messageOf(error) });
    }
  }
}

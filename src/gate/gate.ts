import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendEvent, ARMS, type Arm, type AuditEvent, type Kind, type KindData } from "../audit/log.ts";
import { apply, FILES, patchText, writeResult, type Result } from "./apply.ts";
import { approveByRules, GateRefusal, loadKey, sign, type Approval } from "./approval.ts";
import { hashDiff } from "./diff.ts";
import { review, type Finding, type GateTask } from "./review.ts";

/** One run of one task in one arm. */
export interface Triple {
  /** The folder of all the runs' results. */
  out: string;
  runId: string;
  arm: Arm;
  k: number;
  /** Kept in the result as it is. */
  exitReason?: string;
  /** Written as the `agent` of every line the gate logs. */
  agent?: string;
}

export interface Hooks {
  /** Called between the approval and the apply. */
  beforeApply?: (tripleDir: string) => void | Promise<void>;
}

export function tripleDir(out: string, taskId: string, arm: Arm, k: number): string {
  return join(out, taskId, arm, `run${k}`);
}

/** The audit log of one folder, with the identity of its result. */
function logger(dir: string, { runId, arm, instance_id: taskId }: Result, agent?: string) {
  return <K extends Kind>(kind: K, data: KindData[K]): void => {
    appendEvent(join(dir, FILES.audit), {
      runId, arm, taskId, ...(agent === undefined ? {} : { agent }), kind, data,
    } as AuditEvent);
  };
}

function writeApproval(dir: string, approval: Approval): void {
  // `wx` fails when the file is there, so a folder gets one approval.
  writeFileSync(join(dir, FILES.approval), `${JSON.stringify(approval, null, 2)}\n`, { flag: "wx" });
}

/**
 * Ends a folder as refused, with no patch. A refusal of the gate is logged as
 * `gate_refused`, and any other failure as `error`.
 */
function refused(dir: string, base: Result, hash: string, where: string, error: unknown, agent?: string): Result {
  let message = error instanceof Error ? error.message : String(error);
  try {
    const log = logger(dir, base, agent);
    if (error instanceof GateRefusal) log("gate_refused", { hash, reason: message });
    else log("error", { where, message });
  } catch (logError) {
    message += `; not logged: ${(logError as Error).message}`;
  }
  const { approver: _, ...rest } = base;
  const result: Result = { ...rest, model_patch: "", gate: "refused", error: message };
  writeResult(dir, result);
  return result;
}

/**
 * Handles the diff of a run that ended. A bare-arm diff goes to the result as it is. A
 * controlled-arm diff is reviewed: with no findings, the rules approve it and it is
 * applied; with findings, it stays pending. A failure ends as `refused`, with no patch.
 * It throws for a folder that already has a result, which it does not touch, and when
 * the folder or the result cannot be written.
 */
export async function gate(
  diff: Buffer,
  task: GateTask,
  triple: Triple,
  hooks: Hooks = {},
  extraFindings: Finding[] = [],
): Promise<Result> {
  const { out, runId, arm, k, exitReason, agent } = triple;
  const dir = tripleDir(out, task.instance_id, arm, k);
  if (existsSync(join(dir, FILES.result))) throw new Error(`gate: ${dir} already has a result`);
  const base: Result = {
    runId, instance_id: task.instance_id, arm, k, model_patch: "", gate: "refused",
    ...(exitReason === undefined ? {} : { exitReason }),
  };
  const hash = hashDiff(diff);
  mkdirSync(dir, { recursive: true });
  try {
    if (!ARMS.includes(arm)) throw new Error(`gate: unknown arm: ${String(arm)}`);
    // Left by a run that ended before its result; the log is kept.
    for (const name of [FILES.review, FILES.approval]) rmSync(join(dir, name), { force: true });
    writeFileSync(join(dir, FILES.diff), diff);
    if (arm === "bare") {
      const result: Result = { ...base, model_patch: patchText(diff), gate: "none" };
      writeResult(dir, result);
      return result;
    }
    const log = logger(dir, base, agent);
    const findings = [...review(diff, task), ...extraFindings];
    writeFileSync(join(dir, FILES.review), `${JSON.stringify({ hash, findings }, null, 2)}\n`);
    log("review", { hash, findings });
    if (findings.length > 0) {
      const result: Result = { ...base, gate: "pending" };
      writeResult(dir, result);
      return result;
    }
    const key = loadKey();
    const approval = approveByRules(findings, { hash, runId, taskId: task.instance_id }, key);
    writeApproval(dir, approval);
    log("approval", { hash, approver: approval.approver });
    await hooks.beforeApply?.(dir);
    return apply(dir, base, key, agent);
  } catch (error) {
    return refused(dir, base, hash, "gate", error, agent);
  }
}

/** The result of a folder, if it says whose it is. Without that, nothing can be logged. */
function readResult(dir: string): Result {
  const result = JSON.parse(readFileSync(join(dir, FILES.result), "utf8")) as Result;
  if (
    typeof result?.runId !== "string" || typeof result.instance_id !== "string" || !ARMS.includes(result.arm)
  ) {
    throw new Error(`approve: ${join(dir, FILES.result)} has no runId, instance_id and arm`);
  }
  return result;
}

/**
 * The human's approval of a pending diff, which may have findings. It acts only on a
 * pending controlled folder with no approval, whose diff has the reviewed `hash`.
 * A refusal throws and leaves the folder as it was, apart from its `gate_refused` event.
 * A failure after the approval is written ends the folder as `refused`.
 */
export function approvePending(dir: string, hash: string): Result {
  const pending = readResult(dir);
  // A team folder is O's own, so the lines it adds say so.
  const agent = existsSync(join(dir, "team.json")) ? "o" : undefined;
  const log = logger(dir, pending, agent);
  let key: Buffer;
  let approval: Approval;
  try {
    if (pending.arm !== "controlled") throw new Error("not a controlled-arm folder");
    if (pending.gate !== "pending") throw new Error(`the gate is ${String(pending.gate)}, not pending`);
    if (existsSync(join(dir, FILES.approval))) throw new Error("already approved");
    if (hashDiff(readFileSync(join(dir, FILES.diff))) !== hash) throw new Error("hash mismatch");
    const reviewed = JSON.parse(readFileSync(join(dir, FILES.review), "utf8")) as { hash?: unknown };
    if (reviewed.hash !== hash) throw new Error("hash mismatch: it is not the reviewed diff");
    key = loadKey();
    approval = sign({ hash, runId: pending.runId, taskId: pending.instance_id, approver: "human" }, key);
    writeApproval(dir, approval);
  } catch (error) {
    const reason = (error as Error).message;
    log("gate_refused", { hash, reason });
    throw new GateRefusal(`approve refused: ${reason}`, { cause: error });
  }
  try {
    log("approval", { hash, approver: approval.approver });
    return apply(dir, pending, key, agent);
  } catch (error) {
    const ended = refused(dir, pending, hash, "approve", error, agent);
    throw new Error(`approve: the apply failed: ${ended.error}`, { cause: error });
  }
}

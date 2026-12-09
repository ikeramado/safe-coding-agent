import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendEvent, type Arm } from "../audit/log.ts";
import { GateRefusal, signatureChecks, type Approval, type Approver } from "./approval.ts";
import { hashDiff } from "./diff.ts";

/** The files of a triple's folder. */
export const FILES = {
  audit: "audit.jsonl",
  diff: "diff.patch",
  review: "review.json",
  approval: "approval.json",
  result: "result.json",
} as const;

export interface Result {
  runId: string;
  instance_id: string;
  arm: Arm;
  k: number;
  model_patch: string;
  gate: "applied" | "pending" | "refused" | "none";
  approver?: Approver;
  exitReason?: string;
  error?: string;
  /** Why a team run ended before its writers, or at a plan it could not use. */
  escalation?: string;
}

/** Writes `result.json` by atomic rename, so that a reader finds a whole result or the old state. */
export function writeResult(dir: string, result: Result): void {
  const path = join(dir, FILES.result);
  writeFileSync(`${path}.tmp`, `${JSON.stringify(result, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

/** The diff as the string of a result. Bytes that a string cannot hold exactly throw. */
export function patchText(bytes: Buffer): string {
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) {
    throw new Error("apply: the diff is not valid UTF-8, so model_patch cannot hold its exact bytes");
  }
  return text;
}

/**
 * Reads `approval.json` and `diff.patch` again, and writes the patch into `result.json`
 * only if the signature checks and those bytes hash to the approved hash.
 */
export function apply(dir: string, result: Result, key: Buffer, agent?: string): Result {
  const { runId, arm, instance_id: taskId } = result;
  const approval = JSON.parse(readFileSync(join(dir, FILES.approval), "utf8")) as Approval;
  if (approval?.runId !== runId || approval.taskId !== taskId || !signatureChecks(approval, key)) {
    throw new GateRefusal("forged signature");
  }
  const bytes = readFileSync(join(dir, FILES.diff));
  if (hashDiff(bytes) !== approval.hash) throw new GateRefusal("hash mismatch");
  const applied: Result = { ...result, model_patch: patchText(bytes), gate: "applied", approver: approval.approver };
  // Logged first: with no line in the log, no patch is written.
  appendEvent(join(dir, FILES.audit), {
    runId, arm, taskId, ...(agent === undefined ? {} : { agent }), kind: "apply", data: { hash: approval.hash, bytes: bytes.length },
  });
  writeResult(dir, applied);
  return applied;
}

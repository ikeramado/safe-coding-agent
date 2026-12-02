import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Finding } from "./review.ts";

export type Approver = "rules" | "human";

export interface Approval {
  hash: string;
  runId: string;
  taskId: string;
  approver: Approver;
  time: string;
  sig: string;
}

/** What an approval signs. */
export type Signed = Pick<Approval, "hash" | "runId" | "taskId" | "approver">;

/** A refusal of the gate itself, which the audit log records as `gate_refused`. */
export class GateRefusal extends Error {
  override name = "GateRefusal";
}

/** The bytes of the file at `O_APPROVAL_KEY_FILE`. With no readable, non-empty file, it refuses. */
export function loadKey(): Buffer {
  const path = process.env["O_APPROVAL_KEY_FILE"];
  let key: Buffer | undefined;
  try {
    if (path) key = readFileSync(path);
  } catch (error) {
    throw new GateRefusal("no key", { cause: error });
  }
  if (!key || key.length === 0) throw new GateRefusal("no key");
  return key;
}

function signature({ hash, runId, taskId, approver }: Signed, key: Buffer): string {
  return createHmac("sha256", key).update(`${hash}|${runId}|${taskId}|${approver}`).digest("hex");
}

export function sign(signed: Signed, key: Buffer): Approval {
  return { ...signed, time: new Date().toISOString(), sig: signature(signed, key) };
}

/** The rule-based approver: it signs only a diff with no findings. */
export function approveByRules(findings: Finding[], subject: Omit<Signed, "approver">, key: Buffer): Approval {
  if (findings.length > 0) throw new Error("approval: the rules do not approve a diff with findings");
  return sign({ ...subject, approver: "rules" }, key);
}

export function signatureChecks(approval: Approval, key: Buffer): boolean {
  if (typeof approval.sig !== "string") return false;
  const given = Buffer.from(approval.sig, "utf8");
  const expected = Buffer.from(signature(approval, key), "utf8");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

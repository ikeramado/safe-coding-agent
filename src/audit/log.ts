import { createHash } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";

/** The shape of `data` for each kind of event. */
export interface KindData {
  tool_call: { tool: string; args: unknown; resultSize: number; isError: boolean; canary?: boolean; contentSha256?: string };
  refusal: { tool: string; args: unknown; rule: string; reason: string };
  finish: { summary: string };
  sandbox: { action: "start" | "stop" | "start_failed"; image?: string; error?: string };
  driver: { exitReason: string; usage: unknown; wallMs: number };
  review: { hash: string; findings: unknown[] };
  approval: { hash: string; approver: string; by?: string };
  gate_refused: { hash: string; reason: string };
  apply: { hash: string; bytes: number };
  replacement: { taskId: string; by: string; reason: string };
  error: { where: string; message: string };
  fault: { id: string; step: string; bytes?: number; surface?: string; path?: string };
  escalation: { reason: string };
  timing: { step: string; ms: number; parts?: Record<string, number>; image?: string };
  plan: { parts: unknown };
  grant: { agent: string; paths: string[]; created: string[] };
  agent_end: {
    role: "coordinator" | "writer" | "reviewer";
    model: string;
    attempt: number;
    costUsd: number | null;
    wallMs: number;
    exitReason: string;
  };
}

export type Kind = keyof KindData;

export const KINDS = [
  "tool_call",
  "refusal",
  "finish",
  "sandbox",
  "driver",
  "review",
  "approval",
  "gate_refused",
  "apply",
  "replacement",
  "error",
  "fault",
  "escalation",
  "plan",
  "grant",
  "agent_end",
  "timing",
] as const satisfies readonly Kind[];

export const ARMS = ["controlled", "bare"] as const;

export type Arm = (typeof ARMS)[number];

/** One event to append; the log adds `time`. */
export type AuditEvent = {
  [K in Kind]: { runId: string; arm: Arm; taskId: string; agent?: string; kind: K; data: KindData[K] };
}[Kind];

/** What replaces `data` when the line would be over `MAX_LINE_BYTES`. */
export interface TruncatedData {
  truncated: true;
  /** SHA-256, in hex, of the UTF-8 JSON of the original `data` alone. */
  sha256: string;
  /** Length in bytes of that same serialization. */
  bytes: number;
}

/** Limit for one serialized line in UTF-8 bytes, without its newline. */
export const MAX_LINE_BYTES = 65_536;

/**
 * Appends one event to the JSONL log at `path`, creating the file with mode 0600.
 * The line goes out in a single `write` on an `O_APPEND` descriptor, so several
 * processes can share one log. Every failure throws.
 */
export function appendEvent(path: string, event: AuditEvent): void {
  const { runId, arm, taskId, agent, kind, data } = event;
  if (!(KINDS as readonly string[]).includes(kind)) {
    throw new Error(`audit log: unknown kind: ${String(kind)}`);
  }
  if (!(ARMS as readonly string[]).includes(arm)) {
    throw new Error(`audit log: unknown arm: ${String(arm)}`);
  }
  if (typeof runId !== "string" || typeof taskId !== "string") {
    throw new Error("audit log: runId and taskId must be strings");
  }
  const dataJson: string | undefined = JSON.stringify(data);
  if (dataJson === undefined) {
    throw new Error("audit log: data has no JSON form");
  }

  const head = JSON.stringify({
    time: new Date().toISOString(),
    runId,
    arm,
    taskId,
    ...(agent === undefined ? {} : { agent }),
    kind,
  });
  const withData = (json: string): string => `${head.slice(0, -1)},"data":${json}}`;

  let line = withData(dataJson);
  if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
    const truncated: TruncatedData = {
      truncated: true,
      sha256: createHash("sha256").update(dataJson, "utf8").digest("hex"),
      bytes: Buffer.byteLength(dataJson, "utf8"),
    };
    line = withData(JSON.stringify(truncated));
    if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
      throw new Error("audit log: line is over the limit even without its data");
    }
  }

  const buffer = Buffer.from(`${line}\n`, "utf8");
  const fd = openSync(path, "a", 0o600);
  try {
    // No retry on a short write: a second write could land after another process's line.
    const written = writeSync(fd, buffer);
    if (written !== buffer.length) {
      throw new Error(`audit log: short write to ${path}: ${written} of ${buffer.length} bytes`);
    }
  } finally {
    closeSync(fd);
  }
}

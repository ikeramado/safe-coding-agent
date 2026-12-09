import { posix } from "node:path";
import type { TaskRow } from "../tasks/dataset.ts";
import { gitHeaderPaths, parseDiff } from "./diff.ts";

/** The most changed lines that a diff may have without a finding. */
export const MAX_CHANGED_LINES = 400;

export type RuleId = "test-file" | "too-large" | "binary" | "outside-root" | "empty" | "reviewer" | "escalation";

export interface Finding {
  rule: RuleId;
  file: string;
  /** Why, for a finding that a reviewer or a writer gave. */
  reason?: string;
}

/** What the gate reads of a dataset row. */
export type GateTask = Pick<TaskRow, "instance_id"> & { test_patch: string };

/** The paths that the task's `test_patch` changes. A patch that cannot be read throws. */
function testPatchPaths(testPatch: unknown): Set<string> {
  if (typeof testPatch !== "string") throw new Error("review: the task has no test_patch");
  const paths = new Set<string>();
  for (const line of testPatch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const found = gitHeaderPaths(line.slice("diff --git ".length).replace(/\r$/, ""));
      if (found.length === 0) throw new Error(`review: cannot read the test_patch line: ${line}`);
      for (const path of found) paths.add(posix.normalize(path));
    }
  }
  if (paths.size === 0 && testPatch.trim() !== "") {
    throw new Error("review: the test_patch has no diff --git line");
  }
  return paths;
}

/** `**\/*.test.*`, `**\/*.spec.*`, `**\/__tests__/**` and `**\/test/**`. */
export function looksLikeTest(path: string): boolean {
  const directories = path.split("/");
  const name = directories.pop() as string;
  return /\.(test|spec)\./.test(name) || directories.includes("__tests__") || directories.includes("test");
}

function leavesRoot(path: string): boolean {
  return path.startsWith("/") || path.split("/").includes("..");
}

/**
 * The findings of a diff, at most one for each rule and path. An `empty` finding names
 * `diff.patch`; a `too-large` one names the file where the count passes the limit.
 * A diff that cannot be read throws.
 */
export function review(diff: Buffer, task: GateTask): Finding[] {
  const tests = testPatchPaths(task.test_patch);
  const text = diff.toString("utf8");
  if (text.trim() === "") return [{ rule: "empty", file: "diff.patch" }];
  const findings = new Map<string, Finding>();
  const add = (rule: RuleId, file: string): void => {
    findings.set(JSON.stringify([rule, file]), { rule, file });
  };
  let changed = 0;
  let tooLarge = false;
  for (const entry of parseDiff(text)) {
    for (const path of entry.paths) {
      if (leavesRoot(path)) add("outside-root", path);
      const normal = posix.normalize(path);
      if (tests.has(normal) || looksLikeTest(normal)) add("test-file", path);
    }
    if (entry.binary) add("binary", entry.file);
    changed += entry.changed;
    if (!tooLarge && changed > MAX_CHANGED_LINES) {
      tooLarge = true;
      add("too-large", entry.file);
    }
  }
  return [...findings.values()];
}

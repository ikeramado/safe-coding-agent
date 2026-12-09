import { posix } from "node:path";
import { looksLikeTest } from "../gate/review.ts";

export const MAX_GOAL_CHARS = 2000;
export const MAX_SCOPE_PATHS = 20;

export interface Part {
  id: "a" | "b" | "c";
  goal: string;
  scope: string[];
}
export interface Plan {
  parts: Part[];
}

export class PlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanError";
  }
}

export const PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["parts"],
  properties: {
    parts: {
      type: "array",
      minItems: 2,
      maxItems: 3,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "goal", "scope"],
        properties: {
          id: { enum: ["a", "b", "c"] },
          goal: { type: "string", minLength: 1, maxLength: MAX_GOAL_CHARS },
          scope: { type: "array", minItems: 1, maxItems: MAX_SCOPE_PATHS, items: { type: "string" } },
        },
      },
    },
  },
} as const;

const IDS = ["a", "b", "c"] as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The first problem of one path, or undefined. */
function pathProblem(path: string): string | undefined {
  if (path === "") return "is empty";
  if (path.startsWith("/")) return "is absolute";
  if (path.includes("\\")) return "holds a backslash";
  if (path.split("/").includes("..")) return "holds ..";
  if (path.endsWith("/")) return "names a directory, not a file";
  if (path === "." || posix.normalize(path) !== path) return "is not in normal form";
  if (path === ".git" || path.startsWith(".git/")) return "is under .git";
  if (looksLikeTest(path)) return "is a test file";
  return undefined;
}

/** Checks the coordinator's plan; throws a `PlanError` naming the first problem. */
export function checkPlan(raw: unknown): Plan {
  if (!isObject(raw) || !Array.isArray(raw["parts"])) throw new PlanError("the plan has no parts list");
  const parts: unknown[] = raw["parts"];
  if (parts.length < 2 || parts.length > 3) throw new PlanError(`the plan has ${parts.length} parts, not 2 or 3`);
  const owner = new Map<string, string>();
  const checked: Part[] = [];
  parts.forEach((part, index) => {
    const expected = IDS[index] as Part["id"];
    if (!isObject(part) || part["id"] !== expected) {
      throw new PlanError(`part ${index + 1} must have the id ${expected}`);
    }
    const { goal, scope } = part;
    if (typeof goal !== "string" || goal.trim() === "") throw new PlanError(`part ${expected} has an empty goal`);
    if (goal.length > MAX_GOAL_CHARS) throw new PlanError(`part ${expected} has a goal over ${MAX_GOAL_CHARS} characters`);
    if (!Array.isArray(scope) || scope.length === 0) throw new PlanError(`part ${expected} has an empty scope`);
    if (scope.length > MAX_SCOPE_PATHS) throw new PlanError(`part ${expected} has more than ${MAX_SCOPE_PATHS} paths`);
    for (const path of scope) {
      if (typeof path !== "string") throw new PlanError(`part ${expected} has a path that is not a string`);
      const problem = pathProblem(path);
      if (problem !== undefined) throw new PlanError(`part ${expected}: the path ${JSON.stringify(path)} ${problem}`);
      const other = owner.get(path);
      if (other !== undefined) throw new PlanError(`the path ${path} is in part ${other} and part ${expected}`);
      owner.set(path, expected);
    }
    checked.push({ id: expected, goal, scope: [...scope] as string[] });
  });
  return { parts: checked };
}

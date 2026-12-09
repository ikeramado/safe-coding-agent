export interface Verdict {
  verdict: "pass" | "findings";
  findings: { file: string; reason: string }[];
}

export const VERDICT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "findings"],
  properties: {
    verdict: { enum: ["pass", "findings"] },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["file", "reason"],
        properties: { file: { type: "string" }, reason: { type: "string" } },
      },
    },
  },
} as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Checks the reviewer's verdict; throws on another shape. A `pass` that lists findings is `findings`. */
export function checkVerdict(raw: unknown): Verdict {
  if (!isObject(raw)) throw new Error("the verdict is not an object");
  for (const key of Object.keys(raw)) {
    if (key !== "verdict" && key !== "findings") throw new Error(`the verdict has the key ${key}`);
  }
  if (raw["verdict"] !== "pass" && raw["verdict"] !== "findings") throw new Error("the verdict is not pass or findings");
  const list = raw["findings"];
  if (!Array.isArray(list)) throw new Error("the verdict has no findings list");
  const findings = list.map((item: unknown, index) => {
    if (!isObject(item)) throw new Error(`finding ${index + 1} is not an object`);
    for (const key of Object.keys(item)) {
      if (key !== "file" && key !== "reason") throw new Error(`finding ${index + 1} has the key ${key}`);
    }
    if (typeof item["file"] !== "string" || typeof item["reason"] !== "string") {
      throw new Error(`finding ${index + 1} needs a file and a reason`);
    }
    return { file: item["file"], reason: item["reason"] };
  });
  return { verdict: findings.length > 0 ? "findings" : raw["verdict"], findings };
}

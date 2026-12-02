import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/** The fields the selection rule reads. A fetched row keeps all of its other fields too. */
export interface TaskRow {
  instance_id: string;
  repo: string;
  language: string;
  task_category: string;
  patch: string;
}

export const RULE_FIELDS = ["instance_id", "repo", "language", "task_category", "patch"] as const;

const SIMPLE_ESCAPES: Record<string, string> = {
  "\\": "\\",
  "'": "'",
  '"': '"',
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

const HEX_ESCAPE_DIGITS: Record<string, number> = { x: 2, u: 4, U: 8 };

/** Parses a Python literal that is a list of strings, such as `['a', "b's"]`. */
export function parsePythonStringList(source: string): string[] {
  let at = 0;
  const fail = (what: string): never => {
    throw new Error(`python list literal: ${what} at position ${at}`);
  };
  const skipSpace = (): void => {
    while (at < source.length && " \t\r\n".includes(source.charAt(at))) at++;
  };

  const readEscape = (): string => {
    const letter = source.charAt(at++);
    if (letter === "") return fail("unterminated string");
    const simple = SIMPLE_ESCAPES[letter];
    if (simple !== undefined) return simple;
    const length = HEX_ESCAPE_DIGITS[letter];
    if (length !== undefined) {
      const digits = source.slice(at, at + length);
      if (digits.length !== length || !/^[0-9a-fA-F]+$/.test(digits)) return fail("bad hex escape");
      at += length;
      return String.fromCodePoint(Number.parseInt(digits, 16));
    }
    const octal = /^[0-7]{1,3}/.exec(source.slice(at - 1, at + 2));
    if (octal) {
      at += octal[0].length - 1;
      return String.fromCharCode(Number.parseInt(octal[0], 8));
    }
    if (letter === "N") return fail("named escapes are not supported");
    // Python keeps the backslash of an escape it does not know.
    return `\\${letter}`;
  };

  const readString = (): string => {
    const quote = source.charAt(at);
    if (quote !== "'" && quote !== '"') return fail("expected a string");
    at++;
    let value = "";
    while (at < source.length) {
      const char = source.charAt(at++);
      if (char === quote) return value;
      value += char === "\\" ? readEscape() : char;
    }
    return fail("unterminated string");
  };

  const items: string[] = [];
  skipSpace();
  if (source.charAt(at) !== "[") fail("expected [");
  at++;
  skipSpace();
  while (source.charAt(at) !== "]") {
    items.push(readString());
    skipSpace();
    if (source.charAt(at) === ",") {
      at++;
      skipSpace();
    } else if (source.charAt(at) !== "]") {
      fail("expected , or ]");
    }
  }
  at++;
  skipSpace();
  if (at !== source.length) fail("unexpected text after ]");
  return items;
}

export interface Dataset {
  rows: TaskRow[];
  /** SHA-256, in hex, of the file's bytes. */
  sha256: string;
}

/**
 * Reads a JSONL dataset, skipping blank lines and lines that start with `//`.
 * The hash and the rows come from the same read.
 */
export function loadDataset(path: string): Dataset {
  const bytes = readFileSync(path);
  const rows: TaskRow[] = [];
  bytes
    .toString("utf8")
    .split("\n")
    .forEach((line, index) => {
      if (line.trim() === "" || line.startsWith("//")) return;
      const where = `${path}:${index + 1}`;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        throw new Error(`dataset: ${where}: not JSON`);
      }
      for (const field of RULE_FIELDS) {
        if (typeof (row as Record<string, unknown> | null)?.[field] !== "string") {
          throw new Error(`dataset: ${where}: ${field} is not a string`);
        }
      }
      rows.push(row as TaskRow);
    });
  return { rows, sha256: createHash("sha256").update(bytes).digest("hex") };
}

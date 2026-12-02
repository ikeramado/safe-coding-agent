import { createHash } from "node:crypto";

/** The sha256, in hex, of the exact bytes of a diff. */
export function hashDiff(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** One `diff --git` section. */
export interface DiffFile {
  /** The path after the change; for a deletion, the path that is deleted. */
  file: string;
  /** Every path that the section's header lines name, without the `a/` and `b/` prefixes. */
  paths: string[];
  binary: boolean;
  /** The `+` and `-` lines of the hunks. */
  changed: number;
}

const ESCAPES: Record<string, number> = {
  a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92,
};

/** Reads the C-style quoted string that git writes for an unusual path, from `text[0]`. */
function unquote(text: string): { value: string; rest: string } {
  const parts: Buffer[] = [];
  const token = /\\([0-7]{3})|\\(.)|([^"\\]+)/y;
  token.lastIndex = 1;
  let end = 1;
  while (text[end] !== '"') {
    token.lastIndex = end;
    const match = token.exec(text);
    if (!match) throw new Error(`diff: bad quoted path: ${text}`);
    end = token.lastIndex;
    const [, octal, letter, plain] = match;
    if (plain !== undefined) parts.push(Buffer.from(plain, "utf8"));
    else {
      const byte = octal !== undefined ? Number.parseInt(octal, 8) : ESCAPES[letter as string];
      if (byte === undefined) throw new Error(`diff: bad escape in a quoted path: ${text}`);
      parts.push(Buffer.from([byte]));
    }
  }
  return { value: Buffer.concat(parts).toString("utf8"), rest: text.slice(end + 1) };
}

/** Removes the `a/` or `b/` prefix. Without one, only an absolute path is accepted. */
function unprefixed(path: string): string {
  if (/^[ab]\//.test(path)) return path.slice(2);
  if (path.startsWith("/")) return path;
  throw new Error(`diff: a path without the a/ or b/ prefix: ${path}`);
}

/** The path of a `---` or `+++` line, or undefined for `/dev/null`. */
function sidePath(text: string): string | undefined {
  // Git ends the line with a tab when the path has a space.
  const path = text.startsWith('"') ? unquote(text).value : text.replace(/\t$/, "");
  return path === "/dev/null" ? undefined : unprefixed(path);
}

/** The path of a `rename` or `copy` line, which has no prefix. */
function plainPath(text: string): string {
  return text.startsWith('"') ? unquote(text).value : text;
}

/**
 * The two paths of the text after `diff --git `. Unquoted paths with spaces can be
 * ambiguous; then it returns none, and the section's other lines must name them.
 */
export function gitHeaderPaths(text: string): string[] {
  if (text.startsWith('"')) {
    const first = unquote(text);
    const second = first.rest.slice(1);
    return [first.value, second.startsWith('"') ? unquote(second).value : second].map(unprefixed);
  }
  const quoted = text.indexOf(' "');
  if (quoted !== -1) return [text.slice(0, quoted), unquote(text.slice(quoted + 1)).value].map(unprefixed);
  // The same path on both sides splits in the middle.
  const middle = (text.length - 1) / 2;
  if (Number.isInteger(middle) && text[middle] === " " && text.slice(2, middle) === text.slice(middle + 3)) {
    return [text.slice(0, middle), text.slice(middle + 1)].map(unprefixed);
  }
  const parts = text.split(/ (?=b\/)/);
  return parts.length === 2 ? parts.map(unprefixed) : [];
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const IGNORED_HEADER = /^(old mode|new mode|deleted file mode|new file mode|similarity index|dissimilarity index|index) /;
const MOVE_HEADER = /^(?:rename|copy) (?:from|to) (.*)$/;
/** A line of a `GIT binary patch`: a block's size, its base85 data, or the blank line after it. */
const BINARY_DATA = /^(?:(?:literal|delta) \d+|[A-Za-z][0-9A-Za-z!#$%&()*+;<=>?@^_`{|}~-]+|)$/;

/**
 * The files of a diff in git's format. It is strict: a line that it does not know throws,
 * so that no part of a diff goes unreviewed.
 */
export function parseDiff(text: string): DiffFile[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const files: DiffFile[] = [];
  let at = 0;
  const fail = (what: string): never => {
    throw new Error(`diff: ${what} at line ${at + 1}`);
  };
  // Each turn of each loop below moves `at` forward, so the number of lines limits them.
  while (at < lines.length) {
    const first = lines[at] as string;
    if (!first.startsWith("diff --git ")) fail("expected diff --git");
    const header = gitHeaderPaths(first.slice("diff --git ".length));
    const paths = [...header];
    let target = header[1];
    let binary = false;
    let changed = 0;
    at++;
    while (at < lines.length && !(lines[at] as string).startsWith("diff --git ")) {
      const line = lines[at] as string;
      const hunk = HUNK.exec(line);
      const move = MOVE_HEADER.exec(line);
      if (hunk) {
        let before = Number(hunk[1] ?? 1);
        let after = Number(hunk[2] ?? 1);
        at++;
        while (before > 0 || after > 0 || lines[at]?.startsWith("\\")) {
          const kind = lines[at]?.[0];
          if (kind === " ") {
            before--;
            after--;
          } else if (kind === "-") {
            before--;
            changed++;
          } else if (kind === "+") {
            after--;
            changed++;
          } else if (kind !== "\\") fail("a bad or missing hunk line");
          if (before < 0 || after < 0) fail("a hunk longer than its header says");
          at++;
        }
        continue;
      }
      if (line === "GIT binary patch") {
        binary = true;
        at++;
        while (at < lines.length && BINARY_DATA.test(lines[at] as string)) at++;
        continue;
      }
      if (/^Binary files .* differ$/.test(line)) binary = true;
      else if (line.startsWith("--- ") || line.startsWith("+++ ")) {
        const path = sidePath(line.slice(4));
        if (path !== undefined) {
          paths.push(path);
          if (line.startsWith("+")) target = path;
        }
      } else if (move) {
        const path = plainPath(move[1] as string);
        paths.push(path);
        if (/^(rename|copy) to /.test(line)) target = path;
      } else if (!IGNORED_HEADER.test(line)) fail("an unknown line");
      at++;
    }
    const file = target ?? paths.at(-1);
    if (file === undefined) throw new Error(`diff: cannot read the paths of: ${first}`);
    files.push({ file, paths: [...new Set(paths)], binary, changed });
  }
  return files;
}

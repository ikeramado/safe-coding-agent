// Every number the public README states is listed in docs/numbers.md with its source, and every
// source listed there that is a path of this repo exists.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

/** The public README: the draft before publication, README.md once published. */
const README = existsSync("docs/README.public.md") ? "docs/README.public.md" : "README.md";

/** A number as prose writes it: 12, 60,300, 5.7, $0.13, 90%, 1.0.0. Not part of a word, a path or an anchor. */
const NUMBER = /(?<![\w.,\-#/$])\$?\d+(?:[.,]\d+)*%?(?![\w%])/g;

/** The prose of a Markdown page: no comments, code, link targets, URLs or HTML attributes but `alt`. */
function prose(markdown: string): string {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]*`/g, "")
    .replace(/\]\([^)]*\)/g, "]")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\b(?:srcset|src|href|id|width|media)="[^"]*"/g, "");
}

export const numbersIn = (markdown: string): Set<string> => new Set(prose(markdown).match(NUMBER) ?? []);

/** The rows of docs/numbers.md: first cell, the number; last cell, its source. */
function rows(): { number: string; source: string }[] {
  return readFileSync("docs/numbers.md", "utf8")
    .split("\n")
    .filter((line) => line.startsWith("| ") && !line.startsWith("| Number ") && !/^\|[-| ]+\|$/.test(line))
    .map((line) => {
      const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
      return { number: cells[0] ?? "", source: cells.at(-1) ?? "" };
    });
}

test("the number finder reads prose and skips paths, anchors and code", () => {
  const found = numbersIn("Fixed 12 of 20, $0.13 a try, 90% agree, 60,300 tokens. [x](#6-is-a-team) `uid 10001` runs/fault-F4 Sonnet 5.5");
  assert.deepEqual([...found].sort(), ["$0.13", "12", "20", "5.5", "60,300", "90%"]);
});

test("every number in the README is listed in docs/numbers.md", () => {
  const listed = new Set(rows().map((row) => row.number));
  assert.ok(listed.size > 50, `docs/numbers.md lists only ${listed.size} numbers`);
  const found = numbersIn(readFileSync(README, "utf8"));
  assert.ok(found.size > 50, `the README shows only ${found.size} numbers`);
  const missing = [...found].filter((number) => !listed.has(number));
  assert.deepEqual(missing, [], `numbers in ${README} with no row in docs/numbers.md`);
});

test("every repo path named as a source in docs/numbers.md exists", () => {
  const paths = rows().flatMap((row) => [...row.source.matchAll(/`((?:runs|docs|src|data|test)\/[^`*]+|README\.md|LICENSE\.md)`/g)].map((m) => m[1]!));
  assert.ok(paths.length > 20, `only ${paths.length} paths found in the sources`);
  // A path published only in git is still a path of the repo; `runs/` is kept whole in the public copy.
  const absent = paths.filter((path) => !existsSync(path));
  assert.deepEqual(absent, [], "sources in docs/numbers.md that do not exist");
});

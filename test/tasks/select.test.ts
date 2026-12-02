import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadDataset, parsePythonStringList, type TaskRow } from "../../src/tasks/dataset.ts";
import { select } from "../../src/tasks/select.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/dataset-small.jsonl", import.meta.url));
const { rows } = loadDataset(FIXTURE);

const A = ["a-1", "a-2", "a-3", "a-4", "a-5", "a-6"];
const B = ["b-1", "b-2", "b-3"];

function inHashOrder(ids: string[], seed: number): string[] {
  const key = (id: string) => createHash("sha256").update(`${seed}:${id}`).digest("hex");
  return [...ids].sort((x, y) => key(x).localeCompare(key(y)));
}

function made(instance_id: string, files: number): TaskRow {
  return {
    instance_id,
    repo: "acme/widgets",
    language: "TypeScript",
    task_category: "Bug Fix",
    patch: "diff --git a/f b/f\n".repeat(files),
  };
}

test("the literal parser reads quotes, escapes and the empty list", () => {
  assert.deepEqual(parsePythonStringList("['a', 'b c']"), ["a", "b c"]);
  assert.deepEqual(parsePythonStringList('["a", "it\'s"]'), ["a", "it's"]);
  assert.deepEqual(
    parsePythonStringList(
      String.raw`['it\'s', "say \"hi\"", 'back\\slash', 'a\nb', '\x41é', '\d']`,
    ),
    ["it's", 'say "hi"', "back\\slash", "a\nb", "Aé", "\\d"],
  );
  assert.deepEqual(parsePythonStringList("[]"), []);
  for (const bad of ["", "[", "['a'", "['a' 'b']", "[1]", "['a'] x", "'a'"]) {
    assert.throws(() => parsePythonStringList(bad), /python list literal/, bad);
  }
});

test("select follows the frozen rule on the fixture", () => {
  assert.equal(rows.length, 12);
  const result = select(rows, 94, 5);

  const again = select(rows, 94, 5);
  assert.deepEqual(again.ids, result.ids);
  assert.equal(again.idsHash, result.idsHash);

  // Quotas 3 and 2, each stratum in hash order, the rest of it as replacements.
  const a = inHashOrder(A, 94);
  const b = inHashOrder(B, 94);
  assert.deepEqual(result.ids, [...a.slice(0, 3), ...b.slice(0, 2)]);
  assert.deepEqual(result.replacements, { A: a.slice(3), B: b.slice(2) });

  assert.notDeepEqual(select(rows, 95, 5).ids, result.ids);

  const shuffled = [...rows.slice(5), ...rows.slice(0, 5)].reverse();
  assert.notDeepEqual(shuffled, rows);
  assert.deepEqual(select(shuffled, 94, 5), result);

  const seen = [...result.ids, ...result.replacements.A, ...result.replacements.B];
  assert.deepEqual(seen.sort(), [...A, ...B]);

  assert.throws(() => select(rows, 94, 10), /stratum A is too small/);
});

test("a tie between the remainders goes to A", () => {
  assert.deepEqual(select([made("one", 1), made("two", 2)], 94, 1).ids, ["one"]);
});

test("select refuses rows and totals it cannot apply the rule to", () => {
  assert.throws(() => select([], 94, 1), /stratum A and stratum B are empty/);
  assert.throws(() => select([made("none", 0)], 94, 1), /none: patch has no diff --git line/);
  assert.throws(() => select([made("same", 1), made("same", 2)], 94, 1), /share an instance_id/);
  assert.throws(() => select(rows, 94, 0), /total must be a positive integer/);
});

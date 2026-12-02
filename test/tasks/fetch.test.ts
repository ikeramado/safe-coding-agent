import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fetchDataset, MAX_PAGES, type FetchFn } from "../../src/tasks/fetch.ts";

const BASE =
  "https://datasets-server.huggingface.co/rows?dataset=AmazonScience%2FSWE-PolyBench_Verified&config=default&split=test";

function entry(index: number, extra: Record<string, unknown> = {}) {
  const row = { instance_id: `t-${index}`, F2P: "['one', \"it's\"]", P2P: "[]", ...extra };
  return { row_idx: index, row, truncated_cells: [] as string[] };
}

function ok(body: unknown) {
  return { ok: true, status: 200, json: async () => body };
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "o-fetch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const FIRST = Array.from({ length: 100 }, (_, i) =>
  entry(i, i === 0 ? { surprise: { deep: [1] } } : {}),
);

test("fetch lands both pages, keeps every field and parses F2P and P2P", async (t) => {
  const out = join(tempDir(t), "data", "out.jsonl");
  const urls: string[] = [];
  const result = await fetchDataset(async (url) => {
    urls.push(url);
    return ok({ rows: urls.length === 1 ? FIRST : [entry(100)], num_rows_total: 101 });
  }, out);

  assert.deepEqual(urls, [`${BASE}&offset=0&length=100`, `${BASE}&offset=100&length=100`]);
  const bytes = readFileSync(out);
  const rows = bytes
    .toString("utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(rows.length, 101);
  assert.equal(rows[100].instance_id, "t-100");
  assert.deepEqual(rows[0].surprise, { deep: [1] });
  assert.deepEqual(rows[0].F2P, ["one", "it's"]);
  assert.deepEqual(rows[0].P2P, []);
  assert.deepEqual(result, { rows: 101, sha256: createHash("sha256").update(bytes).digest("hex") });
});

test("a failure on page 2 leaves no file", async (t) => {
  const dir = tempDir(t);
  const out = join(dir, "out.jsonl");
  let calls = 0;
  await assert.rejects(
    fetchDataset(async () => {
      if (++calls === 2) throw new Error("page 2 broke");
      return ok({ rows: FIRST, num_rows_total: 101 });
    }, out),
    /page 2 broke/,
  );
  assert.equal(calls, 2);
  assert.equal(existsSync(out), false);
  assert.deepEqual(readdirSync(dir), []);
});

test("a bad response fails and keeps the file that was there", async (t) => {
  const out = join(tempDir(t), "out.jsonl");
  writeFileSync(out, "old\n");
  const truncated = { ...entry(0), truncated_cells: ["patch"] };
  const cases: [FetchFn, RegExp][] = [
    [async () => ({ ok: false, status: 503, json: async () => ({}) }), /HTTP 503/],
    [async () => ok({ error: "no" }), /unexpected response shape/],
    [async () => ok({ rows: [], num_rows_total: 5 }), /empty page/],
    [async () => ok({ rows: [truncated], num_rows_total: 1 }), /truncated cells: patch/],
    [async () => ok({ rows: [entry(0, { F2P: "nope" })], num_rows_total: 1 }), /t-0: F2P/],
  ];
  for (const [fetchFn, expected] of cases) {
    await assert.rejects(fetchDataset(fetchFn, out), expected);
    assert.equal(readFileSync(out, "utf8"), "old\n");
  }
});

test("fetch stops at the page limit", async (t) => {
  let calls = 0;
  await assert.rejects(
    fetchDataset(async () => {
      calls++;
      return ok({ rows: [entry(calls)], num_rows_total: 1_000_000 });
    }, join(tempDir(t), "out.jsonl")),
    /not complete after/,
  );
  assert.equal(calls, MAX_PAGES);
});

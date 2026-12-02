import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const FIXTURE = join(ROOT, "test/fixtures/dataset-small.jsonl");

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

test("tasks select writes the lock and overwrites it only with --force", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "o-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockPath = join(dir, "tasks.lock.json");
  const run = (seed: string, ...extra: string[]) => {
    const select = ["src/cli.ts", "tasks", "select", "--seed", seed, "--total", "5"];
    const paths = ["--dataset", FIXTURE, "--lock", lockPath];
    return spawnSync(process.execPath, ["--import", "tsx", ...select, ...paths, ...extra], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 60_000,
    });
  };

  const first = run("94");
  assert.equal(first.status, 0, first.stderr);
  const bytes = readFileSync(lockPath);
  const lock = JSON.parse(bytes.toString("utf8"));
  assert.deepEqual(Object.keys(lock).sort(), [
    "datasetSha256",
    "ids",
    "idsHash",
    "replacements",
    "ruleVersion",
    "seed",
    "total",
  ]);
  assert.equal(lock.ruleVersion, 1);
  assert.equal(lock.seed, 94);
  assert.equal(lock.total, 5);
  assert.equal(lock.datasetSha256, sha256(readFileSync(FIXTURE)));
  assert.equal(lock.ids.length, 5);
  assert.equal(lock.replacements.A.length, 3);
  assert.equal(lock.replacements.B.length, 1);
  assert.equal(lock.idsHash, sha256(JSON.stringify(lock.ids)));

  // Another seed, so that an overwrite could not leave the same bytes.
  const second = run("95");
  assert.equal(second.status, 1, second.stderr);
  assert.match(second.stderr, /already exists/);
  assert.deepEqual(readFileSync(lockPath), bytes);

  writeFileSync(lockPath, "stale\n");
  const forced = run("95", "--force");
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).seed, 95);
  assert.deepEqual(readdirSync(dir), ["tasks.lock.json"]);
});

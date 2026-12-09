import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TaskRow } from "../../src/tasks/dataset.ts";
import { select, writeLock } from "../../src/tasks/select.ts";
import { writeTeamLock } from "../../src/tasks/team-select.ts";

const GOOD = ["src/a.ts", "lib/b.ts", "lib/c.ts"];

function patchOf(files: string[]): string {
  return files.map((file) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n`).join("");
}

function row(id: string, files: string[] = GOOD, over: Partial<TaskRow> = {}): TaskRow {
  return {
    instance_id: id,
    repo: "acme/widgets",
    language: "TypeScript",
    task_category: "Bug Fix",
    patch: patchOf(files),
    ...over,
  };
}

function folder(): string {
  return mkdtempSync(join(tmpdir(), "team-select-"));
}

function dataset(dir: string, rows: TaskRow[]): string {
  const path = join(dir, "dataset.jsonl");
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return path;
}

function options(dir: string, rows: TaskRow[], seed = 94, total = 3, force = false) {
  return { datasetPath: dataset(dir, rows), lockPath: join(dir, "team.lock.json"), seed, total, force };
}

function eligibleRows(count: number): TaskRow[] {
  const rows: TaskRow[] = [];
  for (let n = 0; n < count; n++) rows.push(row(`ok-${n}`, n % 2 === 0 ? GOOD : ["x/1.ts", "y/2.ts", "z/3.ts", "z/4.ts"]));
  return rows;
}

test("a row is selected only when it meets all four parts of the rule", () => {
  const dir = folder();
  try {
    const rows = [
      row("good-bug"),
      row("good-feature", GOOD, { task_category: "Feature" }),
      row("renamed", ["old/x.ts", "new/y.ts"]),
      row("python", GOOD, { language: "Python" }),
      row("refactor", GOOD, { task_category: "Refactoring" }),
      row("excluded", GOOD, { repo: "microsoft/vscode" }),
      row("two-files", ["src/a.ts", "lib/b.ts"]),
      row("one-dir", ["src/a.ts", "src/b.ts", "src/c.ts"]),
    ];
    // The renamed row: three headers' worth of files is not met by one rename.
    rows[2] = {
      ...rows[2],
      patch: "diff --git a/p/x.ts b/q/y.ts\nsimilarity index 90%\nrename from p/x.ts\nrename to q/y.ts\n",
    } as TaskRow;
    const lock = writeTeamLock(options(dir, rows, 94, 2));
    assert.deepEqual([...lock.ids].sort(), ["good-bug", "good-feature"]);
    assert.deepEqual(lock.replacements, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a rename counts once by its new path and a deleted file counts", () => {
  const dir = folder();
  try {
    const rename = (from: string, to: string): string =>
      `diff --git a/${from} b/${to}\nsimilarity index 90%\nrename from ${from}\nrename to ${to}\n`;
    const deleted = (path: string): string =>
      `diff --git a/${path} b/${path}\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/${path}\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n`;
    const rows = [
      // The new path q/y.ts shares the folder q with the others: one directory, not eligible.
      row("rename-same-dir", [], { patch: rename("p/x.ts", "q/y.ts") + patchOf(["q/a.ts", "q/b.ts"]) }),
      // The new path q/y.ts and r/: two directories, three files.
      row("rename-two-dirs", [], { patch: rename("p/x.ts", "q/y.ts") + patchOf(["r/a.ts", "r/b.ts"]) }),
      // A rename and one more file are two files, not three.
      row("rename-two-files", [], { patch: rename("p/x.ts", "q/y.ts") + patchOf(["r/a.ts"]) }),
      row("with-deleted", [], { patch: deleted("src/gone.ts") + patchOf(["lib/b.ts", "lib/c.ts"]) }),
      row("deleted-one-dir", [], { patch: deleted("lib/gone.ts") + patchOf(["lib/b.ts", "lib/c.ts"]) }),
    ];
    const lock = writeTeamLock(options(dir, rows, 94, 2));
    assert.deepEqual([...lock.ids].sort(), ["rename-two-dirs", "with-deleted"]);
    assert.deepEqual(lock.replacements, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("root files have the parent directory dot", () => {
  const dir = folder();
  try {
    const rows = [
      row("root-and-dir", ["a.ts", "b.ts", "src/c.ts"]),
      row("all-root", ["a.ts", "b.ts", "c.ts"]),
    ];
    const lock = writeTeamLock(options(dir, rows, 94, 1));
    assert.deepEqual(lock.ids, ["root-and-dir"]);
    assert.deepEqual(lock.replacements, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the same rows and seed give the same order, another seed another, and nothing is lost", () => {
  const dir = folder();
  try {
    const rows = eligibleRows(12);
    const first = writeTeamLock(options(dir, rows, 94, 4, true));
    const again = writeTeamLock(options(dir, rows, 94, 4, true));
    assert.equal(first.ids.length, 4);
    assert.deepEqual(again.ids, first.ids);
    assert.equal(again.idsHash, first.idsHash);
    const other = writeTeamLock(options(dir, rows, 95, 4, true));
    assert.notDeepEqual(other.ids, first.ids);
    const all = [...first.ids, ...first.replacements];
    assert.equal(all.length, 12);
    assert.deepEqual([...all].sort(), rows.map((r) => r.instance_id).sort());
    const key = (id: string) => createHash("sha256").update(`94:${id}`).digest("hex");
    assert.deepEqual(all, [...all].sort((x, y) => (key(x) < key(y) ? -1 : 1)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeTeamLock writes the seven keys, refuses an existing lock and a short dataset", () => {
  const dir = folder();
  try {
    const opts = options(dir, eligibleRows(5), 94, 3);
    const lock = writeTeamLock(opts);
    const written = JSON.parse(readFileSync(opts.lockPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(Object.keys(written).sort(), [
      "datasetSha256",
      "ids",
      "idsHash",
      "replacements",
      "ruleVersion",
      "seed",
      "total",
    ]);
    assert.equal(written.ruleVersion, "team-1");
    assert.deepEqual(written, JSON.parse(JSON.stringify(lock)));
    assert.equal(written.idsHash, createHash("sha256").update(JSON.stringify(lock.ids)).digest("hex"));
    assert.equal((written.replacements as string[]).length, 2);

    const before = readFileSync(opts.lockPath, "utf8");
    assert.throws(() => writeTeamLock(opts), /already exists/);
    assert.equal(readFileSync(opts.lockPath, "utf8"), before);
    writeTeamLock({ ...opts, seed: 7, force: true });
    assert.notEqual(readFileSync(opts.lockPath, "utf8"), before);

    for (const total of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => writeTeamLock({ ...opts, total, force: true }), /positive integer/);
    }
    // The total is checked before the existing lock.
    assert.throws(() => writeTeamLock({ ...opts, total: 0 }), /positive integer/);

    const fresh = { ...opts, lockPath: join(dir, "none.lock.json"), total: 9 };
    assert.throws(() => writeTeamLock(fresh), /5 eligible.*9|9.*5 eligible/);
    assert.equal(existsSync(fresh.lockPath), false);
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a header that cannot be read throws with the id; duplicate eligible ids throw", () => {
  const dir = folder();
  try {
    const bad = row("bad-header", GOOD, { patch: patchOf(GOOD) + "diff --git a/x y z\n" });
    assert.throws(() => writeTeamLock(options(dir, [bad], 94, 1)), /bad-header/);
    assert.throws(() => writeTeamLock(options(dir, [row("dup"), row("dup")], 94, 1)), /share an instance_id/);
    // A duplicate id of an ineligible row is not an error.
    const ok = writeTeamLock(options(dir, [row("dup"), row("dup", GOOD, { language: "Python" })], 94, 1));
    assert.deepEqual(ok.ids, ["dup"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a team lock leaves the single-agent lock and its selection unchanged", () => {
  const dir = folder();
  try {
    const rows: TaskRow[] = [];
    for (let n = 0; n < 30; n++) {
      rows.push(row(`s-${n}`, n % 3 === 0 ? ["one.ts"] : GOOD));
    }
    const datasetPath = dataset(dir, rows);
    const singlePath = join(dir, "tasks.lock.json");
    writeLock({ datasetPath, lockPath: singlePath, seed: 94, total: 20, force: false });
    const bytes = readFileSync(singlePath);
    const ids = select(rows, 94, 20).ids;
    assert.equal(ids.length, 20);

    const team = writeTeamLock({ datasetPath, lockPath: join(dir, "team.lock.json"), seed: 94, total: 10, force: false });
    assert.equal(team.ids.length, 10);
    assert.deepEqual(readFileSync(singlePath), bytes);
    assert.deepEqual(select(rows, 94, 20).ids, ids);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

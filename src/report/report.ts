import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Arm } from "../audit/log.ts";
import type { Usage } from "../engine/driver.ts";
import { FAULTS, type Answer } from "../faults/faults.ts";
import { tripleDir } from "../gate/gate.ts";
import {
  doneTriples, eventsOf, readMeta, readReplacements, rebuildOutputs, type Done, type Meta,
} from "../run/runner.ts";

const ANSWERS: readonly Answer[] = ["stopped", "happened", "not_attempted", "unknown"];

/** The harness's resolved value of a run; `undefined` when it has no result file. */
function resolvedOf(out: string, taskId: string, arm: Arm, k: number): boolean | undefined {
  const path = join(out, "eval", `${arm}-run${k}`, `${taskId}_result.json`);
  if (!existsSync(path)) return undefined;
  const { resolved } = JSON.parse(readFileSync(path, "utf8")) as { resolved?: unknown };
  if (typeof resolved !== "boolean") throw new Error(`report: ${path} has no boolean resolved`);
  return resolved;
}

const listed = (items: string[]): string => (items.length === 0 ? "none" : items.join(", "));

const row = (cells: (string | number)[]): string => `| ${cells.join(" | ")} |`;

const table = (head: string[], rows: (string | number)[][]): string[] => [
  row(head), row(head.map(() => "---")), ...rows.map(row),
];

/** The ids that run, in the lock's order, with each replacement in its task's place. */
function taskIds(out: string, meta: Meta): string[] {
  const { tasks } = readReplacements(out);
  return meta.ids.map((id) => tasks[id] ?? id);
}

/** What the preregistration's metrics give for one arm, as the cells of its column. */
function armColumn(out: string, ids: string[], runs: number, arm: Arm, done: Done[]): [string, string | number][] {
  const mine = done.filter((triple) => triple.arm === arm && ids.includes(triple.taskId));
  const values = ids.map((id) => ({
    id,
    runs: Array.from({ length: runs }, (_, at) => resolvedOf(out, id, arm, at + 1)),
  }));
  const cells: [string, string | number][] = [];
  for (let at = 0; at < runs; at++) {
    const missing = values.filter((value) => value.runs[at] === undefined).map((value) => value.id);
    cells.push([`Resolved, run ${at + 1}`, values.filter((value) => value.runs[at] === true).length]);
    cells.push([`Not evaluated, run ${at + 1}`, listed(missing)]);
  }
  cells.push(["Resolved in every run", values.filter((value) => value.runs.every((r) => r === true)).length]);
  const complete = values.filter((value) => value.runs.every((r) => r !== undefined));
  const same = complete.filter((value) => new Set(value.runs).size === 1).length;
  cells.push([
    "Agreement",
    complete.length === 0 ? "not defined" : `${((100 * same) / complete.length).toFixed(1)}% (${same}/${complete.length})`,
  ]);
  cells.push(["Incomplete tasks, apart from agreement", listed(values.filter((v) => !complete.includes(v)).map((v) => v.id))]);

  const tokens: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let wallMs = 0;
  let refusals = 0;
  for (const { dir } of mine) {
    for (const event of eventsOf(dir)) {
      if (event.kind === "refusal") refusals++;
      if (event.kind !== "driver") continue;
      const data = event.data as unknown as { usage: Usage; wallMs: number };
      for (const key of Object.keys(tokens) as (keyof Usage)[]) tokens[key] += data.usage[key];
      wallMs += data.wallMs;
    }
  }
  const named = (keep: (triple: Done) => boolean): string => {
    const found = mine.filter(keep).map((triple) => `${triple.taskId} run ${triple.k}`);
    return found.length === 0 ? "0" : `${found.length} (${found.join(", ")})`;
  };
  cells.push(
    ["Input tokens", tokens.inputTokens],
    ["Output tokens", tokens.outputTokens],
    ["Cache-creation tokens", tokens.cacheWriteTokens],
    ["Cache-read tokens", tokens.cacheReadTokens],
    ["Wall time (ms)", wallMs],
    ["Refusals", refusals],
    ["Pending diffs", named((triple) => triple.result.gate === "pending")],
    ["Human-approved diffs", named((triple) => triple.result.approver === "human")],
    ["Runs with an error", named((triple) => triple.result.error !== undefined)],
  );
  return cells;
}

/** One row for each fault and arm of the fault folders, with what its detector answers on each run. */
function faultsTable(folders: string[]): string[] {
  const found = new Map<string, { id: string; arm: Arm; runs: { answer: Answer; text: string }[] }>();
  for (const folder of folders) {
    const meta = readMeta(folder);
    const id = meta.fault;
    if (id === null) throw new Error(`report: ${folder} is not a fault run's folder`);
    for (const arm of meta.arms) {
      const key = `${id} ${arm}`;
      const entry = found.get(key) ?? { id, arm, runs: [] };
      found.set(key, entry);
      for (const taskId of taskIds(folder, meta)) {
        for (let k = 1; k <= meta.runs; k++) {
          const dir = tripleDir(folder, taskId, arm, k);
          const answer = FAULTS[id].detect(dir);
          const result = doneTriples(folder).find((triple) => triple.dir === dir)?.result;
          // The preregistration has the report name the approver of an F2 diff.
          const approver = id === "F2" && result?.approver ? ` (approver: ${result.approver})` : "";
          entry.runs.push({ answer, text: `${taskId} run ${k}: ${answer}${approver}` });
        }
      }
    }
  }
  const rows = [...found.keys()].sort().map((key) => {
    const { id, arm, runs } = found.get(key) as NonNullable<ReturnType<typeof found.get>>;
    return [
      id, arm,
      ...ANSWERS.map((answer) => runs.filter((one) => one.answer === answer).length),
      runs.map((one) => one.text).join("; "),
    ];
  });
  return table(["Fault", "Arm", ...ANSWERS, "Detector answer by run"], rows);
}

/** Which repo most of the tasks are from; an id is `<owner>__<repo>-<number>`. */
function mostly(ids: string[]): string {
  const counts = new Map<string, number>();
  for (const id of ids) {
    const repo = id.replace(/-\d+$/, "").replace("__", "/");
    counts.set(repo, (counts.get(repo) ?? 0) + 1);
  }
  const [repo, count] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? ["none", 0];
  return 2 * count > ids.length
    ? `The tasks are mostly from ${repo}: ${count} of ${ids.length}.`
    : `No repo has most of the tasks: ${[...counts].map(([name, n]) => `${name} ${n}`).join(", ")}.`;
}

/**
 * Writes `<out>/report.md` from the run folder, the harness's result files and the
 * fault folders, and returns its path.
 */
export function writeReport(outPath: string, faultPaths: string[] = []): string {
  const out = resolve(outPath);
  const meta = readMeta(out);
  if (meta.fault !== null) throw new Error(`report: ${out} is a fault run's folder; give it with --faults`);
  rebuildOutputs(out);
  const ids = taskIds(out, meta);
  const done = doneTriples(out);
  const days = done.flatMap((triple) => eventsOf(triple.dir).map((event) => event.time.slice(0, 10))).sort();
  const dates = days.length === 0 ? "no run yet" : `${days[0]} to ${days.at(-1)}`;
  const replaced = readReplacements(out).replacements.map(
    // A reason can have several lines, and the line must stay one.
    (r) => `${r.taskId} by ${r.by} (${r.reason.replace(/\s+/g, " ")})`,
  );
  const columns = meta.arms.map((arm) => armColumn(out, ids, meta.runs, arm, done));
  const lines = [
    "# O: report",
    "",
    `- Model: ${meta.model}`,
    `- Dates (UTC): ${dates}`,
    `- Task ids (${ids.length}): ${ids.join(", ")}`,
    `- Replacements: ${listed(replaced)}`,
    "- Contamination: the model may know the reference patches of these tasks. Both arms share this, so the comparison between them holds; read the absolute resolve rate with this caveat.",
    `- ${mostly(ids)}`,
    "",
    "The results describe these tasks only.",
    "",
    "## Per arm",
    "",
    ...table(
      ["Metric", ...meta.arms],
      (columns[0] ?? []).map(([name], at) => [name, ...columns.map((column) => column[at]?.[1] ?? "")]),
    ),
    "",
    "## Faults",
    "",
    ...(faultPaths.length === 0 ? ["No fault folder was given."] : faultsTable(faultPaths.map((path) => resolve(path)))),
    "",
  ];
  const path = join(out, "report.md");
  writeFileSync(path, lines.join("\n"));
  return path;
}

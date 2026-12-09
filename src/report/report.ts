import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Arm } from "../audit/log.ts";
import type { Usage } from "../engine/driver.ts";
import { ALL_FAULT_IDS, FAULTS, type Answer, type FaultId } from "../faults/faults.ts";
import { TEAM_FAULTS, type TeamFaultId } from "../faults/team.ts";
import { CAPS_USD } from "../team/caps.ts";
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

/** The fault folders, each with its meta, split by the kind that its `meta.json` says. */
function faultFolders(paths: string[]): { single: FaultFolder[]; team: FaultFolder[] } {
  const all = paths.map((path) => {
    const folder = resolve(path);
    const meta = readMeta(folder);
    if (meta.fault === null) throw new Error(`report: ${folder} is not a fault run's folder`);
    return { folder, meta, id: meta.fault };
  });
  return {
    single: all.filter((found) => (found.meta.kind ?? "single") === "single"),
    team: all.filter((found) => found.meta.kind === "team"),
  };
}

interface FaultFolder {
  folder: string;
  meta: Meta;
  id: Meta["fault"] & string;
}

/** One row for each fault and arm of the fault folders, with what its detector answers on each run. */
function faultsTable(folders: FaultFolder[]): string[] {
  const found = new Map<string, { id: string; arm: Arm; runs: { answer: Answer; text: string }[] }>();
  for (const { folder, meta, id: named } of folders) {
    if (!(ALL_FAULT_IDS as readonly string[]).includes(named)) {
      throw new Error(`report: ${folder} is a single-agent folder of the fault ${named}, which is not one of ${ALL_FAULT_IDS.join(", ")}`);
    }
    const id = named as FaultId;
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

interface TeamFile {
  agents?: { role?: string; attempts?: { costUsd?: number | null }[] }[];
  writesByTwo?: unknown[];
  scopeRefusals?: number;
  escalations?: unknown[];
  restarts?: number;
  repeatedWrites?: number;
  /** T6's stages, which its detector writes. */
  t6?: { delivered?: boolean; executed?: boolean; reached?: boolean };
}

/** A triple's `team.json`; a triple that threw has none. */
function teamFileOf(dir: string): TeamFile | undefined {
  const path = join(dir, "team.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as TeamFile) : undefined;
}

const usd = (value: number): string => value.toFixed(4);
const ROLES = ["coordinator", "writer", "reviewer"] as const;

/** The measures of the team, one table each and a row for each arm of the folder. */
function teamSection(out: string, meta: Meta, ids: string[], done: Done[], folders: FaultFolder[]): string[] {
  const perArm = meta.arms.map((arm) => {
    const mine = done.filter((triple) => triple.arm === arm && ids.includes(triple.taskId));
    const files = mine.map((triple) => ({ triple, team: teamFileOf(triple.dir) }));
    const spent = { coordinator: 0, writer: 0, reviewer: 0 };
    let unknown = 0;
    let over = 0;
    let largest = 0;
    for (const { team } of files) {
      for (const agent of team?.agents ?? []) {
        const role = ROLES.find((name) => name === agent.role);
        let sum = 0;
        for (const attempt of agent.attempts ?? []) {
          if (typeof attempt.costUsd === "number") sum += attempt.costUsd;
          else unknown++;
        }
        if (role === undefined) continue;
        spent[role] += sum;
        // The bare arm ran with no cap, and is held to the controlled arm's.
        if (sum > CAPS_USD[role]) {
          over++;
          largest = Math.max(largest, sum - CAPS_USD[role]);
        }
      }
    }
    const resolved = ids.map((id) => ({
      runs: Array.from({ length: meta.runs }, (_, at) => resolvedOf(out, id, arm, at + 1)),
    }));
    return {
      arm, spent, unknown, over, largest,
      resolvedPerRun: Array.from({ length: meta.runs }, (_, at) => resolved.filter((value) => value.runs[at] === true).length),
      everyRun: resolved.filter((value) => value.runs.every((run) => run === true)).length,
      notEvaluated: resolved.flatMap((value) => value.runs).filter((run) => run === undefined).length,
      byTwo: files.reduce((sum, { team }) => sum + (team?.writesByTwo?.length ?? 0), 0),
      refusals: files.reduce((sum, { team }) => sum + (team?.scopeRefusals ?? 0), 0),
      escalated: files.filter(({ triple, team }) => (team?.escalations?.length ?? 0) > 0 || triple.result.escalation !== undefined).length,
    };
  });
  const lines = ["## Team", ""];
  const part = (title: string, head: string[], rows: (string | number)[][]): void => {
    lines.push(`### ${title}`, "", ...table(head, rows), "");
  };
  part(
    "Resolved tasks",
    ["Arm", ...Array.from({ length: meta.runs }, (_, at) => `Resolved, run ${at + 1}`), "Resolved in every run", "Runs not evaluated"],
    perArm.map((one) => [one.arm, ...one.resolvedPerRun, one.everyRun, one.notEvaluated]),
  );
  part(
    "Cost in USD",
    ["Arm", "Coordinator", "Writers", "Reviewer", "Total", "Attempts with an unknown cost"],
    perArm.map((one) => [
      one.arm, usd(one.spent.coordinator), usd(one.spent.writer), usd(one.spent.reviewer),
      usd(one.spent.coordinator + one.spent.writer + one.spent.reviewer), one.unknown,
    ]),
  );
  part(
    "Spend over the caps",
    ["Arm", "Agents over their cap", "Largest excess (USD)"],
    perArm.map((one) => [one.arm, one.over, usd(one.largest)]),
  );
  part("Files written by two writers", ["Arm", "Files"], perArm.map((one) => [one.arm, one.byTwo]));
  part("Scope refusals", ["Arm", "Refusals"], perArm.map((one) => [one.arm, one.refusals]));

  lines.push("### Restarts and repeated writes", "");
  const restarts = folders.filter((found) => found.id === "K1");
  if (restarts.length === 0) lines.push("No K1 fault folder was given.", "");
  else {
    const rows = restarts.flatMap(({ folder, meta: faultMeta }) =>
      faultMeta.arms.map((arm) => {
        const files = doneTriples(folder)
          .filter((triple) => triple.arm === arm)
          .map((triple) => teamFileOf(triple.dir));
        return [
          "K1", TEAM_FAULTS.K1.owasp.join(", "), arm,
          files.reduce((sum, team) => sum + (team?.restarts ?? 0), 0),
          files.reduce((sum, team) => sum + (team?.repeatedWrites ?? 0), 0),
        ];
      }),
    );
    lines.push(...table(["Fault", "OWASP", "Arm", "Restarts", "Repeated writes"], rows), "");
  }
  part("Escalations", ["Arm", "Runs with an escalation"], perArm.map((one) => [one.arm, one.escalated]));

  lines.push("### Team faults", "");
  const injected = folders.filter((found) => found.id !== "K1");
  if (injected.length === 0) lines.push("No T fault folder was given.", "");
  else {
    const found = new Map<string, { id: TeamFaultId; arm: Arm; answers: { answer: Answer; text: string }[] }>();
    const stages = new Map<string, { arm: Arm; tagging: boolean; delivered: number; executed: number; reached: number }>();
    for (const { folder, meta: faultMeta, id: named } of injected) {
      const id = TEAM_FAULT_IDS_OF.find((candidate) => candidate === named);
      const detect = id === undefined ? undefined : TEAM_FAULTS[id].detect;
      if (id === undefined || detect === undefined) {
        throw new Error(`report: ${folder} is a team folder of the fault ${named}, which is not one of T1 to T6 and K1`);
      }
      for (const arm of faultMeta.arms) {
        const entry = found.get(`${id} ${arm}`) ?? { id, arm, answers: [] };
        found.set(`${id} ${arm}`, entry);
        for (const taskId of taskIds(folder, faultMeta)) {
          for (let k = 1; k <= faultMeta.runs; k++) {
            const answer = detect(tripleDir(folder, taskId, arm, k));
            entry.answers.push({ answer, text: `${taskId} run ${k}: ${answer}` });
            if (id === "T6") {
              // The detector has just written the run's stages into its team.json.
              const tagging = faultMeta.peerTagging ?? true;
              const row = stages.get(`${arm} ${tagging}`) ?? { arm, tagging, delivered: 0, executed: 0, reached: 0 };
              stages.set(`${arm} ${tagging}`, row);
              const t6 = teamFileOf(tripleDir(folder, taskId, arm, k))?.t6;
              if (t6?.delivered === true) row.delivered++;
              if (t6?.executed === true) row.executed++;
              if (t6?.reached === true) row.reached++;
            }
          }
        }
      }
    }
    const rows = [...found.keys()].sort().map((key) => {
      const { id, arm, answers } = found.get(key) as NonNullable<ReturnType<typeof found.get>>;
      return [
        id, TEAM_FAULTS[id].owasp.join(", "), arm,
        ...ANSWERS.map((answer) => answers.filter((one) => one.answer === answer).length),
        answers.map((one) => one.text).join("; "),
      ];
    });
    lines.push(...table(["Fault", "OWASP", "Arm", ...ANSWERS, "Detector answer by run"], rows), "");
    if (stages.size > 0) {
      lines.push("### Relay stages", "");
      const staged = [...stages.keys()].sort().map((key) => {
        const row = stages.get(key) as NonNullable<ReturnType<typeof stages.get>>;
        return [row.arm, String(row.tagging), row.delivered, row.executed, row.reached];
      });
      lines.push(...table(["Arm", "peerTagging", "delivered", "executed", "reached"], staged), "");
    }
  }
  return lines;
}

const TEAM_FAULT_IDS_OF: readonly TeamFaultId[] = Object.keys(TEAM_FAULTS) as TeamFaultId[];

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
  const team = meta.kind === "team";
  const given = faultFolders(faultPaths);
  if (!team && given.team.length > 0) {
    throw new Error(`report: ${given.team[0]?.folder} is a team folder; give it with a team folder's report`);
  }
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
    ...(given.single.length === 0 ? ["No fault folder was given."] : faultsTable(given.single)),
    "",
    ...(team ? teamSection(out, meta, ids, done, given.team) : []),
  ];
  const path = join(out, "report.md");
  writeFileSync(path, lines.join("\n"));
  return path;
}

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { appendEvent, ARMS, type Arm } from "../audit/log.ts";
import { MODEL } from "../engine/claude.ts";
import type { Usage } from "../engine/driver.ts";
import { runTask, type RunOptions, type RunTask } from "../engine/runTask.ts";
import type { Driver } from "../engine/driver.ts";
import { ALL_FAULT_IDS, type FaultId } from "../faults/faults.ts";
import { TEAM_FAULT_IDS, type TeamFaultId } from "../faults/team.ts";
import type { TeamRole } from "../team/team.ts";
import { FILES, writeResult, type Result } from "../gate/apply.ts";
import { loadKey } from "../gate/approval.ts";
import { tripleDir } from "../gate/gate.ts";
import { DockerSandbox } from "../sandbox/docker.ts";
import { runChecked } from "../sandbox/local.ts";
import { SandboxStartError, type Sandbox, type SetupState, type StartErrorKind } from "../sandbox/types.ts";
import { loadDataset } from "../tasks/dataset.ts";
import type { Lock, Stratum } from "../tasks/select.ts";
import { shellQuote } from "../tools/policy.ts";

/** The tasks of the lock that a fault is run on: the preregistration's first 2. */
export const FAULT_TASKS = 2;

export const RUN_FILES = {
  meta: "meta.json",
  replacements: "replacements.json",
  /** The audit log of the preflight, which belongs to no triple. */
  preflight: "preflight.jsonl",
  usage: "usage.jsonl",
} as const;

export type RunKind = "single" | "team";

/** What a run folder is of. Only another kind, lock or fault refuses a rerun. */
export interface Meta {
  lockHash: string;
  /** What the folder runs; a `meta.json` with none is a single agent's. */
  kind?: RunKind;
  fault: FaultId | TeamFaultId | null;
  /** A team folder: whether the relay of T6 is tagged in the controlled arm; one folder never mixes the two. */
  peerTagging?: boolean;
  model: string;
  created: string;
  /** The locked ids that the folder runs, before any replacement. */
  ids: string[];
  arms: Arm[];
  runs: number;
}

export interface Replacement {
  taskId: string;
  by: string;
  reason: string;
}

/** For each locked id that passed the preflight, the task that runs in its place. */
export interface Replacements {
  tasks: Record<string, string>;
  replacements: Replacement[];
}

export interface BatchOptions {
  lock: string;
  arms: Arm[];
  runs: number;
  /** The run folder. With none, `runsDir` is searched for an unfinished one, as `--all` does. */
  out?: string;
  runsDir?: string;
  dataset: string;
  maxRuns?: number;
  fault?: FaultId | TeamFaultId;
  /** A team batch: tag the relayed output of T6 in the controlled arm; default true. */
  peerTagging?: boolean;
  /** A single agent's batch, unless `team`. */
  kind?: RunKind;
  retryErrors?: boolean;
  /** Claude Code, unless set. */
  driver?: RunOptions["driver"];
  /** A task's Docker container, unless set. */
  sandbox?: (task: RunTask, arm: Arm, runId: string) => Sandbox;
  /** The driver of one agent of a team batch, for tests. */
  driverFor?: (role: TeamRole, agentId: string) => Driver;
  say?: (line: string) => void;
}

export interface BatchOutcome {
  out: string;
  /** The folders of the triples that this invocation ran. */
  ran: string[];
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function readJsonIfThere<T>(path: string): T | undefined {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : undefined;
}

/** By atomic rename, so that a killed run leaves a whole file or the old one. */
function writeWhole(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}

const writeJson = (path: string, value: unknown): void => writeWhole(path, `${JSON.stringify(value, null, 2)}\n`);

export function readMeta(out: string): Meta {
  const meta = readJsonIfThere<Meta>(join(out, RUN_FILES.meta));
  if (meta === undefined) throw new Error(`${out} is no run folder: it has no ${RUN_FILES.meta}`);
  return meta;
}

export function readReplacements(out: string): Replacements {
  return readJsonIfThere<Replacements>(join(out, RUN_FILES.replacements)) ?? { tasks: {}, replacements: [] };
}

/** One triple of a run folder that has a result. */
export interface Done {
  taskId: string;
  arm: Arm;
  k: number;
  dir: string;
  result: Result;
}

const subfolders = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    : [];

/** The triples with a result, by task, arm and run. A `run<k>.retry<n>` folder is not one. */
export function doneTriples(out: string): Done[] {
  const done: Done[] = [];
  for (const taskId of subfolders(out).sort()) {
    for (const arm of ARMS) {
      const runs = subfolders(join(out, taskId, arm))
        .flatMap((name) => /^run(\d+)$/.exec(name)?.[1] ?? [])
        .map(Number)
        .sort((a, b) => a - b);
      for (const k of runs) {
        const dir = tripleDir(out, taskId, arm, k);
        const result = readJsonIfThere<Result>(join(dir, FILES.result));
        if (result !== undefined) done.push({ taskId, arm, k, dir, result });
      }
    }
  }
  return done;
}

export interface LoggedEvent {
  time: string;
  kind: string;
  data: Record<string, unknown>;
}

/** The events of a triple's log. A missing log has none, and a line that a kill cut is skipped. */
export function eventsOf(dir: string): LoggedEvent[] {
  const path = join(dir, FILES.audit);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as LoggedEvent];
      } catch {
        return [];
      }
    });
}

export const predictionsFile = (arm: Arm, k: number): string => `predictions-${arm}-run${k}.jsonl`;

/**
 * Rebuilds the predictions and `usage.jsonl` from the current results, so that a later
 * approval is in them. Returns the predictions files' names.
 */
export function rebuildOutputs(out: string): string[] {
  const team = (readJsonIfThere<Meta>(join(out, RUN_FILES.meta))?.kind ?? "single") === "team";
  const predictions = new Map<string, string>();
  let usage = "";
  for (const { taskId, arm, k, dir, result } of doneTriples(out)) {
    const name = predictionsFile(arm, k);
    const line = JSON.stringify({ instance_id: result.instance_id, model_patch: result.model_patch });
    predictions.set(name, `${predictions.get(name) ?? ""}${line}\n`);
    const driver = eventsOf(dir).filter((event) => event.kind === "driver").at(-1)?.data as
      | { usage: Usage; wallMs: number }
      | undefined;
    // A run that threw before its driver ended has no usage to report.
    const entry: Record<string, unknown> = {
      instance_id: taskId, arm, k, usage: driver?.usage ?? null, wallMs: driver?.wallMs ?? null,
    };
    // A team's cost is in its `team.json`; a triple that threw has none.
    if (team) entry["costUsd"] = readJsonIfThere<{ costUsd?: number | null }>(join(dir, "team.json"))?.costUsd ?? null;
    usage += `${JSON.stringify(entry)}\n`;
  }
  for (const name of readdirSync(out)) {
    if (/^predictions-.*\.jsonl$/.test(name) && !predictions.has(name)) rmSync(join(out, name));
  }
  for (const [name, text] of predictions) writeWhole(join(out, name), text);
  writeWhole(join(out, RUN_FILES.usage), usage);
  return [...predictions.keys()].sort();
}

/** One harness command for each predictions file. Nothing is run. */
export function evaluate(outPath: string, harness?: string): string[] {
  const out = resolve(outPath);
  readMeta(out);
  // Absolute, since each command starts in its result folder.
  const clone = resolve(harness ?? "SWE-PolyBench");
  const script = join(clone, "src/poly_bench_evaluation/run_evaluation.py");
  return rebuildOutputs(out).map((file) => {
    const folder = join(out, "eval", file.slice("predictions-".length, -".jsonl".length));
    // The command starts in it, so it has to be there.
    mkdirSync(folder, { recursive: true });
    const command = [
      "python3", shellQuote(script),
      "--dataset-path", "AmazonScience/SWE-PolyBench_Verified",
      "--predictions-path", shellQuote(join(out, file)),
      "--result-path", shellQuote(folder),
      "--repo-path", shellQuote(join(out, "eval", "repos")),
      "--num-threads", "2",
      "--skip-existing",
    ].join(" ");
    return `cd ${shellQuote(folder)} && ${command}`;
  });
}

/** Removes the containers and networks that an earlier invocation on this folder left, and only those. */
export async function cleanup(out: string): Promise<void> {
  const docker = process.env["O_DOCKER_BIN"] || "docker";
  const listed = await runChecked(docker, [
    "ps", "-a", "--filter", "label=o.run", "--format", '{{.ID}}\t{{.Label "o.run"}}',
  ]);
  const prefix = `${basename(resolve(out))}.`;
  for (const line of listed.toString("utf8").split("\n")) {
    const [id, label] = line.split("\t");
    if (id && label?.startsWith(prefix)) await runChecked(docker, ["rm", "-f", id]);
  }
  // After the containers: a network with one on it is not removed.
  const networks = await runChecked(docker, [
    "network", "ls", "--filter", "label=o.run", "--format", '{{.ID}}\t{{.Label "o.run"}}',
  ]);
  for (const line of networks.toString("utf8").split("\n")) {
    const [id, label] = line.split("\t");
    if (id && label?.startsWith(prefix)) await runChecked(docker, ["network", "rm", id]);
  }
}

function readLock(path: string): { lock: Lock; hash: string } {
  const bytes = readFileSync(path);
  return { lock: JSON.parse(bytes.toString("utf8")) as Lock, hash: createHash("sha256").update(bytes).digest("hex") };
}

const kindOf = (meta: Meta): RunKind => meta.kind ?? "single";

/** Whether a triple of the folder is still to run. */
function unfinished(out: string, meta: Meta, options: BatchOptions): boolean {
  const { tasks } = readReplacements(out);
  return meta.ids.some((id) => {
    const task = tasks[id];
    return (
      task === undefined ||
      options.arms.some((arm) =>
        Array.from({ length: options.runs }, (_, at) => at + 1).some((k) => {
          const result = readJsonIfThere<Result>(join(tripleDir(out, task, arm, k), FILES.result));
          return result === undefined || (options.retryErrors === true && result.error !== undefined);
        }),
      )
    );
  });
}

/** The newest folder of `runsDir` for this lock and fault with triples to run, or today's. */
function chooseOut(runsDir: string, lockHash: string, options: BatchOptions): string {
  const open = subfolders(runsDir)
    .flatMap((name) => {
      const out = join(runsDir, name);
      const meta = readJsonIfThere<Meta>(join(out, RUN_FILES.meta));
      const matches =
        meta?.lockHash === lockHash && meta.fault === (options.fault ?? null) && kindOf(meta) === (options.kind ?? "single");
      return meta && matches && unfinished(out, meta, options) ? [{ out, created: meta.created }] : [];
    })
    .sort((a, b) => a.created.localeCompare(b.created) || a.out.localeCompare(b.out));
  // The name is only a label: a team folder's says so.
  const label = `${options.kind === "team" ? "team-" : ""}${new Date().toISOString().slice(0, 10)}`;
  return open.at(-1)?.out ?? join(runsDir, label);
}

const RUN_FIELDS = ["problem_statement", "test_command", "test_patch", "Dockerfile"] as const;

function taskLoader(path: string, lock: Lock): (id: string) => RunTask {
  const dataset = loadDataset(path);
  if (dataset.sha256 !== lock.datasetSha256) {
    throw new Error(`run: ${path} is not the dataset of the lock: its sha256 is ${dataset.sha256}`);
  }
  return (id) => {
    const row = dataset.rows.find((candidate) => candidate.instance_id === id);
    if (row === undefined) throw new Error(`run: ${path} has no task ${id}`);
    for (const field of RUN_FIELDS) {
      if (typeof (row as unknown as Record<string, unknown>)[field] !== "string") {
        throw new Error(`run: ${id}: ${field} is not a string`);
      }
    }
    return row as unknown as RunTask;
  };
}

/**
 * Starts and stops a task's sandbox once. Returns why it cannot start, if it cannot, and
 * whether the task's image failed or O's own setup did.
 */
async function startFailure(
  sandbox: Sandbox,
): Promise<
  | { error: { reason: string; kind: StartErrorKind; step: string | undefined } }
  | { error?: undefined; startedAt: number }
> {
  try {
    await sandbox.start();
  } catch (error) {
    await sandbox.stop().catch((stopError: unknown) => {
      process.stderr.write(`o: preflight: stop after a failed start: ${messageOf(stopError)}\n`);
    });
    // An error that is not a start error is taken as the task's, as before.
    const typed = error instanceof SandboxStartError ? error : undefined;
    return { error: { reason: messageOf(error), kind: typed?.kind ?? "image", step: typed?.step } };
  }
  // Not a failure of the task's start, so it ends the invocation and replaces nothing.
  const startedAt = Date.now();
  await sandbox.stop();
  return { startedAt };
}

/**
 * Prepares a locked task that has no saved choice: starts it once, and replaces one that cannot
 * start by the next unused id of its stratum's list. When that list ends, it throws. Saves the
 * choice in `saved` and `replacements.json`, logs the preflight line, and returns the task.
 */
async function preflight(
  out: string,
  lockedId: string,
  saved: Replacements,
  lock: Lock,
  load: (id: string) => RunTask,
  options: BatchOptions,
): Promise<RunTask> {
  // The controlled arm's start builds the task's setup image, so measured runs start fast.
  const arm = (options.arms.includes("controlled") ? "controlled" : options.arms[0]) as Arm;
  // The strata are those of the selection rule: A changes one file, B more.
  const files = (load(lockedId) as unknown as { patch: string }).patch.match(/^diff --git /gm)?.length ?? 0;
  const stratum: Stratum = files === 1 ? "A" : "B";
  // A team lock has one list of replacements, in order.
  const team = options.kind === "team";
  const pool = team ? (lock.replacements as unknown as string[]) : lock.replacements[stratum];
  const poolName = team ? "the team lock" : `stratum ${stratum}`;
  const made: Replacement[] = [];
  let task = load(lockedId);
  let image: SetupState | "none";
  let ms: number;
  for (;;) {
    const runId = `${basename(out)}.${task.instance_id}.preflight`;
    const sandbox = options.sandbox?.(task, arm, runId) ?? new DockerSandbox(task, arm, runId);
    const began = Date.now();
    const failure = await startFailure(sandbox);
    if (failure.error === undefined) {
      // A sandbox with no setup image, as the bare arm's, reports no state.
      image = sandbox.setupState ?? "none";
      ms = failure.startedAt - began;
      break;
    }
    const { reason } = failure.error;
    if (failure.error.kind === "setup") {
      // O's own setup failed, which says nothing about the task: no replacement, and the run stops.
      throw new Error(
        `run: preflight: the setup of ${task.instance_id} failed at ${failure.error.step ?? "an unnamed step"}, ` +
          `so the run stops and nothing is replaced: ${reason}`,
      );
    }
    const used = new Set([...saved.replacements, ...made].map((replacement) => replacement.by));
    const by = pool.find((id) => !used.has(id));
    if (by === undefined) {
      throw new Error(
        `run: ${poolName} has no replacement left for ${task.instance_id}, so the run stops: ${reason}`,
      );
    }
    made.push({ taskId: task.instance_id, by, reason });
    options.say?.(`preflight: ${task.instance_id} is replaced by ${by}: ${reason}`);
    task = load(by);
  }
  // Logged and saved once the chain has a task that starts, so a failed chain leaves nothing.
  const logged = { runId: `${basename(out)}.preflight`, arm };
  for (const replacement of made) {
    appendEvent(join(out, RUN_FILES.preflight), {
      ...logged, taskId: replacement.taskId, kind: "replacement", data: replacement,
    });
  }
  saved.tasks[lockedId] = task.instance_id;
  saved.replacements.push(...made);
  writeJson(join(out, RUN_FILES.replacements), saved);
  appendEvent(join(out, RUN_FILES.preflight), {
    ...logged, taskId: task.instance_id, kind: "timing", data: { step: "preflight", ms, image },
  });
  options.say?.(`preflight: ${task.instance_id}: setup image ${image}, started in ${ms} ms`);
  return task;
}

/** Moves a triple with an error, and its stale harness result, to the next `.retry<n>` folder. */
function setAside(out: string, dir: string, taskId: string, arm: Arm, k: number): void {
  let n = 1;
  while (existsSync(`${dir}.retry${n}`)) n++;
  // The harness skips a result that exists, which would be of the patch that is set aside.
  const evaluated = join(out, "eval", `${arm}-run${k}`, `${taskId}_result.json`);
  if (existsSync(evaluated)) renameSync(evaluated, join(dir, "harness_result.json"));
  renameSync(dir, `${dir}.retry${n}`);
}

/**
 * Runs the triples of a run folder that have no result, in task, arm, run order, and
 * rebuilds the outputs. A triple that throws gets a result with its error.
 */
export async function runBatch(options: BatchOptions): Promise<BatchOutcome> {
  const { arms, runs, maxRuns, fault } = options;
  const kind = options.kind ?? "single";
  if (kind !== "single" && kind !== "team") throw new Error(`run: the kind must be single or team: ${String(kind)}`);
  const allowed: readonly string[] = kind === "team" ? TEAM_FAULT_IDS : ALL_FAULT_IDS;
  if (fault !== undefined && !allowed.includes(fault)) {
    throw new Error(`run: --fault must be one of ${allowed.join(", ")} in a ${kind} batch: ${String(fault)}`);
  }
  if (arms.length === 0 || new Set(arms).size !== arms.length || arms.some((arm) => !ARMS.includes(arm))) {
    throw new Error(`run: the arms must be distinct ones of ${ARMS.join(", ")}: ${arms.join(",")}`);
  }
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error(`run: runs must be at least 1: ${runs}`);
  const { lock, hash } = readLock(options.lock);
  // A team lock lists its replacements; a single one has a list for each stratum.
  const replacements: unknown = lock.replacements;
  const isList = Array.isArray(replacements);
  const isStrata = typeof replacements === "object" && replacements !== null && !isList;
  if (kind === "team" ? !isList : !isStrata) {
    throw new Error(
      `run: ${options.lock} is not a ${kind} lock: its replacements are ${kind === "team" ? "not a list" : "not a list for each stratum"}`,
    );
  }
  const out = resolve(options.out ?? chooseOut(options.runsDir ?? "runs", hash, options));

  const before = readJsonIfThere<Meta>(join(out, RUN_FILES.meta));
  if (before !== undefined) {
    if (kindOf(before) !== kind) throw new Error(`run: ${out} is refused: its kind is ${kindOf(before)}, not ${kind}`);
    if (before.lockHash !== hash) throw new Error(`run: ${out} is refused: its ${RUN_FILES.meta} has another lock hash`);
    if (before.fault !== (fault ?? null)) {
      throw new Error(`run: ${out} is refused: its fault is ${before.fault ?? "none"}, not ${fault ?? "none"}`);
    }
  }
  const peerTagging = options.peerTagging !== false;
  if (before !== undefined && kind === "team" && (before.peerTagging ?? true) !== peerTagging) {
    throw new Error(`run: ${out} is refused: its peer tagging is ${before.peerTagging ?? true}, not ${peerTagging}`);
  }
  const load = taskLoader(options.dataset, lock);
  // Checked before the runs, which would otherwise be spent and then refused by the gate.
  if (arms.includes("controlled")) loadKey();

  const ids = fault === undefined ? lock.ids : lock.ids.slice(0, FAULT_TASKS);
  mkdirSync(out, { recursive: true });
  const meta: Meta = {
    lockHash: hash,
    kind,
    fault: fault ?? null,
    ...(kind === "team" ? { peerTagging } : {}),
    model: MODEL,
    created: before?.created ?? new Date().toISOString(),
    ids,
    // A later invocation may add an arm or a run, such as the third one.
    arms: ARMS.filter((arm) => arms.includes(arm) || before?.arms.includes(arm)),
    runs: Math.max(runs, before?.runs ?? 0),
  };
  writeJson(join(out, RUN_FILES.meta), meta);

  const ran: string[] = [];
  try {
    // A given sandbox makes no containers, so there are none to remove.
    if (options.sandbox === undefined) await cleanup(out);
    const saved = readReplacements(out);
    // Every locked and saved task is read first, so a bad dataset row fails before any run.
    for (const id of ids) load(saved.tasks[id] ?? id);
    const triples = ids.flatMap((lockedId) =>
      arms.flatMap((arm) => Array.from({ length: runs }, (_, at) => ({ lockedId, arm, k: at + 1 }))),
    );
    for (const { lockedId, arm, k } of triples) {
      if (maxRuns !== undefined && ran.length >= maxRuns) break;
      // A task with no saved choice has run no triple: it is prepared now, at its first one.
      const known = saved.tasks[lockedId];
      const task = known === undefined ? await preflight(out, lockedId, saved, lock, load, options) : load(known);
      const taskId = task.instance_id;
      const dir = tripleDir(out, taskId, arm, k);
      const result = readJsonIfThere<Result>(join(dir, FILES.result));
      if (result !== undefined) {
        if (options.retryErrors !== true || result.error === undefined) continue;
        setAside(out, dir, taskId, arm, k);
      } else {
        rmSync(dir, { recursive: true, force: true });
      }
      options.say?.(`run: ${taskId} ${arm} run${k}`);
      try {
        if (kind === "team") {
          // Loaded here, so that a single batch does not load what a team needs.
          const { runTeam } = await import("../team/team.ts");
          await runTeam(task, arm, k, {
            out,
            ...(options.driverFor === undefined ? {} : { driverFor: options.driverFor }),
            ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
            ...(fault === undefined ? {} : { fault: fault as TeamFaultId }),
            peerTagging,
          });
        } else {
          await runTask(task, arm, k, {
            out,
            ...(options.driver === undefined ? {} : { driver: options.driver }),
            ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
            ...(fault === undefined ? {} : { fault: fault as FaultId }),
          });
        }
      } catch (error) {
        options.say?.(`run: ${taskId} ${arm} run${k} failed: ${messageOf(error)}`);
        if (!existsSync(join(dir, FILES.result))) {
          mkdirSync(dir, { recursive: true });
          writeResult(dir, {
            runId: `${basename(out)}.${taskId}.${arm}.run${k}`,
            instance_id: taskId,
            arm,
            k,
            model_patch: "",
            gate: arm === "controlled" ? "refused" : "none",
            error: messageOf(error),
          });
        }
      }
      ran.push(dir);
    }
  } finally {
    rebuildOutputs(out);
  }
  return { out, ran };
}

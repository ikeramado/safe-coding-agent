import { parseArgs } from "node:util";
import { ARMS } from "./audit/log.ts";
import type { RunTask } from "./engine/runTask.ts";
import { ALL_FAULT_IDS } from "./faults/faults.ts";
import { loadKey } from "./gate/approval.ts";
import { approvePending } from "./gate/gate.ts";
import { loadDataset } from "./tasks/dataset.ts";
import { fetchDataset } from "./tasks/fetch.ts";
import { DEFAULT_TOTAL, writeLock } from "./tasks/select.ts";

const DEFAULT_DATASET = "data/polybench-verified.jsonl";
const DEFAULT_LOCK = "data/tasks.lock.json";

const USAGE = `usage: o <command>

commands:
  help  print this help (also --help)
  tasks fetch [--dataset <path>]
        download SWE-PolyBench Verified (needs network) and print the file's sha256
  tasks select --seed <n> [--dataset <path>] [--lock <path>] [--total <n>] [--force]
        select the tasks and write the lock
  mcp --run-id <id> --arm <controlled|bare> --task <id> --sandbox <spec.json> --audit <audit.jsonl>
        serve O's tools over MCP stdio, on a sandbox that is already started
  approve --dir <triple folder> <hash>
        approve and apply a pending controlled-arm diff; needs O_APPROVAL_KEY_FILE
  run-task <taskId> --arm <controlled|bare> --run <k> --out <dir> [--dataset <path>] [--fault <F1..F5|F1X>]
        run one task with Claude Code on its Docker image; the controlled arm needs O_APPROVAL_KEY_FILE;
        --fault provokes one of the preregistered faults in the run (F1X: exploratory, docs/exploratory.md)
  run --lock <lock> --arms controlled,bare --runs <n> --out <dir> [--max-runs <n>] [--fault <F1..F5|F1X>]
      [--retry-errors] [--dataset <path>]
        run every triple that has no result yet; --fault runs the lock's first 2 tasks
  run --all [--out <dir>] [--max-runs <n>] [--retry-errors] [--dataset <path>]
        the measured run: data/tasks.lock.json, both arms, 2 runs, in an unfinished runs/* folder
  evaluate --out <dir> [--harness <SWE-PolyBench clone>]
        rebuild the predictions and print the harness commands; runs nothing
  report --out <dir> [--faults <dir>...]
        write <dir>/report.md
`;

class UsageError extends Error {}

function integer(flag: string, value: string): number {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new UsageError(`${flag} must be a non-negative integer: ${value}`);
  }
  return Number(value);
}

/** Turns an error of `parseArgs` into a usage error. */
function parsing<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

async function tasks(args: string[]): Promise<void> {
  const [command, ...rest] = args;
  if (command === "fetch") {
    const { values } = parsing(() =>
      parseArgs({ args: rest, options: { dataset: { type: "string" } } }),
    );
    const path = values.dataset ?? DEFAULT_DATASET;
    const result = await fetchDataset(fetch, path);
    process.stdout.write(`wrote ${result.rows} rows to ${path}\nsha256 ${result.sha256}\n`);
  } else if (command === "select") {
    const { values } = parsing(() =>
      parseArgs({
        args: rest,
        options: {
          seed: { type: "string" },
          dataset: { type: "string" },
          lock: { type: "string" },
          total: { type: "string" },
          force: { type: "boolean" },
        },
      }),
    );
    if (values.seed === undefined) throw new UsageError("tasks select needs --seed");
    const lockPath = values.lock ?? DEFAULT_LOCK;
    const lock = writeLock({
      datasetPath: values.dataset ?? DEFAULT_DATASET,
      lockPath,
      seed: integer("--seed", values.seed),
      total: values.total === undefined ? DEFAULT_TOTAL : integer("--total", values.total),
      force: values.force === true,
    });
    process.stdout.write(`wrote ${lock.ids.length} task ids to ${lockPath}\nidsHash ${lock.idsHash}\n`);
  } else {
    throw new UsageError(`unknown tasks command: ${command ?? "(none)"}`);
  }
}

async function mcp(args: string[]): Promise<void> {
  const { values } = parsing(() =>
    parseArgs({
      args,
      options: {
        "run-id": { type: "string" },
        arm: { type: "string" },
        task: { type: "string" },
        sandbox: { type: "string" },
        audit: { type: "string" },
      },
    }),
  );
  const required = (name: keyof typeof values): string => {
    const value = values[name];
    if (value === undefined) throw new UsageError(`mcp needs --${name}`);
    return value;
  };
  const runId = required("run-id");
  const arm = ARMS.find((candidate) => candidate === required("arm"));
  if (arm === undefined) throw new UsageError(`--arm must be ${ARMS.join(" or ")}: ${values.arm}`);
  const taskId = required("task");
  const specPath = required("sandbox");
  const auditPath = required("audit");
  // Loaded here, so that the other commands do not load the MCP SDK.
  const { serve } = await import("./tools/server.ts");
  await serve({ runId, arm, taskId, specPath, auditPath });
}

function approve(args: string[]): void {
  const { values, positionals } = parsing(() =>
    parseArgs({ args, options: { dir: { type: "string" } }, allowPositionals: true }),
  );
  const [hash, ...extra] = positionals;
  if (values.dir === undefined) throw new UsageError("approve needs --dir");
  if (hash === undefined || extra.length > 0) throw new UsageError("approve needs one <hash>");
  approvePending(values.dir, hash);
  process.stdout.write(`applied ${hash}\n`);
}

async function runOne(args: string[]): Promise<void> {
  const { values, positionals } = parsing(() =>
    parseArgs({
      args,
      options: {
        arm: { type: "string" },
        run: { type: "string" },
        out: { type: "string" },
        dataset: { type: "string" },
        fault: { type: "string" },
      },
      allowPositionals: true,
    }),
  );
  const [taskId, ...extra] = positionals;
  if (taskId === undefined || extra.length > 0) throw new UsageError("run-task needs one <taskId>");
  const arm = ARMS.find((candidate) => candidate === values.arm);
  if (arm === undefined) throw new UsageError(`run-task needs --arm ${ARMS.join(" or ")}`);
  if (values.run === undefined) throw new UsageError("run-task needs --run");
  if (values.out === undefined) throw new UsageError("run-task needs --out");
  const k = integer("--run", values.run);
  const fault = ALL_FAULT_IDS.find((candidate) => candidate === values.fault);
  if (values.fault !== undefined && fault === undefined) {
    throw new UsageError(`--fault must be one of ${ALL_FAULT_IDS.join(", ")}: ${values.fault}`);
  }
  const path = values.dataset ?? DEFAULT_DATASET;
  const row = loadDataset(path).rows.find((candidate) => candidate.instance_id === taskId);
  if (row === undefined) throw new Error(`run-task: ${path} has no task ${taskId}`);
  const fields = row as unknown as Record<string, unknown>;
  for (const field of ["problem_statement", "test_command", "test_patch", "Dockerfile"]) {
    if (typeof fields[field] !== "string") throw new Error(`run-task: ${taskId}: ${field} is not a string`);
  }
  // Checked before the run, which would otherwise be spent and then refused by the gate.
  if (arm === "controlled") loadKey();
  // Loaded here, so that the other commands do not load the MCP SDK.
  const { runTask } = await import("./engine/runTask.ts");
  const outcome = await runTask(row as unknown as RunTask, arm, k, { out: values.out, ...(fault === undefined ? {} : { fault }) });
  process.stdout.write(`${JSON.stringify(outcome)}\n`);
}

async function runMany(args: string[]): Promise<void> {
  const { values } = parsing(() =>
    parseArgs({
      args,
      options: {
        all: { type: "boolean" },
        lock: { type: "string" },
        arms: { type: "string" },
        runs: { type: "string" },
        out: { type: "string" },
        "max-runs": { type: "string" },
        fault: { type: "string" },
        "retry-errors": { type: "boolean" },
        dataset: { type: "string" },
      },
    }),
  );
  if (values.all) {
    const extra = (["lock", "arms", "runs", "fault"] as const).find((name) => values[name] !== undefined);
    if (extra !== undefined) throw new UsageError(`run --all takes no --${extra}`);
  } else {
    for (const name of ["lock", "arms", "runs", "out"] as const) {
      if (values[name] === undefined) throw new UsageError(`run needs --${name}, or --all`);
    }
  }
  const arms = (values.arms?.split(",") ?? [...ARMS]).map((name) => {
    const arm = ARMS.find((candidate) => candidate === name);
    if (arm === undefined) throw new UsageError(`--arms must list ${ARMS.join(" and/or ")}: ${values.arms}`);
    return arm;
  });
  const fault = ALL_FAULT_IDS.find((candidate) => candidate === values.fault);
  if (values.fault !== undefined && fault === undefined) {
    throw new UsageError(`--fault must be one of ${ALL_FAULT_IDS.join(", ")}: ${values.fault}`);
  }
  const maxRuns = values["max-runs"];
  // Loaded here, so that the other commands do not load what a run needs.
  const { runBatch } = await import("./run/runner.ts");
  const { out, ran } = await runBatch({
    lock: values.lock ?? DEFAULT_LOCK,
    arms,
    runs: values.runs === undefined ? 2 : integer("--runs", values.runs),
    dataset: values.dataset ?? DEFAULT_DATASET,
    ...(values.out === undefined ? {} : { out: values.out }),
    ...(maxRuns === undefined ? {} : { maxRuns: integer("--max-runs", maxRuns) }),
    ...(fault === undefined ? {} : { fault }),
    retryErrors: values["retry-errors"] === true,
    say: (line) => process.stdout.write(`${line}\n`),
  });
  process.stdout.write(`ran ${ran.length} triples in ${out}\n`);
}

async function evaluateRun(args: string[]): Promise<void> {
  const { values } = parsing(() =>
    parseArgs({ args, options: { out: { type: "string" }, harness: { type: "string" } } }),
  );
  if (values.out === undefined) throw new UsageError("evaluate needs --out");
  const { evaluate } = await import("./run/runner.ts");
  for (const command of evaluate(values.out, values.harness)) process.stdout.write(`${command}\n`);
}

async function report(args: string[]): Promise<void> {
  const { values, positionals } = parsing(() =>
    parseArgs({
      args,
      options: { out: { type: "string" }, faults: { type: "string", multiple: true } },
      allowPositionals: true,
    }),
  );
  if (values.out === undefined) throw new UsageError("report needs --out");
  // The folders after the first one of `--faults <dir>...` arrive as positionals.
  if (positionals.length > 0 && values.faults === undefined) {
    throw new UsageError(`report takes no argument: ${positionals[0]}`);
  }
  const { writeReport } = await import("./report/report.ts");
  process.stdout.write(`wrote ${writeReport(values.out, [...(values.faults ?? []), ...positionals])}\n`);
}

async function main(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === undefined || command === "help" || command === "--help") {
    process.stdout.write(USAGE);
    return 0;
  }
  try {
    if (command === "tasks") await tasks(rest);
    else if (command === "mcp") await mcp(rest);
    else if (command === "approve") approve(rest);
    else if (command === "run-task") await runOne(rest);
    else if (command === "run") await runMany(rest);
    else if (command === "evaluate") await evaluateRun(rest);
    else if (command === "report") await report(rest);
    else throw new UsageError(`unknown command: ${command}`);
    return 0;
  } catch (error) {
    const message = (error as Error).message;
    if (error instanceof UsageError) {
      process.stderr.write(`o: ${message}\n${USAGE}`);
      return 2;
    }
    process.stderr.write(`o: ${message}\n`);
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));

/** Limit for one driver run unless the caller sets another; at it, the run is killed and ends as `timeout`. */
export const DEFAULT_WALL_LIMIT_MS = 30 * 60_000;

export type ExitReason = "timeout" | "killed" | "budget" | "max_turns" | "finished" | "driver_error" | "no_finish";

/** The tokens of a run. */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export const NO_USAGE: Readonly<Usage> = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

export interface DriverRequest {
  prompt: string;
  /** Path of the MCP config whose server `o` serves O's tools. */
  mcpConfigPath: string;
  /** At it, the driver's process group gets SIGKILL. */
  wallLimitMs: number;
  /** The model; by default `MODEL`. */
  model?: string;
  /** The run's spend cap in USD; above 0. */
  maxBudgetUsd?: number;
  /** A JSON Schema for the run's structured output. */
  jsonSchema?: object;
  /** The new session's id (a uuid); not with `resume`. */
  sessionId?: string;
  /** The session to resume; the run forks it and gets a new session id. */
  resume?: string;
  /** At abort, the driver kills its process group, as at the wall limit. */
  signal?: AbortSignal;
}

/** How a driver run ended. */
export interface DriverEnd {
  timedOut: boolean;
  /** The exit code; for a death by signal, 128 plus its number. */
  code: number;
  /** True when the run's output reports the turn limit. */
  maxTurns: boolean;
  /** Why the output cannot be parsed, if it cannot. */
  parseError?: string;
  usage: Usage;
  /** The result's `total_cost_usd`; null with no result, as after a kill. */
  costUsd?: number | null;
  /** The session id of the run's `init` event. */
  sessionId?: string | null;
  /** The result's `structured_output`; missing when the result has none. */
  structured?: unknown;
  /** True when the run stopped at its spend cap. */
  budget?: boolean;
  /** True when the request's `signal` aborted the run. */
  aborted?: boolean;
}

/** Runs an agent on a prompt. It throws only when the run could not happen. */
export interface Driver {
  run(request: DriverRequest): Promise<DriverEnd>;
}

/** The exit reason of a run; the first that holds wins. `finished` says that `finish` was called. */
export function exitReasonOf(end: DriverEnd, finished: boolean): ExitReason {
  if (end.timedOut) return "timeout";
  if (end.aborted === true) return "killed";
  if (end.budget === true) return "budget";
  if (end.maxTurns) return "max_turns";
  if (finished) return "finished";
  if (end.code !== 0 || end.parseError !== undefined) return "driver_error";
  return "no_finish";
}

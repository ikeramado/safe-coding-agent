/** Where a started sandbox lives, in a form that another process can `attach` to. */
export type SandboxSpec =
  | { kind: "local"; root: string; baseCommit: string }
  | {
      kind: "docker";
      container: string;
      repoRoot: string;
      baseCommit: string;
      /** Set in the controlled arm: the `uid:gid` that the agent's commands and file tools run as. */
      agentUser?: string;
      /** Added with `-e NAME=VALUE` to every agent exec, after `HOME`. */
      agentEnv?: Record<string, string>;
      /** An octal umask (`0` and three digits) that the agent's `exec` sets before its command. */
      agentUmask?: string;
    };

/** One writer's part of a grant: the files of the repo it owns. */
export interface Grant {
  uid: number;
  id: string;
  paths: string[];
}

/** Who a command runs for: the agent, or the engine itself. */
export type Role = "agent" | "admin";

export interface RunOptions {
  timeoutMs: number;
  as: Role;
  input?: string | Buffer;
}

export interface RunResult {
  /** The exit code, or null on timeout. */
  code: number | null;
  /** The exact bytes, never cut; over `MAX_INTERNAL_BYTES`, the call fails. */
  stdout: Buffer;
  /** Capped as in `exec`. */
  stderr: string;
  timedOut: boolean;
}

export interface ExecOptions {
  timeoutMs: number;
}

export interface ExecResult {
  /** The exit code, or null on timeout. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** True when either stream was over the cap. */
  truncated: boolean;
}

export interface DirEntry {
  name: string;
  type: "file" | "dir" | "symlink" | "other";
}

export interface DiffTiming {
  /** Absent when the sandbox has no readable step. */
  readableMs?: number;
  addMs: number;
  diffMs: number;
}

/** The data of a `timing` line for a `diff` that took `ms`, with its parts when the sandbox timed them. */
export function diffTimingData(ms: number, sandbox: { diffTiming?: DiffTiming | undefined }): {
  step: string;
  ms: number;
  parts?: Record<string, number>;
} {
  const { diffTiming } = sandbox;
  return { step: "diff", ms, ...(diffTiming === undefined ? {} : { parts: { ...diffTiming } }) };
}

/** What a start found of the task's setup image. */
export type SetupState = "reuse" | "missing" | "stale";

/**
 * Where the tools run. A relative path is taken from the repo root. No method restricts
 * paths to the root: that is the policy's work.
 */
export interface Sandbox {
  /** Set by `start`, for sandboxes that have a setup image. */
  setupState?: SetupState | undefined;
  /** The parts of the last `diff` that finished, for sandboxes that time them. */
  diffTiming?: DiffTiming | undefined;
  start(): Promise<void>;
  stop(): Promise<void>;
  spec(): SandboxSpec;
  /** Runs an argument list with no shell. */
  run(argv: string[], options: RunOptions): Promise<RunResult>;
  /** The agent's command: `sh -c cmd` run as the agent, with capped text. */
  exec(cmd: string, options: ExecOptions): Promise<ExecResult>;
  readFile(path: string): Promise<Buffer>;
  /** Creates the missing parent directories. */
  writeFile(path: string, data: string | Buffer): Promise<void>;
  /** The entries sorted by name. */
  listDir(path: string): Promise<DirEntry[]>;
  /** The path with every symlink resolved. It fails when the path does not exist. */
  realpath(path: string): Promise<string>;
  /** Every change since the base commit, except in ignored files. */
  diff(): Promise<Buffer>;
  /**
   * Gives each writer the files of its part, creating the missing ones empty; returns those it
   * created. A path that is absolute, holds `..`, is `.git` or under it, has no parent
   * directory, or is granted twice is refused.
   */
  grant(grants: Grant[]): Promise<{ created: string[] }>;
  /** Removes each listed file that is still empty; a missing or non-empty one is left alone. */
  dropCreated(paths: string[]): Promise<void>;
  /** A copy of the spec that runs the tools as this writer. */
  specFor(agent: { uid: number; id: string }): SandboxSpec;
}

/** `image`: the task's image cannot be pulled or run. `setup`: O's own setup failed. */
export type StartErrorKind = "image" | "setup";

export class SandboxStartError extends Error {
  override name = "SandboxStartError";
  readonly kind: StartErrorKind;
  /** The start step that failed, when it is known. */
  readonly step: string | undefined;

  constructor(message: string, kind: StartErrorKind, options?: { cause?: unknown; step?: string }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.kind = kind;
    this.step = options?.step;
  }
}

/** Limit for each step of the controlled arm's setup and for its `docker commit`; at it, the start fails. */
export const SETUP_STEP_TIMEOUT_MS = 45 * 60_000;

/** Characters kept from each end of a stream of `exec` that is over the cap of twice this. */
export const STREAM_KEEP_CHARS = 10_000;
/** The longest `timeoutMs` that `exec` accepts; a longer one is refused. */
export const MAX_EXEC_TIMEOUT_MS = 3_600_000;
/** Limit for each git, file or removal command of the sandbox itself; at it, the command is killed and fails. */
export const INTERNAL_TIMEOUT_MS = 300_000;
/** Limit for `docker run`, which may pull a heavy image; at it, the start fails. */
export const DOCKER_START_TIMEOUT_MS = 1_800_000;
/** How long after the limit the host kills `docker exec`. */
export const DOCKER_KILL_GRACE_MS = 10_000;
/** How long after a kill the output pipes may stay open before they are closed. */
export const PIPE_GRACE_MS = 1_000;
/** Limit for one stream of an internal command, such as a diff or a file read; over it, the command fails. */
export const MAX_INTERNAL_BYTES = 64 * 1024 * 1024;

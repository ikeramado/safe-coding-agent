import { spawn } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  INTERNAL_TIMEOUT_MS,
  MAX_EXEC_TIMEOUT_MS,
  MAX_INTERNAL_BYTES,
  PIPE_GRACE_MS,
  SandboxStartError,
  STREAM_KEEP_CHARS,
  type DirEntry,
  type ExecOptions,
  type ExecResult,
  type Grant,
  type RunOptions,
  type RunResult,
  type Sandbox,
  type SandboxSpec,
} from "./types.ts";

export interface ProcessOptions {
  timeoutMs: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  /** Runs the process as the leader of its own group, and kills the whole group. */
  group?: boolean;
  onStdout: (chunk: Buffer) => void;
  onStderr: (chunk: Buffer) => void;
  /** Receives the function that kills the process, once it is spawned. */
  onSpawn?: (kill: () => void) => void;
}

export interface ProcessEnd {
  /** The exit code; for a death by signal, 128 plus its number, as a shell reports it. */
  code: number;
  timedOut: boolean;
}

/** A process that was killed at its time limit, as `runChecked` reports it. */
export class ProcessTimeout extends Error {
  override name = "ProcessTimeout";
}

/**
 * Runs one process until it ends or its time is up, when it gets SIGKILL. A timeout is in the
 * result (`timedOut`), for the callers that report it; `runChecked` throws `ProcessTimeout`.
 */
export function runProcess(file: string, args: string[], options: ProcessOptions): Promise<ProcessEnd> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      detached: options.group === true,
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let timedOut = false;
    let grace: NodeJS.Timeout | undefined;
    const kill = (): void => {
      if (options.group === true && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          // ESRCH: the whole group has already ended.
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") reject(error);
        }
      } else {
        child.kill("SIGKILL");
      }
      // A process that left the group can hold the pipes open.
      grace ??= setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, PIPE_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);
    const listen = (onChunk: (chunk: Buffer) => void) => (chunk: Buffer) => {
      try {
        onChunk(chunk);
      } catch (error) {
        reject(error);
        kill();
      }
    };
    child.stdout?.on("data", listen(options.onStdout));
    child.stderr?.on("data", listen(options.onStderr));
    // A process that ends without reading its input breaks the pipe; its exit code tells.
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
    child.on("error", (error) => {
      clearTimeout(timer);
      clearTimeout(grace);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      clearTimeout(grace);
      resolve({ code: code ?? 128 + (signal ? constants.signals[signal] : 0), timedOut });
    });
    options.onSpawn?.(kill);
  });
}

/** Keeps the first and the last characters of a stream, in bounded memory. */
function cappedStream() {
  const decoder = new StringDecoder("utf8");
  let head = "";
  let tail = "";
  let total = 0;
  const add = (text: string): void => {
    total += text.length;
    const room = STREAM_KEEP_CHARS - head.length;
    head += text.slice(0, room);
    tail = (tail + text.slice(room)).slice(-STREAM_KEEP_CHARS);
  };
  return {
    write: (chunk: Buffer): void => add(decoder.write(chunk)),
    end: (): { text: string; truncated: boolean } => {
      add(decoder.end());
      const cut = total - 2 * STREAM_KEEP_CHARS;
      if (cut <= 0) return { text: head + tail, truncated: false };
      return { text: `${head}\n[... ${cut} characters cut ...]\n${tail}`, truncated: true };
    },
  };
}

/** Refuses a time limit that `exec` cannot keep. */
export function checkTimeout(timeoutMs: number): void {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_EXEC_TIMEOUT_MS) {
    throw new Error(`sandbox: timeoutMs must be an integer from 1 to ${MAX_EXEC_TIMEOUT_MS}: ${timeoutMs}`);
  }
}

/** Runs the command of an `exec`: capped streams, and a null code on timeout. */
export async function execCapped(
  file: string,
  args: string[],
  options: Omit<ProcessOptions, "onStdout" | "onStderr">,
): Promise<ExecResult> {
  const stdout = cappedStream();
  const stderr = cappedStream();
  const end = await runProcess(file, args, { ...options, onStdout: stdout.write, onStderr: stderr.write });
  const out = stdout.end();
  const err = stderr.end();
  return {
    code: end.timedOut ? null : end.code,
    stdout: out.text,
    stderr: err.text,
    timedOut: end.timedOut,
    truncated: out.truncated || err.truncated,
  };
}

/** Collects a whole stream; over `MAX_INTERNAL_BYTES`, `add` throws. */
function collector(file: string) {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    chunks,
    add: (chunk: Buffer): void => {
      size += chunk.length;
      if (size > MAX_INTERNAL_BYTES) {
        throw new Error(`sandbox: ${file} wrote over ${MAX_INTERNAL_BYTES} bytes`);
      }
      chunks.push(chunk);
    },
  };
}

/** Runs the command of a `run`: the exact stdout up to `MAX_INTERNAL_BYTES`, and a capped stderr. */
export async function runBytes(
  file: string,
  args: string[],
  options: Omit<ProcessOptions, "onStdout" | "onStderr">,
): Promise<RunResult> {
  const stdout = collector(file);
  const stderr = cappedStream();
  const end = await runProcess(file, args, { ...options, onStdout: stdout.add, onStderr: stderr.write });
  return {
    code: end.timedOut ? null : end.code,
    stdout: Buffer.concat(stdout.chunks),
    stderr: stderr.end().text,
    timedOut: end.timedOut,
  };
}

/** Runs a command of the sandbox itself and returns its whole stdout. Any failure throws. */
export async function runChecked(
  file: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; input?: string | Buffer; timeoutMs?: number } = {},
): Promise<Buffer> {
  const stdout = collector(file);
  const stderr = collector(file);
  const end = await runProcess(file, args, {
    timeoutMs: INTERNAL_TIMEOUT_MS,
    ...options,
    onStdout: stdout.add,
    onStderr: stderr.add,
  });
  if (end.timedOut || end.code !== 0) {
    const how = end.timedOut ? "timed out" : `exited ${end.code}`;
    const detail = Buffer.concat(stderr.chunks).toString("utf8").trim().slice(-2_000);
    const message = `sandbox: ${file} ${args.join(" ")}: ${how}: ${detail}`;
    throw end.timedOut ? new ProcessTimeout(message) : new Error(message);
  }
  return Buffer.concat(stdout.chunks);
}

/** Runs `git` in the repo root and returns its stdout. */
export type Git = (args: string[]) => Promise<Buffer>;

/** Commits the tree as it is, so that nothing already there is part of a later diff. */
export async function commitBase(git: Git, hasGit: boolean): Promise<string> {
  if (!hasGit) await git(["init", "-q"]);
  await git(["add", "-A"]);
  await git([
    "-c", "user.name=o", "-c", "user.email=o@localhost",
    // No hook of the task repo may run during setup.
    "-c", "core.hooksPath=/dev/null",
    "commit", "-q", "--no-verify", "--allow-empty", "-m", "o-base",
  ]);
  return (await git(["rev-parse", "HEAD"])).toString("utf8").trim();
}

export async function diffFromBase(git: Git, baseCommit: string): Promise<Buffer> {
  await git(["add", "-A"]);
  return git(["diff", "--cached", "--binary", baseCommit]);
}

export function sortEntries(entries: DirEntry[]): DirEntry[] {
  return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * The host's environment without what would point git at another repository, and without
 * the user's and the system's git configuration.
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  return { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
}

function localGit(root: string): Git {
  return (args) => runChecked("git", ["-C", root, ...args], { env: gitEnv() });
}

/**
 * Checks the grants and returns their paths, normalized, in order. It refuses a bad uid or id,
 * a path that is empty, absolute, holds `..` or a line break, is `.git` or under it, or is
 * granted twice. Nothing is touched.
 */
export function checkGrants(grants: Grant[]): string[][] {
  const seen = new Set<string>();
  return grants.map((grant) => {
    if (!Number.isInteger(grant.uid) || grant.uid < 0) throw new Error(`sandbox: grant: bad uid: ${grant.uid}`);
    if (!/^[A-Za-z0-9_-]+$/.test(grant.id)) throw new Error(`sandbox: grant: bad id: ${grant.id}`);
    return grant.paths.map((path) => checkGrantPath(path, seen));
  });
}

/** Checks the paths of a `dropCreated` and returns them normalized. */
export function checkDropPaths(paths: string[]): string[] {
  return paths.map((path) => checkGrantPath(path));
}

function checkGrantPath(path: string, seen?: Set<string>): string {
  if (path === "" || path.startsWith("/") || /[\n\0]/.test(path)) {
    throw new Error(`sandbox: grant: path refused: ${JSON.stringify(path)}`);
  }
  if (path.split("/").includes("..")) throw new Error(`sandbox: grant: path holds "..": ${path}`);
  const normal = posix.normalize(path).replace(/\/$/, "");
  // A leading "-" would read as an option to chown, chmod and rm.
  if (normal.startsWith("-")) throw new Error(`sandbox: grant: path starts with "-": ${path}`);
  if (normal === "." || normal === ".git" || normal.startsWith(".git/")) {
    throw new Error(`sandbox: grant: path refused: ${path}`);
  }
  if (seen) {
    if (seen.has(normal)) throw new Error(`sandbox: grant: path granted twice: ${path}`);
    seen.add(normal);
  }
  return normal;
}

type LocalSpec = Extract<SandboxSpec, { kind: "local" }>;

/**
 * A sandbox on a temporary copy of a repo, for tests only. It does not isolate its commands
 * from the host. It cannot switch user, so `run` accepts `as` and ignores it.
 */
export class LocalSandbox implements Sandbox {
  readonly #source: string;
  #attached = false;
  #started: LocalSpec | undefined;
  #starting = false;
  #stopped = false;
  readonly #running = new Set<() => void>();

  constructor(source: string) {
    this.#source = source;
  }

  /** A sandbox that another object started, and that only its owner stops. */
  static attach(spec: LocalSpec): LocalSandbox {
    const sandbox = new LocalSandbox("");
    sandbox.#started = { ...spec };
    sandbox.#attached = true;
    return sandbox;
  }

  async start(): Promise<void> {
    if (this.#attached || this.#started || this.#starting || this.#stopped) {
      throw new Error("sandbox: start refused: the sandbox was already started or stopped");
    }
    this.#starting = true;
    const source = this.#source;
    let temp: string | undefined;
    try {
      // A `.git` file or link would send the base commit into a repository outside the copy.
      const dotGit = lstatSync(join(source, ".git"), { throwIfNoEntry: false });
      if (dotGit && !dotGit.isDirectory()) throw new Error(".git is not a directory");
      temp = await realpath(await mkdtemp(join(tmpdir(), "o-sandbox-")));
      const root = join(temp, "repo");
      await cp(source, root, { recursive: true, verbatimSymlinks: true });
      const baseCommit = await commitBase(localGit(root), existsSync(join(root, ".git")));
      this.#started = { kind: "local", root, baseCommit };
    } catch (error) {
      if (temp !== undefined) await rm(temp, { recursive: true, force: true });
      throw new SandboxStartError(`sandbox: cannot start on ${source}: ${(error as Error).message}`, "image", {
        cause: error,
      });
    } finally {
      this.#starting = false;
    }
  }

  async stop(): Promise<void> {
    if (this.#attached) throw new Error("sandbox: stop refused: only the owner stops the sandbox");
    // Refuses every other call from here on; a failed removal can be tried again with `stop`.
    this.#stopped = true;
    if (!this.#started) return;
    for (const kill of this.#running) kill();
    await rm(dirname(this.#started.root), { recursive: true, force: true });
    this.#started = undefined;
  }

  #live(): LocalSpec {
    if (this.#stopped || !this.#started) throw new Error("sandbox: refused: the sandbox is not running");
    return this.#started;
  }

  #path(path: string): string {
    const { root } = this.#live();
    // Joined as text: collapsing `..` first would differ from the system after a symlink.
    return path.startsWith("/") ? path : `${root}/${path}`;
  }

  spec(): SandboxSpec {
    return { ...this.#live() };
  }

  async run(argv: string[], { timeoutMs, input }: RunOptions): Promise<RunResult> {
    const [file, ...args] = argv;
    if (file === undefined) throw new Error("sandbox: run refused: an empty argument list");
    return this.#process(timeoutMs, (options) => runBytes(file, args, { ...options, input }));
  }

  async exec(cmd: string, { timeoutMs }: ExecOptions): Promise<ExecResult> {
    // The same process as a `run` of `sh -c`, but with stdout capped as it arrives.
    return this.#process(timeoutMs, (options) => execCapped("sh", ["-c", cmd], options));
  }

  /** Runs a process in the root, as the leader of a group that `stop` kills. */
  async #process<T>(
    timeoutMs: number,
    start: (options: Omit<ProcessOptions, "onStdout" | "onStderr">) => Promise<T>,
  ): Promise<T> {
    const { root } = this.#live();
    checkTimeout(timeoutMs);
    let running: (() => void) | undefined;
    try {
      return await start({
        cwd: root,
        timeoutMs,
        group: true,
        onSpawn: (kill) => {
          running = kill;
          this.#running.add(kill);
        },
      });
    } finally {
      if (running) this.#running.delete(running);
    }
  }

  async readFile(path: string): Promise<Buffer> {
    return readFile(this.#path(path));
  }

  async writeFile(path: string, data: string | Buffer): Promise<void> {
    const target = this.#path(path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
  }

  async listDir(path: string): Promise<DirEntry[]> {
    const entries = await readdir(this.#path(path), { withFileTypes: true });
    return sortEntries(
      entries.map((entry) => ({
        name: entry.name,
        type: entry.isFile() ? "file" : entry.isDirectory() ? "dir" : entry.isSymbolicLink() ? "symlink" : "other",
      })),
    );
  }

  async realpath(path: string): Promise<string> {
    return realpath(this.#path(path));
  }

  async diff(): Promise<Buffer> {
    const { root, baseCommit } = this.#live();
    return diffFromBase(localGit(root), baseCommit);
  }

  /** Creates the missing files; it changes no owner, since it cannot switch user. */
  async grant(grants: Grant[]): Promise<{ created: string[] }> {
    const { root } = this.#live();
    const checked = checkGrants(grants).flat();
    for (const path of checked) {
      if (!existsSync(join(root, dirname(path)))) throw new Error(`sandbox: grant: no parent directory: ${path}`);
    }
    const created: string[] = [];
    for (const path of checked) {
      if (lstatSync(join(root, path), { throwIfNoEntry: false }) === undefined) {
        await writeFile(join(root, path), "");
        created.push(path);
      }
    }
    return { created };
  }

  async dropCreated(paths: string[]): Promise<void> {
    const { root } = this.#live();
    for (const path of checkDropPaths(paths)) {
      const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
      if (stat?.isFile() && stat.size === 0) await rm(join(root, path), { force: true });
    }
  }

  specFor(_agent: { uid: number; id: string }): SandboxSpec {
    return this.spec();
  }
}

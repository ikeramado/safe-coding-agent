import { posix } from "node:path";
import type { Arm } from "../audit/log.ts";
import {
  checkDropPaths, checkGrants, checkTimeout, commitBase, execCapped, ProcessTimeout, runBytes, runChecked, sortEntries, type Git,
} from "./local.ts";
import { Sink } from "./sink.ts";
import {
  DOCKER_KILL_GRACE_MS,
  DOCKER_START_TIMEOUT_MS,
  INTERNAL_TIMEOUT_MS,
  SandboxStartError,
  SETUP_STEP_TIMEOUT_MS,
  type StartErrorKind,
  type DirEntry,
  type ExecOptions,
  type ExecResult,
  type Grant,
  type Role,
  type RunOptions,
  type DiffTiming,
  type RunResult,
  type Sandbox,
  type SetupState,
  type SandboxSpec,
} from "./types.ts";

/** The fields of a dataset row that the Docker sandbox reads. */
export interface DockerTask {
  instance_id: string;
  Dockerfile: string;
}

const CONTROLLED_FLAGS = [
  "--network", "none",
  "--cpus", "2",
  "--memory", "4g",
  "--pids-limit", "512",
  "--cap-drop", "ALL",
  "--security-opt", "no-new-privileges",
];

/** The uid and gid of the user `o`, which the agent runs as in the controlled arm. */
const AGENT_ID = "10001";
const AGENT_USER = `${AGENT_ID}:${AGENT_ID}`;
const AGENT_HOME = "/tmp/o-home";

/** Creates the user `o`. `$1` is its uid and gid. */
const ADD_USER =
  'if command -v useradd >/dev/null 2>&1; then useradd -u "$1" -U -M -s /bin/sh o; ' +
  'else adduser -D -u "$1" o; fi';

/** Prints whether `$1` has a `.git`. */
const HAS_GIT = 'if [ -e "$1/.git" ]; then echo yes; else echo no; fi';

/**
 * Makes every path under `$1` readable to a user with no capabilities, except the
 * directories named `node_modules` at any depth and the repo's own `.git`, which are pruned
 * (not entered, not changed); a `.git` deeper down is made readable like any other
 * directory. A directory is changed the moment find reaches it (`\;`), before find reads it,
 * so a directory the admin could not list is opened first; files go in batches. Only a
 * directory that lacks go+rx and a file that lacks go+r is changed, so the others keep their
 * change time and cost no process. A symlink is
 * never changed, since chmod would follow it out of the repo. What cannot be changed is left
 * for `diff` to fail on.
 */
const READABLE =
  'find "$1" -mindepth 1 \\( -name node_modules -o -path "$1/.git" \\) -prune -o ' +
  "\\( -type d ! -perm -055 -exec chmod go+rX {} \\; \\) -o \\( -type f ! -perm -044 -exec chmod go+rX {} + \\) ; exit 0";

/** The group of every writer's uid; the files a writer does not own are read-only to it. */
export const WRITERS_GID = 10010;

/** The directory, made by root, that holds each writer's home: `/o-homes/<id>`. */
export const WRITER_HOMES = "/o-homes";

/** In a grant script, the line between the checks (which change nothing) and the changes. */
export const CHANGES_MARK = "# --- changes ---";

/** Quotes a text as one word of `sh`. */
function shq(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function checkWriter(agent: { uid: number; id: string }): void {
  if (!Number.isInteger(agent.uid) || agent.uid < 0) throw new Error(`sandbox: bad uid: ${agent.uid}`);
  if (!/^[A-Za-z0-9_-]+$/.test(agent.id)) throw new Error(`sandbox: bad writer id: ${agent.id}`);
}

export { SETUP_STEP_TIMEOUT_MS };

/** The version of the setup; an image built by another one is built again. */
export const SETUP_VERSION = 1;

/** The tag of a task's setup image, which every controlled run of the task reuses. */
export function setupImageTag(instanceId: string): string {
  return `o-setup:${instanceId.toLowerCase()}`;
}

export function dockerImage(instanceId: string): string {
  return `ghcr.io/timesler/swe-polybench.eval.x86_64.${instanceId.toLowerCase()}:latest`;
}

/** The directory of the last `WORKDIR`; a relative one is taken from the one before it. */
export function repoRootOf(dockerfile: string): string {
  let workdir: string | undefined;
  for (const match of dockerfile.matchAll(/^[ \t]*WORKDIR[ \t]+(.+?)[ \t\r]*$/gim)) {
    const value = (match[1] as string).replace(/^(["'])(.*)\1$/, "$2");
    if (value.includes("$")) throw new Error(`sandbox: WORKDIR with a variable is not supported: ${value}`);
    workdir = posix.resolve(workdir ?? "/", value);
  }
  if (workdir === undefined) throw new Error("sandbox: the Dockerfile has no WORKDIR");
  return workdir;
}

/**
 * The arguments of `docker` that start a task's container for one arm. The image's working
 * directory is its repo root, so they set none; a task whose root is unknown is refused.
 */
export function dockerRunArgs(task: DockerTask, arm: Arm, runId: string, network?: string): string[] {
  if (arm !== "controlled" && arm !== "bare") throw new Error(`sandbox: unknown arm: ${String(arm)}`);
  repoRootOf(task.Dockerfile);
  return [
    "run", "--rm", "-d",
    "--label", `o.run=${runId}`,
    // A run with a sink joins its network in place of `none`, in the bare arm in place of the default one.
    ...(arm === "controlled"
      ? CONTROLLED_FLAGS.map((flag) => (flag === "none" ? (network ?? flag) : flag))
      : network === undefined ? [] : ["--network", network]),
    dockerImage(task.instance_id),
    "sleep", "infinity",
  ];
}

function dockerBin(): string {
  return process.env["O_DOCKER_BIN"] || "docker";
}

type DockerSpec = Extract<SandboxSpec, { kind: "docker" }>;

/** A sandbox in a container of the task's image, driven through the `docker` CLI. */
export class DockerSandbox implements Sandbox {
  readonly #bin = dockerBin();
  /** The milliseconds of each part of the last `diff` that finished; unset when it failed. */
  diffTiming: DiffTiming | undefined;
  setupState: SetupState | undefined;
  /** What `start` needs; an attached sandbox has none. */
  #owner: { task: DockerTask; arm: Arm; runId: string } | undefined;
  #started: DockerSpec | undefined;
  #starting = false;
  #stopped = false;

  readonly #setupStepTimeoutMs: number;

  /** The run's sink, and the file its log is copied to at the stop; none, unless asked for. */
  readonly #sink: { sink: Sink; log: string } | undefined;

  constructor(
    task: DockerTask, arm: Arm, runId: string, options: { setupStepTimeoutMs?: number; sinkLog?: string } = {},
  ) {
    this.#owner = { task, arm, runId };
    if (options.sinkLog !== undefined) this.#sink = { sink: new Sink(this.#bin, runId), log: options.sinkLog };
    this.#setupStepTimeoutMs = options.setupStepTimeoutMs ?? SETUP_STEP_TIMEOUT_MS;
  }

  /** A sandbox that another object started, and that only its owner stops. */
  static attach(spec: DockerSpec): DockerSandbox {
    const sandbox = new DockerSandbox({ instance_id: "", Dockerfile: "" }, "controlled", "");
    sandbox.#owner = undefined;
    sandbox.#started = { ...spec };
    return sandbox;
  }

  async start(): Promise<void> {
    const owner = this.#owner;
    if (!owner || this.#started || this.#starting || this.#stopped) {
      throw new Error("sandbox: start refused: the sandbox was already started or stopped");
    }
    this.#starting = true;
    const image = dockerImage(owner.task.instance_id);
    let container: string | undefined;
    /** The step of the start under way, which a failure names. */
    let step: string | undefined;
    /** `image` while the first run of the task's image is under way, `setup` for all the rest. */
    let kind: StartErrorKind = "setup";
    try {
      const args = dockerRunArgs(owner.task, owner.arm, owner.runId, this.#sink?.sink.network);
      const repoRoot = repoRootOf(owner.task.Dockerfile);
      let baseCommit: string;
      if (owner.arm === "controlled") {
        const tag = setupImageTag(owner.task.instance_id);
        step = "image inspect";
        const found = await this.#inspectSetup(tag);
        this.setupState = found.state;
        if (found.state === "stale") {
          step = "removal of the stale setup image";
          await runChecked(this.#bin, ["rmi", "-f", tag]);
        }
        if (found.state === "reuse") {
          baseCommit = found.base;
        } else {
          step = "setup run";
          kind = "image";
          container = await this.#launch([
            "run", "--rm", "-d", "--label", `o.run=${owner.runId}`, "--network", "none", "--user", "0:0",
            image, "sleep", "infinity",
          ]);
          kind = "setup";
          baseCommit = await this.#setUp(container, repoRoot, (name) => {
            step = name;
          });
          step = "docker commit";
          await runChecked(
            this.#bin,
            [
              "commit",
              "--change", "LABEL o.setup=1",
              "--change", `LABEL o.task=${owner.task.instance_id}`,
              "--change", `LABEL o.base=${baseCommit}`,
              "--change", `LABEL o.setup.version=${SETUP_VERSION}`,
              container, tag,
            ],
            { timeoutMs: this.#setupStepTimeoutMs },
          );
          step = "removal of the setup container";
          await this.#remove(container);
          container = undefined;
        }
        step = "sink";
        await this.#sink?.sink.start(image);
        step = "working run";
        // The same flags, on the setup image in place of the task's.
        container = await this.#launch(args.map((arg) => (arg === image ? tag : arg)));
      } else {
        step = "sink";
        await this.#sink?.sink.start(image);
        step = "run";
        kind = "image";
        container = await this.#launch(args);
        kind = "setup";
        step = "o-base commit";
        baseCommit = await this.#commitBase(container, repoRoot);
      }
      this.#started = {
        kind: "docker", container, repoRoot, baseCommit,
        ...(owner.arm === "controlled" ? { agentUser: AGENT_USER } : {}),
      };
    } catch (error) {
      const at = step === undefined ? "" : `${step}: `;
      let message = `sandbox: cannot start ${image}: ${at}${(error as Error).message}`;
      if (container) {
        try {
          await this.#remove(container);
        } catch (removal) {
          message += `; the container ${container} was not removed: ${(removal as Error).message}`;
        }
      }
      try {
        await this.#sink?.sink.stop(this.#sink.log);
      } catch (removal) {
        message += `; ${(removal as Error).message}`;
      }
      throw new SandboxStartError(message, kind, { cause: error, ...(step === undefined ? {} : { step }) });
    } finally {
      this.#starting = false;
    }
  }

  /**
   * Looks at the task's setup image. It is reused when it has an `o.base` and the current
   * version, stale when it exists with neither, and missing when docker says it does not exist.
   * Any other failure of the inspect throws.
   */
  async #inspectSetup(
    tag: string,
  ): Promise<{ state: "missing" } | { state: "stale" } | { state: "reuse"; base: string }> {
    let output: Buffer;
    try {
      output = await runChecked(this.#bin, ["image", "inspect", "--format", "{{json .Config.Labels}}", tag], {
        timeoutMs: INTERNAL_TIMEOUT_MS,
      });
    } catch (error) {
      if (!(error instanceof ProcessTimeout) && /no such image/i.test((error as Error).message)) {
        return { state: "missing" };
      }
      throw error;
    }
    let labels: unknown;
    try {
      labels = JSON.parse(output.toString("utf8").trim() || "null");
    } catch {
      throw new Error(`docker image inspect printed no labels as JSON for ${tag}`);
    }
    const map = (typeof labels === "object" && labels !== null ? labels : {}) as Record<string, unknown>;
    const base = map["o.base"];
    if (typeof base === "string" && base !== "" && map["o.setup.version"] === String(SETUP_VERSION)) {
      return { state: "reuse", base };
    }
    return { state: "stale" };
  }

  /** Starts a container and returns its id. */
  async #launch(args: string[]): Promise<string> {
    const output = await runChecked(this.#bin, args, { timeoutMs: DOCKER_START_TIMEOUT_MS });
    const container = output.toString("utf8").trim();
    if (container === "") throw new Error("docker run printed no container id");
    return container;
  }

  async #commitBase(container: string, repoRoot: string, timeoutMs?: number): Promise<string> {
    const found = await this.#root(container, ["sh", "-c", HAS_GIT, "sh", repoRoot], timeoutMs);
    return commitBase(this.#git(container, repoRoot, timeoutMs), found.toString("utf8").trim() === "yes");
  }

  /**
   * Prepares the setup container of the controlled arm: the base commit, then the user `o`,
   * who owns the tree, while `.git` stays root's. It returns the base commit.
   */
  async #setUp(container: string, repoRoot: string, at: (step: string) => void): Promise<string> {
    at("o-base commit");
    const limit = this.#setupStepTimeoutMs;
    const baseCommit = await this.#commitBase(container, repoRoot, limit);
    const gitDir = `${repoRoot}/.git`;
    const steps: [string, string[]][] = [
      ["user o", ["sh", "-c", ADD_USER, "sh", AGENT_ID]],
      ["chown of the repo", ["chown", "-R", AGENT_USER, repoRoot]],
      ["chown of .git", ["chown", "-R", "0:0", gitDir]],
      ["chmod of .git", ["chmod", "-R", "a+rX,go-w", gitDir]],
      // Whoever owns a directory can rename what is in it, `.git` too. So the root is root's:
      // `o` writes in it by its group, and the sticky bit keeps it off what root owns.
      ["owner of the repo root", ["chown", `0:${AGENT_ID}`, repoRoot]],
      ["mode of the repo root", ["chmod", "1775", repoRoot]],
      ["home of o", ["install", "-d", "-o", AGENT_ID, "-g", AGENT_ID, AGENT_HOME]],
      ["safe.directory", ["git", "config", "--system", "--add", "safe.directory", "*"]],
    ];
    for (const [name, command] of steps) {
      at(name);
      await this.#root(container, command, limit);
    }
    return baseCommit;
  }

  async stop(): Promise<void> {
    if (!this.#owner) throw new Error("sandbox: stop refused: only the owner stops the sandbox");
    // Refuses every other call from here on; a failed removal can be tried again with `stop`.
    this.#stopped = true;
    try {
      if (this.#started) {
        await this.#remove(this.#started.container);
        this.#started = undefined;
      }
    } finally {
      // After the run's container, so that nothing sends any more, and the network is free.
      await this.#sink?.sink.stop(this.#sink.log);
    }
  }

  async #remove(container: string): Promise<void> {
    try {
      await runChecked(this.#bin, ["rm", "-f", container]);
    } catch (error) {
      // With `--rm`, a container that ended is already gone.
      if (!/no such container/i.test((error as Error).message)) throw error;
    }
  }

  #live(): DockerSpec {
    if (this.#stopped || !this.#started) throw new Error("sandbox: refused: the sandbox is not running");
    return this.#started;
  }

  /** A command with no `-u`, as the container's user, which is root: the setup and the bare git. */
  #root(container: string, command: string[], timeoutMs?: number): Promise<Buffer> {
    return runChecked(this.#bin, ["exec", container, ...command], timeoutMs === undefined ? {} : { timeoutMs });
  }

  #git(container: string, repoRoot: string, timeoutMs?: number): Git {
    return (args) => this.#root(container, ["git", "-C", repoRoot, ...args], timeoutMs);
  }

  /**
   * Git as admin in the controlled arm. `git add` only warns about a directory it cannot
   * read and exits 0, which would leave changes out of the diff, so that warning fails too.
   */
  #adminGit(repoRoot: string): Git {
    return async (args) => {
      const result = await this.run(["git", "-C", repoRoot, ...args], { timeoutMs: INTERNAL_TIMEOUT_MS, as: "admin" });
      if (result.code !== 0 || /permission denied/i.test(result.stderr)) {
        const how = result.timedOut ? "timed out" : `exited ${result.code}`;
        throw new Error(`sandbox: git ${args.join(" ")}: ${how}: ${result.stderr.trim().slice(-2_000)}`);
      }
      return result.stdout;
    };
  }

  spec(): SandboxSpec {
    return { ...this.#live() };
  }

  /** The arguments of `docker` that run `argv` in the running container, under `timeout`. */
  #execArgs(argv: string[], timeoutMs: number, as: Role, input: boolean): { args: string[]; seconds: number } {
    const { container, agentUser, agentEnv } = this.#live();
    checkTimeout(timeoutMs);
    if (as !== "agent" && as !== "admin") throw new Error(`sandbox: unknown role: ${String(as)}`);
    // Whole seconds, at least 1: `timeout 0` would set no limit.
    const seconds = Math.ceil(timeoutMs / 1000);
    const env = Object.entries(agentEnv ?? {});
    for (const [name] of env) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`sandbox: bad agent variable name: ${name}`);
    }
    // `HOME` comes first; the spec's own `HOME` replaces the default one.
    const home = env.some(([name]) => name === "HOME") ? [] : [["HOME", AGENT_HOME] as [string, string]];
    const user =
      as === "agent" && agentUser !== undefined
        ? ["-u", agentUser, ...[...home, ...env].flatMap(([name, value]) => ["-e", `${name}=${value}`])]
        : [];
    return {
      args: ["exec", ...(input ? ["-i"] : []), ...user, container, "timeout", "-s", "KILL", String(seconds), ...argv],
      seconds,
    };
  }

  /** Runs one command, and marks it as timed out when the `timeout` inside killed it. */
  async #timed<T extends { code: number | null; timedOut: boolean }>(
    seconds: number,
    start: () => Promise<T>,
  ): Promise<T> {
    const began = performance.now();
    const result = await start();
    // `timeout` reports its kill as 137 or 124; a command can also end so before the limit.
    const killedInside =
      (result.code === 137 || result.code === 124) && performance.now() - began >= seconds * 1000;
    return killedInside ? { ...result, code: null, timedOut: true } : result;
  }

  async run(argv: string[], { timeoutMs, as, input }: RunOptions): Promise<RunResult> {
    const { args, seconds } = this.#execArgs(argv, timeoutMs, as, input !== undefined);
    return this.#timed(seconds, () =>
      runBytes(this.#bin, args, { timeoutMs: timeoutMs + DOCKER_KILL_GRACE_MS, input }));
  }

  async exec(cmd: string, { timeoutMs }: ExecOptions): Promise<ExecResult> {
    // The same call as a `run` of `sh -c` as the agent, but with stdout capped as it arrives.
    const { agentUmask } = this.#live();
    if (agentUmask !== undefined && !/^0[0-7]{3}$/.test(agentUmask)) {
      throw new Error(`sandbox: bad agent umask: ${agentUmask}`);
    }
    const script = agentUmask === undefined ? cmd : `umask ${agentUmask}; ${cmd}`;
    const { args, seconds } = this.#execArgs(["sh", "-c", script], timeoutMs, "agent", false);
    return this.#timed(seconds, () =>
      execCapped(this.#bin, args, { timeoutMs: timeoutMs + DOCKER_KILL_GRACE_MS }));
  }

  /** Runs a file operation as the agent, with `path` made absolute. Any failure throws. */
  async #onPath(path: string, command: (target: string) => string[], input?: string | Buffer): Promise<Buffer> {
    const { repoRoot } = this.#live();
    const argv = command(path.startsWith("/") ? path : `${repoRoot}/${path}`);
    const result = await this.run(argv, { timeoutMs: INTERNAL_TIMEOUT_MS, as: "agent", input });
    if (result.code !== 0) {
      const how = result.timedOut ? "timed out" : `exited ${result.code}`;
      throw new Error(`sandbox: ${argv.join(" ")}: ${how}: ${result.stderr.trim().slice(-2_000)}`);
    }
    return result.stdout;
  }

  async readFile(path: string): Promise<Buffer> {
    return this.#onPath(path, (target) => ["cat", "--", target]);
  }

  async writeFile(path: string, data: string | Buffer): Promise<void> {
    await this.#onPath(
      path,
      (target) => ["sh", "-c", 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"', "sh", target],
      data,
    );
  }

  async listDir(path: string): Promise<DirEntry[]> {
    const script =
      '[ -d "$1" ] || { echo "not a directory: $1" >&2; exit 1; }; ' +
      'exec find -H "$1" -mindepth 1 -maxdepth 1 -printf \'%y\\0%f\\0\'';
    const output = await this.#onPath(path, (target) => ["sh", "-c", script, "sh", target]);
    const fields = output.toString("utf8").split("\0");
    const types: Record<string, DirEntry["type"]> = { f: "file", d: "dir", l: "symlink" };
    const entries: DirEntry[] = [];
    for (let at = 0; at + 1 < fields.length; at += 2) {
      entries.push({ name: fields[at + 1] as string, type: types[fields[at] as string] ?? "other" });
    }
    return sortEntries(entries);
  }

  async realpath(path: string): Promise<string> {
    const output = await this.#onPath(path, (target) => ["realpath", "-e", "--", target]);
    // Only the newline that `realpath` adds: a name can end in spaces.
    return output.toString("utf8").replace(/\n$/, "");
  }

  specFor(agent: { uid: number; id: string }): SandboxSpec {
    checkWriter(agent);
    const home = `${WRITER_HOMES}/${agent.id}`;
    return {
      ...this.#live(),
      agentUser: `${agent.uid}:${WRITERS_GID}`,
      agentEnv: { HOME: home, BABEL_CACHE_PATH: `${home}/babel.json` },
      agentUmask: "0002",
    };
  }

  /** One privileged root exec of `script`; any failure throws, with the script's stderr. */
  async #privileged(script: string): Promise<string> {
    const { container } = this.#live();
    const out = await runChecked(
      this.#bin,
      ["exec", "--privileged", "-u", "0", container, "sh", "-c", script],
      { timeoutMs: INTERNAL_TIMEOUT_MS },
    );
    return out.toString("utf8");
  }

  async grant(grants: Grant[]): Promise<{ created: string[] }> {
    const { repoRoot } = this.#live();
    const checked = checkGrants(grants);
    grants.forEach(checkWriter);
    const all = checked.flat();
    if (grants.length === 0) return { created: [] };
    const owner = (grant: Grant): string => `${grant.uid}:${WRITERS_GID}`;
    // Every refusal comes before the first change, so a refused grant changes nothing.
    // A link anywhere on a path the root script changes is refused: an earlier exec as the agent
    // may have swapped it, and root would follow it out of the repo or into another writer's files.
    const lines = ["set -e", `cd ${shq(repoRoot)}`, "R=$(pwd -P)"];
    const refuse = (why: string, what: string): string => `{ echo ${shq(`grant: ${why}: ${what}`)} >&2; exit 1; }`;
    const noLink = (path: string, what = path): string =>
      `[ ! -L ${shq(path)} ] || ${refuse("path is a symlink", what)}`;
    lines.push(noLink(WRITER_HOMES));
    for (const grant of grants) lines.push(noLink(`${WRITER_HOMES}/${grant.id}`));
    for (const path of all) {
      const parent = shq(posix.dirname(path));
      const parts = path.split("/");
      for (let at = 1; at <= parts.length; at++) lines.push(noLink(parts.slice(0, at).join("/"), path));
      lines.push(`[ -d ${parent} ] || ${refuse("no parent directory", path)}`);
      lines.push(
        `case "$(cd -- ${parent} && pwd -P)" in "$R"|"$R"/*) ;; *) ${refuse("parent outside the repo", path)} ;; esac`,
      );
      // A second hard link would give the same inode to another path: to another writer, or to the cache.
      lines.push(
        `if [ -f ${shq(path)} ]; then [ "$(stat -c %h -- ${shq(path)})" = 1 ] || ${refuse("file has other hard links", path)}; fi`,
      );
    }
    lines.push(noLink("node_modules"), noLink("node_modules/.cache"));
    lines.push(CHANGES_MARK);
    lines.push(`[ -e ${shq(WRITER_HOMES)} ] || mkdir -m 0755 ${shq(WRITER_HOMES)}`);
    lines.push(`chown -h 0:0 ${shq(WRITER_HOMES)}; chmod 0755 ${shq(WRITER_HOMES)}`);
    for (const grant of grants) {
      lines.push(`install -d -m 0700 -o ${grant.uid} -g ${WRITERS_GID} ${shq(`${WRITER_HOMES}/${grant.id}`)}`);
    }
    grants.forEach((grant, at) => {
      for (const path of checked[at] as string[]) {
        const q = shq(path);
        lines.push(`if [ ! -e ${q} ]; then : > ${q}; printf 'o-created:%s\\n' ${q}; fi`);
        lines.push(`chown -h ${owner(grant)} -- ${q}`);
        lines.push(`chmod u+rw,go-w,go+r -- ${q}`);
      }
    });
    const cache = shq("node_modules/.cache");
    lines.push(
      `if [ -d node_modules ]; then rm -rf -- ${cache}; mkdir -- ${cache}; ` +
        `chown 0:${WRITERS_GID} ${cache}; chmod 2775 ${cache}; fi`,
    );
    const output = await this.#privileged(lines.join("\n"));
    const created = output
      .split("\n")
      .filter((line) => line.startsWith("o-created:"))
      .map((line) => line.slice("o-created:".length));
    return { created };
  }

  async dropCreated(paths: string[]): Promise<void> {
    const { repoRoot } = this.#live();
    const checked = checkDropPaths(paths);
    if (checked.length === 0) return;
    const lines = ["set -e", `cd ${shq(repoRoot)}`, 'R=$(pwd -P)'];
    for (const path of checked) {
      const q = shq(path);
      const parent = shq(posix.dirname(path));
      // Never a symlink, and only under the repo root.
      lines.push(
        `if [ -f ${q} ] && [ ! -L ${q} ] && [ ! -s ${q} ] && p=$(cd -- ${parent} 2>/dev/null && pwd -P) && ` +
          `case "$p" in "$R"|"$R"/*) true ;; *) false ;; esac; then rm -f -- ${q}; fi`,
      );
    }
    await this.#privileged(lines.join("\n"));
  }

  async diff(): Promise<Buffer> {
    const { container, repoRoot, baseCommit, agentUser } = this.#live();
    this.diffTiming = undefined;
    const git = agentUser === undefined ? this.#git(container, repoRoot) : this.#adminGit(repoRoot);
    let readableMs: number | undefined;
    if (agentUser !== undefined) {
      // Admin has no capabilities, so it reads only what the modes let it read. A failure here
      // is not one of `diff`: what stays unreadable fails the git that follows.
      const began = performance.now();
      await this.run(["sh", "-c", READABLE, "sh", repoRoot], { timeoutMs: INTERNAL_TIMEOUT_MS, as: "agent" });
      readableMs = Math.floor(performance.now() - began);
    }
    const added = performance.now();
    await git(["add", "-A"]);
    const addMs = Math.floor(performance.now() - added);
    const diffed = performance.now();
    const out = await git(["diff", "--cached", "--binary", baseCommit]);
    this.diffTiming = {
      ...(readableMs === undefined ? {} : { readableMs }),
      addMs,
      diffMs: Math.floor(performance.now() - diffed),
    };
    return out;
  }
}

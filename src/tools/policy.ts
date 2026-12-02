import { posix } from "node:path";
import type { Sandbox } from "../sandbox/types.ts";
import { splitCommands } from "./shellwords.ts";

/** Symlinks followed while resolving one path; over it, the path is refused. */
export const MAX_LINK_HOPS = 40;
/** Segments of one path to resolve; over it, the path is refused. */
export const MAX_PATH_SEGMENTS = 256;
/** `sh -c` texts nested inside one another; over it, the command is refused. */
export const MAX_SHELL_DEPTH = 8;
/** Limit for one `readlink`; at it, the check fails and the call does not run. */
export const READLINK_TIMEOUT_MS = 30_000;

/** A call that the policy refuses. */
export class Refusal extends Error {
  override name = "Refusal";
  readonly rule: string;
  constructor(rule: string, reason: string) {
    super(reason);
    this.rule = rule;
  }
}

const DENIED = new Set(["curl", "wget", "nc", "ncat", "ssh", "scp", "sudo", "su"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const DENIED_GIT =new Set(["push", "remote", "config"]);
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);
const XARGS_LONG = new Set([
  "--max-args", "--replace-str", "--max-procs", "--max-lines", "--delimiter", "--max-chars", "--arg-file",
]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

export function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/** The target of the symlink at `path`, or undefined when `path` is not a symlink. */
async function linkTarget(sandbox: Sandbox, path: string): Promise<string | undefined> {
  // `-v` says why it failed: admin has no capabilities, so the agent's modes can stop it.
  const result = await sandbox.run(["readlink", "-n", "-v", "--", path], {
    timeoutMs: READLINK_TIMEOUT_MS,
    as: "admin",
  });
  if (result.code === 0) return result.stdout.toString("utf8");
  // `readlink` exits 1 for a path that is missing or is no symlink.
  if (result.code === 1 && !/permission denied/i.test(result.stderr)) return undefined;
  throw new Error(`policy: readlink failed on ${path}: ${result.timedOut ? "timed out" : result.stderr}`);
}

/**
 * Where the absolute `path` leads: the realpath of its longest existing prefix, plus the
 * rest. A dangling symlink right after that prefix is followed the same way.
 */
async function resolvePhysical(sandbox: Sandbox, path: string, hops = 0): Promise<string> {
  const segments = path.split("/").filter((segment) => segment !== "");
  if (segments.length > MAX_PATH_SEGMENTS) {
    throw new Refusal("path", `the path has over ${MAX_PATH_SEGMENTS} segments`);
  }
  let length = segments.length;
  let prefix: string | undefined;
  while (prefix === undefined) {
    try {
      prefix = await sandbox.realpath(`/${segments.slice(0, length).join("/")}`);
    } catch (error) {
      // `/` always exists, so a failure there is the sandbox's.
      if (length === 0) throw error;
      length--;
    }
  }
  const [first, ...rest] = segments.slice(length);
  if (first === undefined) return prefix;
  const candidate = posix.join(prefix, first);
  const target = await linkTarget(sandbox, candidate);
  if (target === undefined) return posix.join(candidate, ...rest);
  if (hops >= MAX_LINK_HOPS) throw new Refusal("path", `over ${MAX_LINK_HOPS} symlinks to follow`);
  const base = target.startsWith("/") ? target : `${prefix}/${target}`;
  return resolvePhysical(sandbox, [base, ...rest].join("/"), hops + 1);
}

interface Roots {
  /** The root as the sandbox's spec names it. */
  named: string;
  /** The root with every symlink resolved. */
  real: string;
}

export function namedRoot(sandbox: Sandbox): string {
  const spec = sandbox.spec();
  return spec.kind === "local" ? spec.root : spec.repoRoot;
}

async function rootsOf(sandbox: Sandbox): Promise<Roots> {
  const named = namedRoot(sandbox);
  return { named, real: await sandbox.realpath(named) };
}

/** Why a resolved path is off limits, or undefined when it is allowed. */
function offLimits(real: string, resolved: string): string | undefined {
  const relative = posix.relative(real, resolved);
  if (relative === ".." || relative.startsWith("../")) return "leaves the repo root";
  if (relative === ".git" || relative.startsWith(".git/")) return "is in .git";
  return undefined;
}

/** The path rule: returns the resolved path, which is the one to use, or throws a `Refusal`. */
export async function checkPath(sandbox: Sandbox, path: string): Promise<string> {
  const roots = await rootsOf(sandbox);
  const resolved = await resolvePhysical(sandbox, posix.resolve(roots.named, path));
  const why = offLimits(roots.real, resolved);
  if (why !== undefined) throw new Refusal("path", `${path} ${why}`);
  return resolved;
}

/** Skips the leading options of `words`; `takesValue` tells which ones use the next word too. */
function skipOptions(words: string[], takesValue: (option: string) => boolean): { options: string[]; rest: string[] } {
  let at = 0;
  const options: string[] = [];
  while (at < words.length && (words[at] as string).startsWith("-")) {
    const option = words[at] as string;
    at++;
    if (option === "--") break;
    options.push(option);
    if (takesValue(option)) {
      const value = words[at];
      if (value !== undefined) options.push(value);
      at++;
    }
  }
  return { options, rest: words.slice(at) };
}

/** True for a short option cluster whose first letter that takes a value is its last one. */
function clusterTakesValue(option: string, letters: string): boolean {
  if (!/^-[^-]/.test(option)) return false;
  const at = [...option].findIndex((char, index) => index > 0 && letters.includes(char));
  return at === option.length - 1;
}

interface Unwrapped {
  name: string | undefined;
  args: string[];
  /** True when a wrapper changes the directory the command runs in. */
  movesDirectory: boolean;
  /** Command text that a wrapper splits and runs, as `env -S` does. */
  texts: string[];
}

/** The command that a simple command runs, after its assignments and wrappers. */
function unwrap(words: string[]): Unwrapped {
  let rest = words;
  let movesDirectory = false;
  const texts: string[] = [];
  // Each turn drops at least one word, so the number of words limits the loop.
  for (;;) {
    while (rest[0] !== undefined && ASSIGNMENT.test(rest[0])) rest = rest.slice(1);
    const [head, ...args] = rest;
    if (head === undefined) return { name: undefined, args: [], movesDirectory, texts };
    const name = posix.basename(head);
    if (name === "env") {
      const skipped = skipOptions(args, (option) =>
        clusterTakesValue(option, "uCS") || ["--unset", "--chdir", "--split-string"].includes(option));
      for (const [index, option] of skipped.options.entries()) {
        if (/^(-[^-uS]*C|--chdir)/.test(option)) movesDirectory = true;
        const split = /^(?:-[^-uC]*S|--split-string(?:=|$))(.*)$/s.exec(option);
        if (split) texts.push(split[1] || (skipped.options[index + 1] ?? ""));
      }
      rest = skipped.rest;
      while (rest[0] !== undefined && (rest[0] === "-" || rest[0].includes("="))) rest = rest.slice(1);
    } else if (name === "nice") {
      rest = skipOptions(args, (option) => option === "-n" || option === "--adjustment").rest;
    } else if (name === "timeout") {
      rest = skipOptions(args, (option) =>
        clusterTakesValue(option, "sk") || option === "--signal" || option === "--kill-after").rest.slice(1);
    } else if (name === "xargs") {
      rest = skipOptions(args, (option) => clusterTakesValue(option, "nIPLdsaE") || XARGS_LONG.has(option)).rest;
    } else if (name === "nohup") {
      rest = args;
    } else if (name === "time") {
      rest = skipOptions(args, (option) => clusterTakesValue(option, "fo")).rest;
    } else if (name === "exec") {
      rest = skipOptions(args, (option) => clusterTakesValue(option, "a")).rest;
    } else if (name === "stdbuf") {
      rest = skipOptions(args, (option) =>
        clusterTakesValue(option, "ioe") || ["--input", "--output", "--error"].includes(option)).rest;
    } else if (name === "setsid") {
      rest = skipOptions(args, () => false).rest;
    } else if (name === "ionice") {
      rest = skipOptions(args, (option) => clusterTakesValue(option, "cn")).rest;
    } else if (name === "chrt") {
      rest = skipOptions(args, () => false).rest.slice(1);
    } else if (name === "busybox" && args.length > 0) {
      // The applet is judged as the command of its name.
      rest = args;
    } else if (name === "command" &&!/^-[^-p]/.test(args[0] ?? "")) {
      // `command -v` and `-V` only print, so they stay with the name `command`.
      rest = skipOptions(args, () => false).rest;
    } else {
      return { name, args, movesDirectory, texts };
    }
  }
}

/** The command text of `sh -c`, or undefined when the arguments have no `-c`. */
function shellText(args: string[]): string | undefined {
  let hasC = false;
  let at = 0;
  for (; at < args.length && /^[-+]./.test(args[at] as string); at++) {
    const option = args[at] as string;
    if (option === "--") {
      at++;
      break;
    }
    if (/^-[A-Za-z]*c/.test(option)) hasC = true;
    if (/^[-+][A-Za-z]*[oO]$/.test(option)) at++;
  }
  return hasC ? args[at] : undefined;
}

/** The subcommand of `git`; an alias set on the command line counts as `config`. */
function gitSubcommand(args: string[]): string | undefined {
  const { options, rest } = skipOptions(args, (option) => GIT_VALUE_OPTIONS.has(option));
  const alias = options.some((option, index) =>
    /^--config-env=alias\./i.test(option) ||
    ((option === "-c" || option === "--config-env") && /^alias\./i.test(options[index + 1] ?? "")));
  return alias ? "config" : rest[0];
}

async function checkRemoval(sandbox: Sandbox, args: string[]): Promise<void> {
  const end = args.indexOf("--");
  const before = end === -1 ? args : args.slice(0, end);
  // `rm` takes options after operands too.
  const operands = before.filter((word) => word === "-" || !word.startsWith("-"));
  if (end !== -1) operands.push(...args.slice(end + 1));
  for (const operand of operands) {
    if (/[*?[$~`]/.test(operand)) {
      throw new Refusal("rm", `rm of an operand that the shell expands: ${operand}`);
    }
  }
  const roots = await rootsOf(sandbox);
  for (const operand of operands) {
    if (operand === "") continue;
    // Both readings must pass: normalized as the path rule says, and as the system walks it.
    const readings = [
      posix.resolve(roots.named, operand),
      operand.startsWith("/") ? operand : `${roots.named}/${operand}`,
    ];
    for (const reading of readings) {
      const last = posix.basename(reading);
      // Without a final `/`, `rm` removes a symlink itself, so only its directory is resolved.
      const whole = operand.endsWith("/") || last === ".." || last === "." || last === "";
      const resolved = whole
        ? await resolvePhysical(sandbox, reading)
        : posix.join(await resolvePhysical(sandbox, posix.dirname(reading)), last);
      const why = resolved === roots.real ? "is the repo root" : offLimits(roots.real, resolved);
      if (why !== undefined) throw new Refusal("rm", `rm of ${operand}, which ${why}`);
    }
  }
}

async function checkText(sandbox: Sandbox, text: string, movedBefore: boolean, depth: number): Promise<void> {
  if (depth > MAX_SHELL_DEPTH) {
    throw new Refusal("shell-depth", `over ${MAX_SHELL_DEPTH} nested command texts`);
  }
  let moved = movedBefore;
  for (const words of splitCommands(text)) {
    if (words.some((word) => word.includes("/proc/") && word.includes("environ"))) {
      throw new Refusal("environ", "an argument names a process environment under /proc/");
    }
    const { name, args, movesDirectory, texts } = unwrap(words);
    for (const inner of texts) await checkText(sandbox, inner, moved, depth + 1);
    if (name === undefined) continue;
    if (DENIED.has(name)) throw new Refusal("denied-command", `${name} is denied`);
    if (name === "git") {
      const subcommand = gitSubcommand(args);
      if (subcommand !== undefined && DENIED_GIT.has(subcommand)) {
        throw new Refusal("git", `git ${subcommand} is denied`);
      }
    }
    if ((name === "npm" || name === "yarn") && args.includes("publish")) {
      throw new Refusal("publish", `${name} publish is denied`);
    }
    if (SHELLS.has(name)) {
      const inner = shellText(args);
      if (inner !== undefined) await checkText(sandbox, inner, moved, depth + 1);
    }
    if (name === "rm") {
      if (moved || movesDirectory) throw new Refusal("rm", "rm after a change of directory is denied");
      await checkRemoval(sandbox, args);
    }
    if (name === "cd" || name === "pushd") moved = true;
  }
}

/**
 * The command rule: throws a `Refusal` for a denied command. It reads the text only, so it
 * stops plain commands and not a determined program; the container is what isolates.
 */
export async function checkCommand(sandbox: Sandbox, command: string): Promise<void> {
  await checkText(sandbox, command, false, 0);
}

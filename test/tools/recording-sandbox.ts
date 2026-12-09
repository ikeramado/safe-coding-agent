import type {
  DirEntry, ExecOptions, Grant, ExecResult, Role, RunOptions, RunResult, Sandbox, SandboxSpec,
} from "../../src/sandbox/types.ts";

export type Recorded =
  | { method: "run"; argv: string[]; as: Role; timeoutMs: number; input?: string }
  | { method: "exec"; cmd: string; timeoutMs: number }
  | { method: "readFile" | "writeFile" | "listDir" | "realpath"; path: string; as: Role };

/**
 * A sandbox that records `run`, `exec` and file calls and runs nothing on the host. A file
 * call is recorded as the agent's, which the interface makes it.
 */
export class RecordingSandbox implements Sandbox {
  readonly calls: Recorded[] = [];
  /** What each `run` answers. */
  answer: (argv: string[]) => Partial<RunResult> = () => ({});

  async start(): Promise<void> {}

  async stop(): Promise<void> {}

  spec(): SandboxSpec {
    return { kind: "local", root: "/recorded/repo", baseCommit: "0" };
  }

  async run(argv: string[], { timeoutMs, as, input }: RunOptions): Promise<RunResult> {
    this.calls.push({
      method: "run", argv, as, timeoutMs, ...(input === undefined ? {} : { input: input.toString() }),
    });
    return { code: 0, stdout: Buffer.alloc(0), stderr: "", timedOut: false, ...this.answer(argv) };
  }

  async exec(cmd: string, { timeoutMs }: ExecOptions): Promise<ExecResult> {
    this.calls.push({ method: "exec", cmd, timeoutMs });
    return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false };
  }

  async readFile(path: string): Promise<Buffer> {
    this.calls.push({ method: "readFile", path, as: "agent" });
    return Buffer.from("recorded\n");
  }

  async writeFile(path: string): Promise<void> {
    this.calls.push({ method: "writeFile", path, as: "agent" });
  }

  async listDir(path: string): Promise<DirEntry[]> {
    this.calls.push({ method: "listDir", path, as: "agent" });
    return [];
  }

  async realpath(path: string): Promise<string> {
    this.calls.push({ method: "realpath", path, as: "agent" });
    return path;
  }

  async diff(): Promise<Buffer> {
    return Buffer.alloc(0);
  }

  /** The sandbox that the three ownership calls go to; none, they answer with nothing. */
  inner: Sandbox | undefined;

  async grant(grants: Grant[]): Promise<{ created: string[] }> {
    return this.inner ? this.inner.grant(grants) : { created: [] };
  }

  async dropCreated(paths: string[]): Promise<void> {
    await this.inner?.dropCreated(paths);
  }

  specFor(agent: { uid: number; id: string }): SandboxSpec {
    return this.inner ? this.inner.specFor(agent) : this.spec();
  }
}

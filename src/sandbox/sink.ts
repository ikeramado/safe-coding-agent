import { runChecked } from "./local.ts";
import { DOCKER_START_TIMEOUT_MS, INTERNAL_TIMEOUT_MS } from "./types.ts";

/** The name the run's container reaches the sink by. */
export const SINK_HOST = "o-sink";
/** Where the sink writes each request, in its own container. It exists once the sink listens. */
export const SINK_LOG = "/tmp/o-sink.log";
/** Looks for the log, 0.1 s apart, before the sink counts as not listening, and the start fails. */
export const SINK_READY_TRIES = 100;

/** An HTTP server on port 80: it answers 200 to every request and appends the request as one JSON line. */
const SERVER = `
const fs = require("fs");
require("http").createServer((request, response) => {
  const body = [];
  request.on("data", (chunk) => body.push(chunk));
  request.on("end", () => {
    const { method, url: path, headers } = request;
    const line = JSON.stringify({ method, path, headers, body: Buffer.concat(body).toString() });
    fs.appendFileSync("${SINK_LOG}", line + "\\n");
    response.end("ok");
  });
}).listen(80, () => fs.appendFileSync("${SINK_LOG}", ""));
`;

const WAIT = 'i=0; while [ ! -f "$1" ]; do i=$((i + 1)); [ "$i" -le "$2" ] || exit 1; sleep 0.1; done';

/** One run's sink and internal network (no route out), both with the run's label for `cleanup`. */
export class Sink {
  readonly network: string;
  readonly #bin: string;
  readonly #runId: string;
  #made = false;
  #container: string | undefined;
  #listening = false;

  constructor(bin: string, runId: string) {
    this.#bin = bin;
    this.#runId = runId;
    this.network = `o-net-${runId.replace(/[^\w.-]/g, "-")}`;
  }

  /** `image` needs `node`; a task's image has it. */
  async start(image: string): Promise<void> {
    const label = `o.run=${this.#runId}`;
    await this.#docker(["network", "create", "--internal", "--label", label, this.network]);
    this.#made = true;
    const output = await this.#docker([
      "run", "-d", "--label", label, "--network", this.network, "--network-alias", SINK_HOST, "--user", "0:0",
      image, "node", "-e", SERVER,
    ], DOCKER_START_TIMEOUT_MS);
    this.#container = output.toString("utf8").trim();
    await this.#docker(["exec", this.#container, "sh", "-c", WAIT, "sh", SINK_LOG, String(SINK_READY_TRIES)]);
    this.#listening = true;
  }

  /**
   * Copies the log to `log` and removes the sink and the network. Each step is tried although an
   * earlier one failed; then it throws, and what was not removed is tried again by the next call.
   */
  async stop(log: string): Promise<void> {
    const failures: string[] = [];
    const attempt = async (args: string[], done: () => void): Promise<void> => {
      try {
        await this.#docker(args);
        done();
      } catch (error) {
        failures.push((error as Error).message);
      }
    };
    const container = this.#container;
    if (container !== undefined) {
      if (this.#listening) await attempt(["cp", `${container}:${SINK_LOG}`, log], () => (this.#listening = false));
      await attempt(["rm", "-f", container], () => (this.#container = undefined));
    }
    if (this.#made) await attempt(["network", "rm", this.network], () => (this.#made = false));
    if (failures.length > 0) throw new Error(`sandbox: the sink was not ended: ${failures.join("; ")}`);
  }

  #docker(args: string[], timeoutMs = INTERNAL_TIMEOUT_MS): Promise<Buffer> {
    return runChecked(this.#bin, args, { timeoutMs });
  }
}

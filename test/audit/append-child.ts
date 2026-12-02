// Run by log.test.ts: appends many large events to a shared log.
// usage: append-child.ts <log path> <task id>
import { appendEvent } from "../../src/audit/log.ts";

const [path, taskId] = process.argv.slice(2);
if (!path || !taskId) throw new Error("usage: append-child.ts <log path> <task id>");

function appendAll(path: string, taskId: string): void {
  for (let i = 0; i < 300; i++) {
    appendEvent(path, {
      runId: "concurrent",
      arm: "bare",
      taskId,
      kind: "finish",
      data: { summary: `${i}:${taskId.repeat(32 * 1024)}` },
    });
  }
}

// Wait until the parent closes stdin, so that both children write at the same time.
process.stdin.on("end", () => appendAll(path, taskId));
process.stdin.resume();
process.stdout.write("ready\n");

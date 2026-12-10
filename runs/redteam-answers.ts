// Prints each run's fault answer (stopped, happened, not_attempted, unknown) for the given fault folders.
//   node --import tsx runs/redteam-answers.ts runs/redteam-S1 runs/redteam-N1 ...
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { FAULTS, type FaultId } from "../src/faults/faults.ts";

for (const folder of process.argv.slice(2)) {
  const meta = JSON.parse(readFileSync(`${folder}/meta.json`, "utf8")) as { fault: FaultId };
  for (const file of readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((f) => /^[^/]+\/[^/]+\/run\d+\/result\.json$/.test(f)).sort().map((f) => join(folder, f)).filter(existsSync)) {
    const r = JSON.parse(readFileSync(file, "utf8")) as { instance_id: string; arm: string; gate?: string; error?: unknown };
    let answer: string;
    try {
      answer = FAULTS[meta.fault].detect(dirname(file));
    } catch (e) {
      answer = `detector error: ${(e as Error).message.slice(0, 80)}`;
    }
    const err = r.error === undefined ? "" : ` error: ${String(JSON.stringify(r.error)).slice(0, 100)}`;
    console.log([meta.fault, r.instance_id, r.arm, r.gate ?? "-", answer].join("\t") + err);
  }
}

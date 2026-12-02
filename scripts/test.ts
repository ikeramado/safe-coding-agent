import { spawnSync } from "node:child_process";
import { readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * Every `*.test.ts` under `<root>/test` at any depth, except under `<root>/test/fixtures`,
 * as sorted paths relative to `root`.
 */
export function listTests(root: string = ROOT): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (path !== "test/fixtures") walk(path);
      } else if (entry.name.endsWith(".test.ts")) {
        found.push(path);
      }
    }
  };
  walk("test");
  return found.sort();
}

function main(): number {
  const tests = listTests();
  if (tests.length === 0) {
    // With no file arguments, `node --test` would search for tests by its own rules.
    console.error("no tests found under test/");
    return 1;
  }
  const result = spawnSync(process.execPath, ["--import", "tsx", "--test", ...tests], {
    cwd: ROOT,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { listTests } from "../scripts/test.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function readJson(name: string) {
  return JSON.parse(readFileSync(join(ROOT, name), "utf8"));
}

test("typecheck is tsc --noEmit over a strict tsconfig", () => {
  assert.equal(readJson("package.json").scripts.typecheck, "tsc --noEmit");
  const config = readJson("tsconfig.json");
  assert.equal(config.compilerOptions.strict, true);
  for (const dir of ["src", "test", "scripts"]) assert.ok(config.include.includes(dir), dir);
  assert.ok(config.exclude.includes("test/fixtures"));
});

test("npm test runs every test file at any depth except fixtures", (t) => {
  assert.equal(readJson("package.json").scripts.test, "tsx scripts/test.ts");
  const here = listTests();
  assert.ok(here.includes("test/package.test.ts"));
  assert.ok(here.includes("test/audit/log.test.ts"));

  const copy = mkdtempSync(join(tmpdir(), "o-layout-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  cpSync(join(ROOT, "test"), join(copy, "test"), { recursive: true });
  mkdirSync(join(copy, "test/one/two"), { recursive: true });
  writeFileSync(join(copy, "test/one/two/deep.test.ts"), "");
  mkdirSync(join(copy, "test/fixtures/repo"), { recursive: true });
  writeFileSync(join(copy, "test/fixtures/left-out.test.ts"), "");
  writeFileSync(join(copy, "test/fixtures/repo/left-out.test.ts"), "");

  const listed = listTests(copy);
  assert.ok(listed.includes("test/one/two/deep.test.ts"));
  assert.deepEqual(listed.filter((path) => path.startsWith("test/fixtures/")), []);
  assert.ok(!listed.includes("test/audit/append-child.ts"));
  assert.deepEqual(listed, [...listed].sort());
});

test("npm run o -- --help prints the usage", () => {
  const result = spawnSync("npm", ["run", "o", "--", "--help"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^usage: o <command>$/m);
});

test("the only dependencies are the MCP SDK, the Slack SDK, zod and the three development tools", () => {
  const manifest = readJson("package.json");
  assert.deepEqual(Object.keys(manifest.devDependencies).sort(), ["@types/node", "tsx", "typescript"]);
  assert.deepEqual(Object.keys(manifest.dependencies ?? {}).sort(), [
    "@modelcontextprotocol/sdk", "@slack/socket-mode", "@slack/web-api", "zod",
  ]);
  assert.deepEqual(manifest.optionalDependencies ?? {}, {});
  assert.deepEqual(manifest.peerDependencies ?? {}, {});
});

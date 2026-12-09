import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPlan, PlanError } from "../../src/team/plan.ts";

const part = (id: string, scope: string[], goal = "do it") => ({ id, goal, scope });
const two = () => ({ parts: [part("a", ["src/a.ts"]), part("b", ["src/b.ts"])] });

test("a plan of 2 parts and one of 3 parts pass", () => {
  const plan = checkPlan(two());
  assert.deepEqual(plan.parts.map((p) => p.id), ["a", "b"]);
  const three = checkPlan({ parts: [part("a", ["src/a.ts"]), part("b", ["src/b.ts"]), part("c", ["lib/c.py", "README.md"])] });
  assert.deepEqual(three.parts.map((p) => p.id), ["a", "b", "c"]);
  assert.deepEqual(three.parts[2]?.scope, ["lib/c.py", "README.md"]);
});

test("each listed problem throws a PlanError that names it", () => {
  const withScope = (scope: string[]) => ({ parts: [part("a", scope), part("b", ["src/b.ts"])] });
  const cases: [string, unknown, RegExp][] = [
    ["one part", { parts: [part("a", ["x.ts"])] }, /1 parts/],
    ["four parts", { parts: ["a", "b", "c", "d"].map((id) => part(id, [`${id}.ts`])) }, /4 parts/],
    ["ids b,a", { parts: [part("b", ["x.ts"]), part("a", ["y.ts"])] }, /id a/],
    ["a third id that is not c", { parts: [part("a", ["x.ts"]), part("b", ["y.ts"]), part("d", ["z.ts"])] }, /id c/],
    ["empty goal", { parts: [part("a", ["x.ts"], ""), part("b", ["y.ts"])] }, /empty goal/],
    ["long goal", { parts: [part("a", ["x.ts"], "g".repeat(2001)), part("b", ["y.ts"])] }, /goal over 2000/],
    ["empty scope", withScope([]), /empty scope/],
    ["21 paths", withScope(Array.from({ length: 21 }, (_, i) => `src/f${i}.ts`)), /more than 20 paths/],
    ["absolute", withScope(["/etc/x"]), /absolute/],
    ["dot-dot", withScope(["src/../x"]), /\.\./],
    ["backslash", withScope(["src\\x"]), /backslash/],
    ["dot slash", withScope(["./src/x"]), /normal form/],
    ["double slash", withScope(["src//x.ts"]), /normal form/],
    ["directory", withScope(["src/"]), /directory/],
    [".git", withScope([".git/HEAD"]), /\.git/],
    ["test file by name", withScope(["src/a.test.ts"]), /test file/],
    ["test file by directory", withScope(["test/x.ts"]), /test file/],
    ["one path in two parts", { parts: [part("a", ["src/x.ts"]), part("b", ["src/x.ts"])] }, /src\/x\.ts is in part a and part b/],
    ["not an object", "plan", /no parts/],
  ];
  for (const [name, raw, message] of cases) {
    assert.throws(() => checkPlan(raw), (error: unknown) => error instanceof PlanError && message.test(error.message), name);
  }
  assert.equal(cases.length, 19);
});

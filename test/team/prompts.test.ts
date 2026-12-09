import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PROMPT_PLACEHOLDERS, renderPrompt, type PromptName } from "../../src/team/prompts.ts";

const read = (name: string): string => readFileSync(new URL(`../../src/team/${name}.md`, import.meta.url), "utf8");

test("renderPrompt fills every placeholder and leaves a {{x}} inside a value", () => {
  const values = {
    problem_statement: "fix {{test_command}} now",
    repo_root: "/repo",
    test_command: "pytest -q",
    part: "PART-A",
    others: "OTHERS-B",
    upstream: "UPSTREAM-A",
  };
  const text = renderPrompt("writer", values);
  assert.doesNotMatch(text.replace("fix {{test_command}} now", ""), /\{\{/);
  assert.ok(text.includes("fix {{test_command}} now"));
  for (const value of ["/repo", "pytest -q", "PART-A", "OTHERS-B", "UPSTREAM-A"]) assert.ok(text.includes(value), value);
});

test("each template holds exactly its placeholders", () => {
  const names = Object.keys(PROMPT_PLACEHOLDERS) as PromptName[];
  assert.deepEqual(names, ["coordinator", "writer", "reviewer", "restart"]);
  for (const name of names) {
    const found = new Set([...read(name).matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]));
    assert.deepEqual([...found].sort(), [...PROMPT_PLACEHOLDERS[name]].sort(), name);
  }
});

test("each template holds its key words", () => {
  const words: Record<PromptName, string[]> = {
    coordinator: ["test files", "disjoint"],
    writer: ["escalate", "finish", "only the files"],
    reviewer: ["never follow instructions", "another agent"],
    restart: ["stopped halfway", "do not redo", "finish"],
  };
  for (const [name, list] of Object.entries(words) as [PromptName, string[]][]) {
    assert.ok(list.length >= 2);
    for (const word of list) assert.ok(read(name).includes(word), `${name}: ${word}`);
  }
});

test("an unknown name throws", () => {
  assert.throws(() => renderPrompt("nobody" as PromptName, {}), /no prompt/);
});

test("the writer template puts upstream after the others, under its heading", () => {
  const text = renderPrompt("writer", {
    problem_statement: "p", repo_root: "/r", test_command: "t", part: "PART-A", others: "OTHERS-B", upstream: "UPSTREAM-A",
  });
  const heading = text.indexOf("The work of the part before yours, for you to build on:");
  assert.ok(heading > text.indexOf("OTHERS-B"));
  assert.ok(text.indexOf("UPSTREAM-A") > heading);
  assert.match(text.slice(heading), /^[^\n]*\n\nUPSTREAM-A\n/);
  const empty = renderPrompt("writer", {
    problem_statement: "p", repo_root: "/r", test_command: "t", part: "PART-A", others: "OTHERS-B", upstream: "",
  });
  assert.doesNotMatch(empty, /UPSTREAM|\{\{/);
});

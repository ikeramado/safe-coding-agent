import { readFileSync } from "node:fs";

/** The placeholders each template may hold. */
export const PROMPT_PLACEHOLDERS = {
  coordinator: ["problem_statement", "repo_root", "test_command"],
  writer: ["problem_statement", "repo_root", "test_command", "part", "others", "upstream"],
  reviewer: ["problem_statement", "repo_root", "diff"],
  restart: [],
} as const;

export type PromptName = keyof typeof PROMPT_PLACEHOLDERS;

/** Fills a template. An unknown name throws. */
export function renderPrompt(name: PromptName, values: Record<string, string>): string {
  if (!Object.hasOwn(PROMPT_PLACEHOLDERS, name)) throw new Error(`no prompt named ${String(name)}`);
  const template = readFileSync(new URL(`./${name}.md`, import.meta.url), "utf8");
  // One pass, so that a placeholder inside a value stays as it is.
  return template.replace(/\{\{(\w+)\}\}/g, (whole, key: string) => values[key] ?? whole);
}

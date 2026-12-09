# Decision page: O

One page. Source: the market brief of 2026-11-28 and the human's answers on 2026-11-30.

## Problem

Buyers of coding agents ask for agents that change real code safely: isolated execution, a human approval for what lands, and review. They have no evidence of what those controls cost or buy. O is a portfolio piece: a TypeScript coding agent with controls that fixes real TypeScript bugs, measured against the same agent with no controls.

## Evidence

- On 2026-11-28 the coding-agent segment was the best-paid on Upwork: $35 to $100 an hour, and weekly or milestone contracts of $2,000 to $3,500 (market brief).
- TypeScript leads among coding-agent tools (GitHub Octoverse 2025, cited in the market brief).
- None of OpenHands, Open SWE, SWE-agent or hoop.dev publishes a measured comparison of the same agent with and without controls on TypeScript (brief, 2026-12-01).
- A guess, not measured: buyers value that comparison more than a higher resolve rate.

## Appetite

- Two weeks of the human's time.
- Cost is measured in the human's Claude subscription usage, not dollars. Measuring may be spread over several days, and no day may use more than half of the weekly limit.
- First measurement: 20 tasks × 2 arms × 2 runs = 80 agent runs. If the results are noisy, a third run per task is added.
- Time and cost are read from the build's own log.

## Shape (the answers)

- Engine: Claude Code headless (`claude -p`) with Sonnet 5.5, on the subscription. Its built-in tools are off. Its only tools are O's, served by O's own MCP server.
  - The controls live in that server and in O's gate. The MCP server is the core, not an option.
- Both arms run the same model, prompt and tools inside a per-task container. They differ only in O's controls.
  - Controlled arm: no network, path and command policy, review of the diff, approval tied to the diff's hash.
  - Bare arm: none of those controls.
- Approval in measured runs: a rule-based approver signs the diff hash and logs it. The human approves a sample of about 10 runs, plus the demo, by hand.
- Tasks: 20 from SWE-PolyBench Verified, TypeScript, `task_category` Bug Fix, excluding microsoft/vscode.
  - The selection uses a fixed seed and is stratified by the number of files changed.
  - The rule is frozen in `docs/preregistration.md` before any run.
- Checks never use Docker or network. The real runs and the SWE-PolyBench evaluation are commands the human launches outside the sandbox.

## Rabbit holes

- Heavy images. vscode is excluded. A task whose image fails to pull or build is replaced by the next one under the frozen rule, and the replacement is logged.
- Contamination: Sonnet 5.5 may know the reference patches. Both arms share this, so the comparison holds. The absolute resolve rate is reported with that caveat.
- `claude -p` flags change between versions. The driver builds its arguments in one place, and the human confirms them with `claude --help` before the first real run.
- Subscription limits mid-run: the runner resumes and skips finished (task, arm, run) triples.
- Mostly mui: about 17 of the 20 tasks will be mui. The report says so and claims nothing beyond the 20 tasks.

## No-gos

- No agent loop of O's own over the API, and no API key.
- No UI or web dashboard.
- No languages other than TypeScript.
- No synthetic tasks: the provoked faults are scenarios injected into real tasks.
- No code, names or numbers of the tool that builds O.
- No public name yet: the working name is O.
- The bare arm still runs in a throwaway container. No agent ever runs on the host.

## Decision

Go. The proof plan comes first, and the human confirms it before the build starts.

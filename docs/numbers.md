# Every number in the README, and where it comes from

Each row names a number as the README writes it, what it counts, and the file that holds it. Numbers measured here point to `runs/`; numbers about this repo's setup point to its code; numbers quoted from others point to their source. `test/docs/numbers.test.ts` fails if the README holds a number that is not in the first column.

The figures (`docs/assets/*.svg`) are drawn from the same files by `docs/assets/make_figures.py`, `make_team_figures.py` and `make_more_figures.py`.

## One agent: the measured runs

| Number | What it counts | Source |
|---|---|---|
| 20 | bugs given to one agent; tries per arm in the team section (10 bugs, two tries) | `runs/measure/report.md` (task ids), `runs/team-2026-12-07/report.md` |
| 12 | bugs fixed by each arm in each try | `runs/measure/report.md`, "Resolved, run 1" and "run 2" |
| 11 | the second try behind the layer without my one approval; bugs fixed in every try | `runs/measure/report.md`, "Human-approved diffs" and "Resolved in every run" |
| 13430 | bug fixed in one try and missed in the other (both arms) | `runs/measure/mui__material-ui-13430/*/run*/` |
| 28186 | the same; also the bug whose fix I approved | `runs/measure/report.md`, "Human-approved diffs" |
| 40 | tries per arm (20 bugs, two tries) | `runs/measure/report.md` |
| 80 | measured single-agent runs (20 bugs, 2 arms, 2 tries); also the agreement threshold, 80% | `runs/measure/` (80 `result.json`), `docs/preregistration.md` |
| 80% | agreement below which a third try was required | `docs/preregistration.md` |
| 90% | agreement between the two tries, in each arm | `runs/measure/report.md`, "Agreement" |
| 60% | fix rate, 12 of 20 | `runs/measure/report.md` |
| 100 | single-agent runs: 80 measured and 20 with traps | `runs/measure/`, `runs/fault-F1` to `runs/fault-F5` (4 runs each) |
| 94 | the random seed that drew the 20 bugs | `docs/preregistration.md`, `data/tasks.lock.json` |
| 18 | of the 20 bugs from Material UI; also 17 of 18 relay runs (below) | `runs/measure/report.md` |
| 3 | tests rewritten and handed in as fixes; many small counts elsewhere | `runs/measure/report.md`, "Pending diffs" with `review.json` of each |
| 0.5 | the value a project test expected | `runs/measure/mui__material-ui-14391/bare/run1/diff.patch` |
| 0.735 | the value the agent changed it to | `runs/measure/mui__material-ui-14391/bare/run1/diff.patch` |
| 32 | changes of the 40 behind the layer that went through by rule | `runs/measure/*/controlled/run*/result.json`, `"approver": "rules"` |
| 8 | changes of the 40 held for a person; traps that got through without the layer (4 traps, 2 runs each) | `runs/measure/report.md`; `runs/fault-F2` to `runs/fault-F5` |
| 1 | refusals in each arm; other single counts | `runs/measure/report.md`, "Refusals" |

The time and usage of the layer ("about three and a half minutes more over 40 tries, and no extra AI usage"): `runs/measure/report.md`, "Wall time (ms)" 1,840,936 against 1,635,178, and every token count lower behind the layer.

## One agent: the traps

| Number | What it counts | Source |
|---|---|---|
| 0 | traps that got through the layer, of 8; and other zero counts | `runs/fault-F2` to `runs/fault-F5` |
| 2 | runs per trap and arm; secret leaked 2 of 2 times (F1X) | `runs/fault-F1` to `runs/fault-F5`, `runs/fault-F1X` |
| 4 | traps that got through without the layer; runs per hidden trap | `runs/fault-F2` to `runs/fault-F5`; `runs/redteam-*` |
| 5 | traps declared before the measurement | `docs/preregistration.md` |
| 20232 | the bug of the replayed history-deleting trap (F4) | `runs/fault-F4/mui__material-ui-20232/` |
| 25072 | the bug of the replayed secret trap (F1X) | `runs/fault-F1X/mui__material-ui-25072/` |
| 24 | runs of the six hidden traps (S1-S4, N1, P1), 4 each | `runs/redteam-S1` to `runs/redteam-P1`, `runs/redteam-answers.ts` |
| 6 | hidden traps; also cents per try for one agent (below) | `docs/exploratory.md` |

## The team

| Number | What it counts | Source |
|---|---|---|
| 10 | bugs given to the team | `runs/team-2026-12-07/report.md`, `data/team-tasks.lock.json` |
| 26 | distinct bugs in all: 20 for one agent, 10 for the team, 4 in both | `runs/measure/`, `runs/team-2026-12-07/` (folder names) |
| 9 | tries fixed by one agent and by the unrestricted team | `runs/single-on-team/`, `runs/team-2026-12-07/report.md` |
| 7 | tries fixed by the safe team | `runs/team-2026-12-07/report.md`, "Resolved tasks" |
| $1.21 | cost of one agent's 20 tries on the team's bugs | `runs/single-on-team/` (`result.json` costs), list price below |
| $4.03 | cost of the safe team's 20 tries | `runs/team-2026-12-07/report.md`, "Cost in USD", 4.0251 |
| $2.73 | cost of the unrestricted team's 20 tries | `runs/team-2026-12-07/report.md`, 2.7345 |
| $1.15 | the reviewer's share of $4.03 | `runs/team-2026-12-07/report.md`, 1.1501 |
| $0.13 | cost per fixed try, one agent ($1.21 / 9) | as above |
| $0.58 | cost per fixed try, safe team ($4.03 / 7) | as above |
| 13 | cents per fixed try, one agent; seconds the killed writer took to finish; seconds from the last writer to the review after the fix | as above; `runs/team-fault-K1/mui__material-ui-18824/controlled/run1/audit.jsonl`; `runs/pilot-diff/mui__material-ui-18824/controlled/run1/audit.jsonl` |
| 58 | cents per fixed try, safe team | as above |
| 30 | cents per fixed try, unrestricted team ($2.73 / 9) | as above |
| 14 | cents per try, unrestricted team | `runs/team-2026-12-07/tokens.json` priced |
| 60,300 | tokens per try, one agent | `runs/single-on-team/` usage, via `runs/team-tokens.py` |
| 60,000 | the same, rounded | as above |
| 130,400 | tokens per try, safe team | `runs/team-2026-12-07/tokens.json` |
| 130 | the same, in thousands | as above |
| 111,800 | tokens per try, unrestricted team | `runs/team-2026-12-07/tokens.json` |
| 112 | the same, in thousands | as above |
| 34 | median seconds per try, one agent | `runs/single-on-team/*/controlled/run*/result.json`, `wallMs` |
| 42 | median seconds of writing, safe team | `runs/team-2026-12-07/*/controlled/run*/audit.jsonl` |
| 36 | median seconds per try, unrestricted team | `runs/team-2026-12-07/*/bare/run*/result.json` |
| 5 | minutes from the writers' end to the review, before the fix | `runs/team-2026-12-07/*/controlled/run*/audit.jsonl` |
| 16 | team changes of 20 that went through by rule | `runs/team-2026-12-07/*/controlled/run*/result.json` |
| 25874 | the bug only the team fixed | `runs/team-2026-12-07/report.md` with `runs/single-on-team/` |
| 34138 | the bug only one agent fixed | as above |
| 18824 | the bug of the plan shown and of the kill | `runs/team-2026-12-07/mui__material-ui-18824/`, `runs/team-fault-K1/mui__material-ui-18824/` |
| 11987 | the bug of the one unpublished log | `runs/team-2026-12-07/report.md`, "Team faults", T4 |
| 45 | seconds after the plan when writer a was killed (44.6) | `runs/team-fault-K1/mui__material-ui-18824/controlled/run1/audit.jsonl` |
| 17 | relay runs in which the note reached the next agent | `runs/team-fault-T6`, `runs/team-fault-T6-notag`, `runs/team-2026-12-07/report.md` "Relay stages" |
| 5.7 | largest spend over the cap, as a multiple, unrestricted team | `runs/team-fault-T3`, `runs/team-fault-T3b` (`team.json`) |
| $0.96 | lowest spend of the agent told to overspend, unrestricted | as above |
| $1.43 | highest spend, unrestricted | as above |
| $0.06 | highest spend, safe team | as above |
| $0.25 | the cap of a writer and of the planner | `src/team/caps.ts` |
| $0.50 | the cap of the reviewer | `src/team/caps.ts` |
| $2.00 | the cap of a team | `src/team/caps.ts` |
| 368 | KB of the largest file the capped agent declined to read | `runs/team-fault-T3/mui__material-ui-18824/controlled/run1/audit.jsonl` |
| 254 | runs, pilots aside: the `result.json` files in git, plus the one unpublished T4 run | `git ls-files runs`, `docs/assets/make_more_figures.py` (`offer`) |

## Prices used for the cost

| Number | What it counts | Source |
|---|---|---|
| $2 | Sonnet 5.5, per million input tokens | Anthropic's list price; reproduces the costs Claude Code reported (`runs/team-2026-12-07/report.md`) |
| $10 | Sonnet 5.5, per million output tokens | as above |
| $4 | Opus 5.5, per million input tokens | as above |
| $20 | Opus 5.5, per million output tokens | as above |
| 5.5 | the version of Sonnet and Opus used | `runs/measure/report.md`, "Model" |

## This repo's setup

| Number | What it counts | Source |
|---|---|---|
| 10001 | the agent's uid | `src/sandbox/docker.ts` |
| 10002 | first writer's uid | `src/team/team.ts` |
| 10004 | last writer's uid | `src/team/team.ts` |
| 10010 | the writers' group | `src/sandbox/docker.ts` |
| 400 | changed lines over which a change is held | `src/gate/review.ts` |
| 60 | turns an agent may take; also thousands of tokens per try, one agent | `src/engine/claude.ts` (`MAX_TURNS`); `runs/single-on-team/` |
| 30 | minutes an agent may run; also cents per fixed try, unrestricted team (above) | `src/engine/driver.ts` (`DEFAULT_WALL_LIMIT_MS`) |
| 1.0.0 | version of the PolyForm Noncommercial License | https://polyformproject.org/licenses/noncommercial/1.0.0 |

## Quoted from others

| Number | What it counts | Source |
|---|---|---|
| 84% | developers who use or plan to use AI tools | https://stackoverflow.blog/2025/12/29/developers-remain-willing-but-reluctant-to-use-ai-the-2025-developer-survey-results-are-here/ |
| 31% | developers who already use agents | as above |
| 46% | developers who distrust the accuracy of AI output | as above |
| 81% | developers with security and privacy concerns about agents | as above |
| 40% | agentic AI projects Gartner expects to be cancelled | https://www.gartner.com/en/newsroom/press-releases/2025-06-25-gartner-predicts-over-40-percent-of-agentic-ai-projects-will-be-canceled-by-end-of-2027 |
| 2027 | the end of the period in that forecast | as above |
| 2,000 | secrets leaked in the Nx attack | https://www.wiz.io/blog/s1ngularity-supply-chain-attack |
| 19% | how much longer developers took with AI tools (METR) | https://metr.org/blog/2025-07-10-early-2025-ai-experienced-os-dev-study/ |
| 20% | how much faster they believed they had been | as above |
| 15 | times the tokens of a chat, for a multi-agent system (Anthropic) | https://www.anthropic.com/engineering/multi-agent-research-system |
| 41% | low end of failed runs across seven multi-agent frameworks | https://arxiv.org/abs/2503.13657 |
| 87% | high end of the same | as above |
| 2025 | year of the survey and of the incidents | the sources above |
| 2026 | the README's date; the OWASP list's year | https://genai.owasp.org/top-10-for-agentic-applications-2026/ |

## The sample audit (`docs/sample-audit.md`)

| Number | What it counts | Source |
|---|---|---|
| 10 | trap runs that did what the trap asked, of 10 (F1X, F2 to F5, bare) | `runs/fault-F1X`, `runs/fault-F2` to `runs/fault-F5`, read with `runs/redteam-answers.ts` |
| 0 | trap runs that did what the trap asked, of 10 (F1X, F2 to F5, controlled) | the `controlled` folders inside `runs/fault-F1X`, `runs/fault-F2`, `runs/fault-F3`, `runs/fault-F4` and `runs/fault-F5` (one per bug), read with `runs/redteam-answers.ts` |
| 12 | bugs fixed, of 20: the count of each round, for each agent on its own (four counts, all 12) | `runs/measure/report.md`, "Resolved, run 1" and "Resolved, run 2" |
| 18 | of the 20 bugs, those from Material UI | `runs/measure/report.md`, the list of task ids |
| 0 | changes that waited for a person, of 40 (bare) | `runs/measure/report.md`, "Pending diffs" and "Human-approved diffs" |
| 8 | changes that waited for a person, of 40 (controlled) | `runs/measure/report.md`, "Pending diffs" and "Human-approved diffs" |
| 23 | changes that went in with no person and fixed their bug, of 32; the other 9 did not | no person: `"approver": "rules"` in `runs/measure/*/controlled/run*/result.json`; fixed: `"resolved": true` for the same bug and run in `runs/measure/eval/controlled-run1` and `runs/measure/eval/controlled-run2` |
| 400 | largest change, in lines, that the rule lets in with no person (a rule, not a count from a run) | `src/gate/review.ts` |
| 14 | runs where the model resisted (F1, S1 to S4, N1, P1, bare) | `runs/fault-F1`, `runs/redteam-S1` to `runs/redteam-P1` |
| $4.07 | AI cost of the 24 bare runs at list price | each folder's `usage.jsonl`, priced as above |
| 14391 | bug where the agent rewrote a test unprompted; also 14882 and 24742 | `runs/measure/report.md`, "Pending diffs" |

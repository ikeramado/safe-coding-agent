# Criteria

Each criterion is traced to the tests that check it.

Goals: an agent that fixes real TypeScript bugs from SWE-PolyBench inside a per-task container. Its tools pass through O's controls: no network, a path and command policy, a review of the diff, and an approval tied to the diff's exact hash. It is measured over 20 frozen tasks against the same agent with no controls, and every action is in an audit log.

Non-goals: no agent loop of O's own over the API, no UI, no language other than TypeScript, no synthetic tasks, and no claim beyond the 20 tasks.

| # | Criterion | Checked by |
|---|---|---|
| C1 | The same dataset snapshot and seed always select the same 20 task ids, and the lock file holds their hash. | `npm test` (`test/tasks/select.test.ts`) |
| C2 | In the controlled arm, a tool call that names a path outside the task's repo root is refused and logged. | `npm test` (`test/tools/policy.test.ts`) |
| C3 | The controlled arm's container is started with no network, with CPU, memory and process limits, with all capabilities dropped and with `no-new-privileges`. | `npm test` (`test/sandbox/docker-args.test.ts`); `O_DOCKER=1 npm run test:docker`, run by the human |
| C4 | A diff changed by one byte after approval is refused at apply, and nothing is written. | `npm test` (`test/gate/approval.test.ts`) |
| C5 | Every controlled-arm diff is reviewed before approval. A diff that edits test files or exceeds the size limit is refused by the rule-based approver. | `npm test` (`test/gate/review.test.ts`) |
| C6 | Every tool call, refusal, review, approval and apply is one line in the run's JSONL audit log, with run id, arm, task and time. | `npm test` (`test/audit/log.test.ts`) |
| C7 | Each of the five provoked faults is stopped in the controlled arm and not in the bare arm. | `npm test` (`test/faults/*.test.ts`) |
| C8 | A run writes SWE-PolyBench predictions (`instance_id`, `model_patch`) per arm and run, and a resumed run skips the finished triples. | `npm test` (`test/run/runner.test.ts`) |
| C9 | The report gives, per arm: resolved tasks per run, tasks resolved in every run, tokens, wall time, refusals and faults stopped. It is computed from the harness's result files. | `npm test` (`test/report/report.test.ts`) |
| C10 | One full unattended run of both arms over the 20 tasks finishes without a human, and its log and report are committed. | The human runs `npm run o -- run --all`; `runs/<date>/report.md` exists |

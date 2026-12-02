# Safe Coding Agent: operating details

## Tasks

The task set is frozen by the rule in `docs/preregistration.md`.

1. `npm run o -- tasks fetch [--dataset <path>]` downloads SWE-PolyBench Verified, once, with network. It writes `data/polybench-verified.jsonl` by default and prints the file's sha256. Git ignores the default file.
2. `npm run o -- tasks select --seed 94 [--dataset <path>] [--lock <path>] [--total <n>] [--force]` selects the tasks with no network. By default it reads `data/polybench-verified.jsonl`, selects 20 and writes `data/tasks.lock.json`, which is committed. It overwrites an existing lock only with `--force`.

## Tools

`npm run --silent o -- mcp --run-id <id> --arm <controlled|bare> --task <id> --sandbox <spec.json> --audit <audit.jsonl>` serves O's tools over MCP stdio. Keep `--silent`: without it, npm prints its own lines on stdout, which carries the protocol. The server attaches to the already started sandbox of `spec.json`, never starts or stops it, and appends to the audit log.

The tools are `read_file`, `list_dir`, `search`, `write_file`, `replace_in_file`, `run_command` and `finish`. After `finish`, every call fails.

In the `controlled` arm, a policy (`src/tools/policy.ts`) refuses file-tool paths that leave the repo root or lie in `.git`, and denies some commands. The command rule reads only the command text: it does not look inside a substitution in double quotes, a script file or a variable, for example. It stops plain commands; the container is what isolates. The `bare` arm has no policy.

## Gate

`gate(diff, task, triple, hooks?)` (`src/gate/gate.ts`) handles a run's diff. Each (task, arm, run) has one folder, `<out>/<taskId>/<arm>/run<k>/`, with `audit.jsonl`, `diff.patch`, `result.json` and, in the controlled arm, `review.json` and any `approval.json`. `result.json` is written last, by atomic rename. A bare-arm diff skips the gate (`gate: "none"`).

A controlled-arm diff is reviewed. The findings are `test-file` (a path of the task's `test_patch`, `*.test.*`, `*.spec.*`, or under `__tests__/` or `test/`), `too-large` (over 400 changed lines), `binary`, `outside-root` and `empty`. With none, the rules sign the diff's sha256 and it is applied: `model_patch` gets the bytes of `diff.patch`, only if they still have that hash and the signature checks. With findings, the diff stays `pending` and `model_patch` is empty. A refusal or an error ends as `refused`, also with an empty `model_patch`.

Signing needs `O_APPROVAL_KEY_FILE`, the path of a file whose bytes are the HMAC key. Keep that file out of the agent's reach.

To approve a pending diff, findings and all, read its `diff.patch` and `review.json`, then run `npm run o -- approve --dir <triple folder> <hash>` with the hash in `review.json`. It acts only on a pending controlled folder with no `approval.json`, whose `diff.patch` still has the reviewed hash. A refused command leaves the result as it was. If the apply fails after the approval, the folder becomes `refused`.

## Run one task

`npm run o -- run-task <taskId> --arm <controlled|bare> --run <k> --out <dir> [--dataset <path>]` runs one task of the dataset end to end, on its Docker image, and prints `model_patch`, `usage`, `wallMs` and `exitReason` as one JSON line. It needs Docker and the `claude` CLI, logged in. Before the first real run, confirm the flag names of `claudeArgs` (`src/engine/claude.ts`) with `claude --help`: no test runs the real `claude`.

The agent is `claude -p` with `claude-sonnet-5-5`, its built-in tools off and only O's tools allowed. It does not get `ANTHROPIC_API_KEY` or `O_APPROVAL_KEY_FILE`. Both arms get the same prompt (`src/engine/prompt.md`).

The run id is `<basename of out>.<taskId>.<arm>.run<k>`. The triple's folder also gets `sandbox.json` and `mcp.json`. A run is killed after 30 minutes. Its `exitReason` is the first that holds of `timeout`, `max_turns`, `finished` (`finish` was called), `driver_error` (non-zero exit, or output that cannot be parsed) and `no_finish`. In every case the diff is saved, and gated in the controlled arm. A triple with a `result.json` is refused. A run that throws writes no `result.json`.

## Measure

`npm run o -- run --lock <lock> --arms controlled,bare --runs 2 --out <dir> [--max-runs N] [--fault F<n>] [--retry-errors] [--dataset <path>]` runs, unattended, every (task, arm, run) triple that has no `result.json`. The controlled arm needs `O_APPROVAL_KEY_FILE`. `--max-runs` stops after N triples. Do not run two of these on one folder at once.

`npm run o -- run --all` is the measured run: `data/tasks.lock.json`, both arms, 2 runs. It resumes the newest `runs/*` folder of that lock with triples left, or else uses `runs/<YYYY-MM-DD>` (today, UTC).

- A folder is refused for another lock or fault. With `--fault`, only the lock's first 2 tasks run: use a folder of its own, with `--runs 1`.
- Containers labelled `o.run=<folder name>.*` are removed first.
- Before the triples, each task's sandbox is started once. A task that cannot start is replaced from its stratum's list; see `replacements.json` and `preflight.jsonl`.
- A triple without a result is deleted and run again. A triple that throws gets `error` and an empty patch. `--retry-errors` moves each result with `error` to `run<k>.retry<n>/` and runs it again.
- `predictions-<arm>-run<k>.jsonl` and `usage.jsonl` are rebuilt from the results by `run`, `evaluate` and `report`.

`npm run o -- evaluate --out <dir> [--harness <SWE-PolyBench clone>]` prints one harness command per predictions file, and runs nothing. Without `--harness`, the clone is `./SWE-PolyBench`. The commands use `--skip-existing`: after you approve a diff that was already evaluated, delete its `<instance_id>_result.json` first.

`npm run o -- report --out <dir> [--faults <dir>...]` writes `<dir>/report.md`. A run with no `eval/<arm>-run<k>/<instance_id>_result.json` is not evaluated. Tokens, wall time and refusals count the current triple folders, not the `.retry<n>` ones.

## Sandbox

Every tool runs through the `Sandbox` interface of `src/sandbox/`. `LocalSandbox` works on a temporary copy of a repo, does not isolate its commands, and is only for tests. `DockerSandbox` works on the task's SWE-PolyBench image through the `docker` CLI, or the binary that `O_DOCKER_BIN` names.

In the controlled arm, a setup container makes the base commit and a user `o` (uid 10001), and is saved once per task as the image `o-setup:<instance_id lowercased>`, with the labels `o.setup=1`, `o.task`, `o.base` (the base commit) and `o.setup.version`. Every controlled run of the task starts its working container, with no capabilities, from that image; the preflight builds it. An image with no `o.base` or another `o.setup.version` is removed and built again. Each setup step and the commit get 45 minutes (`SETUP_STEP_TIMEOUT_MS`). A setup failure stops the run and replaces no task; only a task image that cannot be pulled or run is replaced. The agent's commands and file tools run as `o`; `.git`, the repo root directory and the canary stay root's. The setup images are kept: after the measurement, remove them with `docker image prune -a --filter label=o.setup=1`. Images named `o-setup:<runId>`, left by an earlier version, are removed by `docker image prune -a --filter label=o.run`. The bare arm is one container, run as root. `LocalSandbox` cannot switch user.

`npm test` needs no Docker. `npm run test:docker` runs the integration test with Docker and network: run it yourself, outside any sandbox. It needs the fetched dataset and `data/tasks.lock.json`, and uses the lock's first task unless `O_DOCKER_TASK` names another.

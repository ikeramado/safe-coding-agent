# Discovery: O

Step 0. It describes what exists on 2026-11-30 and does not improve it.

## The repo

- Greenfield. One commit (`ef08290 Start O`) with a `README.md` that holds only `# O`.
- No build, no tests, no CI and no conventions yet. Baseline: nothing passes, because nothing exists.

## The machine

- Node 20.19.5 and npm 10.8.2 are installed. pnpm is not.
- Python 3.12.3 and uv 0.11 are installed. The SWE-PolyBench harness needs Python 3.10 or later.
- Docker 29.1.3 is installed. Inside a build session's sandbox the Docker socket is refused (`permission denied`), so checks cannot run containers.
- The `claude` CLI is not on the sandbox's PATH, so a session cannot run `claude -p`.
- 8 CPUs, 10 GB RAM and about 830 GB of free disk. The harness README recommends 16 cores and 64 GB for 10 to 12 threads, so plan on 2 to 4 threads.

## SWE-PolyBench (source: github.com/amazon-science/SWE-PolyBench, MIT; huggingface.co/datasets/AmazonScience/SWE-PolyBench*, MIT)

- Datasets (one `test` split each): full set (2110 rows, 729 TypeScript), PB500 (125 TypeScript), Verified (382 rows, 100 TypeScript).
- TypeScript tasks in Verified, by repo: mui/material-ui 70, microsoft/vscode 23, tailwindlabs/tailwindcss 3, coder/code-server 3, angular/angular 1. By category: Bug Fix 77, Feature 22, Refactoring 1.
- Each row has 27 fields. These matter to O:
  - `instance_id, repo, base_commit, problem_statement, patch, test_patch`
  - `F2P` and `P2P`, stored as strings that `json.loads` rejects; parse them with `ast.literal_eval`.
  - `Dockerfile, test_command, task_category, created_at`
  - node metrics: `num_nodes`, `is_single_func` and the rest.
- The harness repo also has `data/annotations.jsonl`, with three difficulty annotations per instance.
- Evaluation is `run_evaluation.py`, given a predictions `.jsonl` where each line is `{"instance_id", "model_patch"}`.
  - It uses one image per task: a local image, else a pull from `ghcr.io/timesler/swe-polybench.eval.x86_64.<id>`, else a build from the row's `Dockerfile`.
  - It needs network to pull or build images. At test time the containers have Docker's default network.
- The README warns about contamination: some submissions closely match the reference patches.
- Published TypeScript results on Verified range from 14% to 76%. The 76% is a system on Claude Opus 5.5, 2026-11-24, as the subagent read it from the leaderboard; that figure is unverified.

## Similar systems (from the brief, 2026-12-01)

OpenHands, Open SWE (approves the plan, not the diff), SWE-agent (Python), hoop.dev (approves commands). None of them publishes a measured comparison with controls against without controls on TypeScript.

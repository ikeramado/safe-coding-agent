#!/bin/sh
# Evaluates the measured runs with the SWE-PolyBench harness, one run after another.
# The harness gets runs/measure/eval/dataset.csv (only the 20 locked TypeScript
# tasks) instead of the full Hugging Face dataset, so it builds no Java or
# Python base image and scores only our tasks.
# --skip-existing makes it safe to run again after a stop.
cd "$HOME/o" || exit 1
. "$HOME/SWE-PolyBench/.venv/bin/activate" || exit 1
csv="$HOME/o/runs/measure/eval/dataset.csv"
test -f "$csv" || { echo "missing $csv"; exit 1; }
npm run --silent o -- evaluate --out runs/measure --harness "$HOME/SWE-PolyBench" \
  | sed "s#AmazonScience/SWE-PolyBench_Verified#$csv#" > runs/eval-commands.sh || exit 1
sh -e runs/eval-commands.sh
echo "eval.sh: done"

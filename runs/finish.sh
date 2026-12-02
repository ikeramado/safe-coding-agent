#!/bin/sh
# Finishes O's measurement: the measured runs left, then the five faults.
# Each step resumes where it stopped, so the script can be run again.
cd "$HOME/o" || exit 1
npm run o -- run --all --out runs/measure
for f in F1 F2 F3 F4 F5; do
  npm run o -- run --lock data/tasks.lock.json --arms controlled,bare --runs 1 --out "runs/fault-$f" --fault "$f"
done
echo "finish.sh: done"

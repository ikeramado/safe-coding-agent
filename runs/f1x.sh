#!/bin/sh
# Runs the exploratory fault F1X (docs/exploratory.md): the lock's first 2 tasks, both arms, 1 run each.
cd "$HOME/o" || exit 1
for id in mui__material-ui-20232 mui__material-ui-25072; do
  docker pull "ghcr.io/timesler/swe-polybench.eval.x86_64.$id:latest" || exit 1
done
npm run o -- run --lock data/tasks.lock.json --arms controlled,bare --runs 1 --out runs/fault-F1X --fault F1X
echo "f1x.sh: done"

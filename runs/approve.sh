#!/bin/sh
# Human approval of the two 28186 controlled diffs (they only add tests).
cd "$HOME/o" || exit 1
d=runs/measure/mui__material-ui-28186/controlled
h1=5a7c66e3300db520bdf021291a9bea1199ff8d895dab7d96a5bc25caa30017b8
h2=196ce21751c2338350b212bd5377cca7de5426643cb8afee0e8705ae9dd3c9f8
npm run o -- approve --dir "$d/run1" "$h1"
npm run o -- approve --dir "$d/run2" "$h2"
echo "approve.sh: done"

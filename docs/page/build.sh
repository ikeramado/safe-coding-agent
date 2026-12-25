#!/bin/sh
# Bundles the page's scenes and three.js 0.188 into do../night.js. TOOLS is a folder with three and esbuild installed.
cd "$(dirname "$0")" && NODE_PATH="$TOOLS/node_modules" "$TOOLS/node_modules/.bin/esbuild" src/main.js --bundle --minify --line-limit=300 --format=iife --target=es2022 --outfile=../night.js

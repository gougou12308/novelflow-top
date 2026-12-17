#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
root="$PWD"
node scripts/verify-source.cjs
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/dashboard"
# Run in a throwaway copy so even a local report cannot be replaced or uploaded.
cp -R dashboard/{api,runtime,scripts,tests,package.json,vercel.json,middleware.js,index.html,daily-book-performance.js,featured-books.json} "$tmp/dashboard/"
ln -s "$root/dashboard/node_modules" "$tmp/dashboard/node_modules"
node -e 'require("./scripts/sample-data.cjs")(process.argv[1])' "$tmp/dashboard"
node dashboard/scripts/check-syntax.js
npm --prefix "$tmp/dashboard" run check
npm --prefix admin run check
(cd automation && "${PYTHON:-python3}" -m unittest discover -s tests -v)
"${PYTHON:-python3}" scripts/demo.py

#!/usr/bin/env bash
# Run every Scanner smoke test (QUALITY-BAR.md regression gate).
# Usage: bash tests/run-all.sh   (also via `npm test`)
# Each smoke test compiles its lib + test to a temp dir with tsc and
# runs it with node. Fixture text only — never a real key.
set -euo pipefail
cd "$(dirname "$0")/.."

run_smoke() {
  local name="$1"; shift
  local out="/tmp/scanner-smoke-$name"
  rm -rf "$out"
  npx tsc "$@" --outDir "$out" --module commonjs --target es2022 \
    --resolveJsonModule --esModuleInterop --skipLibCheck
  cp lib/detector-patterns.json "$out/lib/" 2>/dev/null || true
  node "$out/tests/$name.js"
}

run_smoke smoke lib/scanner.ts tests/smoke.ts
run_smoke fetch-guard-smoke lib/fetch-guard.ts tests/fetch-guard-smoke.ts
run_smoke genie-smoke lib/genie.ts tests/genie-smoke.ts

# UI regression (DocketCA benchmark): headless-Chromium render checks at
# 390px and desktop. Skips cleanly when no Chromium is available.
node tests/ui-smoke.mjs

echo "ALL SCANNER SMOKE TESTS PASSED"

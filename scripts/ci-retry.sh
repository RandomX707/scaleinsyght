#!/usr/bin/env bash
# Decision 85 (3): bounded retries for CI download steps only (corepack, pnpm install,
# Playwright browsers and system packages, the PostgreSQL client). Never wrap lint,
# typecheck or any test: tests/unit/ci-retry-download-steps-only.test.ts checks ci.yml.
# Three attempts, 20 s apart; each failed attempt prints its exit code after the
# command's own error output, and the last failure is returned unchanged.
set -u
if [ "$#" -eq 0 ]; then echo "usage: ci-retry.sh <command> [args...]" >&2; exit 64; fi
attempts=3
pause=20
for attempt in $(seq 1 "$attempts"); do
  "$@"
  code=$?
  if [ "$code" -eq 0 ]; then exit 0; fi
  if [ "$attempt" -lt "$attempts" ]; then
    echo "::warning::attempt $attempt of $attempts failed (exit $code): $*; retrying in ${pause}s" >&2
    sleep "$pause"
  fi
done
echo "::error::gave up after $attempts attempts (last exit $code): $*" >&2
exit "$code"

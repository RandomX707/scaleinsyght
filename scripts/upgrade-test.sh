#!/bin/bash
# v1 readiness B7 (9 Dec 2026). Installs the previous release (deploy/previous-release), creates a tenant, connects the
# CI sample source and profiles it; updates to this checkout with the steps of docs/deploy/ec2.md section 11; checks that
# data, profiles and sign-in survived; then rolls back with section 12's restore path and checks again.
# Run from the repository root in CI, after `pnpm db:setup` (the sample source) and with the deployment env set.
set -euo pipefail
here=$(pwd)
previous=$(grep -v '^#' deploy/previous-release | head -1)
work=$(mktemp -d); prev="$work/previous"; state="$work/state.json"; dump="$work/scale_insyght-before-update.dump"
export COMPOSE_PROJECT_NAME=si-upgrade UPGRADE_STATE="$state"
dc() { docker compose -f compose.yaml -f deploy/compose.ci.yaml "$@"; }
say() { printf '\n######## %s\n' "$*"; }
cleanup() { (cd "$here" && dc down --volumes --remove-orphans >/dev/null 2>&1) || true; git -C "$here" worktree remove --force "$prev" >/dev/null 2>&1 || true; }
trap cleanup EXIT

say "Install the previous release ($previous)"
git worktree add --detach "$prev" "$previous"
# Compose reads .env from its own folder; the worktree has none, and pnpm db:setup:sample wrote the sample source there.
cp "$here/.env" "$prev/.env"
(cd "$prev" && dc build && dc up -d --wait api web worker sqlparse caddy)
UPGRADE_LABEL=previous UPGRADE_COMPOSE_DIR="$prev" pnpm exec tsx scripts/upgrade-check.ts seed

say "Update (section 11): back up first, then check out, build and start"
(cd "$prev" && dc --profile backup run --rm --no-deps -T db-backup > "$dump")
test -s "$dump"
dc build && dc up -d --wait api web worker sqlparse caddy
UPGRADE_LABEL=updated pnpm exec tsx scripts/upgrade-check.ts verify

say "Roll back (section 12)"
if git diff --quiet "$previous" HEAD -- packages/db/migrations; then
  echo "No migration since $previous: go back to the previous commit"
else
  echo "Migrations since $previous: restore the dump taken before the update, then go back"
  dc stop api worker web caddy
  dc exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 -c 'DROP DATABASE scale_insyght WITH (FORCE)'
  dc run --rm --no-deps db-setup
  dc exec -T postgres pg_restore -U postgres -d scale_insyght --exit-on-error < "$dump"
fi
(cd "$prev" && dc build && dc up -d --wait api web worker sqlparse caddy)
UPGRADE_LABEL=rolled-back pnpm exec tsx scripts/upgrade-check.ts verify
say "Upgrade and rollback kept data, profiles and sign-in"

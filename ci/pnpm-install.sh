#!/usr/bin/env bash
set -uo pipefail

attempts=3
wait_seconds="${CI_INSTALL_WAIT_SECONDS:-15}"
registry_fault='ERR_PNPM_TARBALL_HTTP_STATUS|ERR_PNPM_FETCH_[0-9]+|ERR_PNPM_META_FETCH_FAIL|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|socket hang up'
log="$(mktemp)"
trap 'rm -f "$log"' EXIT

for attempt in $(seq 1 "$attempts"); do
  pnpm install --frozen-lockfile "$@" 2>&1 | tee "$log"
  status=${PIPESTATUS[0]}
  [ "$status" -eq 0 ] && exit 0
  if ! grep -Eq "$registry_fault" "$log"; then
    echo "pnpm install failed with exit code $status and no registry fault in its output: not retrying"
    exit "$status"
  fi
  if [ "$attempt" -eq "$attempts" ]; then
    echo "::error::pnpm install hit a registry fault on all $attempts attempts"
    exit "$status"
  fi
  echo "::warning::pnpm install hit a registry fault on attempt $attempt of $attempts; retrying in $((wait_seconds * attempt)) s"
  sleep $((wait_seconds * attempt))
done

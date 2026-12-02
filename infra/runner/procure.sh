#!/bin/bash
# The one way into the runner (T-659). The Slack app runs it as crow-runner through sudo (sudoers.crow); the resume
# service runs it directly. It takes only the runner's job commands on the one agent folder, and gives the runner the
# model keys from /run/crow/runner/runner.env. The Slack app's user cannot read that file or the agent keys.
set -euo pipefail
AGENT="${CROW_AGENT:-/srv/crow/agent}"
HOLDBACK="${CROW_HOLDBACK:-/srv/crow/holdback}"
ENV_FILE="${CROW_RUNNER_ENV:-/run/crow/runner/runner.env}"
NODE="${CROW_NODE:-/usr/local/bin/node}"
die() { printf 'procure: %s\n' "$*" >&2; exit 2; }

case "${1:-}" in run|approve|show|check|resume) ;; *) die "takes run, approve, show, check or resume" ;; esac
[ "${2:-}" = "$AGENT" ] || die "takes only the agent folder $AGENT"
[ -r "$ENV_FILE" ] || die "the runner's keys are not loaded: sudo systemctl restart crow-secrets"
cd "$AGENT"
umask 077
exec "$NODE" --no-warnings --env-file="$ENV_FILE" "$HOLDBACK/tools/procure/procure.ts" "$@"

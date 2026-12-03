#!/bin/bash
set -euo pipefail
AGENT="${CROW_AGENT:-/srv/crow/agent}"
HOLDBACK="${CROW_HOLDBACK:-/srv/crow/holdback}"
ENV_FILE="${CROW_RUNNER_ENV:-/run/crow/runner/runner.env}"
NODE="${CROW_NODE:-/usr/local/bin/node}"
die() { printf 'procure: %s\n' "$*" >&2; exit 2; }

JOB='^[A-Za-z0-9][A-Za-z0-9._:-]{2,80}$'
WHO='^slack:[A-Z0-9]{1,40}:[A-Z0-9]{1,40}$'
REQ='^r-[0-9a-f]{24}$'

[ "${2:-}" = "$AGENT" ] || die "takes only the agent folder $AGENT"
shape() { case "$1" in
  run) [ $# = 7 ] && [ "$3" = --job-id ] && [[ "$4" =~ $JOB ]] && [ "$5" = --requester ] && [[ "$6" =~ $WHO ]] && [ "$7" = - ] ;;
  approve) [ $# = 6 ] && [[ "$3" =~ $REQ ]] && [[ "$4" =~ ^(fund|skip)$ ]] && [ "$5" = --by ] && [[ "$6" =~ $WHO ]] ;;
  show) [ $# = 4 ] && [[ "$3" =~ $JOB ]] && [[ "$4" =~ ^(status|details|why|work|chart)$ ]] ;;
  check|resume) [ $# = 2 ] ;;
  *) return 1 ;;
esac; }
if ! shape "$@"; then
  case "${1:-}" in
    run) die "run takes: --job-id <job> --requester slack:<team>:<user> -" ;;
    approve) die "approve takes: <request> fund|skip --by slack:<team>:<user>" ;;
    show) die "show takes: <job> status|details|why|work|chart" ;;
    check|resume) die "$1 takes only the agent folder" ;;
    *) die "takes run, approve, show, check or resume" ;;
  esac
fi
[ -r "$ENV_FILE" ] || die "the runner's keys are not loaded: sudo systemctl restart crow-secrets"
cd "$AGENT"
umask 077
exec "$NODE" --no-warnings --env-file="$ENV_FILE" "$HOLDBACK/tools/procure/procure.ts" "$@"

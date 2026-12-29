#!/bin/bash
set -euo pipefail
AGENT="${CROW_AGENT:-/srv/crow/agent}"
AGENTS="${CROW_AGENTS:-/srv/crow/agents}"
HOLDBACK="${CROW_HOLDBACK:-/srv/crow/holdback}"
ENV_FILE="${CROW_RUNNER_ENV:-/run/crow/runner/runner.env}"
NODE="${CROW_NODE:-/usr/local/bin/node}"
die() { printf 'procure: %s\n' "$*" >&2; exit 2; }

JOB='^[A-Za-z0-9][A-Za-z0-9._:-]{2,80}$'
WHO='^slack:[A-Z0-9]{1,40}:[A-Z0-9]{1,40}$'
TASK='^[a-z0-9][a-z0-9-]{0,40}$'
REQ='^r-[0-9a-f]{24}$'

if [ "${1:-}" = resume ] && [ $# = 2 ] && [ "$2" = "$AGENTS" ]; then
  [ -r "$ENV_FILE" ] || die "the runner's keys are not loaded: sudo systemctl restart crow-secrets"
  umask 077
  pids=()
  for f in "$AGENTS/initial" "$AGENTS"/agent-*; do
    [[ "${f##*/}" =~ ^(initial|agent-[0-9a-f]{8})$ ]] && [ -f "$f/agent.json" ] || continue
    (cd "$f" && exec "$NODE" --no-warnings --env-file="$ENV_FILE" "$HOLDBACK/tools/procure/procure.ts" resume "$f") &
    pids+=("$!")
  done
  rc=0
  if [ "${#pids[@]}" -gt 0 ]; then for p in "${pids[@]}"; do wait "$p" || rc=$?; done; fi
  exit "$rc"
fi
[ "${2:-}" = "$AGENT" ] || die "takes only the agent folder $AGENT, or resume $AGENTS"
shape() { case "$1" in
  run) [ $# -ge 7 ] && [ "$3" = --job-id ] && [[ "$4" =~ $JOB ]] && [ "$5" = --requester ] && [[ "$6" =~ $WHO ]] || return 1
    if [ $# = 9 ]; then [ "$7" = --seller-consent ] && [[ "$8" =~ $TASK ]] && [ "$9" = - ]; else [ $# = 7 ] && [ "$7" = - ]; fi ;;
  rehearse) [ $# = 8 ] && [ "$3" = --job-id ] && [[ "$4" =~ $JOB ]] && [[ "$4" = *.r ]] && [ "$5" = --requester ] && [[ "$6" =~ $WHO ]] && [ "$7" = --reuse-today ] && [ "$8" = - ] ;;
  approve) [ $# = 6 ] && [[ "$3" =~ $REQ ]] && [[ "$4" =~ ^(fund|skip)$ ]] && [ "$5" = --by ] && [[ "$6" =~ $WHO ]] ;;
  show) [ $# = 4 ] && [[ "$3" =~ $JOB ]] && [[ "$4" =~ ^(status|details|why|work|chart)$ ]] ;;
  refund) [ $# = 4 ] && [[ "$3" =~ $JOB ]] && [ "$4" = - ] ;;
  check|resume|notices|tasks) [ $# = 2 ] ;;
  *) return 1 ;;
esac; }
if ! shape "$@"; then
  case "${1:-}" in
    run) die "run takes: --job-id <job> --requester slack:<team>:<user> [--seller-consent <task>] -" ;;
    rehearse) die "rehearse takes: --job-id <job>.r --requester slack:<team>:<user> --reuse-today -" ;;
    approve) die "approve takes: <request> fund|skip --by slack:<team>:<user>" ;;
    show) die "show takes: <job> status|details|why|work|chart" ;;
    refund) die "refund takes: <job> - (the seller's signed refund on stdin)" ;;
    check|resume|notices|tasks) die "$1 takes only the agent folder" ;;
    *) die "takes run, rehearse, tasks, approve, show, refund, check, resume or notices" ;;
  esac
fi
[ -r "$ENV_FILE" ] || die "the runner's keys are not loaded: sudo systemctl restart crow-secrets"
cd "$AGENT"
umask 077
exec "$NODE" --no-warnings --env-file="$ENV_FILE" "$HOLDBACK/tools/procure/procure.ts" "$@"

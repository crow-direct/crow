#!/bin/bash
set -euo pipefail
AGENTS="${CROW_AGENTS:-/srv/crow/agents}"
OWNER="$AGENTS/owner"
HOLDBACK="${CROW_HOLDBACK:-/srv/crow/holdback}"
ENV_FILE="${CROW_RUNNER_ENV:-/run/crow/runner/runner.env}"
NODE="${CROW_NODE:-/usr/local/bin/node}"
FLOCK="${CROW_FLOCK:-/usr/bin/flock}"
LOCK="$AGENTS/.owner.lock"
die() { printf 'owner.sh: %s\n' "$*" >&2; exit 2; }

AMOUNT='^[0-9]{1,24}(\.[0-9]{1,6})?$'
WORD="^[A-Za-z0-9][A-Za-z0-9._'-]{0,41}\$"
NEW="^$AGENTS/agent-[0-9a-f]{8}\$"

[ "${2:-}" = "$OWNER" ] || die "takes only the owner folder $OWNER"
words() { local w; [ $# -ge 1 ] && [ $# -le 12 ] || return 1; for w in "$@"; do [[ "$w" =~ $WORD ]] || return 1; done; }
shape() { case "$1" in
  show) [ $# = 2 ] ;;
  plan) case "${3:-}" in
    limits) [ $# = 6 ] && [[ "$4" =~ $AMOUNT ]] && [[ "$5" =~ $AMOUNT ]] && [[ "$6" =~ $AMOUNT ]] ;;
    seller) words "${@:4}" ;;
    pause|resume) [ $# = 3 ] ;;
    *) return 1 ;;
  esac ;;
  adopt) [ $# = 3 ] && [[ "$3" =~ $NEW ]] ;;
  *) return 1 ;;
esac; }
if ! shape "$@"; then
  case "${1:-}" in
    show) die "show takes only the owner folder" ;;
    plan) die "plan takes: limits <per payment> <per day> <lifetime> | seller <up to 12 words of letters, digits and . _ ' -> | pause | resume" ;;
    adopt) die "adopt takes: $AGENTS/agent-<8 hex digits>" ;;
    *) die "takes show, plan or adopt: the owners approve on approve.crow.direct, never here" ;;
  esac
fi
[ -r "$ENV_FILE" ] || die "the runner's keys are not loaded: sudo systemctl restart crow-secrets"
cd "$OWNER"
umask 077
exec "$FLOCK" -w 300 "$LOCK" "$NODE" --no-warnings --env-file="$ENV_FILE" "$HOLDBACK/tools/procure/owner.ts" "$@"

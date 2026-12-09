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
DOLLARS='^[1-9][0-9]{0,9}$'
DAYS='^[1-9][0-9]{0,4}$'
VAULT='^0x[0-9a-f]{40}$'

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
  adopt-vault) { [ $# = 3 ] || { [ $# = 4 ] && [[ "$4" =~ $VAULT ]]; }; } && [[ "$3" =~ $NEW ]] ;;
  setup) [ $# = 8 ] && [[ "$3" =~ $DOLLARS ]] && [[ "$4" =~ $DOLLARS ]] && [[ "$5" =~ $DOLLARS ]] && [[ "$6" =~ $DOLLARS ]] && [[ "$7" =~ $DAYS ]] && { [ "$8" = owner ] || [ "$8" = bot ]; } ;;
  cancel-setup) [ $# = 2 ] ;;
  *) return 1 ;;
esac; }
if ! shape "$@"; then
  case "${1:-}" in
    show) die "show takes only the owner folder" ;;
    plan) die "plan takes: limits <per payment> <per day> <lifetime> | seller <up to 12 words of letters, digits and . _ ' -> | pause | resume" ;;
    adopt) die "adopt takes: $AGENTS/agent-<8 hex digits>" ;;
    adopt-vault) die "adopt-vault takes: $AGENTS/agent-<8 hex digits> [<vault address, lowercase>]" ;;
    setup) die "setup takes: <per payment> <per day> <lifetime> <fund> in whole dollars, then <days>, then owner or bot" ;;
    cancel-setup) die "cancel-setup takes only the owner folder" ;;
    *) die "takes show, plan, adopt, setup, cancel-setup or adopt-vault: the owners approve on approve.crow.direct, never here" ;;
  esac
fi
[ -r "$ENV_FILE" ] || die "the runner's keys are not loaded: sudo systemctl restart crow-secrets"
cd "$OWNER"
umask 077
if [ "$1" = adopt-vault ] && [ $# = 3 ]; then
  seen=()
  while IFS= read -r v; do [[ "$v" =~ $VAULT ]] && seen+=("$v"); [ ${#seen[@]} -le 50 ] || seen=("${seen[@]:1}"); done < <("$NODE" --no-warnings --env-file="$ENV_FILE" "$HOLDBACK/tools/procure/owner.ts" vault-lookup "$2" "$3" 2>/dev/null || true)
  exec "$FLOCK" -w 300 "$LOCK" "$NODE" --no-warnings --env-file="$ENV_FILE" "$HOLDBACK/tools/procure/owner.ts" adopt-vault "$2" "$3" --seen ${seen[@]+"${seen[@]}"}
fi
exec "$FLOCK" -w 300 "$LOCK" "$NODE" --no-warnings --env-file="$ENV_FILE" "$HOLDBACK/tools/procure/owner.ts" "$@"

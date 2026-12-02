#!/bin/bash
# Reads the runner's secrets from 1Password into memory at start (T-659). crow-secrets.service runs it as root.
# - The service-account token comes from /etc/crow/op-token (root, mode 0400 or 0600), never from the repo.
# - Each value goes to a file under /run/crow (a tmpfs: memory only, gone at stop or reboot).
# - It prints item names and counts, never a value.
set -euo pipefail
umask 077

ETC="${CROW_ETC:-/etc/crow}"
RUN="${CROW_RUN:-/run/crow}"
REFS="${CROW_REFS:-/usr/local/lib/crow}"
OP="${CROW_OP:-op}"
VAULT=crow-runner
RUNNER_USER=crow-runner
die() { printf 'load-secrets: %s\n' "$*" >&2; exit 1; }
root() { [ "$(id -u)" = 0 ]; }

token="$ETC/op-token"
[ -s "$token" ] || die "no service-account token at $token: put it there (runbook, step 4), then: sudo systemctl restart crow-secrets"
if root; then
  read -r owner mode < <(stat -c '%U %a' "$token")
  [ "$owner" = root ] || die "$token belongs to $owner, not root: sudo chown root:root $token"
  case "$mode" in 400|600) ;; *) die "$token has mode $mode: sudo chmod 400 $token" ;; esac
fi
OP_SERVICE_ACCOUNT_TOKEN="$(tr -d '\r\n' < "$token")"
export OP_SERVICE_ACCOUNT_TOKEN

mkdir -p "$RUN/runner/keys"
if root; then
  chown "$RUNNER_USER:$RUNNER_USER" "$RUN/runner" "$RUN/runner/keys"
  chmod 0700 "$RUN/runner" "$RUN/runner/keys"
fi

# render <refs file> <output env file> <required|optional> [owner]
render() {
  local refs="$1" out="$2" need="$3" who="${4:-root}" tmp n=0 skipped=0 line name value v label
  label="${refs##*/}"
  tmp="$(mktemp "$out.XXXXXX")"
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    name="${line%%=*}"
    value="${line#*=}"
    [[ "$name" =~ ^[A-Z][A-Z0-9_]*$ ]] || { rm -f "$tmp"; die "$label: a line is not NAME=value"; }
    if [[ "$value" == op://* ]]; then
      [[ "$value" == "op://$VAULT/"* ]] || { rm -f "$tmp"; die "$label: $name names a vault other than $VAULT"; }
      if ! v="$("$OP" read --no-newline "$value" 2>/dev/null)"; then
        if [ "$need" = optional ]; then skipped=$((skipped + 1)); continue; fi
        rm -f "$tmp"; die "could not read $value for $name: is the item in the vault $VAULT, and can the service account read that vault?"
      fi
    else
      v="$value"
    fi
    [ -n "$v" ] || { rm -f "$tmp"; die "$name is empty"; }
    case "$v" in *"'"*|*$'\n'*|*$'\r'*) rm -f "$tmp"; die "$name holds a quote or a line break: store the value on one line, without quotes" ;; esac
    printf "%s='%s'\n" "$name" "$v" >> "$tmp"
    n=$((n + 1))
  done < "$refs"
  chmod 0400 "$tmp"
  if root; then chown "$who:$who" "$tmp"; fi
  mv -f "$tmp" "$out"
  printf 'load-secrets: %s: %d value(s) written to %s%s\n' "$label" "$n" "$out" "$([ "$skipped" = 0 ] || printf ', %d optional item(s) not in the vault' "$skipped")"
}

# A key file of the agent folder, kept in the vault as a document of the same content (runbook, step 3).
key() {
  local item="$1" file="$2" out tmp
  out="$RUN/runner/keys/$file"
  tmp="$(mktemp "$out.XXXXXX")"
  "$OP" document get "$item" --vault "$VAULT" --out-file "$tmp" --force >/dev/null 2>&1 || { rm -f "$tmp"; die "could not read the document $item from the vault $VAULT"; }
  node -e 'const k = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!k || typeof k !== "object" || !Object.values(k).every((v) => typeof v === "string" && v.length > 0)) process.exit(3);' "$tmp" 2>/dev/null \
    || { rm -f "$tmp"; die "the document $item is not the agent folder's $file (a JSON object of strings)"; }
  chmod 0400 "$tmp"
  if root; then chown "$RUNNER_USER:$RUNNER_USER" "$tmp"; fi
  mv -f "$tmp" "$out"
  printf 'load-secrets: %s written to %s\n' "$item" "$out"
}

render "$REFS/slack.refs" "$RUN/slack.env" required
render "$REFS/runner.refs" "$RUN/runner/runner.env.required" required "$RUNNER_USER"
render "$REFS/runner.optional.refs" "$RUN/runner/runner.env.optional" optional "$RUNNER_USER"
tmp="$(mktemp "$RUN/runner/runner.env.XXXXXX")"
cat "$RUN/runner/runner.env.required" "$RUN/runner/runner.env.optional" > "$tmp"
rm -f "$RUN/runner/runner.env.required" "$RUN/runner/runner.env.optional"
chmod 0400 "$tmp"
if root; then chown "$RUNNER_USER:$RUNNER_USER" "$tmp"; fi
mv -f "$tmp" "$RUN/runner/runner.env"

key runner-agent-key agent-key.json
key runner-deal-key deal-key.json
key runner-gas-key gas-key.json
echo "load-secrets: done"

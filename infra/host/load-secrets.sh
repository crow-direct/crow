#!/bin/bash
# Reads a Crow machine's secrets from 1Password into memory at start (infra/host, T-659). crow-secrets.service runs
# it as root. What to read and where to write it comes from a manifest (README.md, "The secrets manifest").
# - The service-account token comes from /etc/crow/op-token (root, mode 0400 or 0600), never from a repository.
# - Each value goes to a file under /run/crow (a tmpfs: memory only, gone at stop or reboot), mode 0400.
# - It prints item names and counts, never a value.
set -euo pipefail
umask 077

ETC="${CROW_ETC:-/etc/crow}"
MANIFEST="${CROW_MANIFEST:-$ETC/secrets.manifest}"
OP="${CROW_OP:-op}"
die() { printf 'load-secrets: %s\n' "$*" >&2; exit 1; }
root() { [ "$(id -u)" = 0 ]; }
own() { if root; then chown "$1:$1" "$2"; fi; }

token="$ETC/op-token"
[ -s "$token" ] || die "no service-account token at $token: put it there (the machine's runbook), then: sudo systemctl restart crow-secrets"
if root; then
  read -r owner mode < <(stat -c '%U %a' "$token")
  [ "$owner" = root ] || die "$token belongs to $owner, not root: sudo chown root:root $token"
  case "$mode" in 400|600) ;; *) die "$token has mode $mode: sudo chmod 400 $token" ;; esac
fi
[ -f "$MANIFEST" ] || die "no secrets manifest at $MANIFEST"
OP_SERVICE_ACCOUNT_TOKEN="$(tr -d '\r\n' < "$token")"
export OP_SERVICE_ACCOUNT_TOKEN

vault=""
outs=""
built() { printf '%s.building' "$1"; }
cleanup() { local o; for o in $outs; do rm -f "$(built "$o")" "$(built "$o").owner"; done; }
trap cleanup EXIT

# env <refs file> <out file> <owner> <required|optional>: appends NAME='value' lines to the out file.
env_line() {
  local refs="$1" out="$2" who="$3" need="$4" label="${1##*/}" n=0 skipped=0 line name value v b
  [ -f "$refs" ] || die "no references file $refs"
  b="$(built "$out")"
  case " $outs " in *" $out "*) ;; *) : > "$b"; outs="$outs $out"; printf '%s\n' "$who" > "$b.owner" ;; esac
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    name="${line%%=*}"
    value="${line#*=}"
    [[ "$name" =~ ^[A-Z][A-Z0-9_]*$ ]] || die "$label: a line is not NAME=value"
    if [[ "$value" == op://* ]]; then
      [[ "$value" == "op://$vault/"* ]] || die "$label: $name names a vault other than $vault"
      if ! v="$("$OP" read --no-newline "$value" 2>/dev/null)"; then
        if [ "$need" = optional ]; then skipped=$((skipped + 1)); continue; fi
        die "could not read $value for $name: is the item in the vault $vault, and can the service account read that vault?"
      fi
    else
      v="$value"
    fi
    [ -n "$v" ] || die "$name is empty"
    case "$v" in *"'"*|*$'\n'*|*$'\r'*) die "$name holds a quote or a line break: store the value on one line, without quotes" ;; esac
    printf "%s='%s'\n" "$name" "$v" >> "$b"
    n=$((n + 1))
  done < "$refs"
  printf 'load-secrets: %s: %d value(s) for %s%s\n' "$label" "$n" "$out" "$([ "$skipped" = 0 ] || printf ', %d optional item(s) not in the vault' "$skipped")"
}

# doc <item> <out file> <owner>: a 1Password document holding a JSON object of strings, such as a key file.
doc_line() {
  local item="$1" out="$2" who="$3" tmp
  tmp="$(mktemp "$out.XXXXXX")"
  "$OP" document get "$item" --vault "$vault" --out-file "$tmp" --force >/dev/null 2>&1 || { rm -f "$tmp"; die "could not read the document $item from the vault $vault"; }
  node -e 'const k = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!k || typeof k !== "object" || Array.isArray(k) || !Object.values(k).every((v) => typeof v === "string" && v.length > 0)) process.exit(3);' "$tmp" 2>/dev/null \
    || { rm -f "$tmp"; die "the document $item is not $(basename "$out") (a JSON object of strings)"; }
  chmod 0400 "$tmp"
  own "$who" "$tmp"
  mv -f "$tmp" "$out"
  printf 'load-secrets: %s written to %s\n' "$item" "$out"
}

# file <item> <out file> <owner>: a 1Password document's bytes as they are, such as a PEM key.
file_line() {
  local item="$1" out="$2" who="$3" tmp
  tmp="$(mktemp "$out.XXXXXX")"
  "$OP" document get "$item" --vault "$vault" --out-file "$tmp" --force >/dev/null 2>&1 || { rm -f "$tmp"; die "could not read the document $item from the vault $vault"; }
  [ -s "$tmp" ] || { rm -f "$tmp"; die "the document $item is empty"; }
  chmod 0400 "$tmp"
  own "$who" "$tmp"
  mv -f "$tmp" "$out"
  printf 'load-secrets: %s written to %s\n' "$item" "$out"
}

while read -r kind a b c d extra || [ -n "${kind:-}" ]; do
  case "${kind:-}" in ''|'#'*) continue ;; esac
  [ -z "${extra:-}" ] || die "manifest: too many fields on a $kind line"
  case "$kind" in
    vault) [[ "$a" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "manifest: vault takes a lower-case vault name"; vault="$a" ;;
    dir) mkdir -p "$a"; chmod 0700 "$a"; own "$b" "$a" ;;
    env) [ -n "$vault" ] || die "manifest: vault comes first"; case "$d" in required|optional) ;; *) die "manifest: env ends with required or optional" ;; esac; env_line "$a" "$b" "$c" "$d" ;;
    doc) [ -n "$vault" ] || die "manifest: vault comes first"; doc_line "$a" "$b" "$c" ;;
    file) [ -n "$vault" ] || die "manifest: vault comes first"; file_line "$a" "$b" "$c" ;;
    *) die "manifest: unknown line kind $kind" ;;
  esac
done < "$MANIFEST"

for o in $outs; do
  b="$(built "$o")"
  who="$(cat "$b.owner")"
  rm -f "$b.owner"
  chmod 0400 "$b"
  own "$who" "$b"
  mv -f "$b" "$o"
done
outs=""
echo "load-secrets: done"

#!/bin/bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
REPO=https://github.com/crow-direct/crow
die() { printf 'deploy: %s\n' "$*" >&2; exit 1; }
pack() { if tar --no-xattrs --no-mac-metadata -cf /dev/null -T /dev/null 2>/dev/null; then COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata "$@"; else tar "$@"; fi; }

host=""; ref=main; agent=""; staged=""; vault=""; config=""; yes=0; grant_check=""; register=""
user=crow; owners=""
while [ $# -gt 0 ]; do
  case "$1" in
    --host) host="${2:-}"; shift 2 ;;
    --ref) ref="${2:-}"; shift 2 ;;
    --agent) agent="${2:-}"; shift 2 ;;
    --staged) staged="${2:-}"; shift 2 ;;
    --vault-client) vault="${2:-}"; shift 2 ;;
    --config) config="${2:-}"; shift 2 ;;
    --user) user="${2:-}"; shift 2 ;;
    --register-owner) register="${2:-}"; shift 2 ;;
    --yes) yes=1; shift ;;
    *) die "unknown option $1" ;;
  esac
done
[ -n "$host" ] || die "usage: infra/runner/deploy.sh --host <server address> [--ref main] [--config <Slack settings file>] [--vault-client <built clone>] [--agent <agent folder>] [--staged <staged rules folder>] [--register-owner <owner code>]"
[ -z "$config" ] || [ -f "$config" ] || die "no Slack app config at $config"
[ -z "$register" ] || [ -n "$config" ] || die "--register-owner writes the new owner into the Slack settings: pass --config <Slack settings file>"
ssh_() { ssh -o BatchMode=yes "$user@$host" "$@"; }

[ -z "$register" ] || [ -t 0 ] || die "standard input is not a terminal: registering an owner needs a typed yes, and --yes does not give it. Nothing was written or sent"

on_server() {
  local rc=0
  ssh_ "sudo test -e $1" || rc=$?
  [ "$rc" != 1 ] || die "the server has no $1: pass $2. Nothing was changed"
  [ "$rc" = 0 ] || die "the server could not be read (ssh exit $rc). Nothing was changed"
}
[ -n "$config" ] || on_server /etc/crow/slack-config.json "--config <Slack settings file>"
[ -n "$agent" ] || on_server /srv/crow/agent/agent.json "--agent <agent folder>"
if [ -n "$vault" ]; then
  [ -z "$(git -C "$vault" status --porcelain --untracked-files=no)" ] || die "$vault has local changes: commit or discard them first"
  vault_sha="$(git -C "$vault" rev-parse HEAD)"
  [ -d "$vault/out" ] || die "$vault has no out/ folder: run forge build there first"
else
  on_server /srv/crow/vault-client/out "--vault-client <clone with its out/ built>"
  vault_sha="$(ssh_ 'sudo git -C /srv/crow/vault-client rev-parse HEAD')" || die "the server's vault client could not be read. Nothing was changed"
fi
if [ -n "$agent" ]; then
  [ -f "$agent/agent.json" ] && [ -f "$agent/rules.json" ] || die "$agent is not an agent folder (agent.json, rules.json)"
fi
pinned="$(if [ -n "$agent" ]; then cat "$agent/agent.json"; else ssh_ 'sudo cat /srv/crow/agent/agent.json'; fi | node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0, "utf8")).vaultClient?.commit ?? ""))')" || die "agent.json could not be read. Nothing was changed"
[ "$pinned" = "$vault_sha" ] || die "the agent pins the vault client at ${pinned:0:12}, and ${vault:-the build on the server} is at ${vault_sha:0:12}: pass --vault-client <clone at the pinned commit, with its out/ built>. Nothing was changed"

if [ -n "$register" ]; then
  issuer="$(ssh_ 'sudo cat /srv/crow/agents/current/agent.json' | node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => { const a = String(JSON.parse(s).agent ?? ""); if (!/^0x[0-9a-fA-F]{40}$/.test(a)) process.exit(3); process.stdout.write(a); });')" || die "the server's current agent could not be read, so the owner code's issuer cannot be checked. Nothing was written or sent"
  node --no-warnings "$ROOT/tools/procure/owner.ts" register-owner "$config" "$register" --issuer "$issuer" || die "the owner was not registered. Nothing was sent"
fi

if [[ "$ref" =~ ^[0-9a-f]{40}$ ]]; then sha="$ref"; else
  sha="$(git ls-remote "$REPO" "refs/heads/$ref" | cut -f1)"
  [ -n "$sha" ] || die "GitHub has no branch $ref"
fi
git -C "$ROOT" fetch --quiet origin "$sha" 2>/dev/null || git -C "$ROOT" fetch --quiet origin
installer="$(git -C "$ROOT" show "$sha:infra/runner/install.sh")" || die "holdback $sha has no infra/runner/install.sh"
git -C "$ROOT" cat-file -e "$sha:apps/slack-app/src/main.ts" 2>/dev/null || die "holdback $sha has no apps/slack-app/src/main.ts"
git -C "$ROOT" fetch --quiet origin main 2>/dev/null || true
if git -C "$ROOT" merge-base --is-ancestor "$sha" origin/main 2>/dev/null; then on_main="yes"; else on_main="NO: this commit is not merged into main"; fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
git -C "$ROOT" show "$sha:infra/runner/server-config.mjs" > "$work/server-config.mjs" || die "holdback $sha has no infra/runner/server-config.mjs"
if [ -n "$config" ]; then
  node "$work/server-config.mjs" slack "$config" > "$work/slack-config.json"
  node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!c.teamId || !Array.isArray(c.runner)) process.exit(3);' "$work/slack-config.json" 2>/dev/null || die "the Slack config for the server came out empty or broken: nothing was sent"
  owners="$(node -e 'const w = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).owner?.wallets ?? []; process.stdout.write(w.length === 0 ? "none registered" : `${w.length} registered`);' "$work/slack-config.json")"
fi

if [ -n "$agent" ]; then
  set +e; grant_check="$(node --no-warnings "$ROOT/tools/procure/procure.ts" covered "$agent")"; rc=$?; set -e
  [ "$rc" != 4 ] || die "these rules are not the ones the owner approved; adopt them with tools/procure/owner.ts first. Nothing was sent. $grant_check"
  [ "$rc" = 0 ] || die "the agent's grant could not be checked against $agent/rules.json (exit $rc). Nothing was sent"
  mkdir "$work/agent"
  cp "$agent/agent.json" "$agent/rules.json" "$work/agent/"
  dep="$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).deployment ?? ""))' "$agent/agent.json")"
  [ -z "$dep" ] || cp "$dep" "$work/agent/deployment.json"
  pack -C "$work/agent" -cf "$work/agent.tar" .
fi

if [ -n "$staged" ]; then
  [ -d "$staged" ] || die "$staged is not a folder"
  mkdir "$work/staged"
  for f in "$staged"/*.json; do
    [ -e "$f" ] || continue
    [[ "$(basename "$f")" =~ ^[A-Za-z0-9._-]{1,80}\.json$ ]] || die "$(basename "$f") is not a staged rules file name: letters, digits and . _ - only"
    node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$f" 2>/dev/null || die "$f is not JSON"
    cp "$f" "$work/staged/"
  done
  pack -C "$work/staged" -cf "$work/staged.tar" .
fi

cat <<EOF
deploy: Crow's always-on runner
  Server:           $user@$host
  Holdback:         $sha ($ref)
  On main:          $on_main
  Slack app:        apps/slack-app at $sha
  Vault client:     ${vault:-not sent; the server keeps its own}${vault:+ (with its out/ ABIs)}, at $vault_sha
  Slack app config: ${config:-not sent; the server keeps its own}${config:+, rewritten for the server}
  Owner passkeys:   ${owners:-not sent; the server keeps its own}
  Agent folder:     ${agent:-not sent; the server keeps its own}${agent:+ (agent.json and rules.json only; the key files come from 1Password)}
  Rules on chain:   ${agent:+$grant_check}${agent:-not checked; no agent folder is sent}
  Staged rules:     ${staged:-not sent; the server keeps its own}${staged:+ (every *.json; they replace the staged rules on the server)}
EOF
if [ "$yes" = 0 ]; then
  [ -t 0 ] || die "standard input is not a terminal: read the lines above, then pass --yes"
  read -r -p "Type yes to install this on the server: " answer
  [ "$answer" = yes ] || die "stopped: the answer was not yes"
fi

up() { ssh_ "sudo sh -c 'umask 077; cat > /srv/crow/incoming/$1'"; }
ssh_ 'sudo rm -rf /srv/crow/incoming && sudo install -d -m 0700 -o root -g root /srv/crow/incoming'
git -C "$ROOT" archive --format=tar "$sha:apps/slack-app" | up slack-app.tar
printf '%s\n' "$sha" | up slack-app-commit
[ -z "$vault" ] || { pack -C "$vault" -czf - out | up vault-out.tgz; printf '%s\n' "$vault_sha" | up vault-commit; }
[ -z "$config" ] || up slack-config.json < "$work/slack-config.json"
[ -z "$agent" ] || up agent.tar < "$work/agent.tar"
[ -z "$staged" ] || up staged.tar < "$work/staged.tar"
printf '%s\n' "$installer" | ssh_ "sudo bash -s -- --holdback $sha"

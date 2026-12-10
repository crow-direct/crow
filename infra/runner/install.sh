#!/bin/bash
set -euo pipefail
umask 022

REPO=https://github.com/crow-direct/crow
VAULT_REPO=https://github.com/crow-direct/crow

main() {
holdback=""
while [ $# -gt 0 ]; do
  case "$1" in
    --holdback) holdback="${2:-}"; shift 2 ;;
    *) printf 'install: unknown option %s\n' "$1" >&2; exit 1 ;;
  esac
done
[[ "$holdback" =~ ^[0-9a-f]{40}$ ]] || { echo "install: --holdback takes a full commit hash" >&2; exit 1; }
[ "$(id -u)" = 0 ] || { echo "install: run as root (sudo)" >&2; exit 1; }

install -d -m 0755 /srv/crow
if [ ! -d /srv/crow/holdback/.git ]; then git clone --quiet --filter=blob:none "$REPO" /srv/crow/holdback; fi
git -C /srv/crow/holdback fetch --quiet origin
git -C /srv/crow/holdback checkout --quiet --force --detach "$holdback"
[ "$(git -C /srv/crow/holdback rev-parse HEAD)" = "$holdback" ] || { echo "install: holdback is not at $holdback" >&2; exit 1; }
# shellcheck source=infra/host/base.sh
. /srv/crow/holdback/infra/host/base.sh
R="$SRV/holdback/infra/runner"
IN="$SRV/incoming"
trap 'rm -rf "${IN:?}"/*' EXIT
say "holdback at $holdback"

host_dirs
ensure_user crow-runner
ensure_user crow-slack
install_node "$HOST_DIR/node.sha256"
[ "$(node --version | sed -E 's/^v([0-9]+).*/\1/')" = "$(tr -dc '0-9' < "$SRV/holdback/.nvmrc")" ] || die "the pinned Node is not the major version holdback's .nvmrc names"
install_op
corepack enable
(cd "$SRV/holdback" && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile --ignore-scripts --reporter=silent </dev/null)
(cd "$SRV/holdback" && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm -s build </dev/null) || die "holdback did not build"
say "holdback packages installed and built"

A="$SRV/agents"
install -d -m 0700 -o crow-runner -g crow-runner "$A"
if [ -d "$SRV/agent" ] && [ ! -L "$SRV/agent" ]; then
  [ ! -e "$A/initial" ] || die "both $SRV/agent and $A/initial exist: move one of them aside by hand, then install again"
  systemctl stop crow-slack.service crow-procure-resume.service 'crow-procure-resume@*.service' 2>/dev/null || true
  mv "$SRV/agent" "$A/initial"
  say "agent folder moved to $A/initial; $SRV/agent now links to it"
fi
install -d -m 0700 -o crow-runner -g crow-runner "$A/initial"
install -d -m 0750 -o root -g crow-runner "$A/owner"
if [ ! -L "$A/current" ]; then
  ln -s "$A/initial" "$A/current"
  chown -h crow-runner:crow-runner "$A/current"
fi
ln -sfn "$A/current" "$SRV/agent"
adopted=""
[ "$(readlink "$A/current")" = "$A/initial" ] || adopted="$(readlink "$A/current")"
if [ -f "$IN/agent.tar" ]; then
  [ -z "$adopted" ] || die "the server runs the agent it adopted after an approved new seller ($adopted), with its own agent.json and rules.json: deploy without --agent"
  stage="$(mktemp -d)"
  tar -xf "$IN/agent.tar" -C "$stage" --no-same-owner
  [ -z "$(find "$stage" -mindepth 1 ! -type f ! -path "$stage")" ] || die "the agent upload holds something other than plain files"
  for f in "$stage"/*; do case "$(basename "$f")" in agent.json|rules.json|deployment.json) ;; *) die "the agent upload holds $(basename "$f"): only agent.json, rules.json and deployment.json may come" ;; esac; done
  [ -f "$stage/agent.json" ] && [ -f "$stage/rules.json" ] || die "the agent upload needs agent.json and rules.json"
  dep=""; [ -f "$stage/deployment.json" ] && dep="$A/initial/deployment.json"
  node "$R/server-config.mjs" agent "$stage/agent.json" "$SRV/vault-client" "$dep" > "$stage/agent.server.json"
  install -m 0600 -o crow-runner -g crow-runner "$stage/agent.server.json" "$A/initial/agent.json"
  install -m 0600 -o crow-runner -g crow-runner "$stage/rules.json" "$A/initial/rules.json"
  [ -z "$dep" ] || install -m 0600 -o crow-runner -g crow-runner "$stage/deployment.json" "$dep"
  rm -rf "$stage"
  say "agent folder imported"
fi
for f in agent-key.json deal-key.json gas-key.json; do
  ln -sfn "/run/crow/runner/keys/$f" "$A/initial/$f"
  chown -h crow-runner:crow-runner "$A/initial/$f"
done
if [ -f "$A/current/agent.json" ]; then
  slack_cfg="$IN/slack-config.json"; [ -f "$slack_cfg" ] || slack_cfg="$ETC/slack-config.json"; [ -f "$slack_cfg" ] || slack_cfg=""
  node "$R/server-config.mjs" owner "$A/current/agent.json" ${slack_cfg:+"$slack_cfg"} > "$IN/owner.json" || die "agent.json names no vault, so the owner folder was not set up"
  install -m 0640 -o root -g crow-runner "$IN/owner.json" "$A/owner/owner.json"
fi
if [ -f "$IN/staged.tar" ]; then
  stage="$(mktemp -d)"
  tar -xf "$IN/staged.tar" -C "$stage" --no-same-owner
  [ -z "$(find "$stage" -mindepth 1 ! -type f ! -path "$stage")" ] || die "the staged rules upload holds something other than plain files"
  for f in "$stage"/*; do [ -e "$f" ] || continue; [[ "$(basename "$f")" =~ ^[A-Za-z0-9._-]{1,80}\.json$ ]] || die "the staged rules upload holds $(basename "$f"): only <name>.json files may come"; done
  rm -rf "$A/owner/staged"
  install -d -m 0750 -o root -g crow-runner "$A/owner/staged"
  n=0
  for f in "$stage"/*; do [ -e "$f" ] || continue; install -m 0640 -o root -g crow-runner "$f" "$A/owner/staged/"; n=$((n + 1)); done
  rm -rf "$stage"
  say "staged rules: $n file(s) in $A/owner/staged"
fi

if [ -f "$SRV/agent/agent.json" ]; then
  vc="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).vaultClient.commit)' "$SRV/agent/agent.json")"
  [[ "$vc" =~ ^[0-9a-f]{40}$ ]] || die "agent.json pins no vault client commit"
  if [ ! -d "$SRV/vault-client/.git" ]; then git clone --quiet --filter=blob:none "$VAULT_REPO" "$SRV/vault-client"; fi
  git -C "$SRV/vault-client" fetch --quiet origin
  git -C "$SRV/vault-client" checkout --quiet --force --detach "$vc"
  if [ -f "$IN/vault-out.tgz" ]; then
    [ "$(cat "$IN/vault-commit")" = "$vc" ] || die "the uploaded ABIs come from a vault client clone at $(cat "$IN/vault-commit"), not at the pinned $vc"
    rm -rf "$SRV/vault-client/out"
    tar -xzf "$IN/vault-out.tgz" -C "$SRV/vault-client" --no-same-owner out
    [ -z "$(find "$SRV/vault-client/out" -type l)" ] || die "the uploaded ABIs hold a symbolic link"
  fi
  [ -d "$SRV/vault-client/out" ] || die "the vault client has no out/ folder: deploy again with --vault-client"
  git config --system --get-all safe.directory 2>/dev/null | grep -qx "$SRV/vault-client" || git config --system --add safe.directory "$SRV/vault-client"
  say "vault client at $vc"
fi

swapped=""
if [ -f "$IN/slack-app.tar" ]; then
  rm -rf "$SRV/slack-app.next"
  install -d -m 0755 "$SRV/slack-app.next"
  tar -xf "$IN/slack-app.tar" -C "$SRV/slack-app.next" --no-same-owner
  [ -f "$SRV/slack-app.next/src/main.ts" ] || die "the Slack app upload has no src/main.ts"
  rm -rf "$SRV/slack-app.prev"
  [ ! -d "$SRV/slack-app" ] || mv "$SRV/slack-app" "$SRV/slack-app.prev"
  mv "$SRV/slack-app.next" "$SRV/slack-app"
  swapped=1
  say "Slack app at $(cat "$IN/slack-app-commit" 2>/dev/null || echo 'an unknown commit')"
fi
if [ -f "$IN/slack-config.json" ]; then
  node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!c.teamId || !Array.isArray(c.runner)) process.exit(3);' "$IN/slack-config.json" 2>/dev/null || die "the uploaded Slack config is empty or broken: the installed one stays"
  install -m 0640 -o root -g crow-slack "$IN/slack-config.json" "$ETC/slack-config.json"
  say "Slack app config installed"
fi

install_host "$R/secrets.manifest" "$R/heartbeat.json" "$R/slack.refs" "$R/slack.optional.refs" "$R/runner.refs" "$R/runner.optional.refs"
install -m 0755 -o root -g root "$R/procure.sh" "$R/owner.sh" "$LIB/"
visudo -cqf "$R/sudoers.crow" || die "sudoers.crow does not pass visudo"
install -m 0440 -o root -g root "$R/sudoers.crow" /etc/sudoers.d/crow
if [ -f /etc/systemd/system/crow-procure-resume.service ]; then
  systemctl disable --now --quiet crow-procure-resume.service 2>/dev/null || true
  rm -f /etc/systemd/system/crow-procure-resume.service
  say "the single resume unit is replaced by one resume run per start of the Slack app"
fi
install -m 0644 -o root -g root "$R"/systemd/crow-* /etc/systemd/system/

[ -f "$ETC/slack-config.json" ] || { say "installed, not started: the Slack app config is missing (deploy.sh uploads it)"; systemctl daemon-reload; return 0; }
[ -f "$SRV/agent/agent.json" ] || { say "installed, not started: the agent folder is missing (deploy.sh --agent)"; systemctl daemon-reload; return 0; }
slack_up() { host_ready crow-slack.service "$CONNECTED" 90 && host_stays crow-slack.service "$STAY"; }
host_start crow-slack.service
[ -s "$ETC/op-token" ] || return 0
if slack_up; then say "Crow's Slack app is connected to Slack and stayed up for $STAY s"; return 0; fi
if [ -n "$swapped" ] && [ -d "$SRV/slack-app.prev" ]; then
  rm -rf "$SRV/slack-app.failed"
  mv "$SRV/slack-app" "$SRV/slack-app.failed"
  mv "$SRV/slack-app.prev" "$SRV/slack-app"
  systemctl restart crow-slack.service
  slack_up && die "the new Slack app did not connect in 90 s or did not stay up for $STAY s after it, so the previous one runs again. The new one is in $SRV/slack-app.failed: sudo journalctl -u crow-slack -n 50"
fi
die "Crow's Slack app did not connect to Slack in 90 s or did not stay up for $STAY s after it: sudo journalctl -u crow-slack -n 50"
}

CONNECTED='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z socket: connected$'
STAY=15
main "$@"

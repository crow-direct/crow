#!/bin/bash
# Installs or updates Crow's always-on runner on the server (T-659, row N265). deploy.sh runs it as root over SSH
# with the files it uploaded to /srv/crow/incoming; running it again with the same inputs changes nothing.
#   sudo bash install.sh --holdback <commit>
# It never reads a secret. The secrets reach the machine only at start, from 1Password (load-secrets.sh).
set -euo pipefail
umask 022

REPO=https://github.com/rafaeldavid/crow
VAULT_REPO=https://github.com/rafaeldavid/crow-agent-vault
APT_SIGNER_FPR=3FEF9748469ADBE15DA7CA80AC2D62742012EA22
SRV=/srv/crow
IN=$SRV/incoming
LIB=/usr/local/lib/crow
ETC=/etc/crow
die() { printf 'install: %s\n' "$*" >&2; exit 1; }
say() { printf 'install: %s\n' "$*"; }

holdback=""
while [ $# -gt 0 ]; do
  case "$1" in
    --holdback) holdback="${2:-}"; shift 2 ;;
    *) die "unknown option $1" ;;
  esac
done
[[ "$holdback" =~ ^[0-9a-f]{40}$ ]] || die "--holdback takes a full commit hash"
[ "$(id -u)" = 0 ] || die "run as root (sudo)"
export HOME=/root DEBIAN_FRONTEND=noninteractive

# 1. Users and folders. The service users have no login shell, no password and no sudo of their own.
for u in crow-runner crow-slack; do
  id -u "$u" >/dev/null 2>&1 || useradd --system --user-group --home-dir "/var/lib/$u" --create-home --shell /usr/sbin/nologin "$u"
done
install -d -m 0755 -o root -g root "$SRV" "$LIB"
chmod 0755 "$SRV"
install -d -m 0700 -o root -g root "$IN"
install -d -m 0711 -o root -g root "$ETC"

# 2. Holdback at the given commit, owned by root: the services can read it and cannot change it.
if [ ! -d "$SRV/holdback/.git" ]; then git clone --quiet --filter=blob:none "$REPO" "$SRV/holdback"; fi
git -C "$SRV/holdback" fetch --quiet origin
git -C "$SRV/holdback" checkout --quiet --force --detach "$holdback"
[ "$(git -C "$SRV/holdback" rev-parse HEAD)" = "$holdback" ] || die "holdback is not at $holdback"
R="$SRV/holdback/infra/runner"
say "holdback at $holdback"

# 3. Node at the .nvmrc major version, from nodejs.org, checked against its SHA-256 list.
major="$(tr -dc '0-9' < "$SRV/holdback/.nvmrc")"
if [ "$(node --version 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/')" != "$major" ]; then
  case "$(uname -m)" in x86_64) narch=x64 ;; aarch64) narch=arm64 ;; *) die "no Node build for $(uname -m)" ;; esac
  work="$(mktemp -d)"
  base="https://nodejs.org/dist/latest-v${major}.x"
  curl -fsSL --proto '=https' --tlsv1.2 -o "$work/SHASUMS256.txt" "$base/SHASUMS256.txt"
  file="$(grep -Eo "node-v${major}\.[0-9]+\.[0-9]+-linux-${narch}\.tar\.xz" "$work/SHASUMS256.txt" | head -n 1)"
  [ -n "$file" ] || die "no linux-${narch} tarball listed for Node ${major}"
  curl -fsSL --proto '=https' --tlsv1.2 -o "$work/$file" "$base/$file"
  (cd "$work" && grep " ${file}\$" SHASUMS256.txt | sha256sum -c --status) || die "the Node tarball does not match its SHA-256"
  tar -xJf "$work/$file" -C /usr/local --strip-components=1 --exclude='*/CHANGELOG.md' --exclude='*/README.md' --exclude='*/LICENSE'
  rm -rf "$work"
fi
say "node $(node --version)"

# 4. Holdback's packages, with the lockfile as it is and no install scripts.
corepack enable
(cd "$SRV/holdback" && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile --ignore-scripts --reporter=silent)
say "holdback packages installed"

# 5. The 1Password command-line tool, from 1Password's signed package repository.
if ! command -v op >/dev/null 2>&1; then
  arch="$(dpkg --print-architecture)"
  key="$(mktemp)"
  curl -fsSL --proto '=https' --tlsv1.2 -o "$key" https://downloads.1password.com/linux/keys/1password.asc
  gpg --show-keys --with-colons "$key" | grep -q "^fpr:::::::::${APT_SIGNER_FPR}:" || die "1Password's signing key does not have the expected fingerprint"
  gpg --dearmor --yes --output /usr/share/keyrings/1password-archive-keyring.gpg "$key"
  echo "deb [arch=${arch} signed-by=/usr/share/keyrings/1password-archive-keyring.gpg] https://downloads.1password.com/linux/debian/${arch} stable main" > /etc/apt/sources.list.d/1password.list
  install -d /etc/debsig/policies/AC2D62742012EA22 /usr/share/debsig/keyrings/AC2D62742012EA22
  curl -fsSL --proto '=https' --tlsv1.2 -o /etc/debsig/policies/AC2D62742012EA22/1password.pol https://downloads.1password.com/linux/debian/debsig/1password.pol
  gpg --dearmor --yes --output /usr/share/debsig/keyrings/AC2D62742012EA22/debsig.gpg "$key"
  rm -f "$key"
  apt-get update -q >/dev/null
  apt-get install -y -q 1password-cli >/dev/null
fi
say "$(op --version | sed 's/^/1Password CLI /')"

# 6. The agent folder: agent.json and rules.json from the upload; the key files are links into /run/crow (memory).
install -d -m 0700 -o crow-runner -g crow-runner "$SRV/agent"
if [ -f "$IN/agent.tar" ]; then
  stage="$(mktemp -d)"
  tar -xf "$IN/agent.tar" -C "$stage" --no-same-owner
  for f in "$stage"/*; do case "$(basename "$f")" in agent.json|rules.json|deployment.json) ;; *) die "the agent upload holds $(basename "$f"): only agent.json, rules.json and deployment.json may come" ;; esac; done
  [ -f "$stage/agent.json" ] && [ -f "$stage/rules.json" ] || die "the agent upload needs agent.json and rules.json"
  dep=""; [ -f "$stage/deployment.json" ] && dep="$SRV/agent/deployment.json"
  node "$R/server-config.mjs" agent "$stage/agent.json" "$SRV/vault-client" "$dep" > "$stage/agent.server.json"
  install -m 0600 -o crow-runner -g crow-runner "$stage/agent.server.json" "$SRV/agent/agent.json"
  install -m 0600 -o crow-runner -g crow-runner "$stage/rules.json" "$SRV/agent/rules.json"
  [ -z "$dep" ] || install -m 0600 -o crow-runner -g crow-runner "$stage/deployment.json" "$dep"
  rm -rf "$stage"
  say "agent folder imported"
fi
for f in agent-key.json deal-key.json gas-key.json; do
  ln -sfn "/run/crow/runner/keys/$f" "$SRV/agent/$f"
  chown -h crow-runner:crow-runner "$SRV/agent/$f"
done

# 7. The vault client at the commit agent.json pins, with the ABIs forge built on Rafa's Mac.
if [ -f "$SRV/agent/agent.json" ]; then
  vc="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).vaultClient.commit)' "$SRV/agent/agent.json")"
  [[ "$vc" =~ ^[0-9a-f]{40}$ ]] || die "agent.json pins no vault client commit"
  if [ ! -d "$SRV/vault-client/.git" ]; then git clone --quiet --filter=blob:none "$VAULT_REPO" "$SRV/vault-client"; fi
  git -C "$SRV/vault-client" fetch --quiet origin
  git -C "$SRV/vault-client" checkout --quiet --force --detach "$vc"
  if [ -f "$IN/vault-out.tgz" ]; then
    [ "$(cat "$IN/vault-commit")" = "$vc" ] || die "the uploaded ABIs were built at $(cat "$IN/vault-commit"), not at the pinned $vc"
    rm -rf "$SRV/vault-client/out"
    tar -xzf "$IN/vault-out.tgz" -C "$SRV/vault-client" --no-same-owner
  fi
  [ -d "$SRV/vault-client/out" ] || die "the vault client has no out/ folder: deploy again with --vault-client"
  git config --system --get-all safe.directory 2>/dev/null | grep -qx "$SRV/vault-client" || git config --system --add safe.directory "$SRV/vault-client"
  say "vault client at $vc"
fi

# 8. Crow's Slack app, unpacked from the uploaded archive, owned by root.
if [ -f "$IN/slack-app.tar" ]; then
  rm -rf "$SRV/slack-app.next"
  install -d -m 0755 "$SRV/slack-app.next"
  tar -xf "$IN/slack-app.tar" -C "$SRV/slack-app.next" --no-same-owner
  [ -f "$SRV/slack-app.next/src/main.ts" ] || die "the Slack app upload has no src/main.ts"
  rm -rf "$SRV/slack-app.prev"
  [ ! -d "$SRV/slack-app" ] || mv "$SRV/slack-app" "$SRV/slack-app.prev"
  mv "$SRV/slack-app.next" "$SRV/slack-app"
  say "Slack app at $(cat "$IN/slack-app-commit" 2>/dev/null || echo 'an unknown commit')"
fi
if [ -f "$IN/slack-config.json" ]; then
  install -m 0640 -o root -g crow-slack "$IN/slack-config.json" "$ETC/slack-config.json"
  say "Slack app config installed"
fi

# 9. Scripts, references, the sudo rule and the services.
install -m 0755 -o root -g root "$R/load-secrets.sh" "$R/procure.sh" "$LIB/"
install -m 0644 -o root -g root "$R/heartbeat.mjs" "$R/slack.refs" "$R/runner.refs" "$R/runner.optional.refs" "$LIB/"
visudo -cqf "$R/sudoers.crow" || die "sudoers.crow does not pass visudo"
install -m 0440 -o root -g root "$R/sudoers.crow" /etc/sudoers.d/crow
install -m 0644 -o root -g root "$R"/systemd/crow-* /etc/systemd/system/
systemctl daemon-reload
systemctl enable --quiet crow-secrets.service crow-slack.service crow-procure-resume.service crow-heartbeat.timer
rm -rf "${IN:?}"/*

# 10. Start, or say what is missing.
missing=()
[ -s "$ETC/op-token" ] || missing+=("the 1Password service-account token in $ETC/op-token (runbook, step 4)")
[ -f "$ETC/slack-config.json" ] || missing+=("the Slack app config (deploy.sh uploads it)")
[ -f "$SRV/agent/agent.json" ] || missing+=("the agent folder (deploy.sh --agent)")
if [ ${#missing[@]} -gt 0 ]; then
  say "installed, not started. Missing:"
  for m in "${missing[@]}"; do say "  - $m"; done
  exit 0
fi
systemctl restart crow-secrets.service || die "the secrets did not load: sudo journalctl -u crow-secrets -n 20"
systemctl restart crow-slack.service crow-procure-resume.service
systemctl start crow-heartbeat.timer
sleep 5
for u in crow-secrets crow-slack crow-procure-resume crow-heartbeat.timer; do say "$u: $(systemctl is-active "$u" || true)"; done
say "logs: journalctl -u crow-slack -f"

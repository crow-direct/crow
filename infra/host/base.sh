#!/bin/bash
[ "$(id -u)" = 0 ] || { echo "base: run as root (sudo)" >&2; exit 1; }
HOST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRV=/srv/crow
LIB=/usr/local/lib/crow
ETC=/etc/crow
APT_SIGNER_FPR=3FEF9748469ADBE15DA7CA80AC2D62742012EA22
export HOME=/root DEBIAN_FRONTEND=noninteractive
die() { printf 'install: %s\n' "$*" >&2; exit 1; }
say() { printf 'install: %s\n' "$*"; }

host_dirs() {
  install -d -m 0755 -o root -g root "$SRV" "$LIB"
  chmod 0755 "$SRV"
  install -d -m 0700 -o root -g root "$SRV/incoming"
  install -d -m 0711 -o root -g root "$ETC"
  printf 'root\n' > /etc/cron.allow
  printf 'root\n' > /etc/at.allow
  chmod 0644 /etc/cron.allow /etc/at.allow
}

ensure_user() {
  id -u "$1" >/dev/null 2>&1 || useradd --system --user-group --home-dir "/var/lib/$1" --create-home --shell /usr/sbin/nologin "$1"
}

install_node() {
  local pins="${1:-$HOST_DIR/node.sha256}" narch file version work
  case "$(uname -m)" in x86_64) narch=x64 ;; aarch64) narch=arm64 ;; *) die "no Node build for $(uname -m)" ;; esac
  file="$(grep -Eo "node-v[0-9]+\.[0-9]+\.[0-9]+-linux-${narch}\.tar\.xz$" "$pins" | head -n 1)"
  [ -n "$file" ] || die "$pins pins no linux-${narch} Node"
  version="$(printf '%s' "$file" | sed -E 's/^node-(v[0-9.]+)-linux-.*/\1/')"
  if [ "$(node --version 2>/dev/null)" != "$version" ]; then
    work="$(mktemp -d)"
    curl -fsSL --proto '=https' --tlsv1.2 -o "$work/$file" "https://nodejs.org/dist/$version/$file"
    (cd "$work" && grep -E "^[0-9a-f]{64}  ${file}\$" "$pins" | sha256sum -c --status) || die "the Node tarball does not match the SHA-256 pinned in $pins"
    tar -xJf "$work/$file" -C /usr/local --strip-components=1 --exclude='*/CHANGELOG.md' --exclude='*/README.md' --exclude='*/LICENSE'
    rm -rf "$work"
  fi
  say "node $(node --version)"
}

pinned_key() {
  local asc="$1" fpr="$2" out="$3" home
  home="$(mktemp -d)"
  gpg --batch --quiet --homedir "$home" --import "$asc" 2>/dev/null || { gpgconf --homedir "$home" --kill all 2>/dev/null; rm -rf "$home"; return 1; }
  gpg --batch --quiet --homedir "$home" --export "$fpr" > "$out" 2>/dev/null
  gpgconf --homedir "$home" --kill all 2>/dev/null || true
  rm -rf "$home"
  [ "$(gpg --show-keys --with-colons "$out" 2>/dev/null | grep -c '^pub:')" = 1 ] && gpg --show-keys --with-colons "$out" 2>/dev/null | grep -q "^fpr:::::::::${fpr}:"
}

install_op() {
  local arch key work
  if [ ! -f /etc/apt/sources.list.d/1password.list ]; then
    arch="$(dpkg --print-architecture)"
    work="$(mktemp -d)"
    key="$work/one.gpg"
    curl -fsSL --proto '=https' --tlsv1.2 -o "$work/1password.asc" https://downloads.1password.com/linux/keys/1password.asc
    pinned_key "$work/1password.asc" "$APT_SIGNER_FPR" "$key" || die "1Password's signing key does not have the expected fingerprint"
    install -m 0644 "$key" /usr/share/keyrings/1password-archive-keyring.gpg
    echo "deb [arch=${arch} signed-by=/usr/share/keyrings/1password-archive-keyring.gpg] https://downloads.1password.com/linux/debian/${arch} stable main" > /etc/apt/sources.list.d/1password.list
    install -d /etc/debsig/policies/AC2D62742012EA22 /usr/share/debsig/keyrings/AC2D62742012EA22
    curl -fsSL --proto '=https' --tlsv1.2 -o /etc/debsig/policies/AC2D62742012EA22/1password.pol https://downloads.1password.com/linux/debian/debsig/1password.pol
    install -m 0644 "$key" /usr/share/debsig/keyrings/AC2D62742012EA22/debsig.gpg
    rm -rf "$work"
  fi
  apt-get update -q >/dev/null </dev/null
  apt-get install -y -q 1password-cli >/dev/null </dev/null
  say "$(op --version | sed 's/^/1Password CLI /')"
}

install_host() {
  local manifest="$1" heartbeat="$2"
  shift 2
  install -m 0755 -o root -g root "$HOST_DIR/load-secrets.sh" "$LIB/"
  install -m 0644 -o root -g root "$HOST_DIR/heartbeat.mjs" "$LIB/"
  [ $# -eq 0 ] || install -m 0644 -o root -g root "$@" "$LIB/"
  install -m 0600 -o root -g root "$manifest" "$ETC/secrets.manifest"
  node --no-warnings --input-type=module -e 'const { readConfig } = await import(process.argv[2]); const { readFileSync } = await import("node:fs"); readConfig(JSON.parse(readFileSync(process.argv[1], "utf8")));' "$heartbeat" "$HOST_DIR/heartbeat.mjs" \
    || die "the heartbeat config $heartbeat does not pass its check"
  install -m 0644 -o root -g root "$heartbeat" "$ETC/heartbeat.json"
  install -m 0644 -o root -g root "$HOST_DIR"/systemd/crow-* /etc/systemd/system/
}

host_start() {
  local u
  systemctl daemon-reload
  systemctl enable --quiet crow-secrets.service crow-heartbeat.timer "$@"
  if [ ! -s "$ETC/op-token" ]; then
    say "installed, not started. Missing:"
    say "  - the 1Password service-account token in $ETC/op-token (the machine's runbook)"
    return 0
  fi
  systemctl restart --no-block crow-secrets.service "$@"
  systemctl start crow-heartbeat.timer
  host_ready crow-secrets.service "" 120 || die "the secrets did not load in 120 s, and the loader keeps trying: sudo journalctl -u crow-secrets -n 20"
  for u in "$@"; do systemctl start --no-block "$u"; done
  sleep 5
  for u in crow-secrets "$@" crow-heartbeat.timer; do say "${u%.service}: $(systemctl is-active "$u" || true)"; done
  say "logs: sudo journalctl -u 'crow-*' -f"
}

host_ready() {
  local unit="$1" pattern="$2" secs="$3" settle="${4:-180}" i ready=0 id log
  for ((i = 0; i < secs + settle && ready < secs; i++)); do
    if [ -z "$(systemctl show -p Job --value "$unit")" ]; then
      ready=$((ready + 1))
      if [ "$(systemctl is-active "$unit" || true)" = active ]; then
        [ -n "$pattern" ] || return 0
        id="$(systemctl show -p InvocationID --value "$unit")"
        if [ -n "$id" ]; then
          log="$(journalctl -q --no-pager -o cat "_SYSTEMD_INVOCATION_ID=$id" 2>/dev/null || true)"
          if grep -Eq "$pattern" <<< "$log"; then return 0; fi
        fi
      fi
    fi
    sleep 1
  done
  return 1
}

host_stays() {
  local unit="$1" secs="$2" i id
  id="$(systemctl show -p InvocationID --value "$unit")"
  [ -n "$id" ] || return 1
  for ((i = 0; i < secs; i++)); do
    [ "$(systemctl is-active "$unit" || true)" = active ] || return 1
    [ "$(systemctl show -p InvocationID --value "$unit")" = "$id" ] || return 1
    sleep 1
  done
  [ "$(systemctl is-active "$unit" || true)" = active ] && [ "$(systemctl show -p InvocationID --value "$unit")" = "$id" ]
}

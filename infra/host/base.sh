#!/bin/bash
# The shared base of Crow's always-on machines (infra/host, T-659). A machine's install.sh sources this file from a
# holdback checkout at a pinned commit, as root, and calls the functions below. It reads no secret.
#   . <holdback>/infra/host/base.sh
#   host_dirs; ensure_user <name>; install_node <major>; install_op
#   install_host <secrets manifest> <heartbeat config> <refs file>...; host_start <unit>...
[ "$(id -u)" = 0 ] || { echo "base: run as root (sudo)" >&2; exit 1; }
HOST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRV=/srv/crow
LIB=/usr/local/lib/crow
ETC=/etc/crow
APT_SIGNER_FPR=3FEF9748469ADBE15DA7CA80AC2D62742012EA22
export HOME=/root DEBIAN_FRONTEND=noninteractive
die() { printf 'install: %s\n' "$*" >&2; exit 1; }
say() { printf 'install: %s\n' "$*"; }

# The folders every machine has: code in /srv/crow (root, read-only to services), scripts in /usr/local/lib/crow,
# configuration and the token in /etc/crow (traversable, files root-only unless a machine says otherwise).
host_dirs() {
  install -d -m 0755 -o root -g root "$SRV" "$LIB"
  chmod 0755 "$SRV"
  install -d -m 0700 -o root -g root "$SRV/incoming"
  install -d -m 0711 -o root -g root "$ETC"
}

# A service user: no login shell, no password, no sudo, home in /var/lib.
ensure_user() {
  id -u "$1" >/dev/null 2>&1 || useradd --system --user-group --home-dir "/var/lib/$1" --create-home --shell /usr/sbin/nologin "$1"
}

# Node at a major version, from nodejs.org, checked against its SHA-256 list.
install_node() {
  local major="$1" narch work base file
  [[ "$major" =~ ^[0-9]+$ ]] || die "install_node takes a major version"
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
}

# The 1Password command-line tool, from 1Password's signed package repository, its key checked by fingerprint.
install_op() {
  local arch key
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
}

# The shared scripts and units, the machine's secrets manifest, heartbeat config and references files.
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

# Starts the machine, or says what is missing. Each argument is one of the machine's own units.
host_start() {
  local u
  systemctl daemon-reload
  systemctl enable --quiet crow-secrets.service crow-heartbeat.timer "$@"
  if [ ! -s "$ETC/op-token" ]; then
    say "installed, not started. Missing:"
    say "  - the 1Password service-account token in $ETC/op-token (the machine's runbook)"
    return 0
  fi
  systemctl restart crow-secrets.service || die "the secrets did not load: sudo journalctl -u crow-secrets -n 20"
  systemctl restart "$@"
  systemctl start crow-heartbeat.timer
  sleep 5
  for u in crow-secrets "$@" crow-heartbeat.timer; do say "${u%.service}: $(systemctl is-active "$u" || true)"; done
  say "logs: journalctl -u 'crow-*' -f"
}

#!/bin/bash
# Installs the always-on runner on a throwaway Ubuntu machine with systemd (the CI runner) and checks it (T-659).
# It stands in for what CI cannot have: a stub op returns test values, a stub Slack app logs a connected socket,
# and a test agent folder pins the public vault client. Run as root on a machine you will throw away:
#   sudo bash infra/runner/ci-test.sh <holdback commit>
set -euo pipefail
sha="${1:?holdback commit}"
HERE="$(cd "$(dirname "$0")" && pwd)"
VAULT_COMMIT=b5322272a8a727829a02a55616be6442702430b6
IN=/srv/crow/incoming
dump() { journalctl -u crow-heartbeat -u crow-secrets -u crow-slack -u crow-procure-resume -n 60 --no-pager -o short-iso 2>/dev/null | grep -v 'CITEST' || true; }
fail() { printf 'ci-test: FAIL: %s\n' "$*" >&2; exit 1; }
on_exit() { local rc=$?; [ "$rc" = 0 ] || { echo "ci-test: stopped with status $rc; the services' last log lines:" >&2; dump; }; }
trap on_exit EXIT
ok() { printf 'ci-test: ok: %s\n' "$*"; }

# The uploads deploy.sh would make, with test stand-ins.
install -d -m 0700 "$IN"
work="$(mktemp -d)"
mkdir -p "$work/app/src" "$work/agent" "$work/vault/out/Probe.sol"
cat > "$work/app/src/main.ts" <<'EOF'
const log = (l: string) => console.error(`${new Date().toISOString()} ${l}`);
const bad = ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN'].filter((k) => !process.env[k]);
if (bad.length) { log(`missing ${bad.join(', ')}`); process.exit(1); }
log("Crow's Slack app started for workspace T0TEST, 1 channel(s)");
log('socket: connected');
setInterval(() => {}, 1 << 30);
EOF
tar -C "$work/app" -cf "$IN/slack-app.tar" .
echo stub > "$IN/slack-app-commit"
echo '{"teamId":"T0TEST","channels":["C0TEST"],"requesters":["U0TEST"],"approvers":["U0TEST"],"folder":"/srv/crow/agent","runner":["sudo","-n","-u","crow-runner","/usr/local/lib/crow/procure.sh"]}' > "$IN/slack-config.json"
printf '{"version":1,"agent":"0x0000000000000000000000000000000000000001","vault":"0x0000000000000000000000000000000000000002","module":"0x0000000000000000000000000000000000000003","chainId":11155111,"rpc":"https://ethereum-sepolia-rpc.publicnode.com","operators":["https://api.crow.direct"],"buyer":{"vendor":"anthropic","model":"claude-opus-5-5"},"classifier":{"vendor":"deepseek","model":"deepseek-v4-pro"},"vaultClient":{"dir":"/Users/someone/vault-client","commit":"%s"}}\n' "$VAULT_COMMIT" > "$work/agent/agent.json"
echo '{"version":1,"vendors":[],"tasks":[]}' > "$work/agent/rules.json"
tar -C "$work/agent" -cf "$IN/agent.tar" .
echo '{"abi":[]}' > "$work/vault/out/Probe.sol/Probe.json"
tar -C "$work/vault" -czf "$IN/vault-out.tgz" out
echo "$VAULT_COMMIT" > "$IN/vault-commit"

# 1. Install without a token: everything is in place and nothing starts.
bash "$HERE/install.sh" --holdback "$sha" | tee "$work/install1.log"
grep -q 'installed, not started' "$work/install1.log" || fail "install started without a token"
grep -q '/etc/crow/op-token' "$work/install1.log" || fail "install did not name the missing token"
ok "install without a token stops and names the token"
for u in crow-runner crow-slack; do
  [ "$(getent passwd "$u" | cut -d: -f7)" = /usr/sbin/nologin ] || fail "$u has a login shell"
  ! sudo -l -U "$u" 2>/dev/null | grep -q '(ALL' || fail "$u has sudo to all"
done
ok "service users have no login shell and no general sudo"
{ systemd-analyze verify /etc/systemd/system/crow-*.service /etc/systemd/system/crow-heartbeat.timer 2>&1 || true; } | { grep 'crow-' || true; } | tee "$work/verify.log"
[ ! -s "$work/verify.log" ] || fail "systemd-analyze verify reported problems"
ok "systemd-analyze verify passes"
[ "$(stat -c '%U %a' /etc/crow/secrets.manifest)" = "root 600" ] || fail "the secrets manifest is not root 0600"
[ "$(stat -c '%U %a' /etc/crow/heartbeat.json)" = "root 644" ] || fail "the heartbeat config is not root 0644"
[ "$(git -C /srv/crow/vault-client rev-parse HEAD)" = "$VAULT_COMMIT" ] || fail "vault client not at the pinned commit"
grep -q '"dir": "/srv/crow/vault-client"' /srv/crow/agent/agent.json || fail "agent.json keeps the Mac path"
sudo -u crow-runner git -C /srv/crow/vault-client status --porcelain --untracked-files=no >/dev/null || fail "crow-runner cannot read the vault client's git state"
ok "vault client pinned and readable by crow-runner"

# 2. A stub op ahead of the real one on systemd's PATH, and a token: the services start.
cat > /usr/local/sbin/op <<'EOF'
#!/bin/bash
[ -n "${OP_SERVICE_ACCOUNT_TOKEN:-}" ] || exit 9
case "$1 ${2:-}" in
  "read --no-newline") case "$3" in
      op://crow-runner/runner-sepolia-rpc/credential) exit 1 ;;
      op://crow-runner/*) printf 'CITESTVALUE-%s' "$(basename "$(dirname "$3")")" ;;
      *) exit 1 ;; esac ;;
  "document get") out=""; while [ $# -gt 0 ]; do [ "$1" = --out-file ] && out="$2"; shift; done
    printf '{"privateKey":"0xCITESTVALUE"}' > "$out" ;;
  *) exit 2 ;;
esac
EOF
chmod 0755 /usr/local/sbin/op
install -m 0600 /dev/null /etc/crow/op-token
echo ops_CITESTTOKEN > /etc/crow/op-token
mkdir -p /etc/systemd/system/crow-heartbeat.service.d
printf '[Service]\nEnvironment=CROW_HEARTBEAT_MINUTES=0.05\n' > /etc/systemd/system/crow-heartbeat.service.d/ci.conf
bash "$HERE/install.sh" --holdback "$sha" | tee "$work/install2.log"
for u in crow-secrets crow-slack; do [ "$(systemctl is-active "$u")" = active ] || { journalctl -u "$u" -n 30 --no-pager; fail "$u is not active"; }; done
ok "crow-secrets and crow-slack are active"

# 3. Who can read what.
[ "$(stat -c '%U %a' /run/crow/slack.env)" = "root 400" ] || fail "slack.env is not root 0400"
[ "$(stat -c '%U %a' /run/crow/runner/runner.env)" = "crow-runner 400" ] || fail "runner.env is not crow-runner 0400"
for f in agent-key.json deal-key.json gas-key.json; do
  [ "$(stat -c '%U %a' "/run/crow/runner/keys/$f")" = "crow-runner 400" ] || fail "$f is not crow-runner 0400"
  sudo -u crow-runner cat "/srv/crow/agent/$f" >/dev/null || fail "crow-runner cannot read $f through the agent folder"
done
sudo -u crow-slack cat /run/crow/runner/runner.env >/dev/null 2>&1 && fail "crow-slack can read the runner's keys"
sudo -u crow-slack cat /run/crow/runner/keys/agent-key.json >/dev/null 2>&1 && fail "crow-slack can read the agent key"
sudo -u crow-slack cat /srv/crow/agent/rules.json >/dev/null 2>&1 && fail "crow-slack can read the agent folder"
sudo -u crow-slack cat /etc/crow/op-token >/dev/null 2>&1 && fail "crow-slack can read the 1Password token"
sudo -u crow-runner cat /etc/crow/op-token >/dev/null 2>&1 && fail "crow-runner can read the 1Password token"
sudo -u crow-runner cat /run/crow/slack.env >/dev/null 2>&1 && fail "crow-runner can read the Slack tokens"
pid="$(systemctl show -p MainPID --value crow-slack)"
tr '\0' '\n' < "/proc/$pid/environ" | grep -q '^SLACK_BOT_TOKEN=CITESTVALUE-runner-slack-bot$' || fail "the Slack app did not get its token"
tr '\0' '\n' < "/proc/$pid/environ" | grep -q HOLDBACK_AGENT && fail "the Slack app got the runner's model keys"
ok "each user reads only its own secrets"

# 4. The bridge: the Slack app's user reaches the runner's job commands, and nothing else.
out="$(sudo -u crow-slack sudo -n -u crow-runner /usr/local/lib/crow/procure.sh show /srv/crow/agent nojob status 2>&1 || true)"
echo "$out" | grep -q 'only the agent folder\|not loaded\|not permitted\|password is required' && fail "the bridge refused a job command: $out"
sudo -u crow-slack sudo -n -u crow-runner /usr/local/lib/crow/procure.sh setup /tmp/x >/dev/null 2>&1 && fail "the bridge ran setup"
sudo -u crow-slack sudo -n -u crow-runner /bin/cat /run/crow/runner/runner.env >/dev/null 2>&1 && fail "the Slack app's user can run any command as crow-runner"
sudo -u crow-slack sudo -n -u crow-runner CROW_AGENT=/tmp /usr/local/lib/crow/procure.sh show /tmp x status >/dev/null 2>&1 && fail "the Slack app's user can set the wrapper's variables"
ok "the bridge takes only job commands on the agent folder"

# 5. The heartbeat: quiet while everything runs; an alert in the journal when the Slack app stays down.
echo "ci-test: the heartbeat's sandbox, reading a unit's state:"
systemd-run --quiet --wait --pipe --collect -p DynamicUser=yes -p SupplementaryGroups=systemd-journal -p ProtectSystem=strict -p NoNewPrivileges=yes systemctl show crow-secrets.service --timestamp=unix -p ActiveState,ActiveEnterTimestamp 2>&1 || echo "ci-test: (status $?)"
systemctl start crow-heartbeat.service
journalctl -u crow-heartbeat --no-pager -o cat | grep -q 'down:' && fail "the heartbeat alerted while everything ran"
systemctl stop crow-slack
systemctl start crow-heartbeat.service; sleep 4; systemctl start crow-heartbeat.service
journalctl -u crow-heartbeat --no-pager -o cat | grep -q "down: • Crow's Slack app is not running" || { journalctl -u crow-heartbeat --no-pager -n 20; fail "the heartbeat did not alert"; }
systemctl start crow-slack; sleep 3
systemctl start crow-heartbeat.service
journalctl -u crow-heartbeat --no-pager -o cat | grep -q 'back: every watched service runs' || fail "the heartbeat did not say it was back"
ok "heartbeat alerts after the set minutes and says when it is back"

# 6. No secret in the journal; stopping the loader removes every secret from memory.
journalctl --no-pager -o cat | grep -q 'CITESTVALUE\|CITESTTOKEN' && fail "a secret reached the journal"
ok "no secret in the journal"
systemctl stop crow-secrets
[ ! -e /run/crow ] || fail "/run/crow is still there after stopping crow-secrets"
[ "$(systemctl is-active crow-slack || true)" != active ] || fail "the Slack app runs without its secrets"
ok "stopping crow-secrets removes /run/crow and stops the Slack app"
rm -f /usr/local/sbin/op
echo "ci-test: all checks passed"

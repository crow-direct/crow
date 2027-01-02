#!/bin/bash
set -euo pipefail
sha="${1:?holdback commit}"
HERE="$(cd "$(dirname "$0")" && pwd)"
VAULT_COMMIT=b5322272a8a727829a02a55616be6442702430b6
IN=/srv/crow/incoming
dump() { journalctl -u crow-heartbeat -u crow-secrets -u crow-slack -u 'crow-procure-resume*' -n 60 --no-pager -o short-iso 2>/dev/null | grep -v 'CITEST' || true; }
fail() { printf 'ci-test: FAIL: %s\n' "$*" >&2; exit 1; }
on_exit() { local rc=$?; [ "$rc" = 0 ] || { echo "ci-test: stopped with status $rc; the services' last log lines:" >&2; dump; }; }
trap on_exit EXIT
ok() { printf 'ci-test: ok: %s\n' "$*"; }
checkout="$(git -c safe.directory='*' -C "$HERE" rev-parse HEAD)"
[ "$checkout" = "$sha" ] || fail "this checkout is at $checkout, but install.sh installs holdback at $sha and sources its base.sh from there: check out $sha"

install -d -m 0700 "$IN"
work="$(mktemp -d)"
mkdir -p "$work/app/src" "$work/agent" "$work/vault/out/Probe.sol"
cat > "$work/app/src/main.ts" <<'EOF'
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
const log = (l: string) => console.error(`${new Date().toISOString()} ${l}`);
const bad = ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN'].filter((k) => !process.env[k]);
if (bad.length) { log(`missing ${bad.join(', ')}`); process.exit(1); }
log("Crow's Slack app started for workspace T0TEST, 1 channel(s)");
const bridge = (a: string[]) => spawnSync('sudo', ['-n', '-u', 'crow-runner', '/usr/local/lib/crow/procure.sh', ...a], { encoding: 'utf8' });
for (const d of ['/tmp/p', '/dev/shm/p']) {
  try { mkdirSync(d, { recursive: true }); writeFileSync(`${d}/job.json`, JSON.stringify({ workFile: '/run/crow/runner/keys/agent-key.json' })); } catch (e) { log(`probe could not plant ${d}: ${(e as Error).message}`); }
  const r = bridge(['show', '/srv/crow/agent', `../../../..${d}`, 'work']);
  log(`probe traversal ${d}: exit ${r.status} ${/CITESTVALUE/.test(`${r.stdout}${r.stderr}`) ? 'LEAKED' : 'nothing read'}`);
}
const s = bridge(['show', '/srv/crow/agent', 'nojob', 'status']);
log(`probe show: exit ${s.status}`);
const c = spawnSync('crontab', ['-l'], { encoding: 'utf8' });
log(`probe crontab: ${/not allowed/.test(c.stderr) ? 'not allowed' : `allowed (exit ${c.status})`}`);
log('socket: connected');
setInterval(() => {}, 1 << 30);
EOF
tar -C "$work/app" -cf "$IN/slack-app.tar" .
echo stub > "$IN/slack-app-commit"
echo '{"teamId":"T0TEST","channels":["C0TEST"],"requesters":["U0TEST"],"approvers":["U0TEST"],"folder":"/srv/crow/agent","runner":["sudo","-n","-u","crow-runner","/usr/local/lib/crow/procure.sh"],"owner":{"dir":"/srv/crow/agents/owner","owners":["U0TEST"],"command":["sudo","-n","-u","crow-runner","/usr/local/lib/crow/owner.sh"],"wallets":["0x0000000000000000000000000000000000000004"]}}' > "$IN/slack-config.json"
cp "$IN/slack-config.json" "$work/slack-config.json"
printf '{"version":1,"agent":"0x0000000000000000000000000000000000000001","vault":"0x0000000000000000000000000000000000000002","module":"0x0000000000000000000000000000000000000003","chainId":11155111,"rpc":"https://ethereum-sepolia-rpc.publicnode.com","operators":["https://api.crow.direct"],"buyer":{"vendor":"anthropic","model":"claude-opus-5-5"},"classifier":{"vendor":"deepseek","model":"deepseek-v4-pro"},"vaultClient":{"dir":"/Users/someone/vault-client","commit":"%s"}}\n' "$VAULT_COMMIT" > "$work/agent/agent.json"
echo '{"version":1,"vendors":[],"tasks":[]}' > "$work/agent/rules.json"
tar -C "$work/agent" -cf "$IN/agent.tar" .
mkdir "$work/staged"
echo '{"version":1,"vendors":[],"tasks":[]}' > "$work/staged/with-lab.json"
tar -C "$work/staged" -cf "$IN/staged.tar" .
echo '{"abi":[]}' > "$work/vault/out/Probe.sol/Probe.json"
tar -C "$work/vault" -czf "$IN/vault-out.tgz" out
echo "$VAULT_COMMIT" > "$IN/vault-commit"

install -d -m 0700 /srv/crow/agent/jobs
echo '{"old":true}' > /srv/crow/agent/jobs/old.json
bash -s -- --holdback "$sha" < "$HERE/install.sh" | tee "$work/install1.log"
grep -q 'installed, not started' "$work/install1.log" || fail "install started without a token"
grep -q '/etc/crow/op-token' "$work/install1.log" || fail "install did not name the missing token"
ok "install without a token stops and names the token"
[ -L /srv/crow/agent ] && [ "$(readlink -f /srv/crow/agent)" = /srv/crow/agents/initial ] || fail "/srv/crow/agent does not link to /srv/crow/agents/initial"
[ -f /srv/crow/agents/initial/jobs/old.json ] || fail "the old agent folder's jobs did not move to /srv/crow/agents/initial"
[ "$(stat -c '%U %a' /srv/crow/agents)" = "crow-runner 700" ] || fail "/srv/crow/agents is not crow-runner 0700"
[ "$(stat -c '%U %G %a' /srv/crow/agents/owner)" = "root crow-runner 750" ] || fail "the owner folder is not root:crow-runner 0750"
[ "$(stat -c '%U %G %a' /srv/crow/agents/owner/owner.json)" = "root crow-runner 640" ] || fail "owner.json is not root:crow-runner 0640"
node -e 'const o = JSON.parse(require("fs").readFileSync("/srv/crow/agents/owner/owner.json", "utf8")); if (o.key !== undefined || o.approve?.base !== "https://approve.crow.direct" || o.passkeyOnly !== true || o.agentLink !== "/srv/crow/agents/current" || o.vault !== "0x0000000000000000000000000000000000000002") process.exit(3);' || fail "owner.json holds a key, or misses approve.base, passkeyOnly, the agent link or the vault"
ok "the agent folder moved into /srv/crow/agents, and owner.json holds no key and allows only a passkey vault"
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
sudo -u crow-runner env HOLDBACK_ROOT=/srv/crow/holdback /usr/local/bin/node --no-warnings --input-type=module -e '
const h = await import("/srv/crow/vault-client/client/holdback.ts");
h.holdbackRoot(); await h.encode(); await h.chains(); await h.viem();
await import("/srv/crow/holdback/packages/core/dist/index.js");
await import("/srv/crow/holdback/packages/core/dist/crypto/index.js");
await import("/srv/crow/holdback/tools/procure/procure.ts");' || fail "crow-runner cannot load holdback's built packages through the vault client"
ok "holdback is built: the vault client and the runner load as crow-runner"
for u in crow-runner crow-slack; do
  out="$(sudo -u "$u" crontab -l 2>&1 || true)"
  echo "$out" | grep -q 'not allowed' || fail "$u may use cron: $out"
done
ok "the service users may not use cron"
if command -v cloud-init >/dev/null 2>&1; then
  cloud-init schema --config-file "$HERE/../host/cloud-init.yaml" >/dev/null || fail "cloud-init.yaml does not pass cloud-init's schema"
  ok "cloud-init.yaml passes cloud-init's schema"
else
  echo "ci-test: cloud-init is not on this runner, so its schema was not checked"
fi

cat > /usr/local/sbin/op <<'EOF'
#!/bin/bash
[ -n "${OP_SERVICE_ACCOUNT_TOKEN:-}" ] || exit 9
[ ! -e /var/tmp/crow-op-fail-once ] || { rm -f /var/tmp/crow-op-fail-once; exit 1; }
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
mkdir -p /etc/systemd/system/crow-procure-resume@.service.d
printf '[Service]\nExecStart=\nExecStart=/bin/sleep infinity\n' > /etc/systemd/system/crow-procure-resume@.service.d/ci.conf
printf '[Service]\nExecStart=/bin/sleep infinity\n[Install]\nWantedBy=multi-user.target\n' > /etc/systemd/system/crow-procure-resume.service
systemctl daemon-reload
systemctl enable --now --quiet crow-procure-resume.service
touch /var/tmp/crow-op-fail-once
[ -z "$(ls -A "$IN")" ] || fail "the first install left its uploads behind"
bash -s -- --holdback "$sha" < "$HERE/install.sh" | tee "$work/install2.log"
[ ! -e /etc/systemd/system/crow-procure-resume.service ] || fail "install left the single resume unit of an older server"
[ "$(systemctl is-active crow-procure-resume.service || true)" != active ] || fail "the single resume unit of an older server still runs after install"
[ ! -e /etc/systemd/system/multi-user.target.wants/crow-procure-resume.service ] || fail "the single resume unit of an older server still starts at boot"
ok "install stops, disables and removes the single resume unit of an older server"
for u in crow-secrets crow-slack; do [ "$(systemctl is-active "$u")" = active ] || { journalctl -u "$u" -n 30 --no-pager; fail "$u is not active"; }; done
journalctl -u crow-secrets --no-pager -o cat | grep -q 'trying again in 10 s' || fail "the loader did not try again after a failed read"
grep -q "Crow's Slack app is connected to Slack" "$work/install2.log" || fail "install did not wait for the Slack app's socket"
ok "a failed first read is retried, and install waits until the Slack app is connected"
cmp "$work/slack-config.json" /etc/crow/slack-config.json || fail "an install with no upload changed the Slack settings"
grep -q 0x0000000000000000000000000000000000000004 /srv/crow/agents/owner/owner.json || fail "an install with no upload dropped the registered owner"
[ -f /srv/crow/vault-client/out/Probe.sol/Probe.json ] || fail "an install with no upload dropped the vault client build"
[ -f /srv/crow/agents/owner/staged/with-lab.json ] || fail "an install with no upload dropped the staged rules"
ok "an install with no upload keeps the server's Slack settings, vault changes included, its vault client build and its staged rules"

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

out="$(sudo -u crow-slack sudo -n -u crow-runner /usr/local/lib/crow/procure.sh show /srv/crow/agent nojob status 2>&1 || true)"
echo "$out" | grep -q 'only the agent folder\|not loaded\|not permitted\|password is required' && fail "the bridge refused a job command: $out"
sudo -u crow-slack sudo -n -u crow-runner /usr/local/lib/crow/procure.sh setup /tmp/x >/dev/null 2>&1 && fail "the bridge ran setup"
sudo -u crow-slack sudo -n -u crow-runner /bin/cat /run/crow/runner/runner.env >/dev/null 2>&1 && fail "the Slack app's user can run any command as crow-runner"
sudo -u crow-slack sudo -n -u crow-runner CROW_AGENT=/tmp /usr/local/lib/crow/procure.sh show /tmp x status >/dev/null 2>&1 && fail "the Slack app's user can set the wrapper's variables"
out="$(echo '{}' | sudo -u crow-slack sudo -n -u crow-runner /usr/local/lib/crow/procure.sh refund /srv/crow/agent nojob - 2>&1 || true)"
echo "$out" | grep -q 'refund takes\|only the agent folder\|not permitted\|password is required' && fail "the bridge refused the refund shape: $out"
for line in "refund /srv/crow/agent nojob" "refund /srv/crow/agent ../nojob -" "refund /srv/crow/agent nojob - extra" "refund /srv/crow/agent nojob file.json" "refund /tmp nojob -"; do
  read -r -a args <<< "$line"
  rc=0; sudo -u crow-slack sudo -n -u crow-runner /usr/local/lib/crow/procure.sh "${args[@]}" </dev/null >/dev/null 2>&1 || rc=$?
  [ "$rc" = 2 ] || fail "the bridge did not refuse: $line (exit $rc)"
done
ok "the bridge takes only job commands on the agent folder"
owner_as_slack() { sudo -u crow-slack sudo -n -u crow-runner /usr/local/lib/crow/owner.sh "$@"; }
out="$(timeout 120 sudo -u crow-slack sudo -n -u crow-runner /usr/local/lib/crow/owner.sh show /srv/crow/agents/owner 2>&1 || true)"
echo "$out" | grep -q '^owner.sh: \|not permitted\|password is required' && fail "the owner wrapper refused show: $out"
O=/srv/crow/agents/owner
H="0x$(printf 'ab%.0s' $(seq 32))"
refuse=("request $O $H slack:T0TEST:U0TEST" "sign $O $H" "watch $O" "status $O $H" "show /tmp" "plan $O seller \$(id)" "adopt $O /tmp/agent-00000000" "adopt $O /srv/crow/agents/initial" "setup $O 2.5 500 2000 2000 30" "setup $O 250 500 2000 2000 30" "cancel-setup $O x" "fund $O 1044.5 1765086400" "fund $O 1044 soon" "adopt-vault $O /tmp/agent-00000000" "adopt-vault $O /srv/crow/agents/initial" "adopt-vault $O /srv/crow/agents/agent-00000000 0x0000000000000000000000000000000000000001" "adopt-vault $O /srv/crow/agents/agent-00000000 --seen 0x0000000000000000000000000000000000000001" "vault-lookup $O /srv/crow/agents/agent-00000000")
for line in "${refuse[@]}"; do
  read -r -a args <<< "$line"
  rc=0; owner_as_slack "${args[@]}" >/dev/null 2>&1 || rc=$?
  [ "$rc" = 2 ] || fail "the owner wrapper did not refuse: $line (exit $rc)"
done
sudo -u crow-slack sudo -n -u crow-runner CROW_AGENTS=/tmp /usr/local/lib/crow/owner.sh show /tmp/owner >/dev/null 2>&1 && fail "the Slack app's user can set the owner wrapper's variables"
sudo -u crow-slack sudo -n -u crow-runner /usr/local/bin/node /srv/crow/holdback/tools/procure/owner.ts show /srv/crow/agents/owner >/dev/null 2>&1 && fail "the Slack app's user can run owner.ts without the wrapper"
sudo -u crow-slack ls /srv/crow/agents >/dev/null 2>&1 && fail "crow-slack can list /srv/crow/agents"
sudo -u crow-slack cat /srv/crow/agents/owner/owner.json >/dev/null 2>&1 && fail "crow-slack can read owner.json"
sudo -u crow-runner cat /srv/crow/agents/owner/owner.json >/dev/null || fail "crow-runner cannot read owner.json"
sudo -u crow-runner sh -c 'echo x >> /srv/crow/agents/owner/owner.json' 2>/dev/null && fail "crow-runner can change owner.json"
sudo -u crow-runner sh -c 'echo x > /srv/crow/agents/owner/new.json' 2>/dev/null && fail "crow-runner can write into the owner folder"
[ "$(stat -c '%U %G %a' /srv/crow/agents/owner/staged /srv/crow/agents/owner/staged/with-lab.json | tr '\n' ' ')" = "root crow-runner 750 root crow-runner 640 " ] || fail "the staged rules are not root:crow-runner, 0750 and 0640"
sudo -u crow-runner cat /srv/crow/agents/owner/staged/with-lab.json >/dev/null || fail "crow-runner cannot read the staged rules"
sudo -u crow-runner sh -c 'echo x >> /srv/crow/agents/owner/staged/with-lab.json' 2>/dev/null && fail "crow-runner can change a staged rules file"
sudo -u crow-runner sh -c 'echo x > /srv/crow/agents/owner/staged/evil.json' 2>/dev/null && fail "crow-runner can add a staged rules file"
sudo -u crow-runner sh -c 'mkdir /srv/crow/agents/.agent-0000bbbb.setup-ci && mv /srv/crow/agents/.agent-0000bbbb.setup-ci /srv/crow/agents/agent-0000bbbb && echo "{}" > /srv/crow/agents/agent-0000bbbb/.planned && rm -r /srv/crow/agents/agent-0000bbbb' || fail "crow-runner cannot build an agent folder and its .planned mark in /srv/crow/agents"
ok "the owner wrapper takes only show, plan, adopt, setup and adopt-vault on the owner folder, and the Slack app's user reads nothing in it"
slack_log() { journalctl --no-pager -o cat "_SYSTEMD_INVOCATION_ID=$(systemctl show -p InvocationID --value crow-slack)"; }
for d in /tmp/p /dev/shm/p; do
  slack_log | grep -q "probe traversal $d: exit 2 nothing read" || { slack_log | grep probe; fail "the bridge did not refuse a job path through $d from inside the Slack service"; }
done
slack_log | grep -Eq 'probe show: exit (0|4)$' || { slack_log | grep probe; fail "the bridge refused a job command from inside the Slack service"; }
slack_log | grep -q 'probe crontab: not allowed' || { slack_log | grep probe; fail "the Slack service may use cron"; }
ok "inside the Slack service: no path out of the job folders, job commands run, no cron"
main_started() { systemctl show -p ExecMainStartTimestampMonotonic --value crow-procure-resume@main.service; }
[ "$(systemctl is-active crow-procure-resume@main.service || true)" = active ] || fail "the Slack app's start did not start the resume run"
before="$(main_started)"
systemctl restart crow-slack; sleep 3
[ "$(main_started)" = "$before" ] || fail "restarting the Slack app restarted the resume run that was still running"
id="$(systemctl show -p InvocationID --value crow-slack)"
[ -n "$id" ] && [ "$(systemctl is-active "crow-procure-resume@$id.service" || true)" = active ] || { systemctl list-units --all --no-pager 'crow-procure-resume*'; fail "restarting the Slack app while a resume run ran started no second resume run"; }
systemctl stop crow-procure-resume@main.service
systemctl restart crow-slack; sleep 3
[ "$(systemctl is-active crow-procure-resume@main.service || true)" = active ] || fail "restarting the Slack app with no resume run running did not start one"
ok "every start of the Slack app starts a resume run, also while an earlier one still runs"

systemctl reset-failed 'crow-procure-resume@*' || true
systemctl start crow-heartbeat.service; sleep 4; systemctl start crow-heartbeat.service
journalctl -u crow-heartbeat --no-pager -o cat | grep -q 'down:' && { journalctl -u crow-heartbeat --no-pager -n 20; fail "the heartbeat alerted while everything ran"; }
systemctl stop crow-slack
systemctl start crow-heartbeat.service; sleep 4; systemctl start crow-heartbeat.service
journalctl -u crow-heartbeat --no-pager -o cat | grep -q "down: • Crow's Slack app is not running" || { journalctl -u crow-heartbeat --no-pager -n 20; fail "the heartbeat did not alert"; }
systemctl start crow-slack; sleep 3
systemctl start crow-heartbeat.service
journalctl -u crow-heartbeat --no-pager -o cat | grep -q 'back: every watched service runs' || fail "the heartbeat did not say it was back"
ok "heartbeat alerts after the set minutes and says when it is back"
[ "$(systemctl show -p TimeoutStartUSec --value crow-heartbeat.service)" = "1min 30s" ] || fail "a heartbeat run has no 90 s limit"
mkdir -p /etc/systemd/system/crow-heartbeat.timer.d
cat > /etc/systemd/system/crow-heartbeat.service.d/hang.conf <<'EOF'
[Service]
TimeoutStartSec=5
ExecStart=
ExecStart=/bin/sh -c 'if [ -e "$$STATE_DIRECTORY/hung" ]; then exec /usr/local/bin/node --no-warnings /usr/local/lib/crow/heartbeat.mjs; fi; touch "$$STATE_DIRECTORY/hung"; exec sleep infinity'
EOF
printf '[Timer]\nOnBootSec=\nOnUnitActiveSec=\nOnUnitActiveSec=10s\nAccuracySec=1s\n' > /etc/systemd/system/crow-heartbeat.timer.d/ci.conf
systemctl stop crow-heartbeat.timer
systemctl daemon-reload
hung_at="$(date +%s)"
systemctl start crow-heartbeat.timer
stopped=""; again=""
for _ in $(seq 1 60); do
  result="$(systemctl show -p Result --value crow-heartbeat.service)"
  [ "$result" = timeout ] && stopped=yes
  if [ -n "$stopped" ] && [ "$result" = success ] && [ "$(systemctl is-active crow-heartbeat.service || true)" = inactive ]; then again=yes; break; fi
  sleep 0.5
done
[ -n "$stopped" ] || { journalctl -u crow-heartbeat --since "@$hung_at" --no-pager; fail "systemd did not stop a hung heartbeat run"; }
[ -n "$again" ] || { journalctl -u crow-heartbeat --since "@$hung_at" --no-pager; fail "the timer did not start the heartbeat again after a hung run"; }
rm -r /etc/systemd/system/crow-heartbeat.service.d/hang.conf /etc/systemd/system/crow-heartbeat.timer.d
systemctl daemon-reload
systemctl restart crow-heartbeat.timer
ok "systemd stops a hung heartbeat run, and the timer starts the next one"

journalctl --no-pager -o cat | grep -q 'CITESTVALUE\|CITESTTOKEN' && fail "a secret reached the journal"
systemd-run --quiet --wait --pipe --collect -p CapabilityBoundingSet= -p 'InaccessiblePaths=-/etc/crow/op-token -/run/crow' cat /etc/crow/op-token >/dev/null 2>&1 && fail "the heartbeat's sandbox can read the 1Password token"
ok "no secret in the journal"
A=/srv/crow/agents
install -d -m 0700 -o crow-runner -g crow-runner "$A/agent-0000aaaa"
cp "$A/initial/agent.json" "$A/initial/rules.json" "$A/agent-0000aaaa/"
printf '{"privateKey":"0xCITESTADOPTED"}' > "$A/agent-0000aaaa/agent-key.json"
chown crow-runner:crow-runner "$A/agent-0000aaaa"/*; chmod 0600 "$A/agent-0000aaaa"/*
sudo -u crow-runner ln -sfn "$A/agent-0000aaaa" "$A/current.next"
sudo -u crow-runner mv -T "$A/current.next" "$A/current"
sudo -u crow-slack cat "$A/agent-0000aaaa/agent-key.json" >/dev/null 2>&1 && fail "crow-slack can read an adopted agent key"
sudo -u crow-runner cat /srv/crow/agent/agent-key.json | grep -q CITESTADOPTED || fail "the runner does not reach the adopted agent key through /srv/crow/agent"
bash -s -- --holdback "$sha" < "$HERE/install.sh" > "$work/install3.log" 2>&1 || { cat "$work/install3.log"; fail "install failed after an adoption"; }
[ "$(readlink "$A/current")" = "$A/agent-0000aaaa" ] || fail "install moved the agent link back from the adopted folder"
if [ -L "$A/agent-0000aaaa/agent-key.json" ] || ! grep -q CITESTADOPTED "$A/agent-0000aaaa/agent-key.json"; then fail "install replaced the adopted agent key"; fi
[ "$(readlink "$A/initial/agent-key.json")" = /run/crow/runner/keys/agent-key.json ] || fail "the first agent folder lost its link to the key from 1Password"
tar -C "$work/agent" -cf "$IN/agent.tar" .
rc=0; bash -s -- --holdback "$sha" < "$HERE/install.sh" > "$work/install4.log" 2>&1 || rc=$?
if [ "$rc" = 0 ] || ! grep -q 'deploy without --agent' "$work/install4.log"; then cat "$work/install4.log"; fail "install took an agent upload over an adopted agent"; fi
grep -q CITESTADOPTED "$A/agent-0000aaaa/agent-key.json" || fail "a refused agent upload changed the adopted agent key"
ok "an adopted agent key stays on disk through a deploy, and an agent upload over it is refused"
systemctl stop crow-secrets
[ ! -e /run/crow ] || fail "/run/crow is still there after stopping crow-secrets"
[ "$(systemctl is-active crow-slack || true)" != active ] || fail "the Slack app runs without its secrets"
ok "stopping crow-secrets removes /run/crow and stops the Slack app"
rm -f /usr/local/sbin/op /var/tmp/crow-op-fail-once
runbook() { grep -F "$1" "$HERE/README.md" | head -1 | sed "s/^ssh -t crow@\$CROW_RUNNER '//; s/'\$//"; }
hook_cmd="$(runbook 'read -rsp "Webhook address: "')"
watch_cmd="$(runbook 'read -rp "Beat address: "')"
[ -n "$hook_cmd" ] && [ -n "$watch_cmd" ] || fail "the runbook's commands for /etc/crow/alerts.env were not found"
saved_alerts="$(mktemp)"; cp -p /etc/crow/alerts.env "$saved_alerts" 2>/dev/null || rm -f "$saved_alerts"
rm -f /etc/crow/alerts.env
printf 'https://hooks.slack.com/services/T0/B0/first\n' | bash -c "$hook_cmd" >/dev/null
printf 'https://watch.example.test/beat\nCITESTTOKEN-old\n' | bash -c "$watch_cmd" >/dev/null
printf 'https://hooks.slack.com/services/T0/B0/second\n' | bash -c "$hook_cmd" >/dev/null
printf 'https://watch.example.test/beat\nCITESTTOKEN-new\n' | bash -c "$watch_cmd" >/dev/null
want="$(printf 'CROW_ALERTS_WEBHOOK=https://hooks.slack.com/services/T0/B0/second\nCROW_WATCH_URL=https://watch.example.test/beat\nCROW_WATCH_TOKEN=CITESTTOKEN-new')"
[ "$(sort /etc/crow/alerts.env)" = "$(printf '%s\n' "$want" | sort)" ] || { sed 's/=.*/=…/' /etc/crow/alerts.env; fail "the runbook's commands did not keep exactly one line of each setting"; }
[ "$(stat -c '%U %a' /etc/crow/alerts.env)" = "root 600" ] || fail "the runbook's commands left /etc/crow/alerts.env other than root 0600"
rm -f /etc/crow/alerts.env
[ -z "${saved_alerts:-}" ] || [ ! -e "$saved_alerts" ] || mv "$saved_alerts" /etc/crow/alerts.env
ok "the runbook's commands change one setting in /etc/crow/alerts.env and keep the others"
echo "ci-test: all checks passed"

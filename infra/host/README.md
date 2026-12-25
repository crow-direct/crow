# The base of Crow's always-on machines

State: used by two machines: the procurement runner's (`infra/runner`, T-659) and the ops agent's (row N272, repository `crow-direct/ops-agent`, live since 2026-12-02). Each machine is separate: neither can reach the other's keys.

A machine is this base plus its own install script, units and files. The base fixes the choices below, so every machine is set up, secured, watched and updated the same way. Rafa creates the machines and the 1Password service accounts; the sessions never do.

## The fixed choices

| Choice | What every machine does |
| --- | --- |
| Provider and image | A DigitalOcean Droplet, Ubuntu 24.04 LTS, created by Rafa in his own team, never `crow-parties`. Its own tag (such as `crow-runner`), never `party`. No backups or snapshots: they would hold the 1Password token |
| First boot | `cloud-init.yaml`: one admin login `crow` for Rafa's SSH key; no password or root login; ufw allows SSH in and everything out; automatic security updates, with a reboot at 04:30 when one needs it; a persistent journal of up to 1 GB and 90 days. No code and no secret |
| Network | A DigitalOcean cloud firewall allows SSH from Rafa's address only. Outbound is open unless a machine adds its own rules |
| Install and update | One command on Rafa's Mac (`deploy.sh` of the machine). It shows the commits, waits for a typed yes, uploads what the server cannot clone to `/srv/crow/incoming`, and runs the machine's `install.sh` from a pinned commit over SSH. The same command updates after a merge. The server holds no credential for deploys |
| Code | Under `/srv/crow`, owned by root, read-only to the services |
| Services | One system user per service: no login shell, no password, no sudo, no cron or `at` (only root is in `/etc/cron.allow` and `/etc/at.allow`). systemd restarts each 10 s after any stop, and never gives up (`StartLimitIntervalSec=0`). Sandboxing: `ProtectSystem=full`, `ProtectHome=true`, `PrivateTmp=true` and `NoNewPrivileges=true` where no sudo rule is needed |
| Secrets | One 1Password service account per machine, which reads one vault (`crow-<machine>`) and nothing else. `crow-secrets.service` reads them at start into `/run/crow` (memory), as the manifest says, and tries again (10 s, doubling to 5 min) until a read works; the units that require it wait meanwhile. Stopping it removes them, and stops the units that require it. The token itself stays on disk in `/etc/crow/op-token` |
| Heartbeat | `crow-heartbeat.timer`, every minute, posts to `#alerts` (below) |

## Files

- `cloud-init.yaml`: paste it as the Droplet's user data.
- `base.sh`: the machine's `install.sh` sources it from a holdback checkout at a pinned commit, as root.
  - `host_dirs` makes `/srv/crow`, `/usr/local/lib/crow` and `/etc/crow`.
  - `ensure_user <name>` adds a service user.
  - `install_node [pins]` installs the Node release pinned in `node.sha256` (or another pins file) from nodejs.org, checked against the pinned SHA-256. The pins were copied from Node's signed `SHASUMS256.txt.asc`; to update Node, change that file in a reviewed PR.
  - `install_op` installs or updates the 1Password tool from 1Password's apt repository. Only the signing key with the pinned fingerprint goes into the keyring (`pinned_key`).
  - `install_host <manifest> <heartbeat config> <refs files…>` installs the shared scripts and units and the machine's files.
  - `host_start <units…>` starts the machine, or names the missing token. It waits up to 120 s for the secrets, and fails if they did not load.
  - `host_ready <unit> <pattern> <seconds> [settle]` waits until a unit is active and, with a pattern, until its log since this start has a line matching it. The seconds count only while systemd has no job queued for the unit, so an old process that is still stopping, or a start waiting on the secrets, does not use them up; the wait ends after seconds plus settle (default 180 s) in all. A machine's install uses it to fail a deploy that did not come up.
  - `host_stays <unit> <seconds>` passes when the unit's current run stays active for that long: it fails at once if the unit stops or systemd restarts it as a new run. A machine's install calls it after `host_ready` to roll back an app that connects and then crashes.
- `load-secrets.sh` and `systemd/crow-secrets.service`: the secrets loader.
- `heartbeat.mjs`, `systemd/crow-heartbeat.service` and `.timer`: the heartbeat.

Holdback is public, so a machine in another repository clones holdback at a pinned commit and sources `infra/host/base.sh` from it.

## The secrets manifest

`/etc/crow/secrets.manifest` (root, mode 0600) says what to read and where to write it. One line per instruction:

```text
vault crow-runner
dir /run/crow/runner crow-runner
env /usr/local/lib/crow/runner.refs /run/crow/runner/runner.env crow-runner required
env /usr/local/lib/crow/runner.optional.refs /run/crow/runner/runner.env crow-runner optional
doc runner-agent-key /run/crow/runner/keys/agent-key.json crow-runner
```

- **`vault <name>`** comes first. Every reference must name this vault.
- **`dir <path> <owner>`** makes a folder of mode 0700.
- **`env <refs file> <out file> <owner> required|optional`** reads each line of a references file and appends `NAME='value'` to the out file.
  - A references line is `NAME=op://<vault>/<item>/credential`, or plain configuration.
  - A missing or empty item stops the loader when the line says `required`, and is skipped when it says `optional`.
  - Several `env` lines may write to one out file.
  - A value with a quote or a line break is refused.
- **`doc <item> <out file> <owner>`** reads a 1Password document, checks that it is a JSON object of strings (a key file), and writes it.
- **`file <item> <out file> <owner>`** writes a 1Password document's bytes as they are, such as a PEM key. Only an empty document is refused.

Every out file has mode 0400 and the stated owner. A service reads an env file with `EnvironmentFile=` (systemd reads it as root, so the file may stay root-only) or `node --env-file=`. The loader prints item names and counts, never a value. The service-account token sits in `/etc/crow/op-token`, root, mode 0400 or 0600; Rafa writes it there:

```bash
ssh -t crow@<address> 'sudo install -m 600 /dev/null /etc/crow/op-token && sudo nano /etc/crow/op-token'
```

## The heartbeat

`/etc/crow/heartbeat.json` names what to watch:

```json
{
  "role": "runner",
  "units": [{ "unit": "crow-slack.service", "name": "Crow's Slack app", "mustRun": true }],
  "sockets": [{ "unit": "crow-slack.service", "name": "the Slack app's socket", "grep": "socket: ", "up": "socket: connected$", "down": "socket: could not open" }],
  "logs": "sudo journalctl -u crow-slack -n 100"
}
```

- **Units:** a unit with `mustRun` is a problem whenever it is not active. Any other unit is a problem only when it fails, or keeps restarting.
- **Sockets:** the heartbeat reads its unit's log lines since the unit last started, keeps those matching `grep` (journalctl's `-g`), and walks them oldest first: a line matching `up` sets the socket up, a line matching `down` sets it down. The last such line decides, and no such line means down. It reads at most the newest 2,000 matching lines; journalctl prints those newest first (it turns on `--reverse` whenever `--grep` and `--lines` meet), so the heartbeat asks for `--reverse` by name and flips them. `up` is tested before `down` on each line. The patterns run against the whole line, so for JSON log lines write them to match the JSON text.
- **Alerts:** a problem that lasts `CROW_HEARTBEAT_MINUTES` (default 5) posts one message to `#alerts`: `Crow <role> <hostname>: down: • <problem>, for N min`. While it lasts, `still down: …` follows every hour, and at once when another problem has lasted that long. When everything is back, `back: …` follows.
- **The webhook:** `CROW_ALERTS_WEBHOOK` in `/etc/crow/alerts.env` (root, mode 0600). It is kept out of 1Password on purpose, so an alarm still goes out when 1Password access is what failed. Without it, alerts stay in the journal. The file also holds the outside watch's two lines (below), so never empty or replace it. This command changes only the webhook line and keeps the others; paste the address at the prompt, where it does not show:

```bash
ssh -t crow@<address> 'read -rsp "Webhook address: " v && echo && f=/etc/crow/alerts.env && { sudo test -e $f || sudo install -m 600 /dev/null $f; } && sudo sed -i "/^CROW_ALERTS_WEBHOOK=/d" $f && printf "CROW_ALERTS_WEBHOOK=%s\n" "$v" | sudo tee -a $f >/dev/null'
```

**Low gas.** With a `gas` section, the heartbeat also reads the ETH balance of each listed address on the chain `rpc` serves, every `everyMinutes` minutes, in one batched `eth_getBalance` request to `rpc`. It posts one line when an address falls below its `floorWei`, `Crow <role> <hostname>: low gas: <name> 0x1234…abcd holds 0.0123 ETH, below its floor of 0.0200 ETH. Refill it.`, and nothing more while it stays below. After a refill it posts `gas back: …`. A failed read posts nothing and logs one line; the next read comes after the same interval. Balances are public, so it needs no key. List the deal lanes too (`demo.relayer.dealLanes` in discovery): one that stays low means that the funding lane does not fill it (crow#1329).

```json
"gas": { "rpc": "https://…", "everyMinutes": 15, "addresses": [{ "name": "the relayer's funding lane", "address": "0x…", "floorWei": "250000000000000000" }] }
```

**The live service.** With a `service` section, the heartbeat also reads the discovery address of each of Crow's API servers, every `everyMinutes` minutes, and keeps each incident apart from the machine's own `down:` and `back:`.

```json
"service": { "nodes": ["https://api.crow.direct/.well-known/holdback.json", "https://api2.crow.direct/.well-known/holdback.json"], "everyMinutes": 2, "failChecks": 3, "backChecks": 2, "disagreeMinutes": 30, "calmMinutes": 60 }
```

- **No answer:** a check fails on anything but HTTP 200 with Crow's discovery in it, within 10 s and 64 KB. After `failChecks` failed checks in a row, it posts one message that names each failing server, the cause and the time of the first failed check. One good check starts the count again, so a server that fails on and off below that count posts nothing.
- **Behind the chain:** a server whose discovery shows `head.lagSec` above 20 minutes fails the check too, with that age as its cause. When every failing server fails for that reason, the message says the service answers but has fallen behind the chain. A server without the number counts as answering (crow#1376).
- **The servers disagree:** when both answer and name a different build or contract domain for `disagreeMinutes`, it posts one message with both. Both servers read one World, so in a normal deploy they change together. A lasting difference means that one server points at another World.
- **A resend keeps failing** (crow#1329): one message for each deal whose lost step could not be sent again for 5 minutes, with the deal's ID and the last error. The error is one of a few fixed phrases. A server without this field posts nothing.
- **Over:** after `backChecks` good checks in a row, it posts one message with how long the incident lasted. There is no hourly reminder.
- **On and off:** when the same thing fails again within `calmMinutes` of its all-clear, the alert says so, and the next all-clear waits for about `calmMinutes` of good checks in a row. Until then nothing more is posted about it, also when it is down for long. So a service that fails on and off all day posts four messages: the first failure, its all-clear, the second failure and the final recovery.
- **Time from failure to alert:** 4 to about 7.5 minutes with the values above and a timer that runs every 60 to 70 s. An incident that ends before Slack takes its alert stays in the journal only.
- **Deploys:** `tests/infra-host.test.ts` fails when either limit is shorter than what the deploy script allows a normal deploy.
- **One machine only:** give one machine this section, or each incident posts twice.
- **The beat to the outside watch** stays `up` in these incidents, since the machine itself is well.

**When Slack does not take a message,** the heartbeat marks nothing as sent and tries again: at the next run for the machine's own alerts and low gas, at the next check for the live service. If Slack cannot be reached at all, that run stops posting.

**A run that hangs.** systemd stops a run after 90 s (`TimeoutStartSec`), and the timer starts the next one. An alert counts as sent only after Slack took it, so a stopped run loses none. The heartbeat reads at most 64 KB, counted after decompression, of each answer from the API servers and the gas RPC. A larger one fails the check.

**The outside watch.** A server that is off cannot post anything. So with `CROW_WATCH_URL` and `CROW_WATCH_TOKEN` in the same `/etc/crow/alerts.env`, every run of the heartbeat also sends one beat there: an HTTPS `POST` with `Authorization: Bearer <token>` and the body `{"state":"up"}`, or `{"state":"down"}` while an alert is open. It follows no redirect, stops after 10 s, and logs neither value. A watcher outside the machine alerts when the beats stop; Crow runs its own, whose address and setup are in the maintainers' private repository. The token only lets its holder send beats. Without the two lines, nothing is sent. The token is stored only in this file and in the watcher. A lost or leaked token means a new one on both sides, within the watcher's silence limit; the runner's runbook has the steps (`infra/runner/README.md`, "The alert settings").

The heartbeat runs as root with every capability removed, so `systemctl` asks systemd directly rather than over D-Bus, which refuses an unprivileged sandbox on some machines (measured on the CI runner: "Transport endpoint is not connected"). The token file and `/run/crow` are unreachable from its own file system (`InaccessiblePaths`), and the rest is read-only to it but for its state folder. That sandbox is not a boundary: as root on systemd's socket, the heartbeat could start any unit, and so read the token. What keeps it safe is what it runs: `systemctl show`, `journalctl`, a fixed webhook post and a fixed beat, over its own config and log lines it only matches against patterns. From the API servers' answers it keeps only a build hash and a contract domain that match fixed patterns. A check it cannot make becomes an alert, like any problem.

## Testing a machine

A machine's CI job installs it on a fresh `ubuntu-24.04` GitHub runner, which has systemd. A stand-in `op` at `/usr/local/sbin/op` comes before the real one on systemd's path and returns test values. `infra/runner/ci-test.sh` is the pattern: users, `systemd-analyze verify`, who can read which secret, the heartbeat's alert and recovery, no test value in the journal, and stopping `crow-secrets` wiping `/run/crow`.

## Not in the base yet

- **An outbound allowlist.** The ops agent's machine has one (Anthropic, GitHub, Slack): a forward proxy with domain rules, kept in its own repository, because allowlists by address break on content networks. When it becomes a base module, the runner can adopt it.
- **A watcher in this repository.** The heartbeat sends beats to an outside watch (above); the watcher itself is not part of this base.

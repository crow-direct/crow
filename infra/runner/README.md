# Crow's always-on runner

State: live. One server runs @Crow's Slack app and the procurement runner, and each update goes through `deploy.sh`. The build is tested in CI on a fresh Ubuntu 24.04 machine (T-659, row N265). The setup steps below say what to click and what to type to create a new server and its 1Password service account.

The runner puts Crow's Slack app and the procurement runner on a small server, so @Crow answers when the Mac is closed. It is built on the shared machine base in `infra/host` (its README holds the choices every Crow machine shares). No key that can change the vault is on the server. For a vault owned by a passkey, the server plans each change and an owner approves it with Face ID on approve.crow.direct; for a vault owned by a key, the owner key stays on the Mac. Either way, a hijacked Slack account or server can make the agent buy within its limits, and cannot raise them.

## What runs where

| Part | Where | How |
| --- | --- | --- |
| Crow's Slack app | Server, user `crow-slack` | `crow-slack.service`, Socket Mode: no open port. Restarts 10 s after any stop |
| The procurement runner | Server, user `crow-runner` | Started for each job by the Slack app through one sudo rule. Each start of the Slack app starts a resume run, `crow-procure-resume@main.service`, or a second one named after that start while `@main` still runs. It follows deals funded before the restart, in every agent folder |
| Secrets | Server memory (`/run/crow`) | `crow-secrets.service` reads them from 1Password at start. Stopping it removes them |
| Heartbeat | Server | `crow-heartbeat.timer`, every minute. Posts to `#alerts` after 5 min down |
| Owner planning (`owner.ts show`, `plan`, `adopt`) | Server, user `crow-runner`, for a vault owned by a passkey only | Started for each vault change by the Slack app through a second sudo rule (`owner.sh`). It makes the approve.crow.direct link; it never approves |
| The owner key, for a vault owned by a key | Rafa's Mac only | Unchanged: vault changes stay off on the server |
| The vault owners' passkeys | The owners' phones and computers | approve.crow.direct asks for Face ID or Touch ID |

**Separation on the server:**
- The Slack app's user cannot read the agent key, the gas key, the model keys or the 1Password token. It can start only the commands `procure.sh` takes (below) on the one agent folder, each with exactly the arguments the Slack app sends: a job ID with no `/`, a request ID, a Slack identity, a task ID. For vault changes it can start only `owner.ts show`, `plan` and `adopt` on the one owner folder, again in fixed shapes. It cannot record or sign an approval, and it cannot move the runner to an agent folder that no plan made.
- Neither service user may use cron or `at` (`/etc/cron.allow` and `/etc/at.allow` name only root), so a hijacked process does not outlive a stop of its service.
- The runner's user cannot read the Slack tokens or the 1Password token.
- CI checks each of these on every change (`ci-test.sh`).

**The files in this folder:**

| File | What it does |
| --- | --- |
| `deploy.sh` | Runs on the Mac. Uploads the Slack app (`apps/slack-app` at the chosen commit). It uploads a private file only when an option names it: `--config` the rewritten Slack config, `--vault-client` the vault client's ABIs, `--agent` `agent.json` and `rules.json`, and `--staged` every `*.json` in a staged rules folder. The server keeps its own copy of the rest, and the script stops before it changes anything when the server has no copy. Then it runs `install.sh` from holdback at the chosen commit. It never sends a key file |
| `install.sh` | Runs on the server as root, on the base (`infra/host/base.sh`). Running it again with the same inputs changes nothing |
| `server-config.mjs` | Rewrites the Mac's Slack config for the server (the server's runner and folder; vault changes on through `owner.sh` only when the config's owner section says `"server": "passkey"`; the seller half on only when its section names a seller tool's https address in `api`, with the credential from `CROW_SELLER_TOOL_CREDENTIAL`), `agent.json` (the server's vault client folder), and writes the server's `owner.json` from `agent.json` |
| `procure.sh` | The one way into the runner. It takes only the job commands on `/srv/crow/agent` (`run`, `rehearse`, `tasks`, `approve`, `show`, `refund`, `check`, `notices`) and `resume`, each in a fixed argument shape, and gives the runner its model keys from `/run/crow/runner/runner.env` through `node --env-file` |
| `owner.sh` | The one way into owner planning. It takes only `show`, `plan limits\|seller\|pause\|resume`, `adopt <new agent folder>`, `setup <per payment> <per day> <lifetime> <fund> <days>` (whole dollars and days), `adopt-vault <new agent folder> [<vault>]`, `register owner\|bot` and `prune-passkeys` on `/srv/crow/agents/owner`, each in one argument shape. `request`, `sign`, `watch`, `status` and `register-owner` are refused. Every command runs under one lock (`/srv/crow/agents/.owner.lock`, through `flock`), so two asks at once run one after the other |
| `sudoers.crow` | Lets the Slack app's user start `procure.sh` and `owner.sh` as `crow-runner`, and nothing else. `env_reset` stops it from setting the wrapper's variables |
| `secrets.manifest` | What the base's secrets loader reads (the base README explains the format). The Slack tokens go to a root-only file only `crow-slack.service` reads; the model keys and the three key files go to `crow-runner` |
| `slack.refs`, `slack.optional.refs`, `runner.refs`, `runner.optional.refs` | The 1Password references, one item per variable. A missing or empty optional item is skipped: the runner then uses `agent.json`'s public RPC, and the Slack app's seller half posts no buy request. The model key names are those in `tools/duet/providers.ts` (`KEY_ENV`) |
| `heartbeat.json` | What the heartbeat watches: the secrets loader, the Slack app, the first resume run (`@main`), the Slack socket from the app's own log lines, and the gas of the addresses that pay it (below) |
| `systemd/crow-slack.service` | The Slack app over Socket Mode, as `crow-slack`. It cannot use `NoNewPrivileges`, because it reaches the runner through sudo. Each start also starts a resume run: `@main`, or, while `@main` still runs, one named after this start (its invocation ID) |
| `systemd/crow-procure-resume@.service` | One resume run: after a restart, follows each deal funded before it to its end, in the first agent folder and in each adopted one at once (`procure.sh resume /srv/crow/agents`), then exits. Runs overlap safely: each job's lock (`.follow`, `.inbox-wait`, `.funds-wait`) lets one process at a time follow, wait for or fund it, and a later run acts on a job only when its holder has died. The heartbeat watches `@main` |
| `ci-test.sh` | The CI check on a throwaway Ubuntu machine, with a stand-in `op`, Slack app and agent folder |

**Low gas.** The heartbeat reads the Sepolia ETH of each address that pays gas every 15 minutes (the `gas` section of `heartbeat.json`; how it works: `infra/host/README.md`). Those are the relayer's funding lane and its three deal lanes, which both operators share (discovery's `demo.relayer`). The demo adjudicators and the faucet pay no gas: the adjudicators sign and a lane sends, and the faucet mints from the funding lane. So they are not listed.
- **The funding lane's floor** is a typical day at the operators' fee cap: about 8 deals a day at the measured gas per deal (`docs/operations.md`), priced at `SEPOLIA_MAX_FEE_GWEI`'s default of 20 gwei, then rounded up. At today's fees a day costs far less, so the warning comes early.
- **A deal lane's floor** sits below the World's own top-up floor (`LANE_FLOOR` in `apps/demo-cloud/src/world.ts`). The World refills a lane before it gets there, so a deal lane crosses it only when refills have stopped: an empty funding lane, or a stopped World.
- When the relayer key is replaced (`relayer.mjs --replace`), update the addresses in `heartbeat.json` and deploy.

**The live service.** Every 2 minutes the heartbeat also reads the discovery address of https://api.crow.direct and https://api2.crow.direct (the `service` section of `heartbeat.json`; how it works: `infra/host/README.md`). It posts to `#alerts` once when a server stops answering or the two disagree, and once when that is over. What to do then: `docs/operations.md`, "When the live service does not answer".

**The folders on the server:**
- `/srv/crow/agents/` belongs to `crow-runner`, mode 0700. It holds `initial/` (the agent folder `deploy.sh --agent` fills, with its key files linked to `/run/crow`), `owner/` and one `agent-<8 hex digits>/` per seller added from Slack.
- `owner/` holds `owner.json` and `staged/`, which word every passkey link. Install writes them as `root:crow-runner`, folders 0750 and files 0640: the runner reads them and cannot change them, so code running as the runner cannot slip a payee into a staged rules file.
- `/srv/crow/agents/current` links to the agent the runner uses, and `/srv/crow/agent` links to `current`. An approved new seller moves `current`; nothing else does. `plan` marks the folder it makes (`.planned`), `adopt` moves `current` only to a marked folder whose budget is live, and removes the mark, so the runner never moves back to an older agent.
- An install moves an older server's `/srv/crow/agent` folder to `/srv/crow/agents/initial` once, with the Slack app stopped.

**What changes for Rafa:** with a vault owned by a passkey, every vault change starts in `#procurement`: the ops agent, or an owner, asks @Crow ("show limits", "set limits …", "add seller …"), @Crow posts the plan and an "Approve with passkey" button, and an owner approves on the page with Face ID. No bot can approve. With a vault owned by a key, vault changes stay off on the server: make them on the Mac with `tools/procure/owner.ts` (see "Changing the vault" below), and @Crow answers those commands with "Only the vault's listed owners can see or change its limits and sellers. Nothing changed."

## One-time setup: the checklist

Follow it top to bottom; no session is needed. Each step ends with a check, so you know it worked before you go on. The commands name the server `$CROW_RUNNER`; step 3 sets it once on the Mac.

### 1. Make the 1Password vault

- [ ] On 1Password.com, create a vault named `crow-runner`. (The task named it "Runner". The server's references use lower-case vault names, so it is `crow-runner`; the loader refuses any other.)
- [ ] Add these items to it. An "API Credential" item keeps its value in the field `credential`, which is the field the server reads.

| Item | Kind | Value | Where it comes from |
| --- | --- | --- | --- |
| `runner-slack-bot` | API Credential | the bot token, `xoxb-…` | api.slack.com/apps → Crow → OAuth & Permissions → Bot User OAuth Token |
| `runner-slack-app` | API Credential | the app-level token, `xapp-…` | api.slack.com/apps → Crow → Basic Information → App-Level Tokens |
| `runner-anthropic` | API Credential | the buyer model's key | A new key with a monthly spend limit is safer than the Mac's key |
| `runner-deepseek` | API Credential | the classifier's key | As above |
| `runner-sepolia-rpc` | API Credential, optional | a Sepolia RPC address | Leave it out to use the public RPC in `agent.json` |
| `runner-pilot-scan-1-quote` | API Credential, optional | the pilot seller's quote credential | The seller gives it. The runner reads it as `HOLDBACK_AGENT_PILOT_SCAN_1_QUOTE`, the name the seller's quote task gives in `credentialEnv`. Without it, that task asks nothing and says so |
| `runner-seller-tool` | API Credential, optional | the seller tool's approval credential | The seller adapter's `inbox.approveAuth` credential. The Slack app reads it as `CROW_SELLER_TOOL_CREDENTIAL` when the Slack config's `seller.api` names the tool's https address. Without it, the seller half posts no buy request |
| `runner-agent-key` | Document | the agent folder's `agent-key.json` | The commands below |
| `runner-deal-key` | Document | `deal-key.json` | The commands below |
| `runner-gas-key` | Document | `gas-key.json` | The commands below |

- [ ] Make the three documents from the Mac's agent folder, one command each. `op whoami` first shows that the Mac's `op` is signed in to your account. The values never appear on screen:

```bash
op document create ~/escrow/local-only/agent/agent-key.json --vault crow-runner --title runner-agent-key
```

```bash
op document create ~/escrow/local-only/agent/deal-key.json --vault crow-runner --title runner-deal-key
```

```bash
op document create ~/escrow/local-only/agent/gas-key.json --vault crow-runner --title runner-gas-key
```

- [ ] **Check:** the vault lists seven items, plus the RPC and the quote credential when you added them.

### 2. Make the 1Password service account

- [ ] On 1Password.com: Developer → Service Accounts → New. Name it `crow-runner`.
- [ ] Give it **read** access to the vault `crow-runner` only. No other vault, no write access, no other permission.
- [ ] 1Password shows the token once. Save it as an item in your own Private vault. It goes on the server in step 5.
- [ ] **Check:** the service account's page lists one vault, `crow-runner`, with read access.

### 3. Make the Droplet and its firewall

- [ ] In DigitalOcean, switch to your own default team, **not** `crow-parties`, then Create → Droplets:
  - **Region:** Frankfurt (`fra1`).
  - **Image:** Ubuntu 24.04 (LTS) x64.
  - **Size:** Basic, Regular, 1 vCPU, 2 GB RAM (`s-1vcpu-2gb`). About 12 USD a month (guessed from DigitalOcean's price list; the page shows the price).
  - **Authentication:** SSH key, the Mac's public key. No password.
  - **Advanced options → Add initialization scripts (user data):** paste the whole of [`infra/host/cloud-init.yaml`](../host/cloud-init.yaml), from `#cloud-config` to the end.
  - **Backups:** off. Take no snapshots. A backup or snapshot holds `/etc/crow/op-token`, which reads the whole vault.
  - **Hostname:** `crow-runner-1`. **Tags:** `crow-runner`. Never the tag `party` and never a name starting with `party-`: the party tools delete those (`infra/party/README.md`).
- [ ] Networking → Firewalls → Create Firewall, named `crow-runner`:
  - **Inbound:** one rule, SSH, TCP 22, from your own address only. Delete the default rule that allows every address. When your home address changes, update this rule.
  - **Outbound:** keep the defaults (all).
  - **Apply to Droplets:** the tag `crow-runner`.
- [ ] Wait about 3 minutes for the first boot to finish.
- [ ] Put the Droplet's public IPv4 address (on its page in DigitalOcean) in your shell, so every command below has it. The second line keeps it for new terminal windows:

```bash
export CROW_RUNNER=<the Droplet's address>
```

```bash
echo "export CROW_RUNNER=$CROW_RUNNER" >> ~/.zshrc
```

- [ ] **Check:** this prints `done`. The first time, ssh asks whether to trust the server's key: type `yes` (the firewall lets only your address in, so this first answer is the one to trust). If it says "Permission denied", the Droplet did not get the Mac's key; if it hangs, check the firewall's address.

```bash
ssh crow@$CROW_RUNNER 'cloud-init status --wait'
```

Why not `crow-parties`: that team holds the simulated parties' machines, and the development host's token for it can create, read and delete any machine and read any image in it. Only the party tools' own rule spares machines without the `party` tag, and an image of the runner there would hand that token the vault.

### 4. Install, moving the agent folder

- [ ] Wait until no deal is open: each deal's key store stays in the Mac's agent folder. To check, run the Mac's runner with `resume <agent folder>` (the `runner` command in the Slack settings, then those words). It follows each funded deal to its end and prints "No funded deal to follow." when none is open.
- [ ] Put the private files in `~/escrow/local-only/`, which is not in git: the Slack settings as `slack-config.json`, the agent folder as `agent/`, and a vault client clone as `vault-client/`, at the commit `agent.json` pins, with `forge build` done there. The Slack app comes from `apps/slack-app` at the commit `--ref` names.
- [ ] Run:

```bash
infra/runner/deploy.sh --host $CROW_RUNNER --config ~/escrow/local-only/slack-config.json --vault-client ~/escrow/local-only/vault-client --agent ~/escrow/local-only/agent
```

It prints the commits it will install and asks you to type `yes`. It sends `agent.json` and `rules.json`, never the key files.

- [ ] **Check:** the last lines say "installed, not started" and name the missing `/etc/crow/op-token`. The first install takes about 10 minutes (guessed): it installs Node and the 1Password tool, and builds holdback.

### 5. Put the token on the server

- [ ] Run this, paste the token from step 2, save with Ctrl-O then Enter, quit with Ctrl-X. The file holds this one token and nothing else, so the command empties it first:

```bash
ssh -t crow@$CROW_RUNNER 'sudo install -m 600 /dev/null /etc/crow/op-token && sudo nano /etc/crow/op-token'
```

- [ ] **Check:** this prints `root 600`:

```bash
ssh crow@$CROW_RUNNER sudo stat -c '%U %a' /etc/crow/op-token
```

### 6. Stop the Mac's copy, then start the server

Two copies on one bot token split Slack's messages between them, so the Mac's copy stops first.

- [ ] Stop Crow's Slack app on the Mac: press Ctrl-C in its terminal window, or close the window.
- [ ] Stop the Mac's other agents that use the same gas key, or give the server its own gas key. The gas key is shared.
- [ ] Run the deploy again, with no private file, and type `yes`:

```bash
infra/runner/deploy.sh --host $CROW_RUNNER
```

- [ ] **Check:** it ends with "Crow's Slack app is connected to Slack". If the secrets did not load in 120 s, it stops and says so; the loader keeps trying every few minutes, and its log names the missing item, never a value:

```bash
ssh crow@$CROW_RUNNER sudo journalctl -u crow-secrets -n 30 --no-pager
```

### 7. Check one Slack message

- [ ] With the Mac's copy still stopped, open the Slack app's log in one terminal:

```bash
ssh crow@$CROW_RUNNER sudo journalctl -u crow-slack -f
```

- [ ] **Check:** a line `socket: connected` shows.
- [ ] In the channel, ask @Crow for a small buy, as in the 2026-12-02 rehearsal.
- [ ] **Check:** @Crow answers in the thread, and the log shows the request. Press Ctrl-C to leave the log.

If @Crow does not answer, the server's copy did not get the message: check that no other copy runs on the bot token, then read the log above.

### 8. Alerts (first time only)

- [ ] Create an incoming webhook for `#alerts` in the Slack app's settings (Incoming Webhooks → Add New Webhook).
- [ ] Set it on the server. Paste the webhook address at the prompt; it does not show. The command changes only the `CROW_ALERTS_WEBHOOK` line and keeps every other line ("The alert settings", below):

```bash
ssh -t crow@$CROW_RUNNER 'read -rsp "Webhook address: " v && echo && f=/etc/crow/alerts.env && { sudo test -e $f || sudo install -m 600 /dev/null $f; } && sudo sed -i "/^CROW_ALERTS_WEBHOOK=/d" $f && printf "CROW_ALERTS_WEBHOOK=%s\n" "$v" | sudo tee -a $f >/dev/null'
```

- [ ] **Check:** this prints `root 600` and the names in the file, never a value:

```bash
ssh crow@$CROW_RUNNER "sudo stat -c '%U %a' /etc/crow/alerts.env && sudo cut -d= -f1 /etc/crow/alerts.env"
```

- [ ] **Check:** stop the Slack app for 6 minutes, see `down:` in `#alerts`, start it again, see `back:`:

```bash
ssh crow@$CROW_RUNNER sudo systemctl stop crow-slack
```

```bash
ssh crow@$CROW_RUNNER sudo systemctl start crow-slack
```

- [ ] Run the alert drill (below).

The webhook lives on the server, not in 1Password, so the alarm still works when 1Password access is what broke. Until it exists, alerts go to the heartbeat's log only.

The outside watch, which alerts when the whole server goes quiet, takes two more lines in the same file ("The alert settings", below).

## The alert drill

It checks the live service's alert without touching the live service, and posts two real messages to `#alerts`.

1. Make the server read an address on `api2` that does not exist. Within 8 minutes `#alerts` shows `High · the live service is Degraded` with `HTTP 404`:

```bash
ssh crow@$CROW_RUNNER "sudo sed -i 's#api2.crow.direct/.well-known/holdback.json#api2.crow.direct/.well-known/drill#' /etc/crow/heartbeat.json"
```

2. Put the address back. Within 6 minutes `#alerts` shows `Info · the live service answers again`:

```bash
ssh crow@$CROW_RUNNER "sudo sed -i 's#api2.crow.direct/.well-known/drill#api2.crow.direct/.well-known/holdback.json#' /etc/crow/heartbeat.json"
```

## The alert settings

`/etc/crow/alerts.env` (root, mode 0600) holds three lines: the webhook (`CROW_ALERTS_WEBHOOK`) and the outside watch's address and token (`CROW_WATCH_URL`, `CROW_WATCH_TOKEN`). The heartbeat reads it at each run, so a change needs no restart.

**Never empty or replace this file:** each command below changes its own lines and keeps the others. On 2026-12-17 a command that emptied it to set the webhook also dropped the watch lines, and the outside watch reported the server silent for 19 minutes.

**A new webhook:** run the command of step 8, then its check.

**A new beat token.** The token is stored in two places only: this file and the outside watch's own secret. No copy exists anywhere else, by design. So when it is lost, or may have leaked, make a new one and set it on both sides within 10 minutes; until both match, the outside watch hears no beat and then reports the server silent.

1. Make the token and set it on the outside watch, as the maintainers' private runbook for the watch says (`infra/host/README.md`, "The outside watch").
2. Set the same token on the server. Type the watch's beat address at the first prompt, and paste the token at the second; it does not show:

```bash
ssh -t crow@$CROW_RUNNER 'read -rp "Beat address: " u && read -rsp "Beat token: " t && echo && f=/etc/crow/alerts.env && { sudo test -e $f || sudo install -m 600 /dev/null $f; } && sudo sed -i "/^CROW_WATCH_/d" $f && printf "CROW_WATCH_URL=%s\nCROW_WATCH_TOKEN=%s\n" "$u" "$t" | sudo tee -a $f >/dev/null'
```

3. Run the check of step 8: it lists `CROW_ALERTS_WEBHOOK`, `CROW_WATCH_URL` and `CROW_WATCH_TOKEN`.
4. Clear the clipboard, if the token was in it: `pbcopy </dev/null`.

## Day to day

| To | Run |
| --- | --- |
| Watch the Slack app's log | `ssh crow@$CROW_RUNNER sudo journalctl -u crow-slack -f` |
| See every Crow service since this morning | `ssh crow@$CROW_RUNNER sudo journalctl -u 'crow-*' --since today` |
| See the alerts | `ssh crow@$CROW_RUNNER sudo journalctl -u crow-heartbeat --since today` |
| See what runs | `ssh crow@$CROW_RUNNER systemctl status 'crow-*'` |
| Stop the Slack app (no new purchases) | `ssh crow@$CROW_RUNNER sudo systemctl stop crow-slack` |
| Stop everything and wipe the secrets from memory | `ssh crow@$CROW_RUNNER sudo systemctl stop crow-secrets` |
| Start again | `ssh crow@$CROW_RUNNER sudo systemctl start crow-slack crow-heartbeat.timer` |
| Keep it off after a reboot | `ssh crow@$CROW_RUNNER sudo systemctl disable crow-secrets crow-slack crow-heartbeat.timer` |

The journal keeps up to 1 GB and 90 days. The services print item names and states, never a secret value; CI checks the journal for the test values.

## Update after a merge

The update needs a checkout of this repository on the Mac, and no other file. Bring the checkout up to date and run the deploy:

```bash
cd ~/escrow/crow && git pull --ff-only && infra/runner/deploy.sh --host $CROW_RUNNER
```

It installs holdback at the newest `main` on GitHub (or `--ref <branch or commit>`; the summary then says "On main: NO" for a commit not merged), the Slack app from `apps/slack-app` at the same commit, and the vault client at the commit the server's `agent.json` pins.

- **What the server keeps:** its Slack settings (vault changes from Slack stay on), its registered owners, its agent folder, its vault client build and its staged rules. The summary says so before you type `yes`. If the server lacks one it needs, the deploy names it and stops before it changes anything.
- **Changing a private file:** keep it in `~/escrow/local-only/`, which is not in git, and name it with its option: `--config`, `--agent`, `--vault-client` or `--staged`.
- **Changing the Slack settings:** start from the server's own copy. The first command saves it on the Mac. Then add `"server": "passkey"` to its `owner` section, because the server's copy does not carry that line and a deploy without it turns vault changes from Slack off. Make your change, then run the second command:

```bash
ssh crow@$CROW_RUNNER sudo cat /etc/crow/slack-config.json > ~/escrow/local-only/slack-config.json
```

```bash
infra/runner/deploy.sh --host $CROW_RUNNER --config ~/escrow/local-only/slack-config.json
```

- **What a deploy interrupts:** it restarts the Slack app, which stops any purchase in flight. Each start of the Slack app also starts a resume run, which follows every funded deal to its end, also when an earlier run is still going; a purchase not yet funded stops and the requester asks again.
- **When the new Slack app does not connect:** install waits 90 s for "socket: connected". Then it puts the previous app back, restarts it, and stops with an error that names the failed copy (`/srv/crow/slack-app.failed`). The deploy command then exits with an error.
- **Node and the 1Password tool:** Node is pinned in `infra/host/node.sha256`; a merged change to that file updates it at the next deploy. Each deploy updates the 1Password tool from 1Password's repository. Ubuntu's security updates install every day and reboot the server at 04:30 when a fix needs it.

## Changing the vault

### A vault owned by a passkey

Set it up once, in this order:

1. **Create the passkey vault** at approve.crow.direct for the runner's agent. A session prepares the setup link from the agent's address, the SHA-256 of its `rules.json` and its sellers (`apps/test-ramp/README.md`, "The Slack runner on a passkey vault"). Open it and approve with Face ID. Then set `vault` in the agent folder's `agent.json` (`~/escrow/local-only/agent/`) to the new vault's address.
2. **Turn vault changes on for the server:** in the Slack settings ("Changing the Slack settings", above), the `owner` section lists the owners' Slack user IDs in `owners` and says `"server": "passkey"`. The ops agent's bot ID (`B…`) is in `requesters`.
3. **Add the 1Password item** `runner-pilot-scan-1-quote` (step 1 of the checklist), when the pilot seller's quote task is in the rules.
4. **Deploy**, with the staged rules files when a seller is to be added:

```bash
infra/runner/deploy.sh --host $CROW_RUNNER --config ~/escrow/local-only/slack-config.json --agent ~/escrow/local-only/agent --staged ~/escrow/local-only/staged
```

5. **Check:** in `#procurement`, `@Crow show limits` answers with "owner: a passkey, through approve.crow.direct".

The server writes its own `owner.json`: no `key`, `approve.base` `https://approve.crow.direct`, `passkeyOnly`, and `closeOldGrant`, so an approved new seller closes the old budget when it has no open deals. With `passkeyOnly`, `owner.ts` refuses every command if the chain shows the vault owned by a key.

**Limits** change the current agent's budget. The agent key stays the same, so the server needs nothing else.

**A new seller** makes a new agent key on the server: `plan seller` runs `procure.ts setup` into `/srv/crow/agents/agent-<8 hex digits>/`, and `adopt` moves `current` to it once the chain shows the approved budget. That folder links to the gas key in `/run/crow`, as the first folder does, but its own agent key and deal key are files on the server's disk (mode 0600, user `crow-runner`). So:
- **A reboot or a deploy keeps them.** Install never touches an adopted folder, and refuses `--agent` while the runner uses one ("deploy without --agent").
- **1Password does not hold them.** The service account only reads, so the server cannot write them back. If the Droplet or its disk is lost, the new agent key is lost: its budget can no longer be spent, and an owner sets up a new one at approve.crow.direct. Deals that agent had open follow their own deadlines.
- **Rafa's step after each new seller:** when the thread says "The new budget is live", copy the two key files into your own Private vault (not `crow-runner`, so a leaked service-account token does not reach them). This prints the folder the runner now uses, `/srv/crow/agents/agent-<id>`:

```bash
ssh crow@$CROW_RUNNER sudo readlink /srv/crow/agents/current
```

Then, with `<id>` replaced:

```bash
ssh crow@$CROW_RUNNER sudo tar -C /srv/crow/agents -cf - agent-<id>/agent-key.json agent-<id>/deal-key.json | op document create - --vault Private --title runner-agent-<id> --file-name agent-<id>.tar
```

- After a new seller, the resume run still follows the old agent's open deals: it runs in every agent folder.

### Setting up a new vault from Slack

@Crow can set up its own new vault, owned by your passkey: it posts an approval link, you approve with Face ID, and Crow switches to the new vault. No bot approves anything, and nobody reads or types an address.

**First, register as the owner.** Crow takes a new vault only from a registered owner. Until one is registered, `@Crow set up vault …` answers "Register as the owner first", and nothing else happens. Registering takes three steps, once per owner:

1. **Ask for the link:** in `#procurement`, type `@Crow register owner` (the ops agent may ask too). @Crow sends each listed owner a one-time link privately, valid 1 hour, with a "Register with passkey" button, and says so in the thread. Only links Crow's agent made work.
2. **Register on the page:** press the button, then "Create a passkey", or "Use a passkey I already have" if you registered before. Approve with Face ID or Touch ID (twice for a new passkey). The page shows your owner code, five words such as "brave otter paints golden lanterns", and your passkey's name, six words. The code works once, within 30 minutes. Nothing is spent and no money moves. If you deploy yourself, the normal case, you compare the name with your own page. If someone else deploys, give them the code one way and say the name another way, for example aloud.
3. **Deploy with the code,** typed with hyphens, and with the Slack settings, saved from the server as in "Changing the Slack settings" above. Type `yes` when the deploy shows the passkey name the page showed:

```bash
cd ~/escrow/crow && infra/runner/deploy.sh --host $CROW_RUNNER --config ~/escrow/local-only/slack-config.json --register-owner brave-otter-paints-golden-lanterns
```

The deploy reads the server's current agent, reads the code once, refuses a code from a link another agent made, shows the code and the passkey's name, and asks for `yes`. `--yes` does not answer it, and without a terminal the deploy stops. After `yes` it adds your passkey to `owner.wallets` in that settings file, then goes on with the usual deploy, which writes it into the server's `owner.json`. If the name differs from the page's, answer no: the code is not yours. A code that expired or was used already stops the deploy before anything is sent; register again for a new one. The address is written only to `owner-registrations.log`, beside the settings file.

Each setup link then asks for the passkey you registered, not a new one.

Once you are registered:

1. **Stage the rules the new vault buys under:** put exactly one rules file in `~/escrow/local-only/staged/`. The vault pays only the sellers that file names.
2. **Turn vault changes on for the server,** as in step 2 above (`"server": "passkey"`, the owners, the ops agent's bot ID in `requesters`).
3. **Deploy with the staged rules,** and with `--config` too when step 2 changed the settings:

```bash
cd ~/escrow/crow && infra/runner/deploy.sh --host $CROW_RUNNER --staged ~/escrow/local-only/staged
```

4. **Ask in `#procurement`,** or let the ops agent ask: `@Crow set up vault per-payment 250 per-day 500 lifetime 2000 fund 2000 days 30`, with your own whole-dollar amounts. `fund` and `days` are optional (the lifetime and 30 days). @Crow answers with one sentence: the limits, the sellers by name and the test dollars to add, and an "Approve with passkey" button.
5. **Approve on the page:** press the button, check the limits and sellers, approve with Face ID or Touch ID, then add the test dollars by card or bank transfer (Stripe test mode).
6. **Wait for the thread:** within about 30 s, @Crow says "Your new vault is live", with its limits. Before it switches, it checks that the vault belongs to your registered passkey and was made by Crow's vault maker, and that the budget is for its new buying key, sits at the top of the vault, has exactly the limits and days you asked for in Slack, cannot be handed on, is open, and allows every seller in the staged rules file. The approval page cannot be changed by anyone else: @Crow signs the link it posts, and the page shows a five-word sentence that @Crow's message also shows.
7. **Deploy once more, without `--agent`,** so `@Crow show limits` and the limit, seller and pause commands use the new vault. Until then they refuse.

```bash
cd ~/escrow/crow && infra/runner/deploy.sh --host $CROW_RUNNER
```

8. **Back up the new keys,** as after a new seller ("Rafa's step after each new seller" above).

Only one setup waits at a time: a second `set up vault` is refused until the first link is used or expires, except that yours replaces one the ops agent started. To drop a waiting setup, type `@Crow cancel vault setup`. If the thread says "The setup link expired before a vault was approved", nothing moved; ask again for a new link. After a restart of the Slack app the 30 s check stops; ask a session to run `owner.sh adopt-vault` for the waiting setup.

### A vault owned by a key

The owner key never goes to the server, so the owner signer runs on the Mac:

- **Limits:** `owner.ts plan`, `request` and `watch` on the Mac, as in `tools/procure/README.md`. The agent key stays the same, so the server needs nothing.
- **A new seller or purchase task:** adopting new rules makes a new agent key on the Mac. Then replace the three documents in the vault `crow-runner` with the new folder's key files (`op document edit runner-agent-key <new folder>/agent-key.json`, and the same for the other two), and run `deploy.sh --host $CROW_RUNNER --agent <new folder>`. `deploy.sh --agent` refuses a rules file whose SHA-256 is not the salt in the agent's grant on chain (`procure.ts covered <folder>`), so a rules change nobody approved is never sent.

## If the server is taken over

Someone with the server has the 1Password token (so every item in the vault `crow-runner`), the Slack tokens, the model keys, the agent keys and deal keys (adopted ones included), the gas key, the RPC address and the alerts webhook. The keys work from anywhere, so destroying the Droplet comes last. The vault's grant still bounds what the agent key can spend: its per-payment, daily and lifetime caps and its seller list (`owner.ts show` prints them). Raising them needs an owner's passkey or the owner key, and neither is there.

In this order:
1. **Stop the agent key spending:** for a vault owned by a passkey, pause it at approve.crow.direct (`@Crow pause spending` from a Slack account that was not taken over posts the link). For a vault owned by a key, on the Mac, set the grant's limits to zero with the owner key, `owner.ts plan limits 0 0 0` then `sign`, as in `tools/procure/README.md` (that the vault accepts zero caps is guessed; if it refuses, set them to the smallest amount it takes).
2. **Move the gas wallet's ETH** to a new wallet, and give every agent that used the old gas key a new one: the Mac's other agents share it.
3. **Revoke the 1Password service account:** 1Password.com → Developer → Service Accounts → `crow-runner` → Delete.
4. **Revoke the Slack tokens:** api.slack.com/apps → Crow → OAuth & Permissions → Revoke All OAuth Tokens, then reinstall the app for a new bot token; Basic Information → App-Level Tokens → revoke the token and make a new one. Delete the `#alerts` webhook under Incoming Webhooks and make a new one.
5. **Rotate the model keys** at Anthropic and DeepSeek, and the RPC address if it carries a key.
6. **Copy what deals need:** if a deal was open, copy `/srv/crow/agent/jobs` and `/srv/crow/agent/store` off the server first (`ssh crow@$CROW_RUNNER sudo tar -C /srv/crow/agent -czf - jobs store > open-deals.tgz`).
7. **Destroy the Droplet.** Past deliveries the deal key opened count as disclosed.

For a leaked 1Password token alone, steps 1 to 5 apply: the token reads every key in the vault.

## Not covered yet

- **The verifier:** a vendor's verifier runs only inside the macOS sandbox. On the server the runner reports "not run". It changes nothing paid.
- **The machine itself:** the heartbeat runs on the server, so it cannot report the server being off. Only the outside watch can (step 8), and only once its two lines are set. They are set on this server: the watcher read it as `up` on 2026-12-17. crow#1151 tracks the drill and the other server.
- **The live service while this server is off:** the outside watch says that the server is silent, and nothing reads the two API servers until it is back. The smallest check that closes this is one more step in the outside watch: while this server is silent, it reads both discovery addresses itself with a `GET` (`HEAD` answers 404) and says the result in its message. It is not built.
- **A live service that answers but has fallen behind the chain:** no public address shows it (`docs/operations.md`, "When the live service does not answer").
- **A silent socket:** the heartbeat reads the Slack app's own log lines. A connection that dies without a close, and so without a log line, goes unseen until Slack's next reconnect.
- **One copy only:** run one Slack app per bot token.
- **A failing heartbeat:** a check the heartbeat cannot make becomes an alert like any problem. A heartbeat that cannot start at all (a broken `/etc/crow/heartbeat.json`) alerts no one; install checks that file before it installs it. The same holds when every run hangs until systemd stops it after 90 s. In both cases no beat goes out, so the outside watch says that the server is silent.
- **Removing an owner:** the deploy only adds passkeys. To remove one, a session edits `owner.wallets` in the Slack settings, then deploys ("Changing the Slack settings", above).
- **A full passkey store:** approve.crow.direct keeps at most 20 claimed passkeys per vault. When a deploy says "Crow cannot take new owners right now", clear the ones `owner.json` no longer lists, then deploy again: `ssh crow@$CROW_RUNNER sudo -u crow-runner /usr/local/lib/crow/owner.sh prune-passkeys /srv/crow/agents/owner`. Prune before the deploy that claims a new owner, never between that claim and its deploy: until the deploy, the server's `owner.json` does not list the new owner, so a prune would drop the passkey just claimed.
- **Crow's own vaults at approve.crow.direct:** the Worker variable `RAMP_CROW_VAULTS` in `apps/test-ramp/wrangler.jsonc` lists them, so links and passkeys from other vaults cannot crowd them out. When Crow adopts a new vault ("Your new vault is live"), add its address there, comma-separated, and redeploy the page. With an empty list the Worker logs a warning at start.
- **A changed approve.crow.direct:** the passkey name is worked out on the Mac from the wallet the page returns and the code, so a wrong code or a mixed-up record shows a different name, and a name cannot be matched offline. Someone who has taken over approve.crow.direct could still show a name of their choosing on the page itself.

# Crow's always-on runner

State: built and tested in CI on a fresh Ubuntu 24.04 machine (T-659, row N265). Nothing is created yet. Rafa creates the server and the 1Password service account; this page says what to click and what to type.

The runner puts Crow's Slack app and the procurement runner on a small server, so @Crow answers when the Mac is closed. It is built on the shared machine base in `infra/host` (its README holds the choices every Crow machine shares). The vault owner's key stays on the Mac: a hijacked Slack account or server can make the agent buy within its limits, and cannot raise them.

## What runs where

| Part | Where | How |
| --- | --- | --- |
| Crow's Slack app | Server, user `crow-slack` | `crow-slack.service`, Socket Mode: no open port. Restarts 10 s after any stop |
| The procurement runner | Server, user `crow-runner` | Started for each job by the Slack app through one sudo rule. `crow-procure-resume.service` follows deals funded before a restart |
| Secrets | Server memory (`/run/crow`) | `crow-secrets.service` reads them from 1Password at start. Stopping it removes them |
| Heartbeat | Server | `crow-heartbeat.timer`, every minute. Posts to `#alerts` after 5 min down |
| Owner signer (`owner.ts`) and the owner key | Rafa's Mac only | Unchanged |

**Separation on the server:**
- The Slack app's user cannot read the agent key, the gas key, the model keys or the 1Password token. It can start only `run`, `approve`, `show`, `check` and `resume` on the one agent folder.
- The runner's user cannot read the Slack tokens or the 1Password token.
- CI checks each of these on every change (`ci-test.sh`).

**The files in this folder:**

| File | What it does |
| --- | --- |
| `deploy.sh` | Runs on the Mac. Uploads the Slack app (a private repository), the vault client's ABIs, the rewritten Slack config and, with `--agent`, `agent.json` and `rules.json`; then runs `install.sh` from holdback at the chosen commit. It never sends a key file |
| `install.sh` | Runs on the server as root, on the base (`infra/host/base.sh`). Running it again with the same inputs changes nothing |
| `server-config.mjs` | Rewrites the Mac's Slack config for the server (the server's runner and folder; the owner signer and seller tool off) and `agent.json` (the server's vault client folder) |
| `procure.sh` | The one way into the runner. It takes only the job commands on `/srv/crow/agent`, and gives the runner its model keys from `/run/crow/runner/runner.env` through `node --env-file` |
| `sudoers.crow` | Lets the Slack app's user start `procure.sh` as `crow-runner`, and nothing else. `env_reset` stops it from setting the wrapper's variables |
| `secrets.manifest` | What the base's secrets loader reads (the base README explains the format). The Slack tokens go to a root-only file only `crow-slack.service` reads; the model keys and the three key files go to `crow-runner` |
| `slack.refs`, `runner.refs`, `runner.optional.refs` | The 1Password references, one item per variable. A missing optional item is skipped, and the runner then uses `agent.json`'s public RPC. The model key names are those in `tools/duet/providers.ts` (`KEY_ENV`) |
| `heartbeat.json` | What the heartbeat watches: the secrets loader, the Slack app, the resume run, and the Slack socket from the app's own log lines |
| `systemd/crow-slack.service` | The Slack app over Socket Mode, as `crow-slack`. It cannot use `NoNewPrivileges`, because it reaches the runner through sudo |
| `systemd/crow-procure-resume.service` | After a restart, follows each deal funded before it to its end, then exits |
| `ci-test.sh` | The CI check on a throwaway Ubuntu machine, with a stand-in `op`, Slack app and agent folder |

**What changes for Rafa:** vault changes from Slack ("show limits", "set limits", "add seller") stay off on the server, because they need the owner signer next to the agent folder. Until the passkey approvals (row N269), make them on the Mac with `tools/procure/owner.ts` (see "Changing the vault" below). In Slack, @Crow answers those commands with "Only the vault's listed owners can see or change its limits and sellers. Nothing changed."

## One-time setup

### 1. The 1Password vault

Create a vault named `crow-runner`. The repo's references files use lower-case vault names, so the brief's name "Runner" became `crow-runner`. Add these items. An API Credential item keeps its value in its `credential` field, which is the name the server reads.

| Item | Kind | Value | Where it comes from |
| --- | --- | --- | --- |
| `runner-slack-bot` | API credential | the bot token, `xoxb-…` | api.slack.com/apps → Crow → OAuth & Permissions → Bot User OAuth Token |
| `runner-slack-app` | API credential | the app-level token, `xapp-…` | api.slack.com/apps → Crow → Basic Information → App-Level Tokens |
| `runner-anthropic` | API credential | the buyer model's key | A new key with a monthly spend limit is safer than the Mac's key |
| `runner-deepseek` | API credential | the classifier's key | As above |
| `runner-sepolia-rpc` | API credential, optional | a Sepolia RPC address | Leave it out to use the public RPC in `agent.json` |
| `runner-agent-key` | Document | the agent folder's `agent-key.json` | The command below |
| `runner-deal-key` | Document | `deal-key.json` | The command below |
| `runner-gas-key` | Document | `gas-key.json` | The command below |

The three key files become documents with one command each, on the Mac. The values never appear on screen:

```bash
op document create ~/crow-procure/agent/agent-key.json --vault crow-runner --title runner-agent-key
```

```bash
op document create ~/crow-procure/agent/deal-key.json --vault crow-runner --title runner-deal-key
```

```bash
op document create ~/crow-procure/agent/gas-key.json --vault crow-runner --title runner-gas-key
```

### 2. The 1Password service account

On 1Password.com: Developer → Service Accounts → New. Name it `crow-runner`, give it **read** access to the vault `crow-runner` and to no other vault, and no other permission. 1Password shows the token once: save it in your own Private vault. It goes on the server in step 5.

### 3. The Droplet

In DigitalOcean, team `crow-parties`, Create → Droplets:

- **Image:** Ubuntu 24.04 LTS.
- **Size:** Basic, Regular, 1 vCPU, 2 GB RAM (`s-1vcpu-2gb`). About 12 USD a month (guessed from DigitalOcean's price list; the page shows the price).
- **Region:** Frankfurt (`fra1`).
- **Authentication:** SSH key: the Mac's public key. No password.
- **Hostname:** `crow-runner-1`. **Tag:** `crow-runner`. Never the tag `party` and never a name starting with `party-`: the party tools delete those (`infra/party/README.md`).
- **Advanced → User data:** paste the whole of `infra/host/cloud-init.yaml`.

Then Networking → Firewalls → Create, named `crow-runner`:
- **Inbound:** one rule, SSH, TCP 22, from your own address only. When your home address changes, update this rule.
- **Outbound:** keep the defaults (all).
- **Apply to:** the tag `crow-runner`.

The team `crow-parties` holds the simulated parties' machines. The development host's token for that team can delete any machine in it, and its delete commands refuse anything without the `party` tag. A Droplet in your default team is out of that token's reach; say so if you prefer it.

Wait about 3 minutes for cloud-init, then check you can log in:

```bash
ssh crow@<address>
```

### 4. Move over from the Mac

1. Wait until no deal is open: each deal's key store stays in the Mac's agent folder.
2. Stop Crow's Slack app on the Mac (close its terminal window). Two copies on one bot token split Slack's messages between them.
3. Make sure the clones on the Mac are current: `~/crow-procure/crow-slack-app` at the commit you want, and `~/crow-procure/vault-client` at the commit `agent.json` pins, with `forge build` done.
4. From a holdback checkout on the Mac, install, moving the agent folder:

```bash
infra/runner/deploy.sh --host <address> --agent ~/crow-procure/agent
```

The script shows the commits it will install and asks for a typed `yes`. It sends `agent.json` and `rules.json`, never the key files. It ends with "installed, not started" and names the missing token.

The gas helper key is shared with the Mac's other agents. Don't run them while the server runs, or give the server its own gas key.

### 5. The service-account token

Put the token from step 2 on the server, in a root-only file:

```bash
ssh -t crow@<address> 'sudo install -m 600 /dev/null /etc/crow/op-token && sudo nano /etc/crow/op-token'
```

Paste the token, save (Ctrl-O, Enter), quit (Ctrl-X).

### 6. Start

Run the same deploy command again, without `--agent`. It starts the services and prints each one's state:

```bash
infra/runner/deploy.sh --host <address>
```

Then ask @Crow for a small buy in the channel, as in the 2026-12-02 rehearsal, and watch the log (below).

### 7. Alerts, when the webhook exists

Create an incoming webhook for `#alerts` in the Slack app's settings, then:

```bash
ssh -t crow@<address> 'sudo install -m 600 /dev/null /etc/crow/alerts.env && sudo nano /etc/crow/alerts.env'
```

Write one line, `CROW_ALERTS_WEBHOOK=https://hooks.slack.com/services/…`, and save. The webhook lives on the server, not in 1Password, so the alarm still works when 1Password access is what broke. Until it exists, alerts go to the heartbeat's log only.

## Day to day

| To | Run |
| --- | --- |
| Watch the Slack app's log | `ssh crow@<address> journalctl -u crow-slack -f` |
| See every Crow service since this morning | `ssh crow@<address> journalctl -u 'crow-*' --since today` |
| See the alerts | `ssh crow@<address> journalctl -u crow-heartbeat --since today` |
| See what runs | `ssh crow@<address> systemctl status 'crow-*'` |
| Stop the Slack app (no new purchases) | `ssh crow@<address> sudo systemctl stop crow-slack` |
| Stop everything and wipe the secrets from memory | `ssh crow@<address> sudo systemctl stop crow-secrets` |
| Start again | `ssh crow@<address> sudo systemctl start crow-slack crow-heartbeat.timer` |
| Keep it off after a reboot | `ssh crow@<address> sudo systemctl disable crow-secrets crow-slack crow-procure-resume crow-heartbeat.timer` |

The journal keeps up to 1 GB and 90 days. The services print item names and states, never a secret value; CI checks the journal for the test values.

## Update after a merge

From a holdback checkout on the Mac:

```bash
infra/runner/deploy.sh --host <address>
```

It installs holdback at the newest `main` on GitHub (or `--ref <branch or commit>`), the Slack app at its clone's current commit, and the vault client at the commit `agent.json` pins. Running it again with nothing new changes nothing but a restart of the services. Pull the Slack app's clone first when it has changed.

## Changing the vault

The owner key never goes to the server, so the owner signer runs on the Mac:

- **Limits:** `owner.ts plan`, `request` and `watch` on the Mac, as in `tools/procure/README.md`. The agent key stays the same, so the server needs nothing.
- **A new seller:** adopting new rules makes a new agent key on the Mac. Then replace the three documents in the vault `crow-runner` with the new folder's key files (`op document edit runner-agent-key <new folder>/agent-key.json`, and the same for the other two), and run `deploy.sh --host <address> --agent ~/crow-procure/agent`.

Row N269 replaces this with a signing page and a passkey.

## If the server is taken over

Someone with the server has the Slack tokens, the model keys, the agent key and the gas key. The vault's grant still bounds what the agent key can spend: its per-payment, daily and lifetime caps (`owner.ts show` prints them). Raising them needs the owner key, which is not there. To recover:
1. Destroy the Droplet.
2. Revoke the service account in 1Password and the Slack tokens in the Slack app's settings; rotate the model keys.
3. Close the grant from the Mac with the owner key, and set up a new agent key.

## Not covered yet

- **The verifier:** a vendor's verifier runs only inside the macOS sandbox. On the server the runner reports "not run". It changes nothing paid.
- **The machine itself:** the heartbeat runs on the server, so it cannot report the server being off. An outside check, such as a ping service, is a follow-up.
- **A silent socket:** the heartbeat reads the Slack app's own log lines. A connection that dies without a close, and so without a log line, goes unseen until Slack's next reconnect.
- **One copy only:** run one Slack app per bot token.

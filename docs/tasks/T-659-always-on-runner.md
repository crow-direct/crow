# T-659: Crow's Slack app and the procurement runner run on an always-on server

- **Lane:** ops
- **Phase:** 2
- **Depends on:** T-649 (Crow's Slack app and the runner, live on Rafa's Mac on 2026-12-02)
- **Paths this task may touch:** `infra/host/`, `infra/runner/`, `tests/infra-host.test.ts`, `tests/infra-op-stub.ts`, `.github/workflows/runner-install.yml`, `tests/infra-runner.test.ts`, this file.
- **Human gate:** yes, outside the repository. Rafa creates the Droplet, the 1Password vault and service account, and runs the deploy (`infra/runner/README.md`).
- **Status:** review
- **Agent/session:** t-always-on-runner, on the coordinator's brief of 2026-12-02 (Rafa: "Yes start it all"). This PR covers N265's remainder, the machine; N269 (passkey owner approvals) is research only, in crow-private.
- **Roadmap row:** N265

## Intent

Today @Crow answers only while terminal windows on Rafa's Mac stay open. This task puts the Slack app and the runner on a small DigitalOcean Droplet under systemd, as users other than root, restarting on failure. Secrets come from a 1Password service account that reads one vault, at start, into memory only. A heartbeat posts to `#alerts` when a service or the Slack socket stays down. The owner key stays on the Mac, so a hijacked Slack account or server can buy within the vault's limits and cannot raise them.

Non-goals: creating the machine or any account; a deploy; the passkey flow (N269); vault changes from Slack on the server.

## Acceptance criteria

- [x] A cloud-init file for Ubuntu 24.04 LTS: no password or root login, one admin login for Rafa's key, a host firewall with SSH only inbound, automatic security updates, a persistent journal capped at 1 GB and 90 days. Nothing secret in it.
- [x] One install command from the Mac (`deploy.sh`), the same for updates after a merge. It sends no key file.
- [x] systemd units: the Slack app (`crow-slack`), the resume run (`crow-runner`), the secrets loader and the heartbeat, each restarting on failure.
- [x] Secrets read at start with `op` from a root-only token file into `/run/crow`; each user reads only its own; no value in the journal.
- [x] The Slack app's user reaches the runner through one sudo rule and a wrapper that takes only job commands on the one agent folder.
- [x] A heartbeat that posts to `#alerts` after N minutes down, reminds hourly and says when it is back; the webhook optional.
- [x] A runbook in plain English (`infra/runner/README.md`).
- [x] Tested on a fresh Ubuntu 24.04 machine with systemd (CI job `runner-install`), and unit tests.

## Evidence

Filled in with the PR's CI run.

## Handoff

- **A shared base for every always-on machine** (coordinator, 2026-12-02): `infra/host/` holds cloud-init, `base.sh`, the manifest-driven secrets loader and the config-driven heartbeat; `infra/runner/` adds only the runner's pieces. Gofer's machine (N272) builds on the same base; its README states the fixed choices, agreed with the Gofer session.
- **Design choices:** the brief's vault "Runner" is `crow-runner` (the repo's references files use lower-case vault names). The key files are 1Password documents, so moving them needs no copying of values. The alerts webhook lives in a root-only file on the server, so the alarm works when 1Password access fails. Code is uploaded from the Mac, because the Slack app's repository is private and the server holds no GitHub credential.
- **Vault changes from Slack are off on the server.** `owner.ts` shares files with the Slack app and creates new agent folders where it runs; with the owner key on the Mac, that cannot work across two machines. N269 (a passkey signing page) is the intended fix.
- **Open:** an outside check that the machine is up; a log line when the Slack app's socket closes (in `rafaeldavid/crow-slack-app`), so the heartbeat sees a silent drop; the verifier on Linux.

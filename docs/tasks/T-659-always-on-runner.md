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

- Measured, 2026-12-03, on the Mac at the review-fix commit: `pnpm exec vitest run tests/infra-host.test.ts tests/infra-runner.test.ts` passed 28 of 28 tests; `shellcheck -x infra/host/*.sh infra/runner/*.sh` found nothing; eslint on the infra tests and modules found nothing; `pnpm typecheck` passed.
- Measured: the loader symlink test fails against the loader at 5bf7feae (the planted victim file is overwritten) and passes against the fixed one.
- Measured: CI run 47055261520 at 6487a575 failed "the heartbeat alerted while everything ran". Cause, read in journalctl's v255 source: `--grep` with `--lines` turns on `--reverse`, so the `-n 2000` added in the review fixes made the heartbeat read the newest line first and take the restart's "started" line as the last word. The heartbeat now asks for `--reverse` and flips the lines; a test with a journalctl stand-in that follows the v255 rule covers the restart-then-heartbeat order. 29 of 29 infra tests pass locally.
- Measured, before the fixes: CI run 46955555065 (`runner-install`) passed at 5bf7feae. The run for the fixes is in the PR.

## Handoff

- **A shared base for every always-on machine** (coordinator, 2026-12-02): `infra/host/` holds cloud-init, `base.sh`, the manifest-driven secrets loader and the config-driven heartbeat; `infra/runner/` adds only the runner's pieces. Gofer's machine (N272) builds on the same base; its README states the fixed choices, agreed with the Gofer session.
- **Design choices:** the brief's vault "Runner" is `crow-runner` (the repo's references files use lower-case vault names). The key files are 1Password documents, so moving them needs no copying of values. The alerts webhook lives in a root-only file on the server, so the alarm works when 1Password access fails. Code is uploaded from the Mac, because the Slack app's repository is private and the server holds no GitHub credential.
- **Vault changes from Slack are off on the server.** `owner.ts` shares files with the Slack app and creates new agent folders where it runs; with the owner key on the Mac, that cannot work across two machines. N269 (a passkey signing page) is the intended fix.
- **Review and red team, 2026-12-03:** the reviewer (ISSUES, 2 blockers) and the red-teamer (ISSUES, 3 high) read PR 896 at 5bf7feae; reports in `reports/scratch/review-896.md` and `redteam-896.md` (not committed). Fixed in this PR, each with a test or a CI check: the bridge leaked the agent, deal and gas keys through `show` with a job ID holding `../` (procure.sh now takes only the Slack app's exact argument shapes; probed from inside the Slack service in CI); holdback was never built (install runs `pnpm build`; CI loads the vault client and the runner as crow-runner); cron let a hijacked service persist (`/etc/cron.allow`); the loader followed symlinks in a service folder (root-only staging, `chown -h`); one failed secrets read left the Slack app down for good (`--retry`); a Slack app restart left funded deals unfollowed (each start starts the resume run); a deploy reported success when the app did not connect (install waits for the socket and puts the previous app back); the 1Password key check took a key file with an extra key (`pinned_key`); Node was unpinned (`infra/host/node.sha256`, from Node's signed checksums); the runbook's log commands needed sudo; the heartbeat now turns its own failed checks into alerts and reads the socket only from timestamped lines; uploads accept only plain files and `out/`; deploy clears old uploads, runs `server-config.mjs` from the deployed commit and says whether the commit is on main; CI runs install over standard input as a deploy does, and runs on changes to the code the server runs.
- **For the `tools/procure` lane** (found by the review, outside this task's paths): `findJob` and `showJob` should refuse job IDs that fail `JOB_ID`, and `show work|chart` should serve only files inside `jobs/<id>`; `Job.save` should write atomically, and `approveJob` and `resumeJobs` should skip a job file they cannot parse rather than stop.
- **For `rafaeldavid/crow-slack-app`:** an approval button's request ID is not tied to the message the app posted, so someone holding the bot token could post a look-alike card (inferred by the red team).
- **Dated, not fixed (2026-12-03):** the real `op` was never run under the unit's environment (CI uses a stand-in; `op` now gets no standard input); the server does not re-check the uploaded Slack config (it comes from Rafa's Mac through `server-config.mjs`); the heartbeat's own unit has no `OnFailure=`, so a heartbeat that cannot start alerts no one (install checks its config first); `pnpm build` on a 2 GB machine is untested for memory (CI runners have more); agent.json stays crow-runner's, which a compromised runner could change, but that runner already holds the keys.
- **Open:** an outside check that the machine is up; a log line when the Slack app's socket closes (in `rafaeldavid/crow-slack-app`), so the heartbeat sees a silent drop; the verifier on Linux.

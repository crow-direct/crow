# T-657: CI installs solc by pinned hash, so forge build never waits on a download

- **Lane:** shipping (CI)
- **Phase:** 2 (roadmap stage 2)
- **Depends on:** none
- **Paths this task may touch:** `.github/workflows/ci.yml`, `.github/workflows/walkthrough.yml`, this file
- **Human gate:** yes, `.github/` (merges on Rafa's word)
- **Status:** done with the merge of pull request 889 on 2026-12-02
- **Agent/session:** a side session of the coordinator, 2026-12-02
- **Roadmap row:** N173
- **Change kind:** 11, CI and repository settings

## What exists

On PR 883 the job "anvil tests, world" restored its forge-out cache at 11:24:39, then `forge build` printed nothing until 11:34:39 and failed with "error decoding response body ... operation timed out" (run 46870047787, job 143422999914). Forge 1.0 installs the `solc_version` from `contracts/foundry.toml` (0.8.28) through svm into `~/.svm` before it compiles. CI caches `contracts/out` and `contracts/cache` but not `~/.svm`, so every forge job downloads solc, and the download has no short timeout (inferred from the log and the workflow).

## Intent

Each job that runs forge (`contracts`, both `anvil` legs, `walkthrough`) downloads solc 0.8.28's static Linux binary from the Solidity GitHub release with curl, using a 60 s cap per try, 3 retries and a 3-minute step limit. The step checks the binary's SHA-256 and sets `FOUNDRY_SOLC` to it, so forge never runs svm.

## Acceptance criteria

- [x] The pinned SHA-256 matches both the GitHub release binary and soliditylang's `linux-amd64/list.json` entry for 0.8.28.
- [x] `FOUNDRY_SOLC` overrides `solc_version`: `forge config` prints the variable's path.
- [ ] The PR's own run passes the contracts, anvil and walkthrough jobs with the new step.

## Evidence

Measured on 2026-12-02:

- SHA-256 `9a0fb7e0…76636f25`: the downloaded `solc-static-linux` and the list's `solc-linux-amd64-v0.8.28+commit.7893614a` agree.
- `FOUNDRY_SOLC=/nonexistent/solc forge config --root contracts` prints `solc = "/nonexistent/solc"` (forge 1.0.0).

## Handoff

The pin follows `solc_version` in `contracts/foundry.toml`; a compiler change updates the URL and hash in both workflows.

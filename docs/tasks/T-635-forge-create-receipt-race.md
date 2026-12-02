# T-635: The deploy test survives anvil's receipt race

- **Lane:** settlement
- **Phase:** 2
- **Depends on:** T-383, T-410
- **Paths this task may touch:** `packages/settlement/evm/deploy-script.test.ts`, this file
- **Human gate:** no
- **Status:** done with the merge of pull request 856 on 2026-11-30
- **Agent/session:** agent-a79badea (subagent of the coordinator), 2026-11-30
- **Roadmap row:** none

## What exists

`contracts/script/deploy-sepolia.sh` already settles a failed `forge create` from the chain (T-410, `settle_send`): when the creation is mined at the expected nonce with this build's code, it takes it and sends nothing again. The test "a send that reached the chain and then failed is taken from the chain, not sent again" pins that path with a stand-in for forge. Nothing in the script needs to change.

## Intent

The anvil job failed once on 2026-11-30 (run 46387907654, job 141742843160, PR 853): the happy-path deploy test (T-383) found two recovery lines on stderr. `forge create` had exited 1 with "contract was not deployed" for a creation anvil had mined, and the script took that creation from the chain, as designed.

Goal: find why forge reports a mined creation as not deployed, prove it with a measured reproduction, and fix the test, the script call or the anvil setup, whichever the evidence supports.

Non-goals: changing the deploy script's recovery or its messages; upgrading Foundry in CI (a CI change, kind 11, Rafa's); rerunning CI to get past the failure.

## Context

- Foundry issue 10944, "`eth_getTransactionReceipt` sometimes fails to return tx right after mining", fixed by foundry PR 10946 (2025-07-07), first released in v1.3.0. CI and the Mac pin Foundry 1.0.0.
- anvil 1.0.0, `crates/anvil/src/eth/api.rs`: `eth_getTransactionReceipt` answers null while the transaction is still in the pool. `crates/anvil/src/service.rs`: the pool drops a mined transaction only after the block is stored, in a later poll of the node service. Between the two, `eth_getBlockByNumber` lists the transaction and its receipt reads null.
- alloy-provider 0.9.2 (forge 1.0.0's), `heart.rs` `get_receipt`: once the heartbeat sees the transaction in a block, one receipt read follows; a null answer returns `RpcError::NullResp` with no retry.
- forge 1.0.0, `crates/forge/bin/cmd/create.rs`: every `PendingTransactionError` becomes `ContractDeploymentError::ContractNotDeployed`, printed as "contract was not deployed".

## Acceptance criteria

- [x] The cause is named and reproduced, with failure counts.
- [x] The happy-path test passes on the exact stderr of run 46387907654 and still fails on any other stderr: another forge error, a creation taken under another name or nonce, a second send, or any extra line.
- [x] The settlement anvil suite, as CI runs it, passes several times in a row.

## Out of scope

- Foundry 1.3.0 or later in CI and on the Mac, which removes the race at its source. Proposed in Handoff.

## Evidence

- **Cause** [measured, with code read upstream]: anvil 1.0.0 lists a mined transaction in its block while its receipt still reads null; forge 1.0.0 turns that one null read into "contract was not deployed" and exits 1. The script then finds the creation on chain and takes it, which puts the two lines on stderr.
- **anvil's window** [measured, `reports/scratch/anvil-receipt-race.mjs`, local anvil 1.0.0 on the Mac]: 1,000 transactions, a block read then a receipt read for each. Idle machine: 0 of 1,000 showed the block with a null receipt. With 16 busy processes on 8 cores: 1 of 1,000 did.
- **forge alone** [measured, `reports/scratch/forge-create-loop.sh`]: 600 of 600 `forge create` runs of DrandQuicknetBeacon succeeded on an idle Mac (4 loops of 150, one anvil each), and 600 of 600 under 16 busy processes. The race is rare on the Mac; CI runs several anvils and forge processes on fewer cores.
- **forge in the window** [measured, emulated window, `reports/scratch/receipt-window-proxy.mjs`]: a proxy nulls one receipt read once a hash-only block read has listed the transaction, as anvil does inside its window. 50 creations through it: 16 failed with "contract was not deployed", 34 succeeded, 0 failed otherwise, and all 50 were mined. The proxy nulled 16 reads: each null after the block was seen was one failure.
- **The deploy in the window** [measured, emulated window, `reports/scratch/deploy-through-window.sh`]: the deploy script with the window on its third creation exited 0, wrote the record, and printed the same two stderr lines as run 46387907654 (DrandQuicknetBeacon at nonce 2). On that stderr the old assertion `stderr === ''` fails; the new `unexplained(stderr) === ''` passes.
- **CI frequency** [measured]: of the 60 most recent failed CI runs (back to 2026-11-14 21:18 UTC), only run 46387907654 holds "contract was not deployed". At least 1,000 CI runs started in that period [measured, `gh run list`].
- **New tests** [measured]: `pnpm vitest run packages/settlement/evm/deploy-script.test.ts -t T-635` failed before the helper existed (2 failed) and passes after it (2 passed). ESLint on the file: no findings.
- **Settlement anvil suite, as CI runs it** [measured]: `pnpm vitest run packages/settlement/evm packages/testkit/src/runner.test.ts` passed 3 of 3 runs, 382 of 382 tests each, none skipped, in 911 s, 619 s and 876 s, while other sessions held the Mac's load average between 55 and 119.
- **Typecheck** [measured]: `pnpm build` (`tsc -b`) passes.

## Decisions

- **Fix the test's expectation, narrowly.** The recovery is the script's designed, correct answer to a creation forge lost although the chain mined it (T-410). On anvil 1.0.0 that loss can happen on the happy path, through no fault of the script. The happy-path test now removes exactly one shape before it asserts an empty stderr: forge's "contract was not deployed" exit for a creation, directly followed by the script taking the same contract at the same nonce with nothing sent again. Any other line still fails the test. The test "the deploy sends each creation at the next nonce, in order" still proves five creations at nonces 0 to 4.
- **The script and the anvil setup stay as they are.** forge 1.0.0 has no option that avoids the null read, and every anvil 1.0.0 mining mode drops the transaction from the pool after it stores the block. Interval mining makes the race rarer but leaves it in place, and makes the suite slower.

## Handoff

- Done: the cause, the reproductions and the narrow test fix, in `packages/settlement/evm/deploy-script.test.ts`.
- Not done: Foundry 1.3.0 or later in CI and on the Mac would remove the race at its source (foundry PR 10946). It is a CI and toolchain change (kind 11, Rafa approves) that touches every Foundry job; it belongs on the triage list, not in this task.
- Resume: the scratch scripts named in Evidence live in `reports/scratch/` of the task's checkout and are not committed.
- Open question: none blocking. The CI runner's exact load at the failure is unknown [guessed: several anvils and forge processes on the runner's cores widened the window].

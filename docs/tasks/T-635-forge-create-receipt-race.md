# T-635: The deploy test survives anvil's receipt race

- **Lane:** settlement
- **Phase:** 2
- **Depends on:** T-383, T-410
- **Paths this task may touch:** `packages/settlement/evm/deploy-script.test.ts`, this file
- **Human gate:** no
- **Status:** in progress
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

- [ ] The cause is named and reproduced, with failure counts.
- [ ] The happy-path test passes on the exact stderr of run 46387907654 and still fails on any other stderr: another forge error, a creation taken under another name or nonce, a second send, or any extra line.
- [ ] The settlement anvil suite, as CI runs it, passes several times in a row.

## Out of scope

- Foundry 1.3.0 or later in CI and on the Mac, which removes the race at its source. Proposed in Handoff.

## Evidence

Fill this in before review. Label each item measured, inferred or guessed.

## Decisions

## Handoff

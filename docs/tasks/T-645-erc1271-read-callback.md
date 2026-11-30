# T-645: The operators read a wallet that calls the rules contract as the chain does

- **Lane:** settlement
- **Phase:** 2
- **Depends on:** T-549 (the node's ERC-1271 read), T-643 (the R6 run that found the defect)
- **Paths this task may touch:** `packages/settlement/evm/signer-reads.ts`, `packages/settlement/evm/contract-signers.test.ts`, this file
- **Human gate:** no for the change; the operator deploy that carries it waits for Rafa
- **Status:** review
- **Agent/session:** t-erc1271-read-fix (started by the coordinator, 2026-11-30)
- **Roadmap row:** N233

## What exists

`chainSignerCheck` in `packages/settlement/evm/signer-reads.ts` answers, off chain, whether a contract signer accepts a signature through ERC-1271. The operators use it before they relay a message and when they follow a mined transaction (`EvmSettlement.signerCheck` and `minedCheck`). Since T-549 PR 4 (red team M2) it runs an `eth_call` to the rules address with that address's code replaced by a small checker, so the wallet sees the rules contract as `msg.sender`, a static call and a non-zero gas price, as on chain.

On 2026-11-30 a Crow Vault funded a deal on Sepolia (T-643; transaction `0xd0608900b7a494dc854e4e704f1c66de14a4ff70319b65db7cef86a0e55a0bff`, block 12,245,240). Both operators refused to follow it. The vault's `isValidSignature` calls its module, and the module calls `rules.typedDataHash`. During the node's read that address held only the checker, so the call reverted and the vault answered no. The task is still needed: no vault-paid deal can be followed until the read changes.

## Intent

Make the node's ERC-1271 read give the answer the rules contract gives on chain for a wallet that calls back into the rules contract, and keep what T-549's M2 fix gave: the caller, the static context and the gas price. Input: a signer, a digest, a signature, a block. Output: yes or no, as the chain would answer. Non-goals: no contract change (the contracts are frozen for the audit), no change to which blocks are read.

## Context

- `docs/tasks/T-549-contract-seller-checks.md`, red team M2 (why the code is replaced);
- `HoldbackRules._requireSigned` (`contracts/src/HoldbackRules.sol`), Solady's `SignatureCheckerLib`;
- the R6 note `r6-node-1271-callback.md` in the coordinator's shared notes folder, fix option 1.

## Acceptance criteria

- [x] An anvil test deploys a wallet whose `isValidSignature` calls `rules.typedDataHash` and answers yes only when the domain is the deployed one. The chain answers yes; before the fix the node refused its agreement.
- [x] After the fix the node relays that wallet's agreement and funding, and follows its settlement sent through another contract at its block (`applied: 1, behind: 0`).
- [x] The checker still asks the signer by a static call from the rules address at the operator's gas price.
- [x] Every settlement test passes, the anvil suites included.
- [x] One red team; blocking findings fixed.
- [x] The live vault funding reads yes through the patched read at its block.

## Out of scope

- Any change under `contracts/`.
- The operator deploy (Rafa's word, through the coordinator).

## Evidence

- **Measured, the test fails before the fix:** `pnpm vitest run packages/settlement/evm/contract-signers.test.ts -t T-645` on the old `signer-reads.ts`: the wallet's direct `isValidSignature` call answers `0x1626ba7e` on chain, and the node refuses the agreement with "agree_and_fund refused: invalid_signature: Agree signature does not recover to" the wallet.
- **Measured, the test passes after it:** the same file, 10 of 10 tests pass on anvil.
- **Measured, every settlement test:** `pnpm vitest run packages/settlement`: 33 of 33 files, 434 of 434 tests passed, none skipped, 614 s.
- **Measured, static checks:** `pnpm typecheck` clean; `pnpm exec eslint` on both changed files clean; `tests/read-after-write.lint.test.ts` passes.
- **Measured, the live case:** `reports/scratch/t645/probe.mjs` (not committed) runs the patched `chainSignerCheck` against Sepolia through a public RPC, read only, on transaction `0xd0608900b7a494dc854e4e704f1c66de14a4ff70319b65db7cef86a0e55a0bff` (vault `0xCA1E7727ff342644228615710eA19Ee20e0C171d`, rules `0xaAF8A86e54B1Cb867c00BD452c78981664153d56`). At blocks 12,245,239 and 12,245,240 it answers yes for the vault's agreement and no for a changed digest. The R6 session measured "execution reverted" for the old read at the same block.
- **Not done:** a full fork replay of the vault client's funding through the operator. The anvil test covers the agreement relay and the follow, and the live probe covers the exact read; together they stand in for it (inferred).
- **Measured, red team:** no blocking finding; the residuals are under Handoff.

## Decisions

- **The checker delegates callbacks to the real rules code.** On the top-level call (CALLER equals ORIGIN, the operator's relayer) it runs T-549's check unchanged. On any other call into the rules address, which can only come from the signer during its check, it DELEGATECALLs the deployed rules runtime, read by `getCode` at the same block and placed by state override at a fixed spare address. `address(this)`, the storage and Solady's cached domain stay the rules contract's, and a delegate call inside a static call stays static. Option 2 of the R6 note (an `eth_call` from the rules address with no override) was not taken: it is not a static call, which M2 asked for.

## Handoff

**Done:** the read change, its anvil test, the red team (no blocking finding) and the live read of the vault funding. The operators follow vault-paid deals only after an operator deploy, which waits for Rafa's word through the coordinator.

**Residuals the red team found (not blocking):**
- A followed transaction is read at the end of its block, not at the point in the transaction where the rules contract checked the signature. A wallet whose answer reads the rules contract's state, such as `dealOf(id).stage` or `deliveryHashOf(id)` (which `decide` writes before it checks the adjudicator), can be accepted on chain and refused by the node. The deal then falls behind on that node; settlement on chain is untouched. Before this change such a wallet was refused in every case, so nothing got worse. Crow Vault reads only `typedDataHash`, which has no state. The exact answer needs a trace or replay of the transaction; reading at block N−1 would catch the transaction's own writes but miss earlier transactions in the block. The red team's fixture is in `reports/scratch/t645/attack.t645-stateful.redteam.test.ts` (not committed; scratch is ignored). Candidate roadmap triage item.
- T-549's "refuse a signer after a relay that reverts after a passing simulation" exists only for `agreeAndFund` (`strikeFunding`). This predates the change; the full simulation before each relay still keeps the relayer from paying for a reverted transaction.
- Each contract-signer check sends one more `eth_getCode` (cached per check), and each `eth_call` carries the rules runtime (20,839 bytes) as an override. Request-size limits of hosted RPCs were not tested; the Sepolia public node took it.

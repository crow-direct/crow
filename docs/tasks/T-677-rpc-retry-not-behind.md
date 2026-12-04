# T-677: A provider's passing error delays a deal; it no longer strands it

- **Lane:** settlement
- **Phase:** 2
- **Depends on:** T-645 (signer reads at the transaction's block), T-643 (the vault-paid buyer)
- **Paths this task may touch:** `packages/settlement/evm/evm-settlement.ts`, `packages/settlement/evm/errors.ts`, `packages/settlement/evm/errors.test.ts`, `packages/settlement/evm/contract-signers.test.ts`, this file
- **Human gate:** yes, for the operator deploy only
- **Status:** in progress
- **Agent/session:** t-stable-2026-12-03, a side session of the coordinator
- **Roadmap row:** N266
- **Change kind:** 5 (settlement code), with one red team

## What exists

- The follower rebuilds each transaction that touches a deal (`follow()` → `step()` in `evm-settlement.ts`). For a call another contract forwards, such as a vault module's `agreeAndFund`, it checks the signatures at the transaction's block. For a contract signer, that means `getCode` and an ERC-1271 call at that block (`signer-reads.ts`, T-645).
- Any exception from `step()` went to `fallBehind()`. A book that is behind never retries: later transactions only queue (`stillBehind`). The deal shows the contract's state with a "Behind the chain" notice, and the operator refuses to relay for it.
- Measured on 2026-12-03 at 19:14 UTC, during the stable pass on 27b73820: the vault-paid deal `0xef205f63…688b` was funded from the procurement vault. Both operators answered "could not rebuild transaction 0x25a824b1…: block not found: 0xbb2585" (from the Tenderly gateway), and the deal stayed behind. The seller never saw the funding, so the deal refunds at its deadline.

## Intent

A provider error that passes (a block the gateway has not seen yet, a timeout, a rate limit, a 5xx) must delay the deal, not strand it. On such an error the node leaves the transaction unapplied and tries again on a later pass, with a bounded backoff: a little forgiveness at the edge of a lagging provider. The deal goes behind only on a real mismatch, or once the provider has failed for a stated time. A retry never applies a transaction twice, never skips one, and never applies a later one before an earlier one.

Non-goals: recovering books that are already behind (see Decisions); changing what counts as a valid transaction; other providers' failures outside the follower (the chain sync already fails closed and moves no cursor).

## Acceptance criteria

- [x] A transport error while rebuilding a transaction leaves the book's state and log unchanged. The transaction is not marked applied, and the book carries a pending retry with the reason, the tries and the next time.
- [x] A later pass at or after that time applies the transaction once. Later transactions for the same deal wait, then apply in chain order.
- [x] The backoff starts at 5 s, doubles, and is capped at 5 min. After 30 min of failures the deal goes behind with the tries and seconds in its notice.
- [x] An error that is not the provider's (a revert, an error of the node's own) puts the deal behind at once, as before.
- [x] While a retry is pending, the API's notice says "Catching up with the chain". The operator refuses relays, and a timeout relay first forces one catch-up, then refuses cleanly if the deal still trails. The timeout keeper plans a retrying deal from the chain, as it does for a deal that is behind.
- [x] Every retry pass counts: a pass that cannot read the deal's logs, or does not find the retried transaction among them, moves the backoff and the ceiling too.
- [x] Tests reproduce "block not found" and "timeout" during a contract buyer's funding through another contract.
- [x] Red team: no Critical or High finding; the three Medium findings are fixed and their attack tests pass.
- [ ] After the operator deploy, the vault-paid pass runs two deals to Released on both operators.

## Out of scope

- The approvals runner's result line, which shows only the first deal's final state (it read "Released / Released" while deal 2 was stuck): triage.
- A deletion record served by api2 is op1's, signed by op1's receipt signer, while the schema says to verify with GET /v1/status: triage.

## Evidence

- `pnpm exec vitest run packages/settlement/evm/contract-signers.test.ts -t "T-677"`: 10 of 10 passed on anvil, the red team's 5 included [measured].
- **Red team** (subagent, 2026-12-03). It found no Critical or High issue, and three Medium ones, now fixed [measured: each attack test failed before the fix and passes after]:
  - M1: a reorg that drops the retried transaction left the deal catching up with no end (`attack.T-677-reorg-drops-retried-tx`).
  - M2: a failing log read had no backoff, so every pass scanned the whole history again (`attack.T-677-retry-read-fails-without-backoff`).
  - M3: a timeout relay during a retry failed with an internal "divergence" error, where a deal that is behind relays it (`attack.T-677-timeout-relay-while-retrying`, with its control).
  - It also confirmed `attack.T-677-partial-read-then-retry`: a read that fails mid-rebuild adds no event, and the retry applies the funding once with the hash chain intact.
  - The Low findings go to the Handoff.
- `pnpm exec vitest run packages/settlement/evm/errors.test.ts`: 19 of 19 passed [measured].
- `pnpm exec vitest run packages/settlement/evm`, on anvil, after the red-team fixes: 25 files, 342 of 342 tests passed in 847 s [measured].
- `pnpm typecheck`, and `eslint` on the four changed files: clean [measured].

## Decisions

- **The retry clock is the settlement's clock** (`now()`: the wall clock on Sepolia, the simulated clock on anvil), so tests advance it instead of sleeping.
- **The retry runs through `catchUp()`**, which reads the deal's own logs from the deployment block and replays every unapplied transaction in chain order. The chain sync's cursor still moves, so other deals are never held back. Pending books skip the pass's stage check, which would otherwise put them behind at once, because the contract is ahead of the book on purpose.
- **A book already behind does not recover.** While behind, `follow()` marks every later transaction applied, and `custodyBehind()` can emit `key.released` events from their logs. Replaying from the stuck transaction would emit those events a second time and break the hash chain. A deal that is behind still settles on chain by its timeouts, and the view serves the contract's state. Deal `0xef205f63…688b` refunds at its deadline under the old build in any case.
- **Ceiling: 30 minutes.** The lag measured on 2026-12-03 was under one block (about 12 s). The ceiling bounds how long a hostile or broken provider can keep a deal waiting before the notice turns into "Behind the chain", the old outcome.

## Handoff

- **Open:** the operator deploy (Rafa), then the vault-paid pass on the deployed commit, then the stable tag on it.
- **Red team, Low, not fixed:**
  - L2: `transportFailed` treats `-32603`, "upstream connect error" and "no backend is currently healthy" as real errors, so those still put a deal behind at once (the old behaviour). It treats any `HttpRequestError`, a 400 included, as passing; at worst that delays "behind" by 30 minutes.
  - L4: during a retry, `settlePosted` can drop an unconfirmed posted delivery copy after deliverBy plus grace.
  - L5, older than this change: `seen()` saves the transaction as applied before the rebuild's reads. A crash in that gap restores it as applied when it never was.
  - L1: a retry that hits the ceiling through `retryFailed` leaves the relay lane row open until the next `land()`.

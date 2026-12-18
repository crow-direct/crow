# The release rehearsal

One command per flow runs Crow's served downloads, as built, against a local world: anvil with the phase-one contracts, both operator nodes from `apps/demo-cloud` with the deployed limits from `wrangler.op1.jsonc`, and stand-in judges that pass work meeting the terms. Test tokens only. Nothing here reaches a live service, except `freshness --live` and `money --live`, which only read.

```
node apps/demo-cloud/scripts/release/rehearse.ts buy            # buy.mjs against serve.mjs, the same order 10 times in a row
node apps/demo-cloud/scripts/release/rehearse.ts verdict        # verdict.mjs, two people, the same partner 10 times in a row
node apps/demo-cloud/scripts/release/rehearse.ts faults         # every fault case once; name cases to run some
node apps/demo-cloud/scripts/release/rehearse.ts freshness      # how far the operators' view lags the chain, on anvil
node apps/demo-cloud/scripts/release/rehearse.ts freshness --live --minutes 10   # the same, read-only, on Sepolia
node apps/demo-cloud/scripts/release/rehearse.ts money --live   # every deal on the live Sepolia contracts, read-only
node apps/demo-cloud/scripts/release/rehearse.ts matrix --from reports/rehearsal   # the fault matrix, from the fault reports
```

Each party runs in its own folder under the system's temporary folder, which must be outside any Git working tree (the seller's tools refuse keys inside one); the harness checks this. It needs `pnpm install`, `pnpm build`, `contracts/out` (`cd contracts && forge build`) and anvil on `PATH`. A flow stops at the first unclean run. Each command writes `report-<what>.json` under `reports/rehearsal/` (git ignores `reports/`), or under `--out <folder>`.

## Clean

A run is clean when all of these hold:

- The buyer's tool exits 0 and says Released. The file it saved has the SHA-256 of the bytes the seller's API returned, computed apart from the tool. Its receipt (the deal record file) is for this deal, and none of its own checks fail: the terms' and delivery's signatures, the operators' signed receipts, and both operators agreeing.
- The chain (`dealOf`) and both operators (`escrowState`) say Released.
- The seller's API was asked to start the job under one idempotency key: a retry after a lost reply carries the same key.
- Money reconciles from chain events alone (below), and the seller's token balance rose by exactly the price.
- Nobody typed anything beyond the documented commands: the quote, then the approve command the quote printed.
- No party printed a warning, and the operators reported no error.

For the verdict flow: every step exits 0, the seller sees ACCEPTED on attempt 1, both people save the same verdict, and the buyer's `read` says THIS VERDICT CHECKS OUT. A third person's `check` passes with the judge from discovery and the exact file, fails with a changed file or another judge, exits 2 with no judge, and warns with no file. Only `/v1/verdicts` takes a write, and the chain logs nothing.

## Evidence per run

Each run's report keeps the fault, the commands run, the balances before, the ledger from events (buyer debit, hold, seller credit, refund, judge fee, operator fee, gas in wei) and the balance changes, the file's SHA-256 against the known one, the decision (judgment record hash and transaction, or the verdict's IDs), timestamps, and a redacted receipt (its hash, outcome, transactions and the count of its checks). `rehearse.ts matrix` lays them out by the boundaries of the release review's fault matrix; a case that is not as expected, or a boundary no case covers, reads HOLD.

## Fault cases

`faults.ts` lists each case with what it does, the party that owns the behaviour and the expected end. They cover a lost reply at each write of each party, a killed process at each step of the buyer and the seller with a restart by the same command, operator restarts, World restored to an earlier moment, a slow chain, a slow RPC node, a node that refuses wide log ranges, and nodes that lag the head. A case passes when the deal ends as a clean run does, after at most a restart by the same command. After a fault that leaves the tool running, the harness runs only a recovery command the tool printed; a step that fails without printing one fails the case. A party's notice about the fault it recovered from does not fail a case; the report lists each one.

`boundaries.ts` adds a case for each boundary of the release review's fault matrix: two resumes at once, a changed body under one idempotency key, a wrong chain, token, payee or judge, a fee changed after the quote, every judge down, a relay that refuses transactions, a reclaim sent straight to the chain, a replaced funding block, a damaged deal row and deleted terms across a restore, an inconclusive or slow panel, terms past their hours, new orders while the service or its chain reader is down, and a code rollback with a deal open. The rollback case needs `REHEARSAL_ROLLBACK_TO`, the path of a built checkout of the release to roll back to (`pnpm install && pnpm exec tsc -b apps/demo-cloud` there); CI builds 87a674c9 for it.

`expected.json` lists the failures known today, each with its ticket and owner. `rehearse.ts` exits 0 when every failure is listed there, and 1 on any other.

## Money

`money.ts` reconciles each deal from the chain alone, at the finalized block:

- the funding call's terms (price, fee, payment and payout addresses), read from its input;
- the buyer's debit equals the hold (price + fee) plus the operator fee, and the hold equals `JobFunded`;
- the operator fee equals the published schedule;
- the payout, the judge's fee and any refund match the outcome: accepted pays the price to the seller and the fee to the deciding judge; rejected refunds the price and pays the fee; early accept pays the price and refunds the fee; a reclaim or a default refunds both; a mutual settlement splits the hold;
- each settlement's token transfers out of the escrow match its events, address by address;
- the escrow's token store holds exactly the open deals' holds.

Any difference fails the run.

## Freshness

The operators' `head.lagSec` is always 0 (`apps/operator/src/server.ts`), so the measures come from elsewhere:

- **Live, read-only:** each deal's `updatedAt` from the operators against the block time of its last step on chain; the head, safe and finalized blocks from a public node; the operators' `settlementTime`, which follows the wall clock.
- **Local:** the moment each state shows on chain and on both operators, sampled every 100 ms; and World's in-memory read cursor against the head (blocks behind, and how long the oldest unread block has waited).

A correct `lagSec` needs, from each operator: the newest block its sync has read through and that block's time; the head block it last saw and when; the time of its last sync pass that succeeded; and a state, Unknown, once no pass has succeeded for longer than a few polls. The lag is then the head's time minus the time of the newest block read, plus the age of the last pass. Compare it with a head read from a node the operators do not use.

## In CI

`.github/workflows/rehearsal.yml` runs every part on Mondays and Thursdays at 03:30 UTC, in seven parallel jobs, so two runs are 3 or 4 days apart (Rafa, 2026-12-18: at most once every 3 days). Run it by hand (Actions, "rehearsal", Run workflow) only to check a release before it ships, or to check a change to this harness. A job fails when it cannot run (no anvil or no `contracts/out`), so it never passes by skipping.

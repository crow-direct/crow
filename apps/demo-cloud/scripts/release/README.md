# The release rehearsal

One command per flow runs Crow's served downloads, as built, against a local world: anvil with the phase-one contracts, both operator nodes from `apps/demo-cloud` with the deployed limits from `wrangler.op1.jsonc`, and stand-in judges that pass work meeting the terms. Test tokens only. Nothing here reaches a live service, except `freshness --live` and `money --live`, which only read.

```
node apps/demo-cloud/scripts/release/rehearse.ts buy            # buy.mjs against serve.mjs, the same order 10 times in a row
node apps/demo-cloud/scripts/release/rehearse.ts verdict        # verdict.mjs, two people, the same partner 10 times in a row
node apps/demo-cloud/scripts/release/rehearse.ts faults         # every fault case once; name cases to run some
node apps/demo-cloud/scripts/release/rehearse.ts freshness      # how far the operators' view lags the chain, on anvil
node apps/demo-cloud/scripts/release/rehearse.ts freshness --live --minutes 10   # the same, read-only, on Sepolia
node apps/demo-cloud/scripts/release/rehearse.ts money --live   # every deal on the live Sepolia contracts, read-only
```

It needs `pnpm install`, `pnpm build`, `contracts/out` (`cd contracts && forge build`) and anvil on `PATH`. A flow stops at the first unclean run. Each command writes `report-<what>.json` under `reports/rehearsal/` (git ignores `reports/`), or under `--out <folder>`.

## Clean

A run is clean when all of these hold:

- The buyer's tool exits 0 and says Released; the work it opened and the file it saved are the exact bytes the seller's API returned; it saved a receipt (the deal record) with no problem.
- The chain (`dealOf`) and both operators (`escrowState`) say Released.
- The seller's API was asked to start the job under one idempotency key: a retry after a lost reply carries the same key.
- Money reconciles from chain events alone (below).
- Nobody typed anything beyond the documented commands: the quote, then the approve command the quote printed.
- No party printed a warning, and the operators reported no error.

For the verdict flow: every step exits 0, the seller sees ACCEPTED on attempt 1, the buyer's `read` says THIS VERDICT CHECKS OUT, a third-person `check` with the judge from discovery agrees, and the rules contract logs nothing.

## Fault cases

`faults.ts` lists each case with what it does, the party that owns the behaviour and the expected end. They cover a lost reply at each write of each party, a killed process at each step of the buyer and the seller with a restart by the same command, operator restarts, World restored to an earlier moment, a slow chain, a slow RPC node, a node that refuses wide log ranges, and nodes that lag the head. A case passes when the deal ends as a clean run does, after at most a restart by the same command. A party's notice about the fault it recovered from does not fail a case; the report lists each one.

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

## In CI

`.github/workflows/rehearsal.yml` runs every part on each pull request and each night, in seven parallel jobs. A job fails when it cannot run (no anvil or no `contracts/out`), so it never passes by skipping.

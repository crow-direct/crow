# T-668: The commitments listing answers in well under a second

- **Lane:** api
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** `apps/operator/src/server.ts`, `apps/operator/src/listing-cost.test.ts`, `packages/settlement/src/interface.ts`, `packages/settlement/evm/evm-settlement.ts`, `packages/settlement/evm/wall.test.ts`, `packages/settlement/sim/simchain.ts`, `docs/api.md`, this file
- **Human gate:** no for the code; the operator deploy waits for Rafa
- **Status:** review
- **Kind:** 4, API and operator code, with a small read-path change in `packages/settlement/evm` (kind 5's one review)
- **Agent/session:** listing-speed side session, started by the T-667 deploy-plan session
- **Roadmap row:** N280

## What exists

`GET /v1/commitments` lists commitment states by party, role and escrow state (`docs/api.md`, Reads). Two callers depend on it:
- the deploy's deal guard (`scripts/deploy-lib.mjs`, `docs/operations.md`, "The deal guard"), which reads each demo adjudicator's open deals with `limit=200`;
- buyers in the request-inbox flow (ADR-0057), who find offers with `?party=<buyer>&role=buyer`.

On 2026-12-03, at about 16:15 UTC, the route was too slow on both live operators (measured by the T-667 deploy-plan session, commit ede1c1d3 live):

| Query | Answer |
| --- | --- |
| `?limit=5` | none in 40 s, on both nodes |
| `?party=<demo adjudicator>&role=adjudicator&escrowState=Delivered&limit=50` | timed out at 20 s |
| `?party=<test buyer>&role=buyer&limit=5` | 10.6 s |
| `/v1/status`, `GET /v1/commitments/{id}` | about 0.1 s |

The Sepolia world held about 264 deals (event seq 0 to 2150).

## Intent

Make the listing answer in well under a second for these queries, and pin its cost with tests.

The cause, read from the code:
1. The handler read the full state of every deal that matched the party filter, and only then cut the page. `?limit=5` read the state of all 264 deals.
2. On EVM settlement, each full state read fetches two token balances (buyer payment address and seller payout address) with `balanceOf` over Sepolia RPC. The reads run one after another. The balance cache lasts 4 s, so it expires part way through a long listing.

So one unfiltered page cost up to 528 sequential RPC reads (inferred from the code: 264 deals, 2 reads each, minus cache hits).

The fix:
- `Settlement.state(id, { balances: false })` returns the state without balances. On EVM it reads only the in-memory book: no RPC.
- The listing filters party and role on its index, sorts newest first, applies the cursor, then reads balance-free state one deal at a time. It stops once it holds `limit + 1` rows.
- Listed states carry no `balances`. A balance is a wallet fact, not a deal fact, and is served by `GET /v1/commitments/{id}` and `GET /v1/balances/{address}`. `balances` is optional in `commitment-state.schema.json`, so the contract is unchanged.

Non-goals: a secondary index by escrow state, a multicall for balances, any change to the single-commitment read.

## Acceptance criteria

- [x] A listing page makes zero token-balance reads, on EVM and on SimChain.
- [x] An unfiltered or party-filtered page reads at most `limit + 1` states.
- [x] A state-filtered page stops reading states once it is full.
- [x] Walking every page of a filtered listing returns each matching deal once, newest first, the same set a full scan finds.
- [x] `GET /v1/commitments/{id}` still carries both balances.
- [x] `docs/api.md` says listed states carry no balances.
- [ ] After Rafa's operator deploy: the three queries above answer in under 1 s on both nodes.

## Evidence

- Measured: `apps/operator/src/listing-cost.test.ts`, over 300 synthetic deals with a counting settlement:
  - `?limit=5`: 6 state reads, 0 balance reads;
  - `?party=<buyer>&role=buyer&limit=5`: 6 state reads, 0 balance reads;
  - `?party=<adjudicator>&role=adjudicator&escrowState=Delivered&limit=5`, one deal in five Delivered: 30 state reads, 0 balance reads.
- Measured: against the old handler, the same file fails 3 of its 4 tests. Every page read 300 states and 600 balances.
- Measured: `packages/settlement/evm/wall.test.ts`: `state(id, { balances: false })` makes 0 `balanceOf` reads and carries no `balances`; `state(id)` makes 2 and carries both.
- Measured: `pnpm typecheck` passes; `pnpm vitest run apps/operator packages/settlement apps/demo-cloud`: 80 files passed, 20 skipped (the anvil files), 848 tests passed, 2 expected failures, in 257 s; `pnpm lint` passes.
- Review: one reviewer pass, PASS, no blocking findings.
- Inferred: on the live world, `?limit=5` drops from up to 528 sequential RPC reads to 0, and the guard's `limit=200` adjudicator query to 0. The remaining cost is in-memory work over about 264 index entries. Not yet measured live: the deploy waits for Rafa.

## Decisions

- Listed states drop `balances` instead of fetching them in parallel or by multicall. No caller reads balances from the listing (searched `scripts/`, `examples/`, `tools/`, `site/`), and up to 400 balance reads for a `limit=200` page would stay slow and load the RPC.

## Handoff

Done: the code, the tests and the docs line. Not done: the operator deploy, and the live timing of the three queries after it. Both wait for Rafa. Resume by deploying the operators (`docs/operations.md`), then time the three queries in "What exists" against both nodes and fill in the last criterion.

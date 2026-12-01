# T-648: vault-buy saves each deal's record and takes CROW_SELLER

- **Lane:** agent access (the vault client, in the vault repository `rafaeldavid/crow-agent-vault`)
- **Phase:** 2 (roadmap stage 2)
- **Depends on:** T-643 (`vault-buy` signs as the vault), T-617 (`buy.mjs` saves each deal's record)
- **Paths this task may touch:** in the vault repository, `client/vault-buy.ts`, `client/vault-buyer.ts`, `client/holdback.ts`, `client/README.md`. In this repository, this file only. No contract change.
- **Human gate:** no
- **Status:** review
- **Agent/session:** r6 follow-ups, a side session of the coordinator, 2026-12-01
- **Roadmap row:** N233
- **Change kind:** the vault client, in the vault repository's own pull request, with one review

## What exists

- `buy.mjs` saves each ended deal's record as `<key store>-files/<commitment ID>.record.json` since T-617, through `keepRecords` in `examples/deal-files.ts`: the outcome prints first, and a record not read within 30 s is reported as not saved.
- `vault-buy` printed the outcome only, so the cold buyer of 2026-12-01 called `deal-record` once a deal, which took a third allow rule.
- `vault-buy` read no `CROW_SELLER`; the cold buyer passed it as `buy.txt` teaches for `buy.mjs`.

## Intent

1. After a deal ends, `vault-buy` (both the vault buyer and the agent-key buyer) saves its record with Holdback's own `keepRecords` and `dealRecord`, beside the purchase folder: `<purchase folder>-files/<commitment ID>.record.json`. The `{"record": …}` line goes to stderr, as `buy.mjs` prints it.
2. `CROW_SELLER=0x<address>` before the command: an offer signed by any other key is refused, naming `seller`, before anything is signed. It checks the address as `buy.mjs` does (`sellerOf`), and refuses a `CROW_EXPECT.seller` that names another seller.

Non-goals: contract changes; `buy.mjs` or `try.mjs`.

## Acceptance criteria

- [x] An ended deal through `vault-buy` leaves `<purchase>-files/<id>.record.json` and a `{"record": …}` line on stderr.
- [x] `CROW_SELLER` naming another key refuses the offer before signing (by reading: `VaultBuyer.served()` and Holdback's `readOffer`); a malformed address is refused (measured).

## Evidence

- **The record, 2026-12-01** [measured]: the client's own loaders (`dealFiles`, `dealRecordModule` in `client/holdback.ts`) and the call `vault-buy` makes, run against the live operators for R6's deal `0xa544…d402`, read-only. The outcome line printed first. The record saved as `v-1-files/0xa544…d402.record.json`, 14,684 bytes, with 17 checks passed and 0 failed. The checks it left unrun need the deal key, which `vault-buy` passes.
- **CROW_SELLER, 2026-12-01** [measured, against a local anvil]: `CROW_SELLER=0x12` is refused ("CROW_SELLER is not an address"). A valid address that conflicts with `CROW_EXPECT.seller` is refused ("name one seller"). A valid address goes on to the quote.
- **Not measured**: a full purchase through `vault-buy` after this change. The local scripted world (`client/agents/run.ts`) fails to deploy at `client/agents/world.ts:125` (an ABI argument-count mismatch). That file is outside this diff. Rafa's live re-run measures the whole path (T-647, Handoff).

- **Review** [measured]: one reviewer pass. Its regression is fixed: the agent path's purchase listing read the new `p-…-files` record folder as a purchase. So is its minor gap: a queued record is now saved before a failure exits.

## Handoff

- The vault PR is https://github.com/rafaeldavid/crow-agent-vault/pull/24. Merge it before rafaeldavid/crow#877 (T-647).
- After both merge: update the vault clone the runner's setup names (`crestRoot`) to the vault's `main`, then run Rafa's live re-run (T-647, Handoff).

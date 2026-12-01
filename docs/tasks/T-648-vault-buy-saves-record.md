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

- [ ] An ended deal through `vault-buy` leaves `<purchase>-files/<id>.record.json` and a `{"record": …}` line on stderr.
- [ ] `CROW_SELLER` naming another key refuses the offer before signing; a malformed address is refused.

## Evidence

Filled in on the vault PR.

## Handoff

See the vault PR.

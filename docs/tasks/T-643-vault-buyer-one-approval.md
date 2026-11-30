# T-643: a buyer inside its owner's vault limits completes deals with no approval after setup

- **Lane:** agent access (the buyer's tools, the approvals runner, the buyer guides)
- **Phase:** 2 (roadmap stage 2)
- **Depends on:** T-554 (the vault and its guide), T-549 (a contract buyer's signature), T-584 and T-617 (the approvals runner and its cold buyer)
- **Paths this task may touch:** `tools/duet/approvals.ts`, `tools/duet/approvals.test.ts`, `tools/duet/README.md` (one row); `site/llms.txt`, `site/buy.txt` and `site/vault.txt` (through `site/build.mjs` and `site/check.mjs`); `docs/tasks/T-554-spend-controls.md` (its Sepolia evidence); this file. In the vault repository: `client/vault-buy.ts`, the new `client/vault-buyer.ts`, `client/README.md` and `client/docs/pay-through-a-vault.txt`. No contract, schema, operator or pinned bundle changes.
- **Human gate:** yes for the cold model runs only: they spend Rafa's model keys, so Rafa starts them. The site deploy is Rafa's.
- **Status:** in progress
- **Agent/session:** r6-vault-buyer, a side session of the coordinator, 2026-11-30
- **Roadmap row:** N233 (recommendation R6, approved by Rafa on 2026-11-26 and started on 2026-11-30)
- **Change kind:** 4 (the runner, with its tests), 1 (the guides), and the vault client in the vault repository's own pull request, with one red team because it signs.

## What exists

- The vault-as-buyer factory and module on Sepolia since 2026-11-26 (vault PR 22): the module takes only deals whose buyer is the paying vault (`VAULT_IS_BUYER`).
- The operators read a contract buyer's signature since T-549 (schema v0.12).
- `client/vault-buy.ts` in the vault repository signs only as the agent's key: with `CREST_BUYER=vault` it stopped before signing (`site/vault.txt`, "Not yet").
- The approvals runner (`tools/duet/approvals.ts`) counts a cold buyer's asks for one deal. T-617's cold buyers took a median of 5: three page reads and two commands.
- `site/buy.mjs` bundles `examples/buyer-signer.ts`, so the vault path cannot change that file without moving the pinned bundle.

## Intent

An owner funds a vault and sets its agent's limits once. The agent then buys inside those limits with no person's yes. Three parts:

1. `vault-buy` signs as the vault: the agent's key signs the agreement, wrapped as the vault's buyer signature, and the funding goes through the module. It reuses Crow's `Agent` and `verifyPrepared`, not `buyer-signer.ts`.
2. The runner gets a vault mode. A cold model buys twice from Crow's test seller through a funded vault, and the result splits its approvals into those a person gives once at setup (one allow rule per site and per command) and those per deal after setup.
3. The guides tell the principal to allow crow.direct once as a domain, so page reads ask once or not at all.

Non-goals: any change to the contracts, the operators, the schemas or `buy.mjs`; a factory fee; payment modules for spend outside Crow deals.

## Acceptance criteria

- [ ] `client/vault-buy.ts` signs as the vault, and a purchase through the 2026-11-26 factory on Sepolia ends Released, its transactions recorded in T-554.
- [ ] One cold buyer agent, given a funded vault and its owner's terms, completes a deal on Sepolia; the runner records approvals at setup and per deal after setup.
- [x] `site/llms.txt` and `site/buy.txt` tell the principal to allow crow.direct once (`WebFetch(domain:crow.direct)`); `node site/build.mjs && node site/check.mjs` pass within the first-deal budget.
- [x] The runner's vault mode has offline tests: the setup and after-setup split, the command's four shapes, the brief.

## Out of scope

- A per-deal approval rule inside the agent's own harness beyond the two allow rules.
- The red team's lower findings that need contract changes: they go to the vault's next-version backlog.

## Evidence

- **Local checks, 2026-11-30** [measured]: `pnpm exec vitest run tools/duet`: 3 files, 101 of 101 tests passed, 4 of them new for the vault mode. `pnpm typecheck` and `eslint tools/duet` are clean. `node site/build.mjs && node site/check.mjs` pass: the buyer's first-deal path is 4,997 of 5,000 tokens and the seller's 4,998, by the bytes-over-four estimate (no key set). Both paths stood at about 4,995 before this change, so each new guide line is paid for by trims in `llms.txt` and `buy.txt`. `site/buy.mjs` and `site/try.mjs` are unchanged.
- **The vault client on a fork of Sepolia, 2026-11-30** [measured]: an anvil fork, the 2026-11-26 factory, and the live operators and test seller.
  - `vault.txt`'s steps 2 to 6 create the vault `0xCA1E7727ff342644228615710eA19Ee20e0C171d`, which is also its address on Sepolia. They enable the module, grant the agent 5 tUSDC a deal, 20 a day, 50 in total and 2 open, list the test seller, and fund the vault.
  - The quote names the vault as buyer and payer. The faucet gave the vault its buyer mandate on Sepolia.
  - Before the seller was listed, the dry run refused with `CounterpartyNotAllowed`, naming the entry.
  - After listing, `approve` funded from the vault through the module, signed by the agent's key for the vault: transaction success, 477,189 gas. The live operators cannot see a fork, so the state stayed AcceptedByAdjudicator there.
- **Live on Sepolia:** waits for Sepolia ETH, which the coordinator asked Rafa for.

## Handoff

Filled in at review.

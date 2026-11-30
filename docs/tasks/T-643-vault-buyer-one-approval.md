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
- **The vault on Sepolia, 2026-11-30** [measured]: `vault.txt`'s steps from the owner key `0x4287…01D4`, with gas from the coordinator. Vault `0xCA1E7727ff342644228615710eA19Ee20e0C171d` on the 2026-11-26 factory; grant `0x0e275db1…3370` for the agent key `0x4558…C4AC` reads 5 tUSDC a deal, 20 a day, 50 in total, 2 open, with the default list; the test seller is listed; the vault holds 20,000,001 base units. Each transaction has status 1:
  - create `0xfed63b6ca4d66ecb62286e0b320d8e8cecd985ab4e6075d07b00a0befcad0050`, 1,186,287 gas;
  - setModule `0x3d2be6ea8bce2ce8bc9096f179d11f59ea79df90daafa3f661e4c41b1274ae4f`, 136,840 gas;
  - grant `0x8fc3948a7fab39ecccd3916209239601c96177f7c551e0460edeff67c4ef1d0f`, 698,088 gas;
  - list `0xc1d0be564a09430a5f61a762ef54b44bad9f79fd20b567b064ec52bd0ff4ce29`, 142,161 gas;
  - fund `0xee6c133bf536b7d4daab4353263cbee7cb809417d013610db20b90af288ac0ca`, 42,251 gas.
  These are 4 to 5 times the fork's gas for the same calls.
- **A vault-paid deal on Sepolia, funded but not followed** [measured]: commitment `0x53a891546e7795c930cd7fc09e605fe44cd6c9d956fc202307c5326f8352f3d9`.
  - The quote, the offer read (no differences from the defaults) and the vault's dry run passed.
  - `approve` funded it from the vault with the agent's key signing for the vault: tx `0xd0608900b7a494dc854e4e704f1c66de14a4ff70319b65db7cef86a0e55a0bff`, block 12,245,240, 1,467,997 gas. `dealOf` is Held, and the vault's balance fell by the 2 tUSDC hold.
  - Both operators mark the transaction "Behind the chain": by their reading the calldata does not carry valid signatures. So they record no funding event, and the test seller does not deliver.
- **The cause is in Crow's EVM node** [measured]: `vault.isValidSignature` returns the magic value for that Agree at the funding block and the blocks either side. The node's read (`packages/settlement/evm/signer-reads.ts`) replaces the rules contract's code with a forwarder (`RULES_CHECKER`). Made that way, the same read reverts, because the vault's answer calls the module, which calls the rules contract's `typedDataHash`. Details and two fix options are in the coordinator's notes folder, `r6-node-1271-callback.md`. The hold went back to the vault [measured]:
  - after deliverBy another key's `reclaim` refunded it on chain: tx `0xc867b90bd3ca5cbe383cbe8e72b04940c504d783f76a2e1315a881d8956e2d1f`, block 12,245,527, 2,000,000 base units to the vault. This session's own reclaim, sent from the owner key in the same block, reverted, 84,888 gas;
  - `module.close` (`0x154b78850ef6728dc13fd08aee0020e2aebdc573372e667e1c7685a683a42c36`, 95,591 gas) brought the grant's open count back to 0;
  - the vault again holds 20,000,001 base units.

## Handoff

- **Blocked:** the Released purchase and the cold buyer runs wait for the node fix above (kind 5, its own task and review), then an operator deploy on Rafa's word. After that, from this worktree: `reports/scratch/r6/vb.sh <quote URL> '{"rows":5}' 5000000 <defaults URL>`, then `vb.sh approve <id> 5000000`. Record the transactions in T-554.
- **The cold model run** (Rafa's keys), after the fix is live: the command in the PR, with `--vault reports/scratch/r6/setup.json`. The vault and the grant are set up; the setup file shares one store, so each run closes the earlier runs' ended deals.
- **Done here:** the client signs as the vault, proven on chain by the funding transaction above; the runner's vault mode; the guide lines.

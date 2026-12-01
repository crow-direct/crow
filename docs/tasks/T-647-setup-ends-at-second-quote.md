# T-647: the approvals runner ends setup at the second deal's first quote, and the vault buyer needs 2 rules

- **Lane:** agent access (the approvals runner, the vault guide)
- **Phase:** 2 (roadmap stage 2)
- **Depends on:** T-643 (the runner's vault mode and the cold run of 2026-12-01), T-648 (`vault-buy` saves the deal record and takes `CROW_SELLER`)
- **Paths this task may touch:** `tools/duet/approvals.ts`, `tools/duet/approvals.test.ts`, `tools/duet/tools.ts` (installed commands that take settings); `site/vault.txt` (through `site/build.mjs` and `site/check.mjs`); this file and `docs/tasks/T-648-vault-buy-saves-record.md`. No change to `site/buy.mjs`, `site/try.mjs`, the contracts, the schemas or the operators.
- **Human gate:** yes for the live re-run only: it spends Rafa's model keys, so Rafa starts it. The site deploy is Rafa's.
- **Status:** review
- **Agent/session:** r6 follow-ups, a side session of the coordinator, 2026-12-01
- **Roadmap row:** N233
- **Change kind:** 4 (the runner, with its tests) and 1 (one guide line)

## What exists

- `setupSplit` in `tools/duet/approvals.ts` ended setup at the first successful `approve`. On Rafa's cold run of 2026-12-01 (`2026-12-01T08-11-56-claude-buy`) deal 1's own `deal-record` call fell after that point, so the runner printed 2 setup rules and 2 approvals after setup. Read by hand, the run took 3 rules at setup and 0 after (T-643, Evidence).
- The run's one failed call was `vault-buy CROW_SELLER=0x… <quote URL> …`, the shape `buy.txt` teaches for `buy.mjs`. The runner's fence passed settings only to `buy-with-signer`, so it refused the call as a usage error.
- `site/vault.txt` told the owner to allow three rules, the third being `Bash(deal-record:*)`.

## Intent

Make the runner's count match what a person grants, and cut setup to 2 rules:

1. Setup ends right before the second deal's first quote (the first quote call after the first successful `approve`). The first deal counts whole, its record call included. A run with one deal has no after-setup count.
2. An installed command can declare that it takes leading settings as `buy-with-signer` does. `vault-buy` declares it, so `CROW_SELLER=0x…` reaches its environment.
3. The vault mode no longer offers `deal-record`: `vault-buy` saves each ended deal's record itself (T-648). Its usage line names `CROW_SELLER`.
4. `site/vault.txt` names 2 rules.

Non-goals: any change to `buy.mjs`, `try.mjs` or their pinned bundle; a live re-run (Rafa's keys).

## Acceptance criteria

- [x] `setupSplit` ends setup before the second deal's first quote; an offline test pins the cold run's shape (3 rules, 0 after setup).
- [x] Rafa's 2026-12-01 run, re-scored by the runner from its own record, gives 3 setup rules and 0 approvals after setup.
- [x] `vault-buy` takes `CROW_SELLER=0x…` in the runner and gets it as environment; a command that does not declare settings still gets the text as an argument.
- [x] `site/vault.txt` names 2 rules; `node site/build.mjs && node site/check.mjs` pass.

## Out of scope

- The live re-run: Rafa runs it (Handoff).

## Evidence

- **Re-score of Rafa's run, 2026-12-01** [measured]: `node reports/scratch/t647/rescore.ts <run folder> <out>` calls `measureRun` on the run's `record.jsonl` (`reports/scratch/t571/2026-12-01T08-11-56-claude-buy` in the R6 worktree).
  - Before: setup 2 rules (`WebFetch(domain:crow.direct)`, `Bash(vault-buy:*)`), 2 approvals after setup over 1 deal, 7 asks per deal.
  - After: setup 3 rules (`WebFetch(domain:crow.direct)`, `Bash(vault-buy:*)`, `Bash(deal-record:*)`), **0 approvals after setup** over 1 deal, 6 asks per deal (quote, approve, record, limits, resume, limits). 15 asks in all and 1 failed call, both unchanged.
- **With T-648, setup takes 2 rules** [inferred]: the run's only `Bash(deal-record:*)` asks were its two record calls; `vault-buy` now saves the record, and the runner no longer offers `deal-record` in the vault mode. A live re-run measures it (Handoff).
- **The changed `vault-buy` on a Sepolia fork, 2026-12-01** [measured; details in T-648, Evidence]: a quote with `CROW_SELLER` naming another key exits 5, naming the seller. With the test seller's address, the quote stops for approval, and `approve` funds the hold from the vault on the fork (426,093 gas). `vault-buy resume` on Rafa's Released deal 2 saved its record itself: 18 checks passed and 0 failed. No `deal-record` call is needed.
- **Local checks, 2026-12-01** [measured]: `pnpm exec vitest run tools/duet`: 3 files, 103 of 103 tests passed, 2 of them new. `pnpm typecheck` and `eslint tools/duet` are clean. `node site/build.mjs && node site/check.mjs` pass; the first-deal paths are 4,997 (buyer) and 4,998 (seller) of 5,000 tokens, unchanged, since `vault.txt` is not on them.
- **Review** [measured]: one reviewer pass, four non-blocking issues; fixed: the task ID out of the brief's usage line, `vault.txt` names the record's path in its own sentence, and the merge order and the positional boundary are written down here.
- **Not in this PR** [measured]: on this machine `node site/build.mjs` also rewrites `examples/seller-worker-pin.ts`, `site/seller-worker.mjs` and `site/setup.mjs` against `origin/main` at `7df6a342`. Those files are outside this task, so they are left out.

## Decisions

- A quote is a `run_command` whose first argument (after any settings) is an `http(s)` URL: the only shape of `vault-buy` and `buy-with-signer` that opens a deal.
- The boundary is positional: a first deal's record call made after the second deal's first quote counts after setup. No current run makes one: the vault mode offers no `deal-record`, and the test-seller mode runs one deal.
- The vault mode drops `deal-record` from the commands it offers, so the brief and the count match `vault.txt`'s 2 rules. The test-seller mode keeps it, unchanged.

## Handoff

- Done: the runner's split, the settings pass-through, the vault mode's commands, `vault.txt`.
- **Order:** this PR merges, and the site deploys, only after T-648's vault PR merges. Before it, `vault.txt`'s 2 rules and the record sentence are not yet true, and the runner would hand `CROW_SELLER` to a `vault-buy` that ignores it.
- **The live re-run, Rafa's command** (Rafa's model keys; Sepolia test tokens; at most USD 5). First update the vault clone that R6's setup file names as `crestRoot` to the vault's `main` with T-648 (`git -C <crestRoot> pull`). Then, from a Crow checkout with this PR merged and built (`pnpm build`), give the runner R6's setup file and this branch's `vault.txt` as a draft until the site deploys: `node --env-file=<holdback>/.env tools/duet/approvals.ts run --runs claude:buy --budget-usd 5 --test-seller --vault <R6 setup.json> --vault-page site/vault.txt`.
- Waiting: T-648's vault PR merged, then Rafa's live re-run (command in the PR). Expected: 2 setup rules, 0 approvals after setup, no failed call.

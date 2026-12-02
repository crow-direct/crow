# T-655: Clients trust a second origin and refuse pins from the environment

- **Lane:** demo
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** `examples/verify.ts`, `examples/buyer-signer.ts` and the clients that read discovery (`try.ts`, `take.ts`, `goal-kit.ts`, `seller-adapter-core.ts`, `setup-seller.ts`, `audit-deal.ts`, `pay-from-wallet.ts`, `mandate.ts`, `evidence.ts`, `seller-invoice.ts`, `deal-record.ts`, `preflight.ts`), their tests, `site/certified.mjs`, `site/certified.json`, `site/build.mjs`, `site/check.mjs`, `site/guides.mjs`, the agent pages (`site/llms.txt`, `setup.txt`, `buy.txt`, `ref/serve.txt`, `ref/take.txt`) and the generated bundles
- **Human gate:** yes, outside the repository only: the signed release and the site deploy wait for Rafa
- **Status:** done
- **Agent/session:** t-r17-client-trust (from the R17 coordinator session)
- **Roadmap row:** N264

## What exists

R17's walkthrough (crow-private `security/2026-12-02-layer-walkthrough.md`, triage findings 2 and 6) measured the gaps. The bundles are pinned by SHA-256 in each command, and `setup.txt` already pointed at the repository's `main` branch as an unsigned second origin for `setup.mjs` only. Nothing published the domain, deployment and every bundle hash on a second origin, and nothing stopped `HOLDBACK_DEPLOYMENT`, `HOLDBACK_CHAIN_ID` or `HOLDBACK_VERIFYING_CONTRACT` from adding or changing a live-chain pin.

## Intent

Rafa approved both fixes on 2026-12-02 ("Fix 2, that is fine", "Fix 6").

- **Item 6.** A client signs only under pins built into its code. On any chain ID but the local one (31337), an environment pin that differs from the built-in Sepolia deployment is refused. The SimChain pin holds only where the operators report SimChain or the local chain. The buyer tool reads the settlement domain from every operator, and they must agree. Local development keeps working: the environment pins still hold on chain 31337. Read-only offline checks may still name an earlier Sepolia deployment, which they report as unpinned.
- **Item 2.** The certified set (the Sepolia domain, the deployment and the SHA-256 of every bundle crow.direct serves) is generated into `site/certified.json`, kept in step by `node site/build.mjs` and `node site/check.mjs`, and published by a signed release of this repository: a second origin. The agent pages tell an agent to compare once before its first run and to run bundles with an empty environment.
- **Non-goals:** no contract or schema change, no deploy, no published release, no repinned partner page.

## Acceptance criteria

- [x] `attack.env-pin-live-chain`, `attack.simchain-pin-live-settlement` and `attack.domain-read-one-operator` (`examples/client-pins.attack.test.ts`) fail before the fix and pass after it.
- [x] Local-chain runs (anvil 31337, SimChain) pass with the environment pins.
- [x] `site/certified.json` is generated; `node site/build.mjs --out` refuses a stale copy; `node site/check.mjs` fails when it is stale or differs from llms.txt's pins.
- [x] The agent pages name the release URL and `env -i PATH="$PATH" HOME="$HOME" node ...`, within the first-deal token budget.
- [ ] The signed release is published with the deploy (coordinator, on Rafa's word).

## Evidence

- Attack tests before the fix [measured]: 9 of 10 failed (`reports/scratch/r17-attack-before.txt`); the one-operator test got past the domain read and failed later on another read. After the fix: 10 of 10 pass.
- `pnpm typecheck` [measured]: passes.
- `node site/build.mjs && node site/check.mjs` [measured]: PASS; first-deal paths 5076 (buyer) and 5055 (seller) of 5100 tokens, estimated as bytes divided by four.
- Red team (red-teamer agent, 2026-12-02) [measured]: no way found for an environment variable or one hostile operator to get a signing tool to accept a live-chain pin other than the built-in one. Its findings and what this task did:
  1. High: `buy.mjs`'s npm packages were outside the certified set. Fixed: the set names `viem` and `tweetnacl` with their versions, and buy.txt says to check them.
  2. Medium: the second origin's URL came only from crow.direct, and "signed release" overstated what an agent checks. Fixed: README.md names the URL (check.mjs requires it); the pages say "GitHub release".
  3. Medium: no rule for a missing release. Fixed: the pages say to stop if the file differs or is missing; the coordinator publishes the release with the deploy.
  4. Low: `standing-seller.hex` was served code outside the set. Fixed: the set lists its SHA-256. The homepage prompt and the generated commands carry no `env -i`: kept by design (Decisions).
  5. Low: a string or hex local chain ID (`"31337"`, `"0x7a69"`) passed the local test and left the chain out of the signed domain. Fixed: the chain ID must be the number 31337; attack test added.
  6. Low: read-only checks called an environment deployment pinned. Fixed: such a pin is marked `unpinned`; `deal-record.ts` says in its "domain is pinned" note that the deployment comes from `HOLDBACK_DEPLOYMENT` and is not pinned (`evidence.ts` already labels it), and `seller-invoice.ts` prints a note.
  7. Low: for a key store funded by an earlier `buy.mjs`, one operator decides the saved domain while the other is down. Kept: the cost is a blocked reclaim under the SimChain domain, never a payment; see Decisions.
- `/verify`, the kind's local checks at the final commit [measured]: `node site/build.mjs && node site/check.mjs` PASS, the build leaves the tree clean; first-deal paths 5085 (buyer) and 5058 (seller) of 5100 tokens. `pnpm exec vitest run examples apps/test-agents tests apps/demo-cloud apps/hosted-sellers tools site`: 169 files passed, 11 skipped (anvil or Sepolia-fork runs this machine does not start), 3019 tests passed, 2 expected failures. `pnpm typecheck` and `pnpm lint` pass. No snapshot changed.
- Bundle hashes, old and new, and `site/certified.json`'s SHA-256: the PR description.

## Decisions

- **Read-only checks keep earlier deployments.** `evidence.ts`, `seller-invoice.ts` and `deal-record.ts` check finished deals offline, and the evidence fixtures ran on the 2026-11-13 deployment. They pass `{ readOnly: true }`, which accepts an earlier deployment on the built-in chain only and never another chain; they already print that the deployment is unpinned. The signing tools refuse it.
- **A missing `settlement` refuses the SimChain pin.** A hostile operator could omit the field, so the SimChain pin needs an explicit SimChain or local-chain report. A chain pin with no report still holds: every signature carries the chain ID.
- **The empty environment is advice, not part of the command.** Putting `env -i` into the generated commands would break agents whose sandbox needs proxy or certificate variables; the pages tell the agent instead.
- **Token budgets: first deal 5000 to 5100, plain-HTTP buyer 9450 to 9520.** The added lines cost about 60 tokens on each path after trims; the page checks protect most of the remaining text. Rafa may overrule.
- **The buyer tool asks every operator before funding, one after.** Once a payment file exists, a reclaim must survive one operator going offline (the neutrality test), so one operator's answer then holds, and only for the domain the key saved when every operator agreed (`domain` in the key file). A key written by an earlier `buy.mjs` has no saved domain; for it, one answer holds after funding, still limited to the built-in pins.
- **The release URL is `releases/latest`.** The repository has no other releases today; a later release of something else must not be marked latest, or agents would fetch the wrong file.

## Handoff

Done in the repository: both fixes, their attack tests, the generator and the agent pages. Left for the coordinator, outside the repository: merge after CI; on Rafa's word, deploy the site and in the same step publish the signed release from merged `main` (`node site/certified.mjs release` prints the commands); then rebuild and republish the partner pages with the new hashes. Until the release exists, the URL in the pages answers 404 and careful agents stop, so the release goes out with the deploy. The PR description lists the old and new hashes.

## Follow-up: commands that lost their way to Sepolia (N266, 2026-12-02)

- **Regression [measured by the N266 pass]:** `examples/held-reject.ts --accept`, the command `ref/after-funding.txt` names for a held reject, refused on Sepolia: the operators prepare the `EarlyAccept` under Sepolia's domain and the command signed under the local chain's. It built its `Agent` with the default local domain; before T-655 a buyer pointed it at Sepolia with `HOLDBACK_CHAIN_ID` and `HOLDBACK_VERIFYING_CONTRACT`, which T-655 now refuses for a live chain.
- **Search [measured, `git grep "new Agent("` outside tests]:** three commands that sign for a party built an `Agent` with no pin: `held-reject.ts`, `sign.ts` and `open.ts`. Every bundled command (`try`, `buy`, `take`, `setup`, `serve`, the goal files, the seller worker) and the hosted sellers already discover the built-in pin; `pay-from-wallet.ts` and `mandate.ts` fall back to the built-in Sepolia deployment. The rest (`apps/demo-cloud/scripts/deal.ts`, `apps/hosted-sellers/scripts/local-run.ts`, `simAgents`) run local worlds only.
- **Fix:** `examples/pinned-agent.ts` picks the pin the operators serve from the built-in pins, checks the reported settlement, and builds the `Agent` under it, as `take.ts` does. The three commands start there. Environment pins still hold only for the local chain.
- **Test, failing first [measured]:** `examples/held-reject-sepolia.test.ts` puts two proxies in front of a SimChain world that present it as Sepolia, and checks that the accept is signed under Sepolia's domain. Before the fix it refused with the measured message; after, the signature recovers to the buyer under Sepolia's domain.
- **Bundle hashes [measured]:** none move. The new file is imported only by the three commands, which are not bundled; `node site/build.mjs` leaves every `site/*.mjs` and `site/certified.json` unchanged.

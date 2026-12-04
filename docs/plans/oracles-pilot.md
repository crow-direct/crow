# Oracles pilot: deal state machine and EVM settlement book (2026-12-04)

State: a local pilot of TanStack Oracles (`@tanstack/oracles` 0.0.1) on Crow's riskiest TypeScript, run on 2026-12-03 and 2026-12-04 (T-679). Nothing runs in CI. The recommendation is at the end. Each result is labelled measured, documented, inferred or guessed.

## What the laws missed, and why: the comparison measures our first laws, not the method

Grouping the mutants the laws missed shows that most come from how we aimed and fed the laws [measured from the gap results; grouping by keyword on each mutant's line, so the split is inferred]:

- **Scope.** On `state.ts`, 161 of the 1,014 misses are appeal and escalation code, which the phase-one laws leave out on purpose. On Gofer (rafaeldavid/gofer PR 12), about 100 of the 134 tests-only mutants sit in hand-off, Glob and Grep code no law covers.
- **Honest-only inputs.** 417 of the 1,014 misses sit on refusal lines (`fail(...)`, `tooEarly(...)`), and 271 of those were never reached. The deal driver sends only valid, correctly signed messages, so the laws check what an accepted step does, never that a bad step is refused. Gofer's guard laws generate hostile paths and model refusals themselves, and there they beat the tests 62 to 0.
- **Time.** The laws step the clock coarsely and do not use the package's fake clock, so beacon rounds, late delivery and deadlines are thinly covered. The beacon code leads the 56 mutants that survive both laws and tests.
- **Unobserved outputs.** The laws observe money and stages, not record fields, error text or the EVM receipt-kind table.
- **Environment.** 100 of 349 EVM tests varied across two unmutated runs. The 252 mutants that crashed production count as gaps in the tool's classes, though the unit tests kill every one.

Revised conclusions:

- **Not supported by this data:** "laws add little where tests are dense" and "laws cannot replace unit tests". Both describe these three laws.
- **Still holds:**
  - no test can be retired on these laws;
  - the package's limits (TypeScript only, no per-test attribution, Vitest only) stand;
  - CI friction is process, and Forge tests stay.
## Round two: laws scoped to what the tests cover (2026-12-04)

New file `packages/core/oracles/machine.oracle.test.ts`, with `machine-model.ts` and `machine-driver.ts` (1,466 lines). It calls `offer` and `step` directly in both profiles. Its generators cover all 18 problem types `state.ts` can return, with about 110 single faults. The model, written from `docs/architecture.md`, `formal/Holdback.tla` and the ADRs the code cites, decides every refusal itself. Three laws:
- `state.refusals`;
- `state.transitions`, field by field;
- `state.time-edges`, 1 s before, at and after each deadline, message and mandate expiry, and the beacon round ±1.

It has 12 calibrations, all rejected, and passes 675 of 675 tests in 3.7 s [measured].

Same seed, same replay harness, a 200-mutant sample scored for both rounds on the same mutant IDs [measured]:

| | Round two | Round one, same 200 |
| --- | ---: | ---: |
| Laws only | 9 | 0 |
| Tests only | 5 | 145 |
| Both | 185 | 39 |
| Neither | 1 | 15 |
| No verdict | 0 | 1 |
| Laws kill | 194 (97.0%; 95% interval 93.6 to 98.6%) | 39 (19.5%) |

- **The bounded-work check:** the package's check that flags a mutant changing how much work production does accounts for 41 of round two's kills and 30 of round one's. Without it, round two kills 153 (76.5%) and round one 9 (4.5%) [measured].
- **Tuning overlap:** the laws were widened after reading the gaps of a stopped full run. Only 3 of the 200 sampled mutants were among those gaps, and one of the 3 still survives [measured].
- **Tests only (5):** three are in `postedDeliveryHash`, an exported helper no law calls. The others are a `beaconRoundFor` return value and the hold-too-large refusal, which a later scope fix now reaches [measured].
- **Survives both (1):** `beaconSeed` line 329, `round === null` to `false` [measured].
- **Runtime:** the sample gap check took 25 min; the replay of 195 mutants against the 36 ordinary files took 9 min 15 s on 5 workers [measured].
- **No new disagreement with the authorities.** Finding 1 stands, and phase-one histories leave out the three steps it covers [measured].

Gofer's round two, on the same plan (rafaeldavid/gofer PR 12, 634 mutants of its guard, gate and purchase code): laws only 121, tests only 1, both 486, neither 26. The one tests-only mutant is a harness numbering error, and corrected it is 0. So on those files the laws catch everything the tests catch, and 120 more [measured, reported by that pilot].

**Leave-one-file-out (condition 2 of the retirement rule).** A mutant the laws kill stays killed whichever test file goes, so only tests-only mutants can make a file necessary. For each of the 5 tests-only mutants in Crow's sample, all 36 ordinary files ran once, and we recorded which failed. Baseline green, 15 s a run [measured]:
- **Crow:** `state.test.ts` alone catches M503 (`beaconRoundFor`), M556 and M573 (`postedDeliveryHash`). M163 is now killed by the laws after the scope fix, and M564 is also caught by eight SimChain files. So, on the sample, the other 35 files are not needed for `state.ts`. But 33 of them test modules no law covers, and 2 use the state machine as a helper, so none can retire on this evidence. `state.test.ts` (1,321 lines) is cited by ADR-0029, ADR-0033 and `fixtures/scenarios/two-addresses-settled.expect.md`, so it also fails condition 1 [measured].
- **Gofer:** there are no tests-only mutants after the harness correction, so no test file is needed for `guard.ts`, `gate.ts` or `buy.ts`. Only `test/guard.test.ts` (65 lines) tests nothing but measured code, and no document cites it. It becomes a retirement candidate once its cases, the symlink regressions included, are confirmed as fixed histories in the laws (condition 3) and coverage is checked (condition 5). The other 7 files also test intake, task, tools, agent and git code, which have no laws [measured].
- **Closed the same day:** two more laws, `state.posted-delivery-hash` and `state.beacon-round`. The second also runs on stored states whose beacon source has no verifier. Run alone on mutated copies, the new laws kill M556 and M573 (`state.posted-delivery-hash`) and M503 (`state.beacon-round`). The machine file passes 1,125 of 1,125 tests in 9.4 s [measured].
- **On the sample, no mutant now needs `state.test.ts` alone:** every mutant it uniquely killed is now killed by a law. That meets condition 2 for `state.ts`, on 200 of 1,229 mutants, not all of them [measured].
- **Still standing between `state.test.ts` and retirement:**
  - ADR-0029, ADR-0033 and a scenario snapshot cite it (condition 1), so their citations must be repointed by decision;
  - its cases must become fixed histories (condition 3);
  - coverage must hold (condition 5);
  - a full 1,229-mutant run would confirm the sample.
- **Beyond that,** the next laws should cover the modules the remaining files test [inferred].
- **Harness note:** the replay copies sit inside `packages/`, which the pnpm workspace includes. A copied `package.json` named `@holdback/core` let a pnpm install re-point the workspace links to a copy. The links and the lockfile were restored, and the harness no longer copies `package.json` [measured].

**What this means:** on logic-level code, well-aimed laws match or exceed the unit tests. The slow suites that set CI time (anvil, contract evidence) are a different question and are not measured here. Before any test file retires, a leave-one-file-out replay must show it adds no surviving mutant (the five-part rule, Recommendation).

## What was built

- **Supply chain.** One exact version, 0.0.1, was published on 2026-12-03, under pnpm's 14-day release-age rule. Rafa approved loading it early on 2026-12-04 ("Load now"), through a pinned exclude `@tanstack/oracles@0.0.1` in `pnpm-workspace.yaml` on this branch only. I read the tarball before installing. Findings [measured]:
  - It has no install scripts. Its one dependency is a TypeScript alias, and its peers are Vitest and fast-check, which Crow already has.
  - Its JavaScript makes no network calls and loads no `.env*` files. `node:net` opens only Unix sockets under the OS temp folder, for the gap check's idle daemon. `spawn` starts only `process.execPath`.
  - It reads only `ORACLE_*` variables, plus NODE_ENV, TEST and VITEST. It writes the host name into its state folder under the temp folder.
  - The installed files match the audited tarball byte for byte.
  - pnpm 12 flags the package's agent skills for approval. They were not approved, and the pilot does not need them.
- **Laws.** Six laws, each with a plain-English statement, its authority and its stated limits. The models are written from `formal/Holdback.tla` and ADR-0058, and none imports production code:

| Law | File | Drives | Calibrations | Result on production |
| --- | --- | --- | --- | --- |
| `deal.money-conserved`: every escrow holds price plus fee exactly while funded; every wallet equals genesis minus funding plus what PaidAsClosed paid it; the ledger total equals what was minted | `packages/core/oracles/deal.oracle.test.ts` | SimChain, phase-one profile, two deals, generated step histories of up to 50 steps, then a drain that fires every timeout | 4, all rejected | passes [measured] |
| `deal.settles-once`: each accepted step follows an edge of the phase-one machine; one settling event per deal, at its close; every funded deal ends in exactly one final state | same | same | 3, including a driver that refuses the reclaim, all rejected | passes [measured] |
| `deal.phase-one-cuts`: no phase-one deal reaches Expired or Defaulted (TLA+ `PhaseOneCuts`) | same | same | 1, rejected | **fails: finding 1** [measured] |
| `retention.rails-forget-at-final`: before the final state, terms reach events only as hashes; at the final state one signed deletion record lists every adjudicator copy, legacy judgment text and deal key; afterwards no store, record or event holds readable text | `packages/core/oracles/retention.oracle.test.ts` | SimChain plus the operator's `Retirement` and `MapStorage`, seven paths to a final state | 4, all rejected | passes [measured] |
| `retention.settlement-book`: after the final state, the settlement book serves the terms only in hashed form | same | same | 1 (cannot run, see flakiness and limits) | **fails: finding 2** [measured] |
| `evm.postings-paid-as-closed`: for each closing call, `outPostings` books exactly the money the contract moved out of the deal's escrow | `packages/settlement/oracles/evm-postings.oracle.test.ts` | `outPostings` on generated contract logs, noise and order | 3, all rejected | passes [measured] |

The pilot configs (`packages/core/vitest.oracle.config.ts`, `packages/settlement/vitest.oracle.config.ts`) point `@holdback/core` at `src/`, not `dist/`, so that mutants in core source reach the drivers.

## What the pilot caught

1. **Phase one reaches two stages the formal model cuts** [measured].
   - The phase-one SimChain profile lets `expire_offer` move an offered deal to Expired.
   - A default takes two calls: `default` moves the deal to Defaulted and `apply_default` pays out.
   - TLA+ `PhaseOneCuts` and the phase-one rules contract have neither stage, and they settle a default in one call.
   - Money is never wrong. Both laws above pass on the same histories. The finding is that SimChain and the deployed contract follow different state machines, so a test that passes on SimChain can describe a path Sepolia never takes.
   - The shortest counterexample: escalate a delivered deal, let the appeal deadline pass, then fire `default`. Rerun the failing case with the `ORACLE_SEED`/`ORACLE_PATH` line the test prints.
2. **SimChain's book keeps the terms' bodies after the final state** [measured]. On all seven paths, `chain.terms(id)` still returns the deliverable and acceptance bodies after the deal is final. ADR-0058 section 3 says the book keeps them until the final state and then holds them only in hashed form. EVM prunes through `EvmSettlement.pruneSettled`. SimChain has no prune.
3. **Two holes in today's unit tests** [measured]. On `state.ts`, two mutants survive all 36 ordinary test files and are killed by the laws. Both let a wrong event act as a fallback or default trigger. See the next section.

Both findings go to triage. This pilot fixes neither (T-679 non-goal).

## Gap check

`oracle-gaps` mutates a copy of the owned source file, one change at a time, and reports each mutant that no law rejects.

**`packages/settlement/evm/evm-settlement.ts`**, 2,399 lines, laws only, seed 20261203 [measured, 20.9 min wall clock on 8 cores]:
- 4,109 mutants: 25 killed by the law, 14 crashed production, 4,084 gaps.
- Of the gaps, 4,008 are code the law never reaches: the follower, retries, gas, reads and the book's other paths. 59 are reached but not distinguished, 2 do extra work, and 1 is a branch never taken.
- **All 25 mutants the law kills are also killed** by `evm/evm-settlement.test.ts` and `evm/sync.test.ts`, replayed on private copies against anvil (measured, about 196 s per run, all four baselines passing). So the law adds no unique kill here. It checks the same booking rules in 2.6 s without a chain, where those two files take 194 s.
- The law owns the whole file on purpose, so the report covers every mutant. It covers only `outPostings`, so most of the file is outside its reach by design [inferred].
- The 59 reached-but-not-distinguished mutants are module-level tables that run at import, so every test "reaches" them [measured from the gap lines]:
  - `LOG_TYPES`, which maps each call's chain events to receipt kinds;
  - the trigger-to-receipt-kind map;
  - the rate-limit constants;
  - the ERC-3009 EIP-712 type definitions.
  Two laws this pilot did not write would cover them: "each closing call's receipt names exactly the events the contract emitted", and "the funding authorization's typed data matches the token's" [inferred].

**`packages/core/src/state.ts`**, 635 lines, laws plus the 36 ordinary test files in `packages/core/src` and `packages/settlement/sim`, seed 20261203 [measured, 2 h 18 min on 8 cores; provisional, because two laws fail on production].

`oracle-gaps --ordinary` runs the ordinary tests only on mutants the laws did not kill. To compare the two, I replayed the 467 mutants the laws killed or that crashed production against the same 36 files. Each mutant was applied to a private copy of `src/`. The replay took 14 min, and every copy's baseline passed [measured].

| | Laws | Ordinary tests |
| --- | --- | --- |
| Mutants killed | 215 of 1,229 (17%) | 1,161 of 1,229 (94%), counting a crashed test as a kill |
| Killed only by this side | 2 | 948 |
| Production crashed on the side's histories | 252 (all also killed by the ordinary tests) | 131 |

- **56 mutants survive both** the laws and the ordinary tests. Ten more got no verdict (3 framework errors, 1 setup error, 6 unreached with no ordinary run).
- Reading the 56 lines, many look equivalent: an `ok(true)` value no caller reads, error-message wording, and a ternary whose two arms are identical (`state.ts:493`) [inferred].
- The behavioral ones cluster in five places [inferred]:
  - the club rulebook's disclosure checks in `offer` (never taken);
  - `beaconSeed` and `beaconRoundFor`;
  - `lateDelivery`;
  - the appeal-window conditions in `stepAppeal` and `settled`;
  - the `id`, `settledAt` and related fields of final-state records, which no test reads.
- **The two mutants only the laws kill** are both wrong events accepted as triggers [measured]:
  - forcing `e.type === 'trigger_fallback'` true (`state.ts:599`) moves a Delivered deal past `judgeBy` to FallbackJudging on any unhandled event;
  - forcing `e.type === 'trigger_default'` true in Escalated (`state.ts:613`) defaults the deal on any unhandled event past the appeal deadline.

  Generated histories send such events; the hand-written tests never do.
- **No unit test is redundant on this evidence** [measured]. The ordinary tests kill 948 mutants the laws do not, so three laws cover a small part of what the 36 files check. The gap check records no per-test attribution for ordinary kills (`changedTests` is empty), so it cannot yet say which single file is redundant [measured].

**`--ordinary` sample on `evm-settlement.ts`**, 12 random mutants against the 25 ordinary EVM files on anvil, seed 20261203 [measured, 1 h 32 min: 579 s and 590 s for two unmutated runs, then 4,194 mutant-seconds].
- The law reaches none of the 12. The ordinary tests kill 6, and 6 survive both. A sample this small gives only a rough rate: about half of the file's unreached mutants may survive today's EVM suite [inferred; wide error].
- The gap check flagged 100 of the 349 EVM tests as nondeterministic: their results differed between the two unmutated runs. It cannot judge a mutant on those tests, so some survivors may be mutants a flaky test would catch [measured; inferred].
- The survivors, read by hand [inferred]:
  - blanking the seller-signature check in `carryDelivery` (`evm-settlement.ts:1054`) refuses every carried delivery. It fails closed, so the gap is that no test covers a carried delivery being accepted;
  - `rebuild` losing `signedAs` (`:1970`) falls back to the book's or the chain's copy of the agreement and is likely equivalent;
  - the rest are a cache bound (`runtimeOf`), a posted-copy comparison in `deliver`, the unconfirmed notice, and a log field in `chainTx`.

## Runtime cost

| Run | Wall clock | Notes |
| --- | --- | --- |
| The five core laws, every unit (fixed seed, random seed, constructed histories, calibrations, determinism) | 6.5 s for retention plus 12.5 s for the deal laws [measured] | SimChain in process |
| EVM postings law | 2.6 s [measured] | no chain |
| Existing EVM suite under the pilot config, for comparison | 752 s for 25 files and 330 tests [measured] | anvil |
| Gap check, `evm-settlement.ts`, laws only | 20.9 min [measured] | 4,109 mutants |
| Gap check, `evm-settlement.ts`, `--ordinary`, 12-mutant sample | 1 h 32 min [measured] | about 6 min per mutant on anvil |
| Gap check, `state.ts`, with ordinary tests | 2 h 18 min [measured] | 1,229 mutants, 8,215 mutant-seconds |
| Replay of 467 mutants against the 36 ordinary files | 14 min on 5 workers [measured] | pilot harness, outside the package |

The laws are cheap to run. The gap check is not. With `--ordinary` it re-runs the ordinary tests against each surviving mutant, so its cost is roughly the ordinary suite's time multiplied by the number of survivors. For the anvil-backed EVM suite that means sampling, or a nightly job [inferred].

## Flakiness

- **Determinism:** every law passed its determinism units: each history run twice gave the same trace. The fixed seed reproduces the same histories on every run [measured].
- **Random seeds:** the random-seed units drew a fresh seed on each run. Repeated runs did not fail the passing laws [measured over the runs in this pilot, not a soak test].
- **Calibrations need a passing law.** The package runs a calibration's corruption on a clean run that must pass first. A law that records a known finding cannot prove its own calibration until the finding is fixed (`retention.settlement-book`). `deal.phase-one-cuts` proves its calibration on a history that avoids the finding [measured].
- **Shrinking needs invertible arbitraries.** A constructed history must be one the arbitrary can map back. `.map` without an unmapper fails at load with a clear message. Use `fc.record` over primitive leaves [measured: the first run failed this way].
- **The anvil suite is noisy:** 100 of the 349 EVM tests gave different results on two unmutated runs (measured by the gap check). Those tests cannot grade mutants, and they are the same kind of flakiness the CI rehaul plan targets.
- **Blocked mutants:** a law that fails on production blocks every mutant that only it reaches, so the gap check cannot judge those mutants until the finding is fixed or the law is set aside [measured].

## Fit with Vitest and the CI rehaul

- **Vitest:** oracles are ordinary Vitest tests. They take a dedicated config with an `include` of `oracles/**/*.oracle.test.ts`, run under `vitest run`, and print a replay line (`ORACLE_SEED=… ORACLE_PATH=… vitest run -t …`) on failure [measured].
- **Laws in CI:** the laws cost seconds, so they fit the fast PR lane next to unit tests once the package is 14 days old and Rafa approves [inferred].
- **Gap check in CI:** not per PR. It belongs on a nightly or weekly lane, scoped with `--source`, with `--diff-base` once supported files settle [inferred]. The anvil suite makes `--ordinary` on `evm/` a sampled or nightly job.
- **Resolution:** the gap check needs mutants in source to reach the tests, so CI would either alias `@holdback/core` to `src/`, as the pilot configs do, or build after each mutation. Aliasing is cheaper [inferred].
- **Other languages:** the package mutates TypeScript only. Solidity contracts, TLA+ and Crow Vault's contracts stay with their own tools [documented: package docs list other languages as future work].

## What the article recommends

TanStack's own team is gradually replacing standalone example-based tests and plans to lint against new ones. It keeps each shrunk failing case as a regression case beside the model. The gap check is its evidence that a law covers a change. Neither post gives criteria for keeping other kinds of tests [documented: the TanStack DB 1.0 RC1 post and the Introducing TanStack Oracles post, both on tanstack.com/blog].

## Limits of these laws

- **The deal model takes "accepted or refused" from production.** It replays each step's `ok` result instead of deciding refusals itself, and the driver always signs with the right key. A step production wrongly accepts, such as an early reclaim, passes the money laws as long as the money moves consistently [documented by the review below; confirmed in `deal.oracle.test.ts`]. Both Forge handlers in the contracts decide refusals themselves; the next deal law should too.
- **SimChain laws certify SimChain, not the contract.** Finding 1 is a case of this [measured].
- **One model family wrote the production code, the models and the survivor triage.** Laws reviewed only that way carry the correlated error the judgment litmus test forbids for judges [inferred].
- **Mutation blind spots:** TypeScript only, so no Solidity, schemas, fixtures or config. A mutant does not model an omitted check or an ordering fault [documented: package docs; inferred].

## Independent review (Fable, max effort, 2026-12-04)

Rafa set the goal: less testing friction, with security and the standard external reviewers expect kept. The review read this doc, the CI rehaul plan (PR 931), `docs/testing.md`, `docs/audit/`, both repos' suites, and published audit-readiness guidance from Trail of Bits (including the Rekt Test and its 2025 and 2026 mutation-testing posts), Sherlock, Nascent, OpenZeppelin, Code4rena, Certora and OpenSSF. Its findings:

- **Today's testing friction is CI process, not unit tests** [documented: CI rehaul plan]. Of 34 failed PR runs, 27 had process causes. The anvil world suite sets PR time, and the unit shards run in parallel. Deleting unit tests changes neither.
- **External reviewers expect example tests and invariants together** [documented]. No published guide drops either. Trail of Bits asks for thorough unit tests plus properties, coverage above 80% and mutation testing. Sherlock asks for coverage above 80% and no test that cannot fail. The Rekt Test asks for key invariants tested on every commit.
- **Must stay, both repos:** every Forge test, TLA+, the attack, neutrality and error fixtures, the red-team tests, the anvil and differential suites, and every test the Rules and checks table or an audit page cites. In Crow Vault, that includes the attack-named tests inside its unit files.
- **Supply chain:** TanStack's release pipeline published malicious package versions on 2026-05-11 (TanStack router advisory GHSA-g7cv-rxg3-hmpx). Crow's release-age rule and script ban are the controls, and this branch lifts the first, on Rafa's word.
- **Its recommendation:** add laws as a new layer, keep the tests, fix CI first. Confidence about 80% that this beats retiring unit tests for the goal; about 60% that TanStack Oracles, rather than plain fast-check, is the long-term vehicle. Only three files import the package.

## Recommendation

This takes the review's revised proposal.

1. **Now, no gate.**
   - Record findings 1 and 2 in triage.
   - Add two plain regression tests for `state.ts:599` and `state.ts:613`, as a separate task.
   - Land the CI rehaul's first four steps first.
2. **After 2026-12-17, on Rafa's yes.**
   - One step in the existing static CI job runs the laws on fixed seeds: exact pin, skills unapproved, release-age exclude removed.
   - Law recipe:
     - the authority sits outside production;
     - the model decides refusals itself, or the law says it does not;
     - each example case is kept as a fixed history;
     - settlement laws get one review.
   - For code a law owns, a change may add a fixed history instead of a new unit test.
   - Add two more laws only: deadline and authority guards, then receipt kinds. Record the tokens each law costs.
3. **Nightly, in one `.github/` change:**
   - random seeds;
   - the gap check on owned files, with a scrubbed environment;
   - the existing contract mutation run in quick mode;
   - a published TypeScript test-quality page.
4. **Retire a TypeScript test file only when all five hold:**
   - no doc, rule, finding or audit page names it;
   - a leave-one-file-out replay adds no surviving mutant;
   - its cases live on as fixed histories;
   - its law's model decides the behavior;
   - statement coverage holds.

   None qualifies today, so build no harness yet. This is stricter than the article's replace-and-lint. The article gives no criteria, and the package's own adoption guide removes a test only once its obligation stays covered.
5. **Contracts, both repos:** no test retires before the outside audit or scan reports.
   - In Crow Vault, commit the planted-mutant runner, which now sits outside the repository.
   - Run `slither-mutate` once on the build the scan reads; Vault's readiness page lists systematic mutation as missing.
   - Retiring Vault's candidate unit tests would save about 12 s of a 77 s suite, so skip it.
   - No TanStack in Vault's contracts.
6. **Rafa decides:**
   - the five-part retirement rule, with none today, instead of replace-all-and-lint;
   - the package in PR CI after 2026-12-17, or local only until a stable release;
   - one nightly workflow, plus one `slither-mutate` baseline for Vault.

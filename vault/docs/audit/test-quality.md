# Test quality: mutation, and what the tests do not reach

**State, 2026-12-23.** A list of 149 one-line mutants of `vault/src` is defined, and a runner applies them. A full run did not fit: a mutant takes about 10 minutes on a laptop three sessions shared. What ran is a light tier, 23 mutants chosen for the lines that move or count money, against the 52 tests that do not deploy Holdback's contracts. 21 were killed and 2 survived. The survivors are covered by tests the light tier leaves out, which was not measured here. The other 126 mutants, the 19 of the Holdback module among them, have not run.

Labels: **measured** (produced by the named command), **documented** (stated in the file cited), **inferred** (concluded from reading).

## The suite

| Kind | Where | Count |
| --- | --- | --- |
| Unit and attack tests | `test/*.t.sol`, `test/redteam/`, `test/review/`, `test/crosscheck/` | Most of the 688 tests; 112 of them are from this analysis |
| End-to-end journeys | `test/e2e/Journeys.t.sol` | 5 |
| Stateless fuzz | `test/fuzz/`, and `testFuzz_…` tests across the suites | 256 runs each in CI |
| Stateful campaigns | `test/invariant/SystemInvariants.t.sol` (at a fee of 0 and of 1%), `HoldbackInvariants.t.sol`, `TreeInvariants.t.sol` | 25 invariants |
| Seeded simulations | `test/invariant/SystemSimulation.t.sol`, `HoldbackSimulationTest` | 6 |
| Test vectors | `test/Vectors.t.sol` against `test/vectors/evm.json` | The slip's hashes and digests |
| Fork | `test/fork/` | 7 tests in 4 suites; each suite's `setUp` skips without an RPC, which `forge test` reports as 4 skipped |
| Symbolic | `test/symbolic/VaultSymbolic.t.sol` | 23 properties and 4 canaries; 22 passed at a fee of 0; not run by `forge test` |

A test named `test_attack_…` is an attempt that must fail. A test named `test_observe_…` records a known limit as it behaves today. The handlers of the campaigns decide beforehand, from the design record and not from the code, whether each call must be refused, and count every call that lands against the model and every allowed call that is refused.

## Mutation: method

`script/mutants.json` holds a fixed list of 149 mutants. Each replaces one piece of text in one source file with another: a check dropped, a comparison moved by one, a counter not written, an argument swapped, an event removed. 147 are marked `money`: they sit on a line that moves money, counts it, or checks a limit, a signature or an authority. A mutant whose text is missing or appears twice is reported stale and never applied.

```sh
node script/mutate.mjs --check
```

```sh
node script/mutate.mjs --shard 1/3
```

For each mutant the runner writes the mutated file into a copy of `src/`, `test/` and the build configuration under `reports/scratch/vault-mutation/` (which git ignores), runs `forge test --fail-fast` with a fixed fuzz seed (`0x7a01`), and restores the file. It hashes the checkout's `vault/src/` before the run and after every mutant, and stops if the hash changes.

Verdicts:

- **killed:** the copy compiled with the change, and at least one test that passes without the change failed.
- **survived:** it compiled, and every such test passed again.
- **not compiled, timeout:** neither a kill nor a survivor.

The run uses a fast build in the copy only: the IR pipeline with the optimizer's steps removed, the settings `forge coverage --ir-minimum` uses. It changes gas and code size, not behaviour. Tests that fail on that build without any mutant are left out of the run and named in its report: they assert gas figures.

## Mutation: the run of 2026-12-22

```sh
node script/mutate.mjs --light --shard 1/2
```

The light tier keeps only the test files that do not deploy Holdback's contracts (`lightTests` in `script/mutants.json`): the two system campaigns, the tree campaign, the simulations, the arithmetic fuzz, the test vectors, `review/Pr21SecondFamily.t.sol` and the hierarchy tests of this analysis. It builds with the project's own settings. Its baseline passed 52 of 52 [measured]. The full build with every test did not finish a baseline in 30 minutes, and the fast build without the optimizer cannot compile `test/Vectors.t.sol` or `test/fuzz/Arithmetic.fuzz.t.sol` (stack too deep) [measured].

23 mutants ran, in an order chosen by hand, `money` lines first [measured]:

| Mutant | What it plants | Verdict | First test that failed |
| --- | --- | --- | --- |
| V001 | initialize: a vault initializes twice | survived |  |
| V002 | acceptPrincipal: the grant the new principal held stays open | killed | `AuditHierarchyHeldTest.test_held_anAgentWithAChildBecomesThePrincipal_itsChildStopsForGood` |
| V003 | acceptPrincipal: the previous principal keeps the root's key slot | killed | `SystemInvariantsFeeTest.invariant_closedIsForever_andThePrincipalHoldsTheRoot` |
| V004 | acceptPrincipal: any key accepts a proposal | killed | `SystemSimulationFeeTest.testFuzz_simulation_anySeed` |
| V005 | proposePrincipal: anyone proposes | killed | `AuditHierarchyHeldTest.test_held_thePreviousPrincipal_holdingNoGrant_hasNoAuthorityInAnyVaultOfTheTree` |
| V006 | setModule: anyone enables a module | killed | `AuditHierarchyHeldTest.test_held_thePreviousPrincipal_holdingNoGrant_hasNoAuthorityInAnyVaultOfTheTree` |
| V007 | withdraw: anyone withdraws | killed | `SystemInvariantsFeeTest.invariant_noRefusedCallLanded` |
| V033 | fundChild: a fill is not counted | killed | `SystemInvariantsFeeTest.invariant_everyLevelCountsWhatPassesThroughIt` |
| V042 | charge: only the paying grant is charged | killed | `VectorsTest.test_vectors_charge` |
| V044 | charge: a child vault skips its parent's path | killed | `SystemInvariantsFeeTest.invariant_noRefusedCallLanded` |
| V047 | charge: the approval is for one unit more | killed | `VectorsTest.test_vectors_charge` |
| V050 | the approval's slot is the digest itself (RT-2) | survived |  |
| V053 | endCommitment: only the paying grant's slot is freed | killed | `VectorsTest.test_vectors_charge` |
| V056 | collectFee: the fee owed is not zeroed | killed | `SystemInvariantsFeeTest.invariant_feesOwedAreCovered` |
| V084 | per-payment limit: refused at the limit itself | killed | `VectorsTest.test_vectors_charge` |
| V086 | the merchant list is skipped at a charge | killed | `VectorsTest.test_vectors_charge` |
| V087 | open limit: one more than the limit | killed | `VectorsTest.test_vectors_charge` |
| V089 | the window's end is its start: every payment opens a fresh window | killed | `VectorsTest.test_vectors_charge` |
| V094 | lifetime limit: not checked | killed | `VectorsTest.test_vectors_charge` |
| V095 | the lifetime spend is not counted | killed | `VectorsTest.test_vectors_charge` |
| V096 | a closed grant pays | killed | `VectorsTest.test_vectors_charge` |
| V097 | a paused grant pays | killed | `VectorsTest.test_vectors_charge` |
| V099 | an expired grant pays | killed | `VectorsTest.test_vectors_charge` |

**The survivors.** V001 lets a vault initialize twice. `CrestFactory.t.sol` and `redteam/Tree.t.sol` test that, and they deploy Holdback's world, so the light tier leaves them out [inferred]. V050 puts the approval back in the slot of the digest itself, the RT-2 defect. `redteam/ReadinessRedTeam.t.sol` `test_attack_RT2_theFeesPendingFlags_getANoFromTheToken_refused` tests that, and is left out for the same reason [inferred]. Neither verdict was checked on the full suite.

**What has not run:** 126 of the 149 mutants, and the full suite against any mutant. Run the list with `node script/mutate.mjs` on a quiet machine before the audit; `--resume` continues an interrupted run.


## The deep campaigns

`FOUNDRY_PROFILE=deep forge test -j 3 --match-path 'test/{invariant,fuzz}/*'` passed 38 of 38 in 3,015 s on 2026-12-22 [measured]. [`invariants.md`](invariants.md), "The recorded runs", has the table of runs, depths and calls.

## What the tests do not reach

[inferred, from the handlers and the test list]

- **Holdback's fallback, escalation and default paths with the vault as the buyer** are not driven by a campaign. Holdback asks the buyer for no signature on those paths. One unit test reaches an escalation (`review/Coverage.t.sol` `test_closeWhileEscalated_refused`).
- **Child vaults deeper than one level** appear in the campaign only as created and empty. Unit and attack tests cover grandchildren, and the gas tests go to depth 4.
- **Hostile lists, tokens, sweepers and modules** are in unit and attack tests only.
- **More than one enabled module at once** is not in a campaign.
- **Real USDC and the live Holdback contracts** are in the fork suites only.
- **Coverage figures.** None was produced. `forge coverage` turns the optimizer off, and the tests deploy Holdback's contracts, which need the IR pipeline with it; Holdback's own package got figures only with `--ir-minimum` and three suites left out [documented: `docs/audit/test-quality.md` at the repository's root]. Two of the Vault's test files do not compile without the optimizer at all [measured: `test/Vectors.t.sol` and `test/fuzz/Arithmetic.fuzz.t.sol`, stack too deep]. The mutation run is the measure here, and it is partial.
- **Gas at depth.** The vault's buyer answer and `checkPath` walk every ancestor vault, with no depth limit. Measured up to depth 4 [documented: `docs/design.md`, section 19].

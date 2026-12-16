# fixtures/

Scenario fixtures are the main test suite and the source of the demo's transcripts. Conventions are in `docs/testing.md`; this file covers layout.

```
fixtures/
  scenarios/      <name>.scenario.yaml + <name>.expect.md (golden snapshot)
  recordings/     <scenario>/<judgeId>.json   recorded judge verdicts (model ID, prompt, input and rubric hashes)
  clubs/          rulebooks used by scenarios
  terms/          commitment terms used by scenarios
  data/           input datasets and deliverables (generated, seeded; see scripts/gen-demo-data.ts)
  calibration/    labeled cases for pnpm calibrate (Phase 3)
  redteam/        adversarial cases for pnpm calibrate --redteam (Phase 3)
```

## Naming

| Prefix | Meaning |
| --- | --- |
| none | Normal flow reaches a terminal state |
| `error.` | The system must refuse something at a named step; the fixture states `expect.problem` with `step` and `type` |
| `attack.` | Adversarial input or party; must not auto-accept, and must end escalated or rejected or state an `expect` block the run meets |
| `neutrality.` | One actor refuses or disappears; the fixture names it with `fails:`, shows it failing, and still reaches a terminal state |
| `todo.` | Known gap; the snapshot records current behavior, including a fixture or run error. Recording errors still fail |

## First line pragmas

`# @settlement sim|local|testnet @judges recorded|fake|live @mode guaranteed_on_decision|settle_after_window @seed <int>`

The first line must be this comment. Pragmas left out default to `sim`, `recorded`, `guaranteed_on_decision` and seed `0`. Unknown or repeated pragmas are errors. `--settlement` and `--judges` on the command line override the file.

## Running

```
pnpm snap                          # every fixture; one pass/fail line each, exit 1 on any fail
pnpm snap <name>                   # one fixture
pnpm snap --update <name>          # rewrite <name>.expect.md; review the diff before committing
pnpm snap --judges fake <name>     # fixed passing verdicts instead of recordings
pnpm snap --judges fake --record --update <name>   # write stub recordings (capturedFrom: fake); never replaces a live one
```

`--judges live` and `--settlement testnet` refuse (`LIVE_REFUSAL` and `settlementRefusal` in `packages/testkit/src/runner.ts`). `--settlement local` runs each fixture against the contracts on anvil and compares it with its SimChain run. A difference from the SimChain transcript fails the run unless `LOCAL_KNOWN_DIFFERENCES` (same file) pins its exact lines with a reason; an entry that no longer matches fails too (D88). The runner makes no network calls beyond a local anvil.

## Scenario files

Fixtures are declarative YAML: the core schema only, no custom tags, bounded aliases, and a closed set of keys. Nothing in a fixture is executed or imported. Money is a quoted decimal string in base units (`"10000000000"`), never a YAML number.

Step kinds: `offer`, `adjudicator_accept`, `agree_and_fund`, `deliver`, `advance_clock`, `judge`, `settle`, `reclaim`, `verify_key_release`, plus outages and permissionless timeouts: `offline: { actor }`, `operator_refuses: { operator }`, `refuses: { actor }` (an outside actor), `trigger_fallback`, `trigger_default`, `apply_default_outcome`, `expire`. Timeouts run through core's `step`, so they are refused until their deadline. `via` names an operator from `operators` (default `direct`). Names `escrow`, `appeal-hold`, `anyone`, `direct`, `faucet` and `outside` are reserved.

`deliver` reads `fixtures/<file>`. If the file is absent the run fails, unless the step sets `stub_bytes: true` to deliver placeholder bytes on purpose. `signer` on `offer`, `agree_and_fund` or `deliver` signs with another actor's key, for impersonation cases. `agree_and_fund` on an offer the primary adjudicator has not accepted runs that acceptance first and marks it implied.

Actors outside the protocol (T-558), such as an on-ramp, are listed under `outside:`. They hold no key and no account, and settlement never sees them; `fails:`, `offline` and `refuses` may name one. `top_up: { from, to, amount }` adds `amount` (base units) to the buyer's paying address (`buyer_payment`, or the buyer) from an outside actor during the run: SimChain mints it through its test faucet, anvil through the test token's `mint`, and the conservation check counts it. A refusing or offline source tops up nothing and records the outage. `fund: { by: buyer, via }` signs only the funding of an agreed deal, for a buyer whose first funding was refused; `agree_and_fund` would sign Agree again, which settlement refuses in Agreed. On a chain the contract refuses funding from `offerExpiresAt`, earlier than SimChain's `fundBy`, so the runner refuses a `fund` step at or past `offerExpiresAt`.

`expect` takes `terminal`, `balances` and, for `error.` fixtures, `problem: { step, type }` (1-based step, a problem type from `docs/api.md`).

## Recordings

`recordings/<scenario>/<judgeId>.json` holds one verdict plus what it answered: `provider`, `family`, `model` (pinned ID), `promptTemplateHash`, `inputHash`, `rubricHash`, and `capturedFrom` (`live` or `fake`). A verdict whose criterion IDs do not match the rubric makes that judge abstain. If any of the six bound values differs from the current request, the run fails with `RecordingMismatchError` naming each field; the runner never substitutes another verdict.

## Settlement

`pnpm snap` runs fixtures on SimChain (`packages/settlement/sim`, T-006). The driver in `packages/testkit` signs every message with a test key derived from the seed and actor name; SimChain verifies it, runs `@holdback/core`'s `offer` and `step`, and owns the ledger and hash-chained event log, which it replays from genesis for the snapshot. Faucet amounts for adjudicators are plain balances; no adjudicator holds a bond. The driver loads the fixture's `club` and `terms` files when they exist (`packages/testkit/src/fixture-files.ts`) and validates them against `spec/schemas`; an invalid file fails the fixture rather than being ignored. A named file that is absent falls back to the built-in stub rulebook or terms, and the snapshot says which. Policy and registry hashes and the judge panel are still stubs until T-009. Deterministic checks and the screen are listed but not evaluated until T-008.

## Club and terms files

`clubs/<id>.yaml` is a `club.schema.json` object without `rulebookHash`, which the loader computes. `terms/<name>.yaml` is a terms template: the commitment fields that describe a job, with `timing` as windows in seconds (`offerExpiresInSec`, `fundWithinSec` and `deliverWithinSec` from `createdAt`; `judgeWithinSec` from `deliverBy`; `fallbackWithinSec` from `judgeBy`) and without parties, adjudicator addresses, `policyHash`, `registryHash`, keys or nonces, which the offering agent fills in. Both use the same YAML rules as scenarios. Money is a quoted string; rates are integer basis points.

| File | Used by |
| --- | --- |
| `clubs/data-services-v1.yaml` | Data Services Club, open rulebook v1 (guaranteed mode only, one submission, payouts to any address) |
| `terms/clean-customers-2000.yaml` | The $2,000 dataset-cleaning job: nine deterministic checks and a three-criterion rubric (demo beats 1–5) |
| `terms/clean-customers-2000-checks-only.yaml` | The same job without the `hidden` check and with an empty rubric, for the ADR-0021 half of beat 6 |
| `terms/audit-report.yaml` | The audit-report template (T-317, loosened by T-320): a security review delivered as one JSON findings report, checks-only, with five required checks. The `audit-report-*` scenarios deliver the hand-written reports in `data/audit-report/` |
| `terms/audit-report-rubric.yaml` | The same deliverable and checks with the optional five-criterion rubric, for `audit-report-rubric-accepted`, where a panel of scripted judges scores the report (T-320) |

## Example

`scenarios/_example.scenario.yaml` is the reference fixture. `scenarios/_example.expect.md` is generated by the runner; regenerate it with `pnpm snap --update _example`.

## Data generation

Deliverables are generated from seeds, so fixtures are reproducible. Do not hand-edit generated data. Change the generator and regenerate.

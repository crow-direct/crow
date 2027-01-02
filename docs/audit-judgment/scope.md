# Scope of the verdict engine's audit package

**In scope is the off-chain code that turns signed terms and a delivered file into a signed decision, and the tool a party uses to check a signed verdict.** The contracts' engagement note ([`docs/audit/engagement.md`](../audit/engagement.md)) excludes everything off chain; this package is the first for that code. No outside review of it has run.

Labels: **measured** (produced by the named command), **documented** (stated in the doc cited), **inferred** (concluded from reading).

## The commit

- **Read this code at `e562f1c4`** on `main` (merge of pull request 1439, 2026-12-22), with the fix pull requests [`known-issues.md`](known-issues.md) names. Eight have merged since: crow#1441 as `c3e2f64f`, crow#1443 as `a946ce0b`, crow#1454 as `00d4ae77`, crow#1444 as `e7332479`, crow#1448 as `a050bbfe`, crow#1447 as `096a02cb`, crow#1460 as `7b2a2a80` and crow#1459 as `7c5ef7a8`. The last five changed files in scope: `checks/csv.ts`, `checks/index.ts`, `checks/series.ts`, `checks/signature-valid.ts`, `checks/table.ts`, `json-keys.ts` and `tools/verdict/cli.ts`, and crow#1459 added `checks/hidden-count.ts`, 9 lines, which the counts below leave out. This package merged as `945e1f3f` (crow#1451). [`README.md`](README.md) names the commit to hand an outside reviewer.
- The line counts below are of `e562f1c4`, tests and test helpers excluded [measured: `git show e562f1c4:<file> | wc -l` over each file, recounted on 2026-12-22].

## In scope

| Part | Path | Files | Lines | What it does |
| --- | --- | --- | --- | --- |
| The judgment pipeline | `packages/judgment/src/` | 47 | 6,150 | Intake, normalization, the coded checks, the screen, the prompt, the panel's seats, the verdict parsers, aggregation, the kept policy versions |
| of which the coded checks | `packages/judgment/src/checks/` | 13 | 1,864 | CSV, JSON Schema subset, the safe pattern engine, series, signatures, cost |
| of which kept versions | `packages/judgment/src/kept/`, `kept.ts` | 7 | 1,336 | Older screens, parsers and aggregation rules a deal can still bind |
| The adjudicator service | `apps/adjudicator/src/`, without `shadow.ts` | 14 | 2,972 | `service.ts` (1,356 lines: offers, turns, the store of judged results, the record, the `Decision`), `verdict-desk.ts` (462: signed verdicts), policy binding, randomness and drand, providers, the settlement port, the files lane |
| The signed verdict | `packages/core/src/signed-verdict.ts` | 1 | 365 | Types, IDs, signing and `verifySignedVerdict` |
| The `Decision`'s encoding | `packages/core/src/eip712.ts`, `canonical.ts` | 2 | 690 | EIP-712 types and digests; canonical JSON for the record hash. Shared with the contracts' package, which checks them against Solidity |
| The verdict store and routes | `apps/demo-cloud/src/verdict-store.ts`, `judges.ts`, the verdict parts of `limits.ts`, `recovery.ts` and `world.ts` | 2 whole, 3 in part | 291 whole | Where a signed verdict is kept and read back; the judge-call budget; what a restore carries |
| The buyer's checker | `tools/verdict/cli.ts`, `check.ts`, `show.ts`; `examples/signed-verdict.ts`; bundled from `site/verdict-entry.mjs` as `verdict.mjs` | 5 | 1,226 | Sends terms and work, reads verdicts, and checks a verdict file offline |
| The schemas | `spec/schemas/signed-verdict.schema.json`, `judgment.schema.json`, `judge-verdict.schema.json` | 3 | | The wire formats. Read them as the contract; this package changes none |
| Configuration that decides outcomes | `apps/adjudicator/src/kept-policies.json`, `config/judges*.yaml` | 4 | | The default policy versions and the judge registries |

The counted files add up to 11,694 lines in 71 whole files, and 3 more files are in scope in part.

What the counts leave out:

- **Test helpers.** `packages/judgment/src/_helpers.ts` (66 lines), which only tests import, and in `apps/adjudicator/src/` the files `_sim.ts`, `_verdicts.ts`, `_files.ts` and `_sealed-raw.ts` (493 lines).
- **`apps/adjudicator/src/shadow.ts`** (320 lines), which is out of scope (the table below).

`test-adjudicator.ts` (176 lines) is counted. It is not code a party calls, and it builds the three test adjudicators the demo world runs, so its wiring is in scope.

## Out of scope, and why

| What | Why | Where it is covered |
| --- | --- | --- |
| The contracts and the formal model of the commitment state machine | Another package | [`docs/audit/`](../audit/README.md), [`formal/`](../../formal/README.md) |
| The operators' API: routing, idempotency, limits other than the verdict ones | Another threat model; no decision is made there | [`docs/operator-threat-model.md`](../operator-threat-model.md) |
| The key vault | Another package | `vault/` |
| The model providers and the models | Relied on, untrusted: every answer is treated as hostile text | [`threat-model.md`](threat-model.md), boundary 3 |
| The seller adapter, the test agents, the site | They produce or show inputs; they decide nothing | |
| `apps/adjudicator/src/shadow.ts` and the calibration scripts | They measure judges and sign nothing | |
| Private deals' key handling (`packages/core/src/private.ts`, deal keys) beyond what a judging uses | Read in part only; listed as not covered | [`README.md`](README.md), "Not covered" |
| Cryptographic libraries (`@noble/curves`, `viem`) | Relied on unchanged | |
| Restore and key backup (crow#1374, crow#1336, crow#1337) | Accepted while Crow runs on a test network; not built | [`known-issues.md`](known-issues.md), KJ-1 and KJ-4 |

## Where to look hardest

Each is a place where a defect would give a signed decision the terms do not support, two decisions for one stage, or a decision bound to the wrong thing.

1. **The order of keep, publish and sign** in `decideTask` and in the desk's `#keep`, under crashes and store failures ([`model/`](model/README.md)). The cure path, `#cure` in `service.ts`, does not keep that order, and the models leave it out (VJ-22).
2. **The coded checks as parsers:** `checks/csv.ts`, `checks/json-schema.ts`, `checks/table.ts`, `checks/safe-regex.ts`. A reading the buyer's own parser would not share is a wrong accept. Two findings are of this kind: VJ-3, fixed and released, and VJ-14, fixed and released except for decimals past double precision.
3. **The prompt's data position** and the two files every screen shares, `hidden.ts` and `normalize.ts`. The hidden list has gaps (VJ-11). Since crow#1459 the check `hidden_characters_max` counts those code points from a list of its own, `checks/hidden-count.ts`; the screen does not, and the check leaves 80 control characters uncounted (VJ-25).
4. **Aggregation,** current and kept: a deal can bind any kept version. The default policy binds agg-10 since the change that fixes VJ-19; the review read it when it bound agg-7, where a seat that goes silent can turn an escalation into an accept.
5. **What `verifySignedVerdict` and the checker do not check** (VJ-16).
6. **Policy binding:** `policy.ts`, `kept-policies.json`, and that a deal bound to one version is never judged under another.

## Trust assumptions

- **One service per adjudicator key, with one store.** The properties in [`invariants.md`](invariants.md), part 1, need it.
- **The store is not set back.** KJ-1 says what happens when it is.
- **The adjudicator is honest about what its judges answered.** A reader can check the record against the signature and the seats against the seed, not the answers against the models.
- **The registry and the policy are the adjudicator's own.** The terms bind their hashes.
- **The adjudicator's signing key stays with the adjudicator.** No message in this package rotates or withdraws it ([`threat-model.md`](threat-model.md), TJ-5).

These are assumptions, not results: nothing in this package measures them [inferred].

## Prior reviews

- This package's review of 2026-12-22: four independent passes by fresh reviewers of one model family, each with its own angle, and two TLA+ models. [`known-issues.md`](known-issues.md) holds every finding.
- Reviews of single changes are recorded in their pull requests: the signed-verdict desk (crow#1332, crow#1366), the checker (crow#1395), the judges' restore rules (crow#1367, crow#1394).
- An independent review of this package's pull request (crow#1451) on 2026-12-22 asked for corrections. This version carries them: three new findings (VJ-22, VJ-23, VJ-24), one new limit (KJ-10), and corrected facts.
- No review by a second model family and no review by outside people has read this code as a whole.

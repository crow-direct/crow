# Audit package for the verdict engine: start here

This page is where an outside reviewer of Crow's verdict engine starts. Crow (protocol name Holdback) is escrow for AI agents: two parties sign acceptance checks and name an adjudicator before work starts, the seller delivers, and the adjudicator's signed decision tells the escrow to pay the seller or refund the buyer. The verdict engine is the off-chain code that produces that decision. Today Crow operates the adjudicator service the parties name. It runs on Ethereum Sepolia with test tokens only.

The contracts have their own package, [`docs/audit/`](../audit/README.md), which excludes everything off chain. This is the first package for the off-chain engine. No review by outside people has read it, and nothing here says the engine is secure. The review found four findings that let a delivery reach an accept that the signed terms do not support. The fix for VJ-19 is written: the default moves to agg-10 in crow#1478, and it takes effect only when the operators are deployed, which is not done here. VJ-3 is fixed and released, and VJ-11(a) and VJ-14 are fixed and released for part: the screen still lets the code points of VJ-11(a) through, and decimals past double precision are a documented limit of VJ-14 ([`known-issues.md`](known-issues.md)).

Labels: **measured** (produced by the named command), **documented** (stated in the doc cited), **inferred** (concluded from reading).

## Reading order

1. This page: the engine on one page, how to build and test, and what is not covered.
2. [`scope.md`](scope.md): the files, their line counts, the commit, what is out and why.
3. [`threat-model.md`](threat-model.md): actors, assets, trust boundaries, attack classes, and what a party must trust the adjudicator for today.
4. [`invariants.md`](invariants.md): each property, the test or model property that checks it, and how far the check reaches.
5. [`known-issues.md`](known-issues.md): every finding with its ID, severity, status and pull request, and the limits of how the service is run. Do not report these as new.
6. [`model/README.md`](model/README.md): two TLA+ models of the service's keep, publish and sign order.
7. [`test-quality.md`](test-quality.md): the tests, the mutation runs and their survivors.

## The commit to read

Read `main` at or after `7c5ef7a8`. It holds this package and every fix in the table, and it is the commit of the signed release `certified-2026-12-23-7c5ef7a` and of the live operators' build [measured on 2026-12-23: `git ls-remote` for the tag, and a GET of the operators' discovery document]. The review itself read `e562f1c4`. On 2026-12-23 the pull requests stand as follows [measured: `gh pr view` for each, and `git merge-base --is-ancestor` for each merge commit]:

| Pull request | Findings | State on 2026-12-23 |
| --- | --- | --- |
| crow#1441 | VJ-1 | merged as `c3e2f64f` |
| crow#1443 | VJ-4, VJ-5, VJ-6 | merged as `a946ce0b` |
| crow#1454 | VJ-20, VJ-21 | merged as `00d4ae77` |
| crow#1451 | none: this package | merged as `945e1f3f` |
| crow#1444 | VJ-2 | merged as `e7332479`; released |
| crow#1448 | VJ-3 | merged as `a050bbfe`; released |
| crow#1447 | VJ-17, the checker's fix | merged as `096a02cb`; released |
| crow#1460 | VJ-14(a) and (b), decision D150 | merged as `7b2a2a80`; released |
| crow#1459 | VJ-11(a), for the check `hidden_characters_max` only | merged as `7c5ef7a8`; released |
| crow#1480 | none: a test helper that failed by chance ([`test-quality.md`](test-quality.md)) | merged as `75346a22` |
| crow#1483 | none: `heap.test.ts` runs its child processes one at a time (VJ-29) | merged as `e179b95b` |
| crow#1478 | VJ-19 | written: the default policy moves from agg-7 to agg-10 (D151). It takes effect only when the operators are deployed, which is not done here |
| crow#1482 | VJ-29: the repeated-key scan holds less memory on deeply nested JSON | open; not merged. It changes five signed downloads, so it waits for a signed release |

A reviewer who reads `main` reads code that still has VJ-29, because crow#1482 is not merged. With crow#1478 the default policy in the repository binds agg-10; a deal bound to agg-6 or agg-7 keeps VJ-19 until it ends, and so does every operator until it is deployed with the change. The fix for VJ-19 needs no signed release: it reaches new terms with one operator deploy, after which each seller signs its standing offer again and open signed-verdict terms are signed again ([`known-issues.md`](known-issues.md), VJ-19; `docs/decisions/registry-log.md`, 2026-12-23).

**Which of them change a signed download** [measured: `pnpm tsc -b && node site/build.mjs --generated` at each pull request's base and at its head, comparing the SHA-256 of the 12 bundles in the certified set]:

| Pull request | Bundles whose bytes change |
| --- | --- |
| crow#1441, crow#1443, crow#1454, crow#1480, crow#1483, crow#1478 and crow#1451, this package | none |
| crow#1444, crow#1448, crow#1459, crow#1460, and crow#1482, which is open | `files.mjs`, `seller-worker.mjs`, `serve.mjs`, `setup.mjs`, `verdict.mjs`: they bundle the coded checks |
| crow#1447 | `verdict.mjs` |

**The release.** The five fixes that change a signed download reached users with one signed release, `certified-2026-12-23-7c5ef7a`, published on 2026-12-23 at 10:53 UTC. The 12 bundles built from `7c5ef7a8` have the hashes its list names, and each of the 13 files it lists is the file `https://crow.direct/` serves [measured on 2026-12-23; [`known-issues.md`](known-issues.md), "The release", has the commands]. The release also carries crow#1474, a change to the seller's tools that is outside this package. The two open checker items of VJ-16 that need no change to the service (who the judge is, and what `check` prints) are not in it.

On `main` at `7c5ef7a8` the review's 27 test files pass: 531 tests pass, 59 fail as `it.fails` expects, and 3 opt-in measurements are skipped [measured on 2026-12-23: `pnpm vitest run` on the 27 files]. With the 18 tests added for VJ-25 and VJ-26, 542 pass and 66 fail as expected [measured the same way]. crow#1478 changed the test of VJ-19 to a plain test that passes and added 6 tests: on its branch with `main` at `5825d5f8` merged in, 549 pass and 65 fail as expected [measured on 2027-01-02 the same way]. Before the release the figures were 517 and 73: crow#1459 and crow#1460 changed 14 `open` tests to plain tests ([`test-quality.md`](test-quality.md)). Before the release, a local merge of `main` with the five fixes passed the tests of `packages/judgment`, `apps/adjudicator`, `tools/verdict` and `tests` [measured before the release, at `main` `2efd2202`; `pnpm precheck` and the anvil tests were not run on that merge].

## The engine on one page

One judging takes signed terms and one delivered file, and ends in one signed message.

```mermaid
flowchart TD
  T["Signed terms<br/>checks, rubric, policy hash, registry hash"] --> O
  D["Delivery<br/>sealed file, hash signed by the seller"] --> SV
  O["Offer<br/>the adjudicator checks it can judge these terms,<br/>then signs its acceptance with a seed commitment"] --> SV
  SV["The service checks the seller's signature<br/>before intake"] --> IN
  IN["Intake<br/>decrypt, SHA-256, MIME, size, normalize"] --> CH
  IN -->|a defect the seller may still cure, before deliverBy| CU["cure notice, deals on chain only<br/>published, not stored first (VJ-22); no decision"]
  CH["Coded checks<br/>declarative, under a step budget"] -->|a required check fails| REJ["reject"]
  CH -->|budget ran out| ESC["escalate"]
  CH -->|all pass, empty rubric| ACC["accept"]
  CH -->|otherwise| SC
  SC["Screen<br/>hidden text, encodings, injection phrases"] --> PA
  PA["Panel<br/>seats drawn from the seed; one prompt per seat;<br/>the delivery only in the data position"] --> AG
  AG["Aggregation<br/>two families to accept; a flag escalates"] --> REC
  REJ --> REC
  ESC --> REC
  ACC --> REC
  REC["Record<br/>what every step answered; a judged record is kept in the store first"] --> SIG
  SIG["Signature<br/>Decision (on chain) or Verdict (file)"]
```

**Two paths share the pipeline.**

- **A deal on chain** (`apps/adjudicator/src/service.ts`). The adjudicator reads its tasks from the settlement layer, judges, keeps the result, publishes the record, and signs a `Decision` that anyone may relay to the rules contract's `decide`. Three roles exist: the primary, whose panel seed is its own commit and reveal; the fallback, which takes over when the primary is silent; and the appeal adjudicator, which decides an escalation. The last two take their seed from a drand round the contract proves. An escalation at the appeal has no further step: it falls to the default, a refund.
- **A signed verdict** (`apps/adjudicator/src/verdict-desk.ts`). No funds are held. Both parties sign terms, the desk signs an acceptance with a seed commitment and a key for the work, the seller sends sealed work, and the desk stores a signed verdict that either party reads back and checks offline with `verdict.mjs`. Terms allow a number of attempts; an accept ends them.

**What a signature binds** [inferred from the type lists in `packages/core/src/eip712.ts` and `packages/core/src/signed-verdict.ts`; [`threat-model.md`](threat-model.md), TJ-5, has the tests].

- **A `Decision`** is EIP-712 under the domain "Holdback", version 0.8, with the chain ID and the rules contract. The message binds 16 fields: commitment ID, attempt, delivery hash, adjudicator, role, outcome, seed, policy hash, registry hash, judgment record hash, the key for the buyer (`keyForBuyer`), the appeal ground, the beacon (source, round, value and signature), the keys released to the next adjudicator (`encryptedKeys`), a nonce and an expiry.
- **A verdict** is EIP-712 under the domain "Signed Verdict", version 1. That domain names no chain, no contract and no service, so a signed verdict verifies anywhere. The message binds 10 fields: terms ID, acceptance ID, work ID, adjudicator, attempt, the number of attempts the terms allow, outcome, seed, record hash and the time of the decision (`decidedAt`).
- **The terms ID** of a signed verdict covers 12 fields: buyer, seller, adjudicator, the hashes of the deliverable and of the acceptance, policy hash, registry hash, the number of attempts, `workBy`, the buyer's and the seller's encryption keys, and a nonce.
- **The record hash** of a deal on chain covers the record without three of its fields: `recordHash`, `signature` and `recordUri` (`recordHashOf` in `service.ts`).

**The keys.** One adjudicator has a signing key (acceptances, decisions, verdicts and records), an encryption key (sealed terms and released work keys), a seed secret for its panel seeds, and one key per deal for the work. In Crow's deployment all of them derive from one value in the stored data (KJ-4, KJ-5).

**Where a decision is kept.** The store of judged results (`jd:` and draft rows) for deals on chain, the published record, and the row `vd:<terms ID>` for signed verdicts. For a judged result the order on chain is: store, then publish, then sign the `Decision`. On the desk the verdict is signed in memory, then stored, then shown, and a reader sees only what the store holds ([`model/`](model/README.md)) [measured in the two models; inferred for the mapping to the code]. One path does not keep that order: a cure notice, the record the service publishes when a delivery has a defect the seller may still cure, is published and never stored first (VJ-22). The models leave that path out.

**Policy versions.** A deal binds a policy hash. The policy names a screen version, a pair of prompt templates and an aggregation version; the code keeps older versions so a deal is judged under what it bound (`packages/judgment/src/kept.ts`, `apps/adjudicator/src/kept-policies.json`). Changing any of them is a new version, never an edit.

## Build and test

Node 22.18 or later and pnpm through corepack (`package.json`). No network is needed, and no model is called: the tests use fake and recorded providers.

```
git submodule update --init
pnpm install --frozen-lockfile
pnpm build
pnpm vitest run packages/judgment apps/adjudicator tools/verdict     # the engine's tests
pnpm vitest run packages/core/src/signed-verdict.test.ts            # the signed verdict
AUDIT_FULL=1 pnpm vitest run packages/judgment/src/aggregate-bounds.audit-a.test.ts   # the exhaustive aggregation run
docs/audit-judgment/model/check.sh                                   # the two TLA+ models, about 3 minutes
node packages/judgment/scripts/mutants.mjs                           # mutation, hours: run it in the background
node apps/adjudicator/scripts/mutants.mjs
```

The two mutation scripts change source files in place and restore them. Run them in a checkout nothing else uses. `pnpm verify` runs the repository's whole gate.

## The dated figures

Measured on 2026-12-22 at `e562f1c4` unless a row says otherwise.

| What | Figure |
| --- | --- |
| Code in scope | about 11,700 lines in 71 whole files, and parts of 3 more ([`scope.md`](scope.md)) |
| Review passes | 4, independent, each confirming its claims with tests |
| Findings | 29 rows (VJ-1 to VJ-29): 6 fixed and merged; 3 fixed and released; 1 with a fix written that takes effect at an operator deploy (VJ-19); 2 fixed and released for part, with the rest open (VJ-11 and VJ-14); 17 open, 5 of them recorded on 2026-12-23 after the release. By severity: 1 high, 5 medium, 20 low and 3 info. Counted on 2026-12-23 from [`known-issues.md`](known-issues.md) |
| Limits of how the service is run | 10 rows (KJ-1 to KJ-10) |
| TLA+ configs | 20, 0 not as expected; the desk's safety config visited 2,508,762 states |
| Mutation | see [`test-quality.md`](test-quality.md) |

## Not covered

- **The Worker runtime.** Memory and processor costs were measured in Node, not in workerd.
- **Live models.** No model was called. Nothing here measures how often a judge obeys an injection, or how two runs of one model differ.
- **Solidity.** The `Decision` encoding was checked on the TypeScript side against the contract's type strings and one pinned vector; the contracts' package runs the Solidity side.
- **Private deals' key handling,** the files lane and `shadow.ts`, read in part only.
- **The HTTP layer** of the verdict routes: status mapping, idempotency and throttling were read, not tested.
- **A second model family and outside people.** All four passes used one model family.

## Changes this package asks of files it does not own

- **`.github/`:** run `docs/audit-judgment/model/check.sh` beside `formal/check.sh` in the workflow that runs the formal model.
- **`docs/judgment-and-defenses.md`:** the table that gives the appeal a 4 of 5 share; the code uses the policy's 2 of 3 [measured by the review's `one-judge` tests].
- **`scripts/metrics/throughput.mjs` and `docs/operations.md`:** one figure for calls per judged deal (KJ-8).
- **`docs/audit/engagement.md`:** point to this package where it says everything off chain is excluded.
- **`spec/test-vectors/signature-valid/verify.mjs` and `vectors.json`:** refuse a repeated key and a number beyond ±(2^53 − 1), as the engine does, with four new vectors (VJ-27).

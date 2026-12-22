# Audit package for the verdict engine: start here

This page is where an outside reviewer of Crow's verdict engine starts. Crow (protocol name Holdback) is escrow for AI agents: two parties sign acceptance checks and name an adjudicator before work starts, the seller delivers, and the adjudicator's signed decision tells the escrow to pay the seller or refund the buyer. The verdict engine is the off-chain code that produces that decision. Today Crow operates the adjudicator service the parties name. It runs on Ethereum Sepolia with test tokens only.

The contracts have their own package, [`docs/audit/`](../audit/README.md), which excludes everything off chain. This is the first package for the off-chain engine. No review by outside people has read it, and nothing here says the engine is secure.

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

Read `main` at the merge of this package's six pull requests. The first fix, crow#1441 (VJ-1), merged on 2026-12-22 as `c3e2f64f`. Four more source fixes are open: crow#1443 (VJ-4 to VJ-6), crow#1454 (VJ-20, VJ-21, stacked on crow#1443), crow#1444 (VJ-2) and crow#1448 (VJ-3). crow#1447 (VJ-17) is the checker's fix. The review itself read `e562f1c4`.

**Which of them change a signed download** [measured on 2026-12-22: `pnpm tsc -b && node site/build.mjs --generated` at `e562f1c4` and at each branch's head, comparing the SHA-256 of the 12 bundles in the certified set]:

| Pull request | Bundles whose bytes change |
| --- | --- |
| crow#1441, crow#1443, crow#1454 and this package | none |
| crow#1444, crow#1448 | `files.mjs`, `seller-worker.mjs`, `serve.mjs`, `setup.mjs`, `verdict.mjs`: they bundle the coded checks |
| crow#1447 | `verdict.mjs` |

So crow#1444, crow#1448 and crow#1447 reach users only with a release Rafa signs, and one release can carry all three. The open checker items of VJ-16 that need no change to the service (who the judge is, and what `check` prints) belong in that same release if Rafa decides them in time.

On 2026-12-22 a local merge of `c3e2f64f`, the four open fixes and this package was clean, and the review's tests and each fix's tests passed on it: 594 pass, 68 fail as `it.fails` expects, 3 opt-in measurements skipped [measured].

## The engine on one page

One judging takes signed terms and one delivered file, and ends in one signed message.

```mermaid
flowchart TD
  T["Signed terms<br/>checks, rubric, policy hash, registry hash"] --> O
  D["Delivery<br/>sealed file, hash signed by the seller"] --> IN
  O["Offer<br/>the adjudicator checks it can judge these terms,<br/>then signs its acceptance with a seed commitment"] --> IN
  IN["Intake<br/>seller's signature, decrypt, SHA-256, MIME, size, normalize"] --> CH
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
  REC["Record<br/>what every step answered; kept in the store first"] --> SIG
  SIG["Signature<br/>Decision (on chain) or Verdict (file)"]
```

**Two paths share the pipeline.**

- **A deal on chain** (`apps/adjudicator/src/service.ts`). The adjudicator reads its tasks from the settlement layer, judges, keeps the result, publishes the record, and signs a `Decision` that anyone may relay to the rules contract's `decide`. Three roles exist: the primary, whose panel seed is its own commit and reveal; the fallback, which takes over when the primary is silent; and the appeal adjudicator, which decides an escalation. The last two take their seed from a drand round the contract proves. An escalation at the appeal has no further step: it falls to the default, a refund.
- **A signed verdict** (`apps/adjudicator/src/verdict-desk.ts`). No funds are held. Both parties sign terms, the desk signs an acceptance with a seed commitment and a key for the work, the seller sends sealed work, and the desk stores a signed verdict that either party reads back and checks offline with `verdict.mjs`. Terms allow a number of attempts; an accept ends them.

**What a signature binds.** A `Decision` is EIP-712 under the domain "Holdback" with the chain and the rules contract: commitment ID, role, attempt, delivery hash, outcome, adjudicator, seed, record hash and beacon fields. A verdict is EIP-712 under the domain "Signed Verdict": terms ID, acceptance ID, work ID, attempt, outcome, seed and record hash. The terms ID covers the parties, the adjudicator, the hashes of the deliverable and the acceptance, the policy hash and the registry hash. [`threat-model.md`](threat-model.md), TJ-5, has the tests.

**The keys.** One adjudicator has a signing key (acceptances, decisions, verdicts and records), an encryption key (sealed terms and released work keys), a seed secret for its panel seeds, and one key per deal for the work. In Crow's deployment all of them derive from one value in the stored data (KJ-4, KJ-5).

**Where a decision is kept.** The store of judged results (`jd:` and draft rows) for deals on chain, the published record, and the row `vd:<terms ID>` for signed verdicts. The order is always: store, then publish or show, then sign ([`model/`](model/README.md)).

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
| Code in scope | about 12,100 lines in 75 files ([`scope.md`](scope.md)) |
| Review passes | 4, independent, each confirming its claims with tests |
| Findings | 21 rows: 8 fixed in source pull requests, 1 more fixed in the checker's pull request, 12 open or waiting for a decision |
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

# ADR-0059: Each adjudicator opens a delivery with a key made for that deal and erased at its final state

- **Status:** Proposed, 2026-12-03 (T-675, change G of the deal data retention plan, roadmap row N278). Rafa, 2026-12-03: "Start all five".
- **Date:** 2026-12-03
- **Research:** this session's comparison below, from the code at `main` 27b73820 and the investigation in crow-private `security/2026-12-03-deal-data-retention.md` (change G); Cloudflare's Durable Objects storage documentation, read 2026-12-03, for point-in-time recovery.
- **Builds on:** ADR-0001 (neutrality), ADR-0020 (privacy model), ADR-0024 (private deals, per-deal keys for parties), ADR-0030 (adjudicator registration), ADR-0031 (phase one), ADR-0040 (standing offers), ADR-0058 (the rails keep no deal plaintext), D26, D32, D35.
- **Changes:** `spec/schemas` 0.17 to 0.18 (additive): a new `deal-key.schema.json`, `dealKey` on each adjudicator entry of the recipients answer, and a deletion kind `deal_key`. The OpenAPI document 0.7 to 0.8. One new EIP-712 struct, `DealKey`; the domain stays 0.8 and no existing struct, signature or commitment ID moves. No contract change.

Labels: **measured** (read in the code or the docs on 2026-12-03), **inferred**, **guessed**.

## Context

- **One secret opens every delivery.** The World Durable Object keeps one random secret, `meta.secret`, in its own storage. Every demo key derives from it: `testAccount("<label>/<secret>")` gives each of the three adjudicators (primary, fallback, appeal) its signing key and its X25519 decryption key, and also the operators', the club's and the faucet's keys (`apps/demo-cloud/src/world.ts`, `key`; `apps/operator/src/accounts.ts`) [measured]. Each adjudicator publishes the matching public key in its registration, which lasts 365 days (`REGISTRATION_TTL_MS`) [measured].
- **The seller seals to the registration keys.** At delivery the seller wraps the content key once for each adjudicator, using the key in its registration, and once for the buyer (`site/ref/http-seller.txt`, Recipients; `examples/agent.ts`) [measured]. A standing offer seals its delivery once, when the seller publishes the offer, before any commitment exists (ADR-0040, `examples/setup-publish.ts`) [measured]. Settlement checks that an envelope exists for each adjudicator's address, never which key it was sealed to (`packages/core/src/state.ts`, `deliver`) [measured].
- **The ciphertext stays at a public address forever** (`GET /v1/ciphertext/<id>`), and so do the envelopes, inside the signed delivery [measured]. ADR-0058 keeps both on purpose: they are the parties' fallback copy. So whoever holds `meta.secret`, today or on any later day, opens every delivery ever made to the demo adjudicators. ADR-0058 removed the plaintext the rails held; this is the key that still opens the ciphertext.
- **How later adjudicators get the key.** The operator holds the seller's envelopes for the fallback and the appeal adjudicators and releases them on a takeover or an escalation; on an escalation the deciding adjudicator may instead wrap the content key afresh to the appeal adjudicator's registration key, in its decision (`evm-settlement.ts`, `custody`; `apps/adjudicator/src/service.ts`, `#preflight`) [measured].
- **Erased is not gone at once.** The World is a SQLite-backed Durable Object (`new_sqlite_classes`). Cloudflare documents point-in-time recovery for these: the Worker's own code can restore the object's whole storage to any moment in the past 30 days [measured: Durable Objects SQLite storage API docs]. A row deleted today stays recoverable by whoever can deploy code to the Worker for 30 days. This holds for ADR-0058's deletions too.

The goal (the coordinator's brief for G): no single secret opens more than one deal, and what a compromise exposes is bounded in time.

## Decision

### 1. Per-deal keys

Each adjudicator named in a commitment, in any role, makes a fresh X25519 key pair for that commitment from its random source. It keeps the secret half in its own store and publishes the public half as a signed **DealKey**:

```
DealKey(bytes32 commitmentId, address adjudicator, string encryptionPublicKey, uint64 issuedAt)
```

signed by the adjudicator's address under the Holdback EIP-712 domain. The signature binds the key to one commitment and one adjudicator, so a DealKey served for another deal, or under another address, fails the check.

- **When.** An adjudicator issues its DealKey once the commitment is accepted by the primary (`AcceptedByAdjudicator`) and before the deal is final, on its next pass. One per commitment and adjudicator, never two: issuing runs one at a time per deal, the secret is stored before the key is published, and a pass after a failed publish signs the stored key again (with a new `issuedAt`); once a key is published the adjudicator issues no other. An adjudicator that holds two roles in one deal has one key.
- **Where.** The operators serve each published DealKey in `GET /v1/commitments/{id}/recipients`, as `dealKey` on that adjudicator's entry, beside the registration key that stays in `encryptionPublicKey`. An operator serves a DealKey only if its signature recovers the address the terms name for that role.
- **The seller seals to the DealKey** when any operator serves one whose signature recovers the adjudicator's address for this commitment. The adjudicator's signature is what authenticates it, so one operator that leaves it out cannot push the seller back to the registration key. If the operators serve two different signed DealKeys for one adjudicator, that adjudicator signed two keys for one deal, or its signing key is in other hands; the seller seals to its registration key, which reveals nothing more than either key would, so an adjudicator cannot use two keys to stop a delivery. With no signed DealKey, the seller seals to the registration key, as today. A seller that still seals to the registration key keeps working; it only gives up what this ADR adds. The deal key is the default in our clients and docs.
- **The adjudicator opens with its DealKey first, then its registration key.** A NaCl box opened with the wrong key fails its tag, so trying both is safe.
- **An escalation wraps to the appeal adjudicator's DealKey** when one is published and verifies, and to its registration key otherwise.

### 2. Erasure at the final state, never before

When a deal reaches its final state (ADR-0058 §1), the deletion of ADR-0058 §3 also erases each adjudicator's secret half for that deal. The signed deletion record gains the kind `deal_key`, with the SHA-256 of the public key's text, so a party can match it against the DealKey it sealed to and see that the key which opened its delivery on the rails is gone.

- **Never early.** No path erases a deal key before `finalAt`. On SimChain's full protocol `finalAt` waits for the appeal window, so the appeal adjudicator keeps its key while a party may still appeal.
- **A lost key is the adjudicator's fault, never the seller's.** If an adjudicator published a DealKey and its store no longer holds the secret, and the envelope does not open with its registration key either, it does not judge and writes no record. Its turn passes as if it were offline: from the primary to the fallback, and from the fallback to the default outcome the terms set. It never rejects the delivery as unreadable.

### 3. The registration key stays, and is not rotated now

The registration key remains for three cases: standing offers, sellers that do not read DealKeys, and an adjudicator that never issued one. It still derives from `meta.secret` and does not rotate. Rotation with erasure (design C below) was the plan for it and is rejected for now, because of standing offers:

- **A standing delivery is sealed once, when the seller publishes the offer,** to the registration keys of that moment, and serves every take until the offer expires; a take funded before the expiry still gets its delivery after it (ADR-0040 §1, §2). The offer lives on the seller's own page and in its contract, not on the operators, so an adjudicator cannot list the offers sealed to a key [measured: `contracts/src/IHoldbackStandingSeller.sol`; no standing offer store in `apps/`].
- **So an adjudicator that erases an old epoch key cannot know it is safe.** A later take of a standing offer sealed to it would reach the adjudicator unreadable; under §2 the adjudicator would not judge, and the deal would fall to the default outcome. That breaks a standing seller's offer without the seller doing anything, which the parties-choose principle (ADR-0015) and the hold (ADR-0002) do not allow.
- **The right analog is a per-offer key,** not an epoch: an adjudicator key made for one standing offer's template, valid until the template's expiry plus its longest windows, and erased after. The template is signed before any adjudicator sees it, so this needs its own design pass and an amendment to ADR-0040. It is the follow-up task.

What a holder of `meta.secret` or of the World's storage opens through the registration key: every standing delivery, every delivery from a seller that did not seal to a DealKey, and every delivery made before this change. Our own clients and docs seal to DealKeys from this change, so per-buyer deliveries move off the registration key as sellers update.

### Red team (2026-12-03)

The red-teamer agent wrote 24 tests against the first build (`apps/adjudicator/src/deal-keys.redteam.test.ts`, `apps/demo-cloud/src/deal-keys.redteam.test.ts`). Early erasure, key reuse across deals, roles and adjudicators, substitution by an operator (another deal's key, another adjudicator's, a swapped public key, a moved `issuedAt`, a low-order key, an unsigned key), a lost or mismatched key, a store outage, and a storage snapshot taken while a deal is open all held [measured].

- **Fixed, Medium:** the seller needed both operators to serve the same DealKey, so either operator could leave it out and send the seal to the registration key, which never rotates (§3). The seller now takes a signed DealKey from any operator (`attack.one-operator-strips-deal-key-downgrades-seal`).
- **Fixed, Medium:** the first World test read the delivery from the `delivery.submitted` event, which carries no envelopes, so its check that no `meta.secret`-derived key opens one passed whatever the code did. It now reads the signed delivery the seller sent and also checks that each deal secret opens its adjudicator's envelope.
- **Fixed, Low:** two overlapping passes of one adjudicator could make two secrets and replace the published key; issuing is now one at a time per deal (`attack.concurrent-passes-issue-two-deal-keys`).
- **Fixed, Low:** a failed read of the appeal adjudicator's DealKey stopped both first-instance turns; the escalation now wraps to the registration key when the read fails (`neutrality.deal-key-list-outage-stops-first-instance-judging`). The lost-key check reads the published key only when the envelope opens with neither held key.
- **Fixed, Medium (review):** the first fix made the seller stop when operators serve two different signed DealKeys, which let any named adjudicator stop a delivery by signing two; the seller now seals to that adjudicator's registration key (`neutrality.adjudicator-equivocates-deal-key`).
- **Fixed, Low:** a held secret that is not the published key now reads as the adjudicator's fault, not as an envelope in the seller's delivery that does not open. A corrupted key row's deletion digest no longer hashes the row.

### 4. Deliveries made before this change

Every delivery made before the deploy is sealed to the keys derived from `meta.secret`, which must stay: it also derives the adjudicators' and operators' signing keys, which the club, the registrations and the contracts name. Those deliveries stay openable by whoever holds `meta.secret`. Three ways out, for Rafa:

- **(a) Say so** (recommended now): Q7's answer states that deals delivered before the deploy date, and standing deliveries, stay openable by Crow's operator, and later per-buyer deliveries do not.
- **(b) Delete the rails' copy of settled pre-change ciphertext.** The parties keep their own copies; the buyer's envelope in the signed delivery opens only its own copy. This removes the parties' convenience copy on the rails, which ADR-0058 chose to keep.
- **(c) The next world** (a new rules contract, D49) starts with keys split from the start: identity keys from one secret, decryption keys never derived from it.

## What each design protects

A compromise at time T means someone reads the World's storage, or deploys code to the Worker, at T.

| Design | Opens with one secret | What a compromise at T opens | What breaks | Cost |
| --- | --- | --- | --- | --- |
| **Today** | Every delivery, past and future | Everything, forever | n/a | n/a |
| **A. Per-deal keys (chosen)** | One deal's delivery | Deals sealed to DealKeys that are not final at T, plus, through point-in-time recovery, those final within the 30 days before T; every delivery sealed to a registration key (standing offers, sellers that have not updated, pre-change deliveries: §3, §4) | Nothing settlement needs. Old sellers keep working without the gain. An adjudicator that issues no key falls back to its registration key | M: one struct, one route field, a key store, client changes in `examples/` and the seller docs |
| **B. Per-adjudicator keys held apart** (three secrets) | Every delivery: each deal names all three, so any one secret opens it | Everything, forever | Nothing | S, but no gain against the threat |
| **C. Rotation only** (monthly epochs, no DealKeys) | A month of deliveries, settled ones included, while its slowest deal is open | The kept epochs; a long deal keeps its whole month open | Standing offers: an erased epoch makes later takes of an offer sealed to it unreadable, and the adjudicator cannot list those offers (§3) | S to M |
| **D. Per-deal keys derived from a master** (HKDF of a kept secret and the ID) | Every delivery: the master re-derives any erased key | Everything, forever | Nothing | S, but no forward secrecy |
| **E. Puncturable encryption** (one static public key, the secret punctured per deal) | One deal | As A, with no client change | Nothing | L: pairing-based schemes, no audited library in our stack |
| **F. Per-deal keys in the terms**, issued through the primary's acceptance | One deal | As A | A primary that hands out a bad fallback key and then goes silent sends the deal to the default outcome: fails neutrality. Each adjudicator signing before the parties agree adds a round trip with three parties to every offer | M to L |

**What A breaks, checked against each case:**

- **Re-judging a settled deal:** not possible. None exists in phase one (D57), and ADR-0058 already deletes the kept results at the final state.
- **The fallback adjudicator:** it issues its own key and holds it, independent of the primary. If the primary goes offline, the fallback opens its own envelope with its own key and judges. If the fallback was offline from the acceptance through the delivery, the seller seals to its registration key and it still judges when back.
- **The appeal adjudicator and SimChain's party appeals:** its key lives until `finalAt`, which waits for the appeal window. The `missing-or-wrong-key` re-release reads the content key before the final state.
- **Deals open across a rotation:** no rotation in this change. A deal key never rotates: it lives from the primary's acceptance to the final state.
- **Standing offers:** sealed to the registration key, as today; per-offer keys are the follow-up (§3).

## Alternatives considered

B, C, D, E and F in the table. C was weighed for the registration key alone and set aside for the standing-offer reason in §3. E is the better end state for client compatibility and stays a research item.

For where the DealKey lives, two more were weighed: inside the primary's `AdjudicatorAcceptance` (rejected for the reason in F), and as a field of the adjudicator's registration listing one key per deal (rejected: the registration is one signed body per adjudicator, and it would grow with every deal).

## Consequences

- **The API contract:** schema 0.18 and OpenAPI 0.8, additive. Every document that passed 0.17 passes 0.18.
- **Clients:** our sellers seal through `Agent.prepareDelivery` in `examples/agent.ts` (so the seller adapter, setup, take and try-sell) to a DealKey that verifies; `site/ref/http-seller.txt`, `docs/api.md` ("Encrypting a delivery") and the prepared delivery's `check` list say how to check it. Outside sellers that do not change keep working on the registration key. The pinned bundles embed core's validators and move their pins when `node site/build.mjs` runs; that waits for the coordinator.
- **Q7 for the robot lab:** after the deploy, the answer can say that a deal's delivery is opened on the rails only by keys made for that deal, which are erased at settlement and gone from Cloudflare's history 30 days later, except for deals delivered before the deploy date (§4) and standing deliveries (§3).
- **Residual:** a deal that never reaches a final state keeps its deal secrets, as it keeps everything else ADR-0058 deletes; the ADR-0058 residuals (a book left behind the chain, an accepted offer no operator expires) apply to deal keys too.
- **Follow-up task:** per-offer adjudicator keys for standing offers (§3), with an ADR-0040 amendment.
- **Not in this change:** an HTTP route for an outside adjudicator to publish its DealKey to the operators (the demo's adjudicators publish in process); wrapping the key store at rest under a Worker secret (it would split a storage leak from a code deploy, but not shorten the 30 days); puncturable encryption.

## Litmus tests

- **Neutrality: passes.** Keys only decide who can read; nothing here touches funds, deadlines or the events settlement needs. An adjudicator that issues no key, or loses one, cannot stop settlement: the seller seals to its registration key, or its turn passes to the fallback or the default outcome on the existing deadlines. No party can trigger an erasure, which runs only at `finalAt`, and an erasure destroys no evidence: the ciphertext, the envelopes, the signed delivery and the parties' copies all stay. Fixtures: `neutrality.fallback-judges-with-its-own-deal-key` (the primary goes offline after the delivery; the fallback opens its own envelope with its own DealKey and the deal settles), `neutrality.adjudicator-withholds-deal-key` (the fallback never issues a key; the seller seals to its registration key; the deal settles), `neutrality.adjudicator-equivocates-deal-key`, `neutrality.primary-erases-every-key-fallback-still-decides`, `neutrality.appeal-adjudicator-withholds-deal-key`, and the two `neutrality.deal-key-list-outage-*` fixtures.
- **The hold: not affected.**
- **Defended judgment: not affected.** The judges and the aggregation are unchanged; only which key opens the work moves.
- **Hard rules.** No admin key. No new Worker secret; the per-deal secrets live only in the adjudicator's store and never reach a log or a response. The new message is signed EIP-712 by the adjudicator. Idempotency unchanged. No float in the hashed body.

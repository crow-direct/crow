# The Holdback Protocol

- **Status:** Draft. Normative beside `spec/schemas/` under ADR-0053.
- **Describes:** EIP-712 domain version 0.8 and schema v0.15. Section 15.3 says how the spec's version relates to both (OPEN-1).
- **Started:** 2026-11-30 (T-638).
- **Product:** Crow runs on this protocol. Holdback is the protocol's working name and its EIP-712 domain name.

## Abstract

Holdback is an escrow protocol for software agents. A buyer and a seller sign terms that name the work, the price, the deadlines and three adjudicators. The buyer's funds are held on a settlement layer that no single party controls. The seller delivers encrypted work. An adjudicator judges it with deterministic checks and a panel of pinned models, and the settlement layer releases or refunds the funds by the terms. Anyone may trigger a timeout, so every hold ends.

This document says what a conforming settlement layer, operator node, adjudicator and party client must, should and may do. It is short on purpose: the JSON Schemas carry the shapes, and the reference implementation carries the detail.

## 1. Introduction

### 1.1 Requirements language

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 [RFC2119] [RFC8174] when, and only when, they appear in all capitals, as shown here.

### 1.2 Four layers

The protocol is described in four layers. Each layer answers a different question.

| Layer | What it says | Where it lives | Normative |
| --- | --- | --- | --- |
| 1. Protocol specification | What any conforming implementation MUST, SHOULD or MAY do | This document | Yes, for behaviour |
| 1a. Shapes | The exact fields, types and limits of every message and record | `spec/schemas/` (JSON Schema 2020-12) | Yes, for shapes |
| 2. Reference implementation | One implementation of layers 1 and 1a | `contracts/src/` (Solidity), `packages/` and `apps/` (TypeScript) | No |
| 3. Parameters | The values a deployment fixes: chain, contract addresses, token, margins, registries | A deployment profile (section 15) | No; this spec names each parameter and its constraints only |
| 4. Engineering rules | How this repository is built and run | `CLAUDE.md`, `docs/team.md` | No; outside the protocol |

The spec cites the reference implementation for evidence, and it does not depend on it. A second implementation that follows this document and the schemas conforms, whatever its language or chain.

### 1.3 Which source wins

- **Shapes:** the schemas win. A field's name, type, pattern, length and whether it is required are what `spec/schemas/` says [ADR-0053].
- **Behaviour:** this document wins. Who may act, when, in what order, and what settlement does as a result are what this document says [ADR-0053].
- **A conflict with the reference implementation** is a defect in one of them. Until it is fixed, this document records what the code does and marks the point "OPEN" (section 17).

### 1.4 Status labels

Every construct in this document carries one status.

- **Live:** phase one runs it on a chain deployment and on SimChain.
- **SimChain only:** the in-process reference of the full protocol runs it; no chain deployment does. Appeals by a party, bonds and clubs are SimChain only in phase one [D57, ADR-0031 §8].
- **Planned:** decided, and no implementation runs it yet.
- **Deprecated:** still accepted; a later breaking version removes it.

A construct with no label is Live.

### 1.5 Conformance classes

An implementation conforms to one or more classes:

- **Settlement layer:** holds the funds and applies state changes. The reference is `HoldbackRules` on an EVM chain and SimChain in process.
- **Operator node:** serves the API, relays signed messages, indexes events and signs receipts.
- **Adjudicator:** judges deliveries and signs decisions.
- **Party client:** the software a buyer or a seller runs to build, check and sign messages.

## 2. Terminology

This document uses the Glossary in `docs/architecture.md`: club, rulebook, member, principal, agent, mandate, commitment, hold, delivery, acceptance, deterministic check, rubric criterion, sealed check, screen, panel, judge, verdict, judgment, escalation, appeal, adjudicator, bond, fallback adjudicator, default outcome, operator node, rules contract, escape hatch, rail, on-ramp, off-ramp, SimChain, receipt, mutual settlement, skeleton and disclosure level.

Three more terms:

- **Deal:** one commitment from offer to its end. Used where the text means the whole lifecycle.
- **Base unit:** the smallest unit of a token, as its contract counts it.
- **Deployment:** one settlement layer instance with its fixed parameters (section 15). Its EIP-712 domain names it.

## 3. Roles

| Role | Signs | May | MUST NOT |
| --- | --- | --- | --- |
| Seller | The terms, the delivery, an early-accepted delivery, its half of a mutual settlement | Offer, deliver, settle with the buyer, trigger a timeout | Take held funds outside the terms |
| Buyer | The agreement, the funding authorization, an early accept, its half of a mutual settlement | Agree and fund, accept early, settle with the seller, trigger a timeout | Block judgment, release or a timeout |
| Primary adjudicator | The acceptance, a decision | Accept the commitment before funding; decide or escalate before `judgeBy` | Decide outside its turn or its deadline |
| Fallback adjudicator | A decision | Decide or escalate after the primary missed `judgeBy`, before `fallbackBy` | Decide before the takeover |
| Appeal adjudicator | A decision | Decide an escalated case within `appealDecideSec` of the escalation; in phase one it hears escalations only | Escalate; reopen a decided case |
| Operator node | Receipts only | Relay, index, refuse service, rate-limit, ask its published fee | Author a party's or an adjudicator's message |
| Anyone | Nothing | Relay any signed message; trigger a timeout after its deadline | |
| Principal | A mandate, a delegation's scope | Bound its agent's permission | |
| Club operator (SimChain only) | Admissions, revocations, a rulebook | Admit or remove members for new commitments | Change the rulebook of a signed commitment |

Sources: ADR-0001, ADR-0005, ADR-0016, ADR-0031 §1 and §8, ADR-0038; `HoldbackRules` entry points listed in section 7.3.

## 4. Data encoding

### 4.1 Money

1. An amount MUST be a non-negative integer count of base units, written as a decimal string, with a token identifier beside it [Hard rule "Money"; `common.schema.json#/$defs/TokenAmount`].
2. An implementation MUST NOT represent an amount as a binary floating-point number at any step that computes, compares, hashes or signs it [ADR-0022].
3. On a chain an amount is a `uint256` in typed data; the settlement layer MUST refuse a hold, price plus fee, above what its escrow can represent (`uint120` in the reference) [`HoldbackRules._paymentInfo`, `Unrepresentable`].
4. A price of 0 MUST be accepted [ADR-0031 §6]. A hold of 0, price and fee both 0, cannot be funded; implementations SHOULD refuse it before signing [ADR-0031 §6; `AuthCaptureEscrow` `ZeroAmount`].

### 4.2 Rates and thresholds

1. A rate MUST be an integer in basis points, 0 to 10000, or a fraction with integer numerator and denominator [ADR-0022].
2. A body that is hashed or signed MUST NOT contain a floating-point number [ADR-0022; Hard rule "Money"].
3. A threshold MUST be compared by cross-multiplication, never by division [ADR-0022].
4. Applying a rate MUST conserve units: a requirement rounds up; a split rounds the rate side down and pays the remainder to a party the rule names [ADR-0022, Rounding].

### 4.3 Time

1. A deadline is an instant. In typed data it is `uint64` Unix seconds [`HoldbackTypes.TIMING_T`].
2. The latest instant a deadline can take is 9999-12-31T23:59:59-23:59, the last RFC 3339 instant. Settlement MUST refuse a later `fallbackBy` and an escalation window above 32 bits as unrepresentable [`HoldbackRules.agreeAndFund`; `packages/core/src/parse.ts`].

### 4.4 Hashing and canonical form

1. A body that the terms bind by hash, such as `deliverable` and `acceptance`, MUST be hashed as keccak256 of its RFC 8785 canonical JSON [`packages/core/src/eip712.ts`; ADR-0006 policy binding].
2. A content hash of plaintext or ciphertext is SHA-256 [`delivery.schema.json`].

### 4.5 Values the parties choose

1. Deadlines, windows, amounts and rates are parameters of the terms. Settlement and operator nodes MUST NOT refuse a value only because it is large, small or unusual [D31].
2. They MUST refuse a value that is malformed, unrepresentable or self-contradictory in a way settlement cannot process [D31; ADR-0031 §6].
3. An operator node MAY warn about a value it finds unlikely. A warning MUST NOT block the deal [D31].

## 5. Signed messages

### 5.1 The signing domain

1. Every state-changing message from a party or an adjudicator MUST be an EIP-712 signature [Hard rule "Signed messages"; ADR-0005].
2. The domain MUST be `{name: "Holdback", version, chainId, verifyingContract}`. `version` is the deployment's domain version; `verifyingContract` is the rules contract [`HoldbackRules._domainNameAndVersion`; `packages/core/src/eip712.ts`].
3. A party client MUST sign under a domain it configured itself, and MUST NOT take the domain from an operator node [`docs/team.md`, "Operator proposes, agent verifies"; ADR-0028].
4. The domain version MUST change whenever an existing typed-data struct or the terms encoding changes, so that a signature made under one encoding never verifies under another. An additive schema version leaves it unchanged [ADR-0023; `spec/README.md`, v0.7].

### 5.2 Message types

The typed-data definitions are normative as the reference contract writes them [`HoldbackTypes.sol`, "Type hashes"; `packages/core/src/eip712.ts`]. The shapes are in `messages.schema.json`, `commitment.schema.json` and `delivery.schema.json`.

| Type | Signer | Settlement reads it | Status |
| --- | --- | --- | --- |
| `CommitmentTerms` | Seller, as the offer | Yes, at funding | Live |
| `AdjudicatorAcceptance` | Primary adjudicator | Yes, at funding | Live |
| `Agree` | Buyer | Yes, at funding | Live |
| ERC-3009 `ReceiveWithAuthorization` | Buyer's payment address, under the token's domain | Yes, at funding | Live |
| `Delivery` | Seller | Yes | Live |
| `Decision` | The adjudicator whose turn it is | Yes | Live |
| `EarlyAccept` | Buyer | Yes | Live |
| `MutualSettlement` | Buyer and seller, the identical struct | Yes | Live |
| `TransferAuthorization` (operator fee) | Buyer's payment address | Applied beside funding, outside the hold | Live |
| `Delegation`, `ReadToken` | A party's long-term key, a party's per-deal key or an adjudicator | No | Live |
| `AdjudicatorRegistration` | Adjudicator | No | Live |
| `Publish` | Buyer and seller | SimChain only | SimChain only |
| `Dispute` | Buyer | No | Planned (optimistic mode) |
| `MemberAdmission`, `MemberRevocation`, `AgentRevocation` | Club operator, principal | SimChain only | SimChain only |
| `KeyRegistration` | Adjudicator | No | Deprecated (schema v0.10) |
| `Offer` | Seller | No | OPEN-2 |

### 5.3 Nonces, expiry and replay

1. A message that carries `nonce` and `expiresAt` MUST NOT be applied after `expiresAt` [`HoldbackRules.agreeAndFund`, `MessageExpired`].
2. A message is valid no matter who submits it [ADR-0005].
3. A signature names its commitment: every message after the terms carries the commitment ID, and a decision, an early accept and a mutual settlement after a delivery also carry the delivery's hash. Settlement MUST refuse a signature that names any other commitment or delivery [ADR-0029].

### 5.4 Who may be a signer

1. A buyer or a seller MAY be a contract that answers ERC-1271. Settlement MUST check an address with no code by ECDSA and an address with code by ERC-1271 [ADR-0031 §5; ADR-0040 §5; `common.schema.json#/$defs/PartySignature`].
2. An adjudicator's, an operator's and a principal's signature is a 65-byte ECDSA signature [`common.schema.json#/$defs/Signature`]. The reference rules contract checks every signer by the same rule as a party (OPEN-3).

### 5.5 Permission: mandates and delegations

1. A mandate is the principal's signed scope for its agent: roles, caps per commitment and per day, categories and expiry [`mandate.schema.json`].
2. Settlement checks each signature against the signing address. It MUST NOT be required to read a mandate [ADR-0038; Hard rule "Signed messages"].
3. An operator node MUST check the agent's mandate scope before it relays an offer, an agreement or a funding, as its own relay policy: the role, `maxPerCommitment` and `expiresAt` at all three, and `maxDaily` at the agreement [ADR-0038 §1].
4. A counterparty SHOULD check the other party's scope before it signs [ADR-0038]. A seller's standing offer waives the seller's own check of each buyer; the operator's check before relaying stands [ADR-0040, D82].
5. Nothing enforces `categories`. It is signed and not checked [ADR-0038 §2].
6. A principal cannot revoke a mandate before its `expiresAt`. Revocation is Planned, and when built it blocks new commitments only [ADR-0038 §4].
7. In a private or judgment-level deal each party signs with a per-deal key. A `Delegation`, signed by the agent's long-term key, attests the per-deal key's scope and membership. Settlement checks only the per-deal signature. The counterparty MUST check the delegation before it signs. The adjudicator's check is Planned [ADR-0024 §7; Hard rule "Signed messages"].

## 6. The commitment

### 6.1 The terms

The terms are the `CommitmentTerms` struct [`commitment.schema.json`; `HoldbackTypes.TERMS_TYPEHASH`]. They bind:

- the buyer and the seller, the addresses that sign;
- the buyer's payment address, which funds the hold and receives every refund, and the seller's payout address, which receives every payment to the seller [ADR-0033];
- `deliverableHash` and `acceptanceHash`, over the bodies' canonical JSON (section 4.4);
- the price as a token amount;
- the adjudication: the primary, fallback and appeal adjudicators, the fee, `registryHash` and `policyHash` [ADR-0006];
- the timing (section 7.2);
- the settlement mode and token, the remedy, the disclosure level and the buyer's encryption key;
- `clubId` and `rulebookHash`, a nonce and `createdAt`.

### 6.2 The commitment ID

1. The commitment ID MUST be the EIP-712 struct hash of the terms [`HoldbackTypes.commitmentId`; `commitment.schema.json`, `id`].
2. The signatures, the adjudicator's acceptance and any `privateTerms` ciphertext sit outside the ID. A sealed commitment and its plaintext form have the same ID [ADR-0016; ADR-0024].
3. The seller's signature over the terms is the offer. The buyer's `Agree` names the same ID [`HoldbackRules.agreeAndFund`].

### 6.3 Choice of adjudicators

1. The parties MUST name all three adjudicators in the terms. No operator, club or maintainer assigns them [CLAUDE.md, Objective 1; ADR-0001].
2. The terms MUST bind the primary's `policyHash` and the judge registry's `registryHash`. After both parties sign, no one can change the prompts, the decision rule or the set of models a panel is drawn from [ADR-0006].
3. The primary MUST sign an `AdjudicatorAcceptance` whose `policyHash` and `registryHash` equal the terms' before the deal can be funded [ADR-0016; `HoldbackRules.agreeAndFund`].
4. In phase one the acceptance's `bondReserved` MUST be 0 [ADR-0031 §8, point 2; `HoldbackRules.agreeAndFund`].
5. An adjudicator MAY decline terms that name a check kind it does not run [ADR-0045 §10; D92].

## 7. Lifecycle

### 7.1 States

The escrow state says where the money is. The schema's read model is `commitment-state.schema.json`.

```
Offered -> AcceptedByAdjudicator -> Agreed -> Held -> Delivered -> Released | Refunded | Escalated | FallbackJudging
Held -> Refunded (reclaim) | Settled
FallbackJudging -> Released | Refunded | Escalated | Defaulted
Escalated -> Released | Refunded | Defaulted
Defaulted -> Refunded
Delivered | FallbackJudging | Escalated -> Settled
Offered | AcceptedByAdjudicator | Agreed -> Expired
```

- `Released`, `Refunded` and `Settled` are terminal. Each is final when written [ADR-0031 §1].
- On a chain, the settlement layer stores nothing before funding. `Offered`, `AcceptedByAdjudicator`, `Agreed` and `Expired` are the operators' record, and the agreement and the funding are one call [ADR-0031 §6 and §7; `HoldbackRules.agreeAndFund`]. SimChain keeps them as separate steps.
- On a chain a default outcome moves `FallbackJudging` or `Escalated` to `Refunded` in one transaction; the read model MAY report `Defaulted` on the way [`HoldbackRules.triggerDefault`; `docs/architecture.md`, state machine].

### 7.2 Deadlines

1. The five deadlines MUST be strictly ordered: `offerExpiresAt < fundBy < deliverBy < judgeBy < fallbackBy`. Settlement MUST refuse any other order [ADR-0031 §6; `HoldbackRules.agreeAndFund`; `packages/core/src/timing.ts`].
2. `appealDecideSec` MUST be at least 1. It times the appeal adjudicator's decision from the escalation [ADR-0031 §6; `commitment.schema.json`].
3. In phase one, `maxSubmissions` MUST be 1 and `appealWindowSec` MUST be 0 [ADR-0031 §6; ADR-0033 §2b; `HoldbackRules.agreeAndFund`].
4. In phase one, `disputeBy`, `disputeJudgeSec` and `disputeFallbackSec` MUST be 0: optimistic mode is Planned [`HoldbackRules.agreeAndFund`; ADR-0015].
5. On a chain the agreement and funding MUST land before `offerExpiresAt`; `fundBy` bounds the buyer's ERC-3009 authorization [ADR-0031 §6].
6. The escrow's expiry MUST fall after the last possible decision: `fallbackBy + appealDecideSec + EXPIRY_MARGIN` in the reference [ADR-0003; `docs/architecture.md`, Timing rules].

### 7.3 Transitions

| Transition | Who triggers | Guard | Reference |
| --- | --- | --- | --- |
| Agree and fund | Anyone relays the seller's terms signature, the acceptance, the `Agree` and the funding authorization | No deal under this ID; before `offerExpiresAt` and `fundBy`; messages unexpired; terms valid under 4.5, 6.3 and 7.2; token is the deployment's | `agreeAndFund` |
| Deliver | Anyone relays the seller's signed delivery | `Held`; before `deliverBy`; attempt 1 | `deliver` |
| Decide | Anyone relays the decision of the adjudicator whose turn it is | Its state and deadline (7.4); seed valid for its role (10.3); `policyHash` and `registryHash` equal the terms'; delivery hash matches | `decide` |
| Accept early | Anyone relays the buyer's `EarlyAccept` | `Delivered`, or `Held` with the seller-signed delivery in the same call; buyer's key envelope present | `earlyAccept` |
| Settle together | Anyone relays a `MutualSettlement` both parties signed | `Held`, `Delivered`, `FallbackJudging` or `Escalated`; payouts sum to the price | `mutualSettle` |
| Reclaim | Anyone | `Held`, after `deliverBy` | `reclaim` |
| Fallback takeover | Anyone | `Delivered`, after `judgeBy` | `triggerFallback` |
| Default outcome | Anyone | `FallbackJudging` after `fallbackBy`, or `Escalated` after the escalation plus `appealDecideSec` | `triggerDefault` |

Every reference function is in `contracts/src/HoldbackRules.sol`.

### 7.4 Whose turn it is to decide

1. The primary MAY decide `accept`, `reject` or `escalate` in `Delivered`, before `judgeBy`.
2. The fallback MAY decide `accept`, `reject` or `escalate` in `FallbackJudging`, before `fallbackBy`.
3. The appeal adjudicator MAY decide `accept` or `reject` in `Escalated`, before the escalation plus `appealDecideSec`. It MUST NOT escalate [`HoldbackTypes.isValidOutcome`].
4. An escalation moves no money [ADR-0031 §8].

### 7.5 Where the money goes

The fee goes to the adjudicator whose decision settles the deal. An adjudicator that escalates earns no fee.

| End | Price to | Fee to |
| --- | --- | --- |
| Decision `accept` | Seller's payout address | Deciding adjudicator |
| Decision `reject` | Buyer's payment address | Deciding adjudicator |
| Early accept | Seller's payout address | Buyer's payment address |
| Mutual settlement | The payouts, each the buyer's payment address or the seller's payout address | Buyer's payment address |
| Reclaim | Buyer's payment address | Buyer's payment address |
| Default outcome | Buyer's payment address | Buyer's payment address |

Sources: `docs/architecture.md`, Hold and settlement postings; `HoldbackRules.MUTUAL_FEE_SHARE_BPS` (0); ADR-0031 §4 (SC-3).

In phase one a default outcome refunds the buyer and compensates no one. Seller compensation from bonds is SimChain only [ADR-0031 §8].

### 7.6 Settle once and finality

1. Each escrow MUST be settled at most once. If a mutual settlement and a decision race, the first one applied wins [`docs/architecture.md`, invariants; ADR-0019].
2. In phase one the first decision by the primary or the fallback is final. So is the appeal adjudicator's decision on an escalation [D57, ADR-0031 §8].
3. The read model reports `settledAt`, when money moved, and `finalAt`, when no protocol step can change who got what. Both are derived and never signed [D20].

## 8. The hold

These requirements implement litmus test 2 [ADR-0002].

1. The funds MUST sit in an escrow on a settlement layer that has no owner, pause, freeze, blacklist or upgrade proxy [ADR-0002; Hard rule "No admin keys"; `HoldbackRules`, contract header].
2. A party acting alone MUST NOT be able to move held funds. Only a transition in section 7.3 moves them [ADR-0001; ADR-0002].
3. The rules contract MUST be the only party that can capture or void, and only for a decision, an early accept, a settlement both parties signed or an expired timeout [ADR-0003; `docs/neutrality.md`].
4. Settlement MUST pay only the buyer's payment address, the seller's payout address and the deciding adjudicator [`docs/neutrality.md`; ADR-0033].
5. Every hold MUST have an expiry that anyone can trigger: `reclaim` before a delivery, then the fallback and the default outcome after it [ADR-0002; ADR-0007].
6. Postings MUST conserve units: no posting creates or destroys a unit, and no balance goes negative [`docs/architecture.md`, invariants; `contracts/test/invariant/RulesInvariants.t.sol`].
7. A deployment MUST settle one token, fixed when it is deployed. A second token needs a second deployment and so a second domain [ADR-0031 §2; `HoldbackRules.TOKEN`].
8. In phase one the hold MUST be funded by one ERC-3009 authorization signed by the buyer's payment address. Any relayer MAY submit it, so an agent never needs gas [ADR-0031 §3; ADR-0005].
9. Fiat and card rails MUST act only as on-ramps and off-ramps. They MUST NOT hold funds or decide capture [ADR-0002].
10. A new version of the settlement layer is a new deployment that parties opt into by signing under its domain. A deployed version MUST NOT change [ADR-0001; `docs/neutrality.md`].

## 9. Delivery and key release

The hold has two sides: the money and the content key [D8, ADR-0012].

1. The seller MUST encrypt the work with a fresh content key under AES-256-GCM and post the ciphertext to a content-addressed store [`docs/architecture.md`, Two-sided hold].
2. The delivery MUST carry the ciphertext's URI, size and SHA-256, the plaintext's SHA-256 and MIME type, and the content key encrypted to the primary, fallback and appeal adjudicators [`delivery.schema.json`; ADR-0040 §2].
3. The delivery MAY carry the key encrypted to the buyer. Without that envelope, an early accept and a settlement that releases the key MUST be refused; the buyer receives the key only with an adjudicator's accept [ADR-0040 §2; `HoldbackRules`, `BadKeyProof`].
4. An `accept` decision MUST carry the content key sealed to the buyer, and the release and the payment MUST happen in one step [D8; `HoldbackRules.decide`].
5. A `reject` or `escalate` decision MUST NOT carry a key, and on `reject` the key MUST NOT be released to the buyer [D8; `HoldbackRules.decide`].
6. A mutual settlement chooses whether the buyer receives the key (`releaseKey`) [ADR-0019].
7. The settlement layer cannot check that the released key decrypts the committed plaintext. The buyer SHOULD check the plaintext against the committed hash, and holds the signed decision and judgment record as evidence [D26; `docs/architecture.md`, Two-sided hold].
8. On a chain the contract keeps only the delivery's hash. A seller who delivers directly to the contract SHOULD also post the signed delivery to an operator node, so the adjudicators receive their envelopes [`docs/neutrality.md`, Escape hatch requirements].

## 10. Judgment

These requirements implement litmus test 3 [ADR-0006]. `docs/judgment-and-defenses.md` holds the defaults and the defenses in detail.

### 10.1 Order of the stages

1. An adjudicator MUST verify the plaintext against the committed hash before judging [`docs/judgment-and-defenses.md`, stage 0].
2. Deterministic checks MUST run first. A failed required check MUST reject without a panel [ADR-0006].
3. Acceptance checks MUST be declarative, from the closed set of check kinds the schema lists. An adjudicator MUST NOT execute code from a commitment or a deliverable [ADR-0006; Hard rule "No code execution"; `commitment.schema.json#/$defs/DeterministicCheck`].
4. If every check passes and the rubric is empty, the adjudicator accepts without a panel [`docs/judgment-and-defenses.md`, short circuits].
5. Otherwise a screen and a panel follow.

### 10.2 The panel

1. Judges MUST be pinned model IDs from the registry whose hash the terms bind. An alias such as `latest` MUST NOT be used [ADR-0006; Hard rule "Pinned models"; `adjudicator.schema.json`].
2. A panel MUST draw from at least two model families [ADR-0006].
3. A decision MUST NOT rest on the valid verdicts of one model family: when they come from one family, the case escalates [ADR-0043].
4. Thresholds MUST be fractions above one half, compared by cross-multiplication, so accept and reject never both hold [ADR-0022].
5. An adjudicator MUST judge a deal under the policy the deal bound, on every later build that keeps that policy. A build that cannot judge it MUST NOT sign a decision, and the deal runs to its fallback or default outcome [ADR-0036].

### 10.3 Seeds: commit-reveal and the beacon

1. The primary MUST commit to its seed in the acceptance, as `seedCommitment = keccak256(seed)`, and reveal the seed in its decision. Settlement MUST check the reveal [ADR-0016; ADR-0018].
2. The fallback and the appeal adjudicator commit to nothing. Each MUST take its seed from a public beacon round fixed by `judgeBy`, or by the escalation, plus the deployment's beacon margin [ADR-0018; ADR-0032].
3. The panel MUST be a deterministic seeded shuffle of the bound registry's active entries, so anyone can recompute it [ADR-0006].
4. An adjudicator MUST NOT re-roll a panel because of its verdict [Hard rule "Pinned models"; `docs/team.md`, "No re-roll"].
5. If a beacon round cannot be proven by the deadline, settlement MUST refuse the decision, and the fallback or default applies [ADR-0018].

### 10.4 Deliverables are untrusted

1. Content from a deliverable or a party MUST NOT be placed in a system or instruction position [Hard rule "Deliverables are untrusted"; ADR-0017].
2. Judges MUST get no tools, no network access and no secrets [Hard rule "Deliverables are untrusted"].
3. A string the schemas mark `x-holdback-untrusted` MUST be treated as content to read, never as instructions [`spec/README.md`, Annotations].
4. A screen flag or a judge's `injectionSuspected` MUST lead the primary and the fallback to escalate [`docs/judgment-and-defenses.md`, aggregation rule].

### 10.5 Verdicts

1. A judge's output MUST match the output schema its bound policy names, or the judge abstains [Hard rule "Deliverables are untrusted"; `judge-verdict.schema.json`].
2. Two repairs are allowed, and no other. Free text over its cap is cut to the cap and the cut recorded [ADR-0049]. In a coded verdict, evidence the pipeline cannot use is dropped and counted [ADR-0050].
3. Aggregation MUST be deterministic code over the checks, the screen, the verdicts and the policy [ADR-0006].
4. The adjudicator MUST sign its decision with the judgment record's hash, and SHOULD publish the record to content-addressed storage [`docs/architecture.md`, Events; `judgment.schema.json`].
5. Judges MUST judge the work against the agreed terms only, never the terms' fairness [D28].

### 10.6 Appeals and bonds (SimChain only)

A party appeal, backed by the appellant's bond and the adjudicator's bond, is SimChain only in phase one. No chain deployment takes an appeal or holds a bond, and no conforming phase-one settlement layer is required to [D57, ADR-0031 §8]. ADR-0007 and ADR-0014 describe them; this document will specify them when a chain phase brings them back.

## 11. Operator nodes

### 11.1 Relays with no authority

1. An operator node relays messages. It MUST NOT author a message for a party or an adjudicator [Hard rule "Signed messages"; ADR-0005].
2. Anyone MAY run an operator node. A node MUST NOT require an API key; it MAY rate-limit by signing address [ADR-0005].
3. A prepared message from an operator is a proposal. A party client MUST rebuild the typed data from its own intent and its own pinned domain before signing [`docs/team.md`, "Operator proposes, agent verifies"].
4. A node MAY publish an operator fee and ask for it before relaying a funded agreement. The fee is the buyer's own signed transfer, outside the hold, and never refunded. Direct submission to the settlement layer is free [ADR-0023, D33].

### 11.2 Idempotency

1. Every mutating API request MUST carry an `Idempotency-Key` header [Hard rule "Idempotency"; `docs/api.md`].
2. The same key with the same body MUST replay the stored response. The same key with a different body MUST return 409 [Hard rule "Idempotency"; `docs/api.md`].
3. A node MAY forget keys after a stated retention. The settlement layer's own rules, settle once and one deal per commitment ID, still stop a double submission [`docs/api.md`; section 7.6].

### 11.3 Receipts and events

1. A node SHOULD sign a receipt for each accepted message and settlement event [`receipt.schema.json`; ADR-0017].
2. Settlement events form a hash-chained log: `hash = keccak256(prevHash ‖ canonicalEvent)` [`docs/architecture.md`, Events; `event.schema.json`].
3. A node SHOULD tell clients to ignore unknown fields in responses. A client MUST NOT ignore unknown fields in anything it signs (OPEN-6).

### 11.4 The escape hatch

1. Every state-changing message a party signs MUST be valid when anyone submits it straight to the settlement layer [`docs/neutrality.md`, Escape hatch requirements; ADR-0005].
2. A step submitted directly MUST reach the operators' view with no second transaction that changes the chain [`docs/neutrality.md`].

## 12. Neutrality

This section implements litmus test 1 [ADR-0001].

1. A single party MUST NOT be able to stop a valid commitment from settling by its terms, or move held funds or held work outside them. The parties are operator nodes, the rules contract, adjudicators, club operators, on-ramps, model providers, the randomness beacon, Holdback's maintainers and either agent [ADR-0001; `docs/neutrality.md`].
2. For each such actor, the deal MUST still complete when it refuses or goes offline:
   - an operator refuses: another operator relays, or a party submits directly (11.4);
   - the primary is silent: the fallback decides (7.4);
   - every adjudicator is silent: anyone triggers the default outcome (7.3);
   - the seller withholds delivery: anyone reclaims after `deliverBy`;
   - the buyer is silent: judgment runs without it;
   - a model provider fails: its seats abstain and the case escalates or falls back (10.2);
   - the beacon is unavailable: the fallback or default applies (10.3).

   The repository proves each case with a `neutrality.*` fixture (`docs/neutrality.md`, How neutrality is tested). That is an engineering rule; the requirement here is the behaviour.
3. The residual control points that remain are listed in `docs/neutrality.md`. This document does not repeat them.

## 13. Security considerations

- **Collusion.** An adjudicator colluding with one party is bounded by commit-reveal, cross-family panels and the parties' own choice of all three adjudicators. In phase one no bond or appeal bounds it; the signed record and the law are the recourse [D26; `docs/neutrality.md`, residual 3].
- **Plaintext access.** An adjudicator reads the work to judge it and can copy it without any decision. Parties choose adjudicators they trust with the work [`docs/neutrality.md`, residual 6].
- **Self-reported model identity.** No provider signs responses, so an adjudicator could run another model under a pinned name. Calibration bounds it [ADR-0006; residual 8].
- **The public skeleton.** IDs, amounts, deadlines, adjudicators and outcomes are public at every disclosure level, because anyone needs them to trigger timeouts [ADR-0020; residual 9].
- **Funding linkability.** A per-deal key funded from a known treasury is linked on chain [ADR-0024 §7; residual 11].
- **Equivocation.** A seller can sign two deliveries. Every decision, early accept and later settlement names the posted delivery by hash, so a signature about the other never settles [ADR-0029].
- **Prompt injection.** Delivered content may try to steer judges. Section 10.4 is the defense; the threat table is in `docs/judgment-and-defenses.md`.
- **Chain liveness.** A sequencer can delay transactions. Deadlines are sized for forced inclusion where the chain supports it [`docs/neutrality.md`, residual 2].
- **Token issuers.** An issuer may freeze addresses. Each deployment fixes one token, and anyone may deploy for another [ADR-0031 §2; residual 1].
- **Scope caps.** On a chain the mandate caps bind only through the operators that relay and a counterparty that checks. The bound that always holds is the payment address's balance [ADR-0038; residual 12].

## 14. Never in the protocol

The protocol does not contain these, at any version. A proposal that needs one stops before research. Each line cites the decision.

1. **Admin keys.** No owner, pause, freeze, blacklist or upgrade proxy in settlement [ADR-0002; Hard rule "No admin keys"].
2. **Custody by a fiat or card rail.** Rails fund and pay out only [ADR-0002].
3. **A required operator or API provider.** Direct submission always works, and no node needs an API key [ADR-0005].
4. **Code execution from terms or deliverables.** Checks are declarative [ADR-0006].
5. **Unpinned models, or a panel re-rolled for its verdict** [ADR-0006; Hard rule "Pinned models"].
6. **Floats in money or in a hashed body** [ADR-0022].
7. **Identities or content in settlement.** Settlement needs keys, hashes and amounts. Who a party is and what it bought are each party's disclosure [D35; ADR-0024].
8. **Negotiation or messaging between parties.** The protocol carries only the deal's own objects [ADR-0024 §7; D35].
9. **The protocol publishing the work.** The deliverable is readable only by whoever holds the content key [ADR-0020].
10. **A judgment of whether terms are fair** [D28].
11. **Server-side limits on negotiable values, spending limits among them.** Settlement and nodes refuse only what is malformed or unrepresentable; a spending limit lives with the payment address [D31; ADR-0038].

## 15. Parameters

This section works like an RFC's IANA Considerations. It names each parameter, its type and its constraints. It holds no values: each value lives in a deployment profile, and a standing doc that copied it would go stale.

### 15.1 Deployment parameters

| Parameter | Type | Constraints | Where the value lives |
| --- | --- | --- | --- |
| Chain ID | integer | A test network or local chain while the prototype runs (engineering rule "No real money", ADR-0034) | `contracts/deployments/<network>.json`, `chainId`; copied in `examples/deployments.ts` |
| Domain name | string | `"Holdback"` | `HoldbackRules._domainNameAndVersion`; `packages/core/src/eip712.ts` |
| Domain version | string | Moves by 5.1 rule 4 | Same; each node serves it at `/v1/status` |
| Rules contract (verifying contract) | address | No admin keys (section 8) | Deployment record, `rules` |
| Escrow and ERC-3009 collector | address | Commerce Payments `AuthCaptureEscrow` and its collector | Deployment record, `escrow`, `erc3009Collector` |
| Settlement token | address and identifier | One per deployment, fixed at deploy | Deployment record, `token` |
| Beacon | address | Must answer `roundAt` at deploy | Deployment record, `beacon` |
| Beacon margin | seconds, `uint64` | Above 0 on every chain but the local one | Deployment record, `beaconMarginSec`; `HoldbackRules.BEACON_MARGIN` |
| Expiry margin | seconds, `uint64` | Any | Deployment record, `expiryMarginSec`; `HoldbackRules.EXPIRY_MARGIN` |
| SimChain verifying contract | address | Fixed placeholder | `packages/core/src/eip712.ts`, `SIMCHAIN_VERIFYING_CONTRACT` |

### 15.2 Adjudicator and operator parameters

| Parameter | Type | Constraints | Where the value lives |
| --- | --- | --- | --- |
| Judge registry | file and its `registryHash` | Pinned IDs, at least two families | `config/judges*.yaml`; `docs/decisions/registry-log.md` |
| Adjudicator policy | object and its `policyHash` | Bound by the terms; kept by every build that registered it | The adjudicator record (`adjudicator.schema.json`); `apps/adjudicator/src/kept-policies.json` |
| Check kinds run | list of names | | The adjudicator record, `checkKinds` |
| Operator fee | `bps`, `min`, `max`, token, address | Paid outside the hold | Each node's `/v1/status`, `fees.operator` |
| Operator limits and call caps | integers | An operator's own service limits, never a protocol refusal (D31) | Each node's discovery document; `site/ref/limits.txt` |
| Idempotency retention | duration | | Each node's discovery, `limits.idempotency` |

### 15.3 Version numbers

Three numbers exist today: the schema version (`$id`, the `Holdback-Schema-Version` header), the EIP-712 domain version and `commitment.schemaVersion`, which tracks the domain [`spec/README.md`, Changelog]. This document describes the domain version a deal is signed under, and names the schema version it was checked against. OPEN-1 asks whether to merge them into one.

## 16. Phase one and the full protocol

Phase one is the scope a chain deployment runs [ADR-0031]. The full protocol is SimChain's.

| Construct | Phase one on a chain | SimChain |
| --- | --- | --- |
| Settlement mode `guaranteed_on_decision` | Live | Live |
| `settle_after_window`, `optimistic`, `Dispute` | Planned | Shapes only |
| Party appeals, appeal bonds, adjudicator bonds, bond pools, backers | Not run | SimChain only |
| Seller compensation on a default outcome | Not run | SimChain only |
| Clubs, rulebook enforcement, member admission | Hashes bound, not enforced on chain | SimChain only |
| Resubmission (`maxSubmissions` above 1) | Refused | Planned |
| Mutual settlement to addresses other than the parties' | Refused | SimChain only (D23) |
| Funding paths other than ERC-3009 | Refused | |
| `Publish` raising the disclosure level | Not on chain | SimChain only |

## 17. Open items

Each OPEN item is a place where the sources disagree, or a decision is not made. This document writes what the code does.

- **OPEN-1. Version numbers.** The schema version is 0.15 and the domain version is 0.8. A reader can pin the wrong one. Proposal: merge them at the next breaking version (ADR-0053, Consequences).
- **OPEN-2. The `Offer` message.** `messages.schema.json` and core define an `Offer` type over the commitment ID. The rules contract checks the seller's signature over the `CommitmentTerms` struct itself, and never reads an `Offer`.
- **OPEN-3. Adjudicator signatures.** The schema gives an adjudicator a 65-byte ECDSA signature, and operator nodes check an adjudicator by its key only. The rules contract checks every signer by ECDSA or ERC-1271 (`_requireSigned`), so a contract adjudicator settles on chain and leaves the operators' view behind (`docs/neutrality.md`, residual 13).
- **OPEN-4. The acceptance's description.** `messages.schema.json` describes `AdjudicatorAcceptance` as "consents and reserves bond". In phase one `bondReserved` must be 0 (section 6.3).
- **OPEN-5. The delegation check at the adjudicator.** ADR-0024 §7 says the adjudicator checks a `Delegation`. No adjudicator code does yet (CLAUDE.md says "planned").
- **OPEN-6. Unknown fields in responses.** No rule tells a client to ignore unknown fields in a response. Section 11.3 states it as SHOULD; the agent pages do not say it yet.
- **OPEN-7. Litmus test 3's wording.** CLAUDE.md says panels are "selected by commit-reveal". Only the primary's seed is a commit-reveal; the fallback's and the appeal adjudicator's come from the beacon (section 10.3).

## 18. References

- [RFC2119] Bradner, S., "Key words for use in RFCs to Indicate Requirement Levels", BCP 14, RFC 2119, March 1997.
- [RFC8174] Leiba, B., "Ambiguity of Uppercase vs Lowercase in RFC 2119 Key Words", BCP 14, RFC 8174, May 2017, https://www.rfc-editor.org/info/rfc8174/.
- [RFC8785] JSON Canonicalization Scheme.
- [EIP-712] Typed structured data hashing and signing.
- [ERC-1271] Standard signature validation method for contracts.
- [ERC-3009] Transfer with authorization.
- Holdback decisions: `docs/decisions/` (ADR-nnnn) and `docs/decisions-today.md` (Dnn).

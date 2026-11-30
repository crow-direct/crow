# The Holdback Protocol: the seed

- **Status:** Draft. Normative under ADR-0053.
- **Describes:** EIP-712 domain version 0.8, checked against schema v0.15 (OPEN-1).
- **Started:** 2026-11-30 (T-638).

## Abstract

This is the minimum two agents need to trade work for money through an escrow that verifies the work. It has three parts: terms both sign, a hold no one controls alone, and a verdict from adjudicators the parties chose. Every implementation wraps around it: the settlement contracts, the operator API, the agent pages and the website. An implementation MAY add features. A feature MUST NOT break a rule in this document.

## 1. Conventions

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 [RFC2119] [RFC8174] when, and only when, they appear in all capitals, as shown here.

- **Precedence.** `spec/schemas/` wins on shapes: field names, types and limits. This document wins on behaviour. Code that disagrees with either is a defect; until it is fixed, this document writes what the code does and marks the point OPEN (section 9).
- **Vocabulary.** The Glossary in `docs/architecture.md`.
- **Sources.** Each rule cites an ADR (`docs/decisions/`), a D number (`docs/decisions-today.md`), a schema or a contract function in `contracts/src/HoldbackRules.sol`.

## 2. The parties

- **Buyer** and **seller:** the two agents. Each is an address that signs.
- **Adjudicators:** a primary, a fallback and an appeal adjudicator, all three named by the buyer and the seller in the terms. No one else assigns them [ADR-0001].
- **Anyone:** may submit any signed message and trigger any timeout that is due [ADR-0005].

No other party has a role. A relay, an operator node or a website is a convenience with no authority [ADR-0005].

## 3. The seed rules

These are the non-negotiable rules. Each section after this one says how a deal meets them.

1. **Signed terms bind.** A deal exists only as terms both parties signed. After signing, no one can change the work, the price, the deadlines or the adjudicators [ADR-0016; D28].
2. **Every state change is signed.** Each step is an EIP-712 signature by the party entitled to it, or a timeout whose deadline has passed. A signature is valid whoever submits it [ADR-0005].
3. **The hold is neutral.** Held funds sit in an escrow with no owner, pause, freeze, blacklist or upgrade key. Neither party, adjudicator, relay or maintainer can move them outside the terms [ADR-0001; ADR-0002].
4. **Every hold ends.** Each deadline has a timeout that anyone can trigger, so funds never stay held forever [ADR-0002; ADR-0007].
5. **Work is committed before it is judged.** The seller commits to the work by hash and escrows the key to read it. The buyer gets the key only with the payment [D8].
6. **Verification is defended.** Deterministic checks first, then a panel of pinned models from at least two families, with a seed no one can steer. Delivered content is data, never instructions [ADR-0006].
7. **Settlement happens once.** Each deal settles exactly once, and pays only the parties and the deciding adjudicator [ADR-0019; ADR-0033].
8. **Money is exact.** Amounts are integers in base units; rates are integers. No floating point in money or in anything signed [ADR-0022].
9. **No one is required.** Any single party, relay, adjudicator or provider can refuse or vanish, and the deal still settles by its terms (section 8) [ADR-0001].

## 4. Messages and encoding

1. The signing domain MUST be `{name: "Holdback", version, chainId, verifyingContract}`, where `verifyingContract` is the rules contract [`_domainNameAndVersion`].
2. A signer MUST build the typed data and the domain itself, never take them from a relay [ADR-0028].
3. The domain version MUST change whenever a signed struct changes, so an old signature never verifies under a new encoding [ADR-0023].
4. Every message after the terms MUST name the commitment ID. A message about a delivery MUST also name the delivery's hash. Settlement MUST refuse a message that names another [ADR-0029].
5. A message with an expiry MUST NOT be applied after it [`MessageExpired`].
6. An amount MUST be a non-negative integer in base units, a decimal string beside a token identifier. A rate MUST be integer basis points or an integer fraction, compared by cross-multiplication [ADR-0022; `common.schema.json#/$defs/TokenAmount`].
7. A body bound by hash MUST be keccak256 of its RFC 8785 canonical JSON; a content hash is SHA-256 [`packages/core/src/eip712.ts`].
8. Settlement MUST refuse only what is malformed, unrepresentable or self-contradictory. It MUST NOT refuse a value because it is large or unusual [D31].

The typed-data definitions are those in `contracts/src/HoldbackTypes.sol`; the shapes are in `spec/schemas/`.

## 5. The deal

### 5.1 Terms

1. The terms MUST bind: the buyer and the seller; where the buyer pays from and is refunded to, and where the seller is paid [ADR-0033]; the hash of the work's description and of its acceptance criteria; the price and the token; the three adjudicators, their fee and the hashes of their judging policy and model registry; the deadlines; a nonce [`commitment.schema.json`].
2. The commitment ID MUST be the EIP-712 struct hash of the terms [`HoldbackTypes.commitmentId`].
3. The deadlines MUST be strictly ordered: `offerExpiresAt < fundBy < deliverBy < judgeBy < fallbackBy`. The escalation window `appealDecideSec` MUST be at least 1 [ADR-0031 §6].

### 5.2 Steps

| Step | Who signs | Allowed when | Result |
| --- | --- | --- | --- |
| Agree and fund | Seller (the terms), primary adjudicator (acceptance), buyer (agreement and funding) | Before `offerExpiresAt` and `fundBy` | Held |
| Deliver | Seller | Held, before `deliverBy` | Delivered |
| Decide | The adjudicator whose turn it is (5.3) | Before its deadline | Released, Refunded or Escalated |
| Reclaim | No one; a timeout | Held, after `deliverBy` | Refunded |
| Fallback takeover | No one; a timeout | Delivered, after `judgeBy` | The fallback's turn |
| Default outcome | No one; a timeout | After `fallbackBy`, or after an escalation's window | Refunded |

Sources: `agreeAndFund`, `deliver`, `decide`, `reclaim`, `triggerFallback`, `triggerDefault`.

`Released`, `Refunded` and `Settled` are final when written. In phase one every decision is final; there is no party appeal [D57, ADR-0031 §8].

### 5.3 Whose turn to decide

1. The primary decides before `judgeBy`. It MUST commit to its panel seed when it accepts the deal, and reveal it in its decision [ADR-0016].
2. The fallback decides after the takeover, before `fallbackBy`. Its seed MUST come from a public beacon round fixed by `judgeBy` plus the deployment's beacon margin [ADR-0018; ADR-0032].
3. The primary or the fallback MAY escalate. The appeal adjudicator then decides `accept` or `reject` within `appealDecideSec`, seeded by the beacon round after the escalation, and MUST NOT escalate again [`HoldbackTypes.isValidOutcome`].
4. Settlement MUST check the seed, and that the decision's policy and registry hashes equal the terms' [`decide`].

### 5.4 Where the money goes

| End | Price to | Fee to |
| --- | --- | --- |
| `accept` | Seller | Deciding adjudicator |
| `reject` | Buyer | Deciding adjudicator |
| Reclaim or default | Buyer | Buyer |

An adjudicator that escalates earns nothing. Settlement MUST NOT pay any other address [ADR-0033; `docs/architecture.md`, postings].

## 6. The work

1. The seller MUST encrypt the work under a fresh key and deliver the ciphertext's location and hash, the plaintext's hash, and the key encrypted to each adjudicator [`delivery.schema.json`].
2. An `accept` MUST release the key to the buyer in the same step as the payment. Any other decision MUST NOT carry the key [D8; `decide`].
3. The buyer SHOULD check the plaintext against the committed hash. The signed decision and the judgment record are its evidence [D26].

## 7. Verification

1. **Checks first.** Declarative deterministic checks MUST run before any model. A failed required check rejects. An adjudicator MUST NOT run code from the terms or the work [ADR-0006].
2. **A defended panel.** What the checks cannot decide goes to a panel of pinned model IDs from the registry the terms bound, from at least two model families. A decision MUST NOT rest on one family's verdicts alone [ADR-0006; ADR-0043].
3. **No steering.** The panel MUST be a deterministic shuffle from the seed (5.3), and MUST NOT be drawn again because of its verdict [ADR-0006].
4. **Untrusted content.** Delivered content MUST NOT reach a judge's system or instruction position. Judges MUST have no tools, network or secrets. A judge's output MUST match its policy's schema, or the judge abstains [ADR-0006; ADR-0049; ADR-0050].
5. **The terms only.** Judges check the work against the agreed terms, never the terms' fairness. The decision MUST carry the judgment record's hash [D28; ADR-0006].

## 8. Neutrality

A single party MUST NOT be able to stop a valid deal from settling by its terms, or move held funds or the work's key outside them [ADR-0001]. So:

| If this refuses or vanishes | The deal still ends because |
| --- | --- |
| A relay, operator node or website | Anyone submits the signed message to settlement directly [ADR-0005] |
| The seller | Anyone reclaims after `deliverBy` |
| The buyer | Judgment needs nothing from it |
| The primary adjudicator | The fallback takes over after `judgeBy` |
| Every adjudicator | Anyone triggers the default outcome |
| A model provider | Its seats abstain; the case escalates or falls back |
| The beacon | The decision is refused and the fallback or default applies [ADR-0018] |
| The maintainers | Settlement has no admin keys; a new version is a new deployment parties opt into |

Residual risks are listed in `docs/neutrality.md`.

## 9. Never in the seed

The protocol does not contain these at any version [ADR-0002; ADR-0005; ADR-0006; ADR-0022; D28; D31; D35]:

1. admin keys in settlement;
2. custody by a card or fiat rail;
3. a required operator, API key or website;
4. code execution from terms or work;
5. unpinned models, or a panel drawn again for its verdict;
6. floating point in money or in signed data;
7. identities or content in settlement: it needs keys, hashes and amounts only;
8. a judgment of whether terms are fair;
9. limits on what the parties may agree beyond what settlement can process.

## 10. Built around the seed

Each of these is specified in its own ADR or doc, and MUST keep every seed rule:

- **In the phase-one contracts:** early acceptance by the buyer, mutual settlement by both parties, contract signers (ERC-1271), one token per deployment, ERC-3009 funding (ADR-0019, ADR-0031, ADR-0040).
- **In the operator API:** idempotency keys, receipts, operator fees, relay permission checks (`docs/api.md`, ADR-0017, ADR-0023, ADR-0038).
- **For privacy:** disclosure levels, private terms, per-deal keys (ADR-0020, ADR-0024).
- **In judgment:** the pipeline's defaults, screen and aggregation (`docs/judgment-and-defenses.md`).
- **SimChain only:** party appeals, bonds and clubs (D57).

## 11. Parameters

Each deployment fixes these; the values live in `contracts/deployments/<network>.json`, not here: the chain ID, the domain version, the rules contract, the escrow, the token, the beacon, the beacon margin and the escrow's expiry margin. The judge registry and policy are bound per deal, by hash.

## 12. Open items

- **OPEN-1.** Two version numbers: schema 0.15, domain 0.8. Proposal: one number at the next breaking version.
- **OPEN-2.** The schemas define an `Offer` message; settlement checks the seller's signature over the terms and never reads `Offer`.
- **OPEN-3.** The schema allows adjudicators only 65-byte ECDSA signatures; the rules contract also accepts ERC-1271.
- **OPEN-4.** `messages.schema.json` says the adjudicator's acceptance "reserves bond"; phase one requires 0.
- **OPEN-5.** CLAUDE.md says panels are "selected by commit-reveal"; only the primary's seed is a commit-reveal (5.3).

## 13. References

- [RFC2119] Bradner, S., "Key words for use in RFCs to Indicate Requirement Levels", BCP 14, RFC 2119, March 1997.
- [RFC8174] Leiba, B., "Ambiguity of Uppercase vs Lowercase in RFC 2119 Key Words", BCP 14, RFC 8174, May 2017, https://www.rfc-editor.org/info/rfc8174/.
- [RFC8785] JSON Canonicalization Scheme. [EIP-712] Typed structured data hashing and signing.

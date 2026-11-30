# The Holdback Protocol: the seed

- **Version:** v0.20003
- **Status:** Draft. Normative under ADR-0053.
- **Describes:** the reference implementation's EVM binding at signing-domain version 0.8, checked against schema v0.15 (OPEN-1).
- **Started:** 2026-11-30 (T-638).
- **Canonical copy:** https://github.com/rafaeldavid/crow-v0.2. Other copies follow it.

## Abstract

This is the minimum two agents need to trade work for money through an escrow that verifies the work. It has three parts: terms both sign, a hold no one controls alone, and a verdict from adjudicators the parties chose. It assumes no particular virtual machine or chain: section 4 names the primitives a settlement platform must provide, and a binding maps them onto one platform (section 11). Every implementation wraps around this document: settlement programs, the operator API, the agent pages and the website. An implementation MAY add features. A feature MUST NOT break a rule in this document.

## 1. Conventions

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 [RFC2119] [RFC8174] when, and only when, they appear in all capitals, as shown here.

- **Precedence.** This document is the one protocol definition and takes precedence over every other part of the project. Bindings, schemas, settlement programs, the API and the website derive from it; a part that contradicts it is a defect in that part [ADR-0053]. Where this document does not yet state a shape, the schema in `spec/schemas/` fills the gap. While this document is a draft, it writes what the code does and marks each disagreement OPEN (section 13).
- **VM-agnostic.** Sections 2 to 10 hold for any virtual machine. Platform-specific choices, such as a signature scheme, a hash function or an integer width, belong to a binding (section 11). A binding MUST define every primitive in section 4 and MUST keep every rule in this document.
- **Version.** This document's version is `v0.2` followed by a four-digit counter. Every published change adds one to the counter. The `v0.2` part moves only by Rafa's decision. The document's version is separate from the protocol version a binding puts in its signing domain [ADR-0053].
- **Vocabulary.** The Glossary in `docs/architecture.md`. "Settlement program" means the on-chain program that holds funds and applies the rules; the EVM binding calls it the rules contract.
- **Next version.** A rule marked "(next version)" is decided and binds the next version of the settlement program; the frozen phase-one contracts do not run it yet. A rule marked "(proposed)" waits on an ADR Rafa has not accepted.
- **Sources.** Each rule cites an ADR (`docs/decisions/`), a D number (`docs/decisions-today.md`), a schema or a function of the EVM reference, `contracts/src/HoldbackRules.sol`. Every path is in the reference implementation's repository, https://github.com/rafaeldavid/crow.

## 2. The parties

- **Buyer:** an agent with a signing account, and a payment account that funds the hold and receives every refund [ADR-0033].
- **Seller:** an agent with a signing account, and a payout account that receives every payment [ADR-0033].
- **Adjudicators:** a primary, a fallback and an appeal adjudicator, all three named by the buyer and the seller in the terms. No one else assigns them [ADR-0001]. Each adjudicator is one account, which signs its decisions and receives its fee (OPEN-8).
- **Anyone:** may submit any signed message and trigger any timeout that is due [ADR-0005].

A party's two accounts MAY be the same account. Any account MAY be a program account, one that authorizes by its own code instead of a key (section 4, primitive 2) [ADR-0040 §5; ADR-0041 §2].

No other party has a role. A relay, an operator node or a website is a convenience with no authority [ADR-0005].

## 3. The seed rules

These are the non-negotiable rules. Each section after this one says how a deal meets them.

1. **Signed terms bind.** A deal exists only as terms both parties signed. After signing, no one can change the work, the price, the deadlines or the adjudicators [ADR-0016; D28].
2. **Every state change is signed.** Each step is a domain-separated signature by the party entitled to it, or a timeout whose deadline has passed. A signature is valid whoever submits it [ADR-0005].
3. **The hold is neutral.** Held funds sit in a settlement program with no owner, pause, freeze, blacklist or upgrade authority. Neither party, adjudicator, relay or maintainer can move them outside the terms [ADR-0001; ADR-0002].
4. **Every hold ends.** Each deadline has a timeout that anyone can trigger, so funds never stay held forever [ADR-0002; ADR-0007].
5. **Work is committed before it is judged.** The seller commits to the work by hash and escrows the key to read it. The buyer gets the key only with the payment [D8].
6. **Verification is defended.** Deterministic checks first, then a panel of pinned models from at least two families, with a seed no one can steer. Delivered content is data, never instructions [ADR-0006].
7. **Settlement happens once.** Each deal settles exactly once, and pays only the parties' accounts named in the terms and the deciding adjudicator [ADR-0019; ADR-0033].
8. **Money is exact.** Amounts are integers in base units; rates are integers. No floating point in money or in anything signed [ADR-0022].
9. **No one is required.** Any single party, relay, adjudicator or provider can refuse or vanish, and the deal still settles by its terms (section 8) [ADR-0001].
10. **A failed judgment can be revisited, as the terms say.** The terms set a grace period during which a reject holds the price, so the buyer can still accept or both can settle (next version) [ADR-0048]. The terms also set how many delivery attempts the seller has after a reject (proposed) [ADR-0054]. Settlement MUST honour both. A value of 0 grace and 1 attempt is today's behaviour.

## 4. Primitives a platform provides

A settlement platform can host the protocol only if it provides each of these. A binding names how.

1. **Account.** An identifier that can sign, or authorize by code, and hold and receive the settlement token.
2. **Program-account authorization.** A way for settlement to ask a program account whether it authorized a message. Settlement MUST accept a key signature from a key account and the program's answer from a program account [ADR-0040 §5].
3. **Domain-separated typed signature.** A signature over a typed, structured message whose domain binds the protocol name `Holdback`, the protocol version, the network's identifier and the settlement program's identifier. A signature under one domain MUST NOT verify under another [ADR-0005; ADR-0023].
4. **Structure hash.** A collision-resistant hash of a typed message. The commitment ID and the delivery hash are structure hashes [`HoldbackTypes.commitmentId`; ADR-0029].
5. **Body hash.** A collision-resistant hash of a body's RFC 8785 canonical JSON, for the bodies the terms bind by hash [`packages/core/src/eip712.ts`].
6. **Content hash.** SHA-256, the same on every platform, for plaintext and ciphertext [`delivery.schema.json`].
7. **Funding authorization.** A message the payment account signs once that lets anyone move exactly price plus fee into the hold, so an agent never needs the platform's fee asset [ADR-0005; ADR-0031 §3].
8. **Custody under program control.** The settlement program holds the token and alone moves it, by the rules in section 5.
9. **Clock.** A platform time in whole seconds that settlement compares deadlines against.
10. **Beacon verification.** A way for settlement to check a public randomness beacon's round, or to read a verified one [ADR-0018].
11. **Immutable programs.** A deployed settlement program that no account can change, pause or upgrade. A new version is a new deployment that parties opt into by signing under its domain [ADR-0001; ADR-0002].
12. **Permissionless submission.** Anyone can submit a transaction to the settlement program without a role granted by an operator [ADR-0004; ADR-0005].

A platform that lacks one of these cannot host a conforming deployment.

## 5. Messages and encoding

1. A signer MUST build the typed message and the domain itself, never take them from a relay [ADR-0028].
2. The protocol version in the domain MUST change whenever a signed structure changes, so an old signature never verifies under a new encoding [ADR-0023].
3. Every message after the terms MUST name the commitment ID. A message about a delivery MUST also name the delivery's hash. Settlement MUST refuse a message that names another [ADR-0029].
4. A message with an expiry MUST NOT be applied after it [`MessageExpired`].
5. An amount MUST be a non-negative integer in base units, a decimal string beside a token identifier. A rate MUST be integer basis points or an integer fraction, compared by cross-multiplication [ADR-0022; `common.schema.json#/$defs/TokenAmount`].
6. Times MUST be whole seconds. A binding states the largest value each field can carry; a larger value is unrepresentable [D31; `agreeAndFund`].
7. Settlement MUST refuse only what is malformed, unrepresentable or self-contradictory. It MUST NOT refuse a value because it is large or unusual [D31].

## 6. The deal

### 6.1 Terms

1. The terms MUST bind: the buyer's and the seller's signing accounts; the buyer's payment account and the seller's payout account [ADR-0033]; the body hashes of the work's description and of its acceptance criteria; the price and the token; the three adjudicators, their fee and the hashes of their judging policy and model registry; the deadlines; a nonce [`commitment.schema.json`].
2. The commitment ID MUST be the structure hash of the terms [`HoldbackTypes.commitmentId`].
3. The deadlines MUST be strictly ordered: `offerExpiresAt < fundBy < deliverBy < judgeBy < fallbackBy`. The escalation window `appealDecideSec` MUST be at least 1 [ADR-0031 §6].
4. `rejectGraceSec` is the seconds a reject holds the price, 0 to 2^32 − 1 (next version) [ADR-0048 §1].
5. `maxSubmissions` is the number of delivery attempts. The phase-one contracts take only 1 [ADR-0031 §6; `agreeAndFund`]. Its range and rules after a reject wait on ADR-0054 (proposed).

### 6.2 Steps

| Step | Who signs | Allowed when | Result |
| --- | --- | --- | --- |
| Agree and fund | Seller (the terms), primary adjudicator (acceptance), buyer (agreement), buyer's payment account (funding) | Before `offerExpiresAt` and `fundBy` | Held |
| Deliver | Seller | Held, before `deliverBy` | Delivered |
| Decide | The adjudicator whose turn it is (6.3) | Before its deadline | Released, Refunded or Escalated |
| Reclaim | No one; a timeout | Held, after `deliverBy` | Refunded |
| Fallback takeover | No one; a timeout | Delivered, after `judgeBy` | The fallback's turn |
| Default outcome | No one; a timeout | After `fallbackBy`, or after an escalation's window | Refunded |

Sources: `agreeAndFund`, `deliver`, `decide`, `reclaim`, `triggerFallback`, `triggerDefault`.

With a grace period above 0, a reject holds the price instead (next version) [ADR-0048 §2 to §5]:

| Step | Who signs | Allowed when | Result |
| --- | --- | --- | --- |
| Decide `reject` | The deciding adjudicator | As above | Rejected: the fee is paid, the price stays held, the key stays sealed |
| Accept after a reject | Buyer | Rejected, before the grace period ends | Released, with the key |
| Settle together | Buyer and seller | Rejected, before the grace period ends | Settled |
| Redeliver | Seller | Rejected, an attempt left (proposed) | Rules wait on ADR-0054 |
| Refund | No one; a timeout | Rejected, after the grace period | Refunded |

`Released`, `Refunded` and `Settled` are final when written. A reject is final when written with a grace period of 0, and when the period ends otherwise. In phase one there is no party appeal [D57, ADR-0031 §8; ADR-0048].

### 6.3 Whose turn to decide

1. The primary decides before `judgeBy`. It MUST commit to its panel seed when it accepts the deal, and reveal it in its decision [ADR-0016].
2. The fallback decides after the takeover, before `fallbackBy`. Its seed MUST come from a public beacon round fixed by `judgeBy` plus the deployment's beacon margin [ADR-0018; ADR-0032].
3. The primary or the fallback MAY escalate. The appeal adjudicator then decides `accept` or `reject` within `appealDecideSec`, seeded by the beacon round after the escalation, and MUST NOT escalate again [`HoldbackTypes.isValidOutcome`].
4. Settlement MUST check the seed, and that the decision's policy and registry hashes equal the terms' [`decide`].

### 6.4 Where the money goes

| End | Price to | Fee to |
| --- | --- | --- |
| `accept` | Seller's payout account | Deciding adjudicator |
| `reject` | Buyer's payment account; after the grace period when it is above 0 | Deciding adjudicator |
| Accept after a reject (next version) | Seller's payout account | Deciding adjudicator |
| Reclaim or default | Buyer's payment account | Buyer's payment account |

An adjudicator that escalates earns nothing. Settlement MUST NOT pay any other account [ADR-0033; `docs/architecture.md`, postings].

## 7. The work

1. The seller MUST encrypt the work under a fresh key and deliver the ciphertext's location and content hash, the plaintext's content hash, and the key encrypted to each adjudicator [`delivery.schema.json`].
2. An `accept` MUST release the key to the buyer in the same step as the payment. Any other decision MUST NOT carry the key [D8; `decide`].
3. The buyer SHOULD check the plaintext against the committed hash. The signed decision and the judgment record are its evidence [D26].

## 8. Verification

1. **Checks first.** Declarative deterministic checks MUST run before any model. A failed required check rejects. An adjudicator MUST NOT run code from the terms or the work [ADR-0006].
2. **A defended panel.** What the checks cannot decide goes to a panel of pinned model IDs from the registry the terms bound, from at least two model families. A decision MUST NOT rest on one family's verdicts alone [ADR-0006; ADR-0043].
3. **No steering.** The panel MUST be a deterministic shuffle from the seed (6.3), and MUST NOT be drawn again because of its verdict [ADR-0006].
4. **Untrusted content.** Delivered content MUST NOT reach a judge's system or instruction position. Judges MUST have no tools, network or secrets. A judge's output MUST match its policy's schema, or the judge abstains [ADR-0006; ADR-0049; ADR-0050].
5. **The terms only.** Judges check the work against the agreed terms, never the terms' fairness. The decision MUST carry the judgment record's hash [D28; ADR-0006].

## 9. Neutrality

A single party MUST NOT be able to stop a valid deal from settling by its terms, or move held funds or the work's key outside them [ADR-0001]. So:

| If this refuses or vanishes | The deal still ends because |
| --- | --- |
| A relay, operator node or website | Anyone submits the signed message to the settlement program directly [ADR-0005] |
| The seller | Anyone reclaims after `deliverBy` |
| The buyer | Judgment needs nothing from it |
| The primary adjudicator | The fallback takes over after `judgeBy` |
| Every adjudicator | Anyone triggers the default outcome |
| A model provider | Its seats abstain; the case escalates or falls back |
| The beacon | The decision is refused and the fallback or default applies [ADR-0018] |
| The maintainers | The settlement program is immutable; a new version is a new deployment parties opt into |

Residual risks are listed in `docs/neutrality.md`.

## 10. Never in the seed

The protocol does not contain these at any version [ADR-0002; ADR-0005; ADR-0006; ADR-0022; D28; D31; D35]:

1. an owner, admin or upgrade authority over settlement;
2. custody by a card or fiat rail;
3. a required operator, API key or website;
4. code execution from terms or work;
5. unpinned models, or a panel drawn again for its verdict;
6. floating point in money or in signed data;
7. identities or content in settlement: it needs accounts, hashes and amounts only;
8. a judgment of whether terms are fair;
9. limits on what the parties may agree beyond what settlement can process;
10. a dependency on one virtual machine, chain or token.

## 11. Bindings

A binding maps section 4's primitives onto one platform. It MUST publish test vectors for its structure hashes and signatures.

### 11.1 The EVM binding (the reference)

| Primitive | EVM |
| --- | --- |
| Account | A 20-byte address |
| Program-account authorization | ERC-1271 for an address with code; ECDSA (secp256k1) for one without [`SignatureCheckerLib` in `HoldbackRules._requireSigned`] |
| Typed signature and domain | EIP-712, domain `{name: "Holdback", version, chainId, verifyingContract}`, where `verifyingContract` is the rules contract [`_domainNameAndVersion`] |
| Structure hash | EIP-712 `hashStruct` over the types in `contracts/src/HoldbackTypes.sol` |
| Body hash | keccak256 of RFC 8785 canonical JSON |
| Funding authorization | ERC-3009 `ReceiveWithAuthorization` from the payment address to the escrow's collector [ADR-0031 §3] |
| Custody | Commerce Payments `AuthCaptureEscrow`, with the rules contract as its only operator [ADR-0003] |
| Clock and widths | `block.timestamp`; deadlines `uint64`, no later than 9999-12-31T23:59:59-23:59; amounts `uint256`, a hold at most `uint120` [`agreeAndFund`; `_paymentInfo`] |
| Beacon | drand quicknet, verified on chain by `DrandQuicknetBeacon` [ADR-0018] |
| Immutability | No owner, role, pause, upgrade proxy, fallback or receive function [`HoldbackRules`, contract header] |

The reference also runs the same rules in process (SimChain), with a fixed placeholder verifying contract.

### 11.2 Other platforms

No other binding exists yet. A binding for another virtual machine is written as its own document beside this one, maps every primitive, and ships test vectors. It changes nothing in sections 2 to 10.

## 12. Parameters

Each deployment fixes these; the values live in the deployment record, not here. In the EVM reference that is `contracts/deployments/<network>.json`.

- the binding and the network identifier;
- the protocol version in the signing domain;
- the settlement program, the custody program and the token;
- the beacon, the beacon margin and the custody expiry margin.

The judge registry and policy are bound per deal, by hash.

## 13. Open items

- **OPEN-1.** Two version numbers: schema 0.15, signing domain 0.8. Proposal: one number at the next breaking version.
- **OPEN-2.** The schemas define an `Offer` message; settlement checks the seller's signature over the terms and never reads `Offer`.
- **OPEN-3.** The schema allows adjudicators only 65-byte ECDSA signatures; the EVM rules contract also accepts ERC-1271.
- **OPEN-4.** `messages.schema.json` says the adjudicator's acceptance "reserves bond"; phase one requires 0.
- **OPEN-5.** CLAUDE.md says panels are "selected by commit-reveal"; only the primary's seed is a commit-reveal (6.3).
- **OPEN-6.** Seed rule 10 is not in the phase-one contracts. The grace period is decided (ADR-0048) and the retry is proposed (ADR-0054); until the next contract version, Crow's adjudicators hold a rubric deal's reject about a day before signing (ADR-0051), and a retry is possible only as a settlement both parties sign.
- **OPEN-7.** The signed structures are defined only in the EVM binding's code (`HoldbackTypes.sol`, `packages/core/src/eip712.ts`) and the schemas. A VM-neutral list of each structure's fields belongs in this document, so another binding can encode the same messages.
- **OPEN-8.** An adjudicator has one account for signing and for its fee; the buyer and the seller each have two. A separate fee account would change a signed structure.

## 14. References

- [RFC2119] Bradner, S., "Key words for use in RFCs to Indicate Requirement Levels", BCP 14, RFC 2119, March 1997.
- [RFC8174] Leiba, B., "Ambiguity of Uppercase vs Lowercase in RFC 2119 Key Words", BCP 14, RFC 8174, May 2017, https://www.rfc-editor.org/info/rfc8174/.
- [RFC8785] JSON Canonicalization Scheme.
- EVM binding: [EIP-712] typed structured data hashing and signing; [ERC-1271] contract signature validation; [ERC-3009] transfer with authorization.

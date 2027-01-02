# The Holdback Protocol: sources and open items

- **For:** `hold.md` v0.20016, the version `spec/protocol.pin.json` pins, beside `adjudication.md` v0.10005 and `vault.md` v0.10003. `hold.md` was named `protocol.md` up to v0.20015. The spec lives in https://github.com/crow-direct/crow-spec; this map lives here, beside the code it points to (ADR-0053, amendment of 2026-12-04). It maps `hold.md` only: `adjudication.md` Appendix A says what Crow's adjudicator meets, and Crow Vault keeps its own map for `vault.md`.
- **Status:** Informative. This document is not part of the protocol. It records where each rule came from in the reference implementation, what that implementation runs today, and where the two disagree.

All paths are in the reference implementation's repository, https://github.com/crow-direct/crow. ADR-nnnn is a decision record and Dnn an entry in the decision log, both in the spec repository's `decisions/` (https://github.com/crow-direct/crow-spec/tree/main/decisions).

## 1. Sources by section

### Section 1, conventions

| Rule | Source |
| --- | --- |
| Precedence of `hold.md` over every other part | ADR-0053 section 2 |
| VM-agnostic, with bindings | ADR-0053 section 2b; amends ADR-0004 at the protocol level |
| The version number; the domain carries `v0.2`'s number | ADR-0053 section 3; Rafa, 2026-11-30 ("implement them", on the suggestions after the comparison with x402, Blygger and TCP/IP) |
| Leaving draft on two independent implementations | The IETF's practice of rough consensus and running code; same request |

### Section 3, the parties

| Rule | Source |
| --- | --- |
| Parties name all three adjudicators | ADR-0001; `CLAUDE.md`, Objective 1 |
| Payment account and payout account | ADR-0033 |
| Program accounts as buyer or seller | ADR-0040 section 5; ADR-0041 section 2; `common.schema.json#/$defs/PartySignature` |
| Anyone submits; relays have no authority | ADR-0005 |
| Optional adjudication: the terms may name no adjudicator, or leave the fallback or appeal adjudicator unnamed; the default outcome is a term | Rafa, 2026-11-30 ("it is possible Seller and Buyer agree terms explicitely declining adjudication services"); related: ADR-0015 (optimistic release, planned), ADR-0019 (settlement by agreement), D31 |
| Free agents: an agent may own itself; no owner is required behind any account | Rafa, 2026-11-30 ("the protocol needs to accomodate self-owning agents (Free Agents)"); D35 (settlement needs keys, hashes and amounts, not identities) |

### Section 4, the seed rules

| Rule | Source |
| --- | --- |
| 1. Signed terms bind, and change only by both | ADR-0016; D28; ADR-0039 (changing a funded deal by agreement); Rafa, 2026-11-30 ("signed terms may be changed only with mutual agreement of buyer and seller (2 out of 2)") |
| 2. Every state change is signed | ADR-0005 |
| 3. The hold is neutral | ADR-0001; ADR-0002 |
| 4. Every hold ends | ADR-0002; ADR-0007 |
| 5. Work committed before judged; 6. The key must work | D8; ADR-0012; ADR-0046 (the committed key, proposed); Rafa, 2026-11-23 ("payment is released only if the work passes the agreed checks and the key works") and 2026-11-30 ("The protocol must enforce that the key works for the encrypted work") |
| 7. Verification, when chosen, is defended; the terms set the numbers, with defaults when they are silent | ADR-0006; ADR-0064; D122 (Rafa, 2026-12-05: "Do not set a safety floor") |
| 8. Settlement happens once | ADR-0019; ADR-0033 |
| 9. Money is exact | ADR-0022 |
| 10. No one is required | ADR-0001; `docs/neutrality.md` |
| 11. A failed judgment can be revisited | ADR-0048 (grace period, accepted); ADR-0054 (seller attempts: the principle, "the protocol must honour a retry whenever the terms allow one, and the terms may still allow none", agreed by Rafa on 2026-11-30; the mechanics proposed) |
| 12. The seller's right to cure (proposed): a defect before `deliverBy` returns the deal to Held | ADR-0062; D120 (Rafa, 2026-12-05); not in the phase-one contracts (OPEN-25) |

### Section 5, primitives

| Primitive | Source |
| --- | --- |
| Program-account authorization | ADR-0040 section 5; `HoldbackRules._requireSigned` |
| Domain-separated typed signature | ADR-0005; ADR-0023; `HoldbackRules._domainNameAndVersion` |
| Structure hash | `HoldbackTypes.commitmentId`; ADR-0029 |
| Body hash | `packages/core/src/eip712.ts` |
| The body hash covers a canonical encoding the binding names (5.5); the EVM binding keeps RFC 8785 JSON with keccak256 | ADR-0064; D122 |
| Content hash, secure by industry standard and named by the binding | `delivery.schema.json` (SHA-256 today); Rafa, 2026-11-30 ("Assume SHA-256 may not be secure in the near future") |
| Funding authorization | ADR-0005; ADR-0031 section 3 |
| Beacon verification | ADR-0018; ADR-0032 |
| Immutable programs | ADR-0001; ADR-0002 |
| Permissionless submission | ADR-0004; ADR-0005 |

### Section 6, messages and encoding

| Rule | Source |
| --- | --- |
| Signer builds its own domain | ADR-0028; `docs/team.md`, "Operator proposes, agent verifies" |
| Domain version moves with signed structures | ADR-0023 |
| Messages name the commitment and delivery | ADR-0029 |
| Expiry | `HoldbackRules`, `MessageExpired` |
| Amounts and rates | ADR-0022; `common.schema.json#/$defs/TokenAmount` |
| Unrepresentable values | D31; `HoldbackRules.agreeAndFund`, `Unrepresentable` |
| Refuse only the malformed | D31 |
| Events: a public log, one event per state change, replayable, append-only, skeleton only (6.10, primitive 13) | Rafa, 2026-11-30 ("agreed on your events recommendations, implement them"); the standing rule to keep events (never remove one); "no one is required" (seed rule 10) needs a deal readable without a relay; today `HoldbackRules` events and the operators' hash-chained log (`docs/architecture.md`, Events) |
| Field names avoid reserved words; one name for each adjudicator role | Rafa, 2026-11-30 ("If 'fallback is reserved in Solidity.' then we should rename in the protocol core") |
| Robustness: ignore unknown fields when reading, refuse them when signing | Research note of 2026-11-28 on another protocol's spec, lesson 4 (kept privately); the robustness principle of the Internet protocols; same request |
| Extensions, critical or not | Modelled on critical extensions in X.509 certificates and on TCP options; same request; no ADR yet (OPEN-19) |

### Section 7, the deal

| Rule | Source |
| --- | --- |
| What the terms bind | `commitment.schema.json`; `HoldbackTypes.TERMS_TYPEHASH` |
| Deadline order; escalation window above zero, its length the platform's to bound | ADR-0031 section 6; `agreeAndFund`; Rafa, 2026-11-30 ("This doesn't have to be 1 second, it's whatever the supporting technology supports"); the EVM field is `appealDecideSec`, in seconds |
| `rejectGraceWindow` (EVM field `rejectGraceSec`) | ADR-0048 section 1 |
| `maxSubmissions`, redelivery, per-attempt windows and seeds, one fee | ADR-0054 (proposed); research note `2026-11-30-seller-retry.md` (kept privately, `docs/private-materials.md`); today ADR-0031 section 6 |
| Protocol fees: every service declares one, fixed at deploy, which may be 0 with no recipient; settlement refuses terms that omit a non-zero one | Rafa, 2026-11-30 ("services MUST have a protocol fee and that fee MAY be 0"); the v0.2 reference contracts, branch `contracts-modular` (deployed fees 0) |
| Verifier programs (simple and panel-draw), formerly judge programs; conformance levels reordered to L0 settle, L1 revisit, L2 judge | Rafa, 2026-11-30 ("Let's go with shape 2"; "switch in the protocol core adjudication to the L2 level"); `HoldbackSimpleVerifier` and `HoldbackPanelDrawVerifier` in the v0.2 reference contracts; Rafa, 2026-11-30 ("let's split deterministic from the judging panel into two diff modules"; "HoldbackSimpleVerifier and HoldbackPanelDrawVerifier") |
| EVM funding by ERC-3009 or Permit2, through a funding adapter (in the v0.2 reference contracts, not in phase one); no authorization anyone could submit to the token directly | Rafa, 2026-11-30 ("Permit2 funding beside ERC-3009, so tokens without ERC-3009 work"); the v0.2 reference contracts in crow-direct/crow-spec (`HoldbackFunding`); x402's exact scheme also lists Permit2 as its fallback |
| Returns for cure (proposed): the acceptance body may cap them, 0 included (7.1 rule 8); the buyer may accept a returned delivery in Held and a return earns no fee (7.2, 7.4); a delivery's windows count from the later of `deliverBy` and its posting (7.3 rule 5) | ADR-0062; D120; not in the phase-one contracts (OPEN-25) |
| Late work: a waiver in Held naming an unposted delivery | ADR-0031 section 6b (the settlement for late work, kept by Rafa on 2026-11-11); `HoldbackRules.mutualSettle`; Rafa, 2026-11-30 ("The core should allow for late-work settlement right?") |
| Variation: new terms with the hold carried over, in Held | ADR-0039 section 9 (the in-place variation, designed and not built); Rafa, 2026-11-30 ("the core should allow for this, since buyer and seller can agree to change") |
| No calendar limit on deadlines; the binding's integer sets it | D31; Rafa, 2026-11-30 ("I don't think the core protocol should have any artificial limitations on dates"); the old 9999 limit came from RFC 3339 timestamps in the API and the escrow's 48-bit expiry |
| Changing the terms: waiver and replacement | ADR-0039 sections 1 to 3; ADR-0019; `HoldbackRules.mutualSettle`; ADR-0048 section 4 (fee in `Rejected`) |
| Steps | `agreeAndFund`, `deliver`, `decide`, `reclaim`, `triggerFallback`, `triggerDefault` |
| Steps after a reject | ADR-0048 sections 2 to 5 |
| Primary commit-reveal | ADR-0016 |
| Fallback and appeal seeds from the beacon | ADR-0018; ADR-0032 |
| The appeal adjudicator never escalates | `HoldbackTypes.isValidOutcome` |
| Where the money goes, including the agreed split | ADR-0033; ADR-0031 section 4; ADR-0019 (mutual settlement, any split); `HoldbackRules.mutualSettle`, `_payOut`; `docs/architecture.md`, postings |
| Fees: the hold is the price plus every fee the terms name | Rafa, 2026-11-30 ("it is price plus protocol fees, since it is not just adjudicator fees it may be others"); adjudicator fee routing: `HoldbackRules.decide`, `reclaim`, `triggerDefault` |

### Sections 8 to 10

| Rule | Source |
| --- | --- |
| The work's key released with the payment | D8; `HoldbackRules.decide` |
| Authenticated encryption and key sealing secure by industry standard, named by the binding and recorded per delivery | Rafa, 2026-11-30 ("Yes, add it", on the gap `standards.md` named); today `delivery.schema.json` fixes `cipher` to `aes-256-gcm` and each envelope's `scheme` to `x25519-xsalsa20poly1305` |
| The buyer's sealed key is deterministic and committed; the adjudicator establishes, by opening the work or by a proof its policy accepts, that the key opens the work; settlement releases only the committed key | ADR-0046 sections 1 to 5 (point 7 reserves a `proofs` list for proofs); ADR-0045 (proof checks); Rafa, 2026-11-30 ("that's not true if the adjudicator can check with other proof systems"); research note `2026-11-25-two-part-release.md` (kept privately, `docs/private-materials.md`); today `HoldbackRules._requireKeyProof` checks only that a released envelope is in the delivery's key list |
| The buyer's evidence | D26 |
| Checks first; no code execution | ADR-0006 |
| Pinned models; the bound policy sets how many families the panel seats and a decision rests on, two each when it is silent (9.2) | ADR-0006; ADR-0043; ADR-0064; D122; the policy's `minFamilies` (`packages/judgment/src/pipeline.ts`); gaps in OPEN-26 |
| No re-roll | ADR-0006; `docs/team.md`, "No re-roll" |
| Untrusted content; schema-valid or abstain | ADR-0006; ADR-0049; ADR-0050 |
| Judges check the terms only | D28 |
| Neutrality | ADR-0001; ADR-0005; ADR-0018; `docs/neutrality.md` |
| Never in the protocol | ADR-0002; ADR-0005; ADR-0006; ADR-0022; D28; D31; D35; ADR-0053 section 2b |

### Sections 12 and 13, conformance levels and message fields

| Rule | Source |
| --- | --- |
| Conformance levels L0 to L2 | Modelled on another protocol's levels L0 to L3 (research note of 2026-11-28, lesson 3) and on the Internet's host requirements; same request |
| A deployment states whether it applies `cure` (14) | ADR-0062; phase one does not (section 2 below) |
| Message fields | `contracts/src/HoldbackTypes.sol` (type strings), `packages/core/src/eip712.ts`, `spec/schemas/messages.schema.json`, `commitment.schema.json`, `delivery.schema.json`, generalized; fields new to the seed are listed in OPEN-18 |

### Section 11, the EVM binding

| Row | Source |
| --- | --- |
| Signatures | `HoldbackRules._requireSigned` (SignatureCheckerLib) |
| Domain and types | `contracts/src/HoldbackTypes.sol`; `packages/core/src/eip712.ts` |
| Funding | ADR-0031 section 3; ERC-3009 collector |
| Custody | Commerce Payments `AuthCaptureEscrow`; ADR-0003 |
| Widths | `agreeAndFund`; `_paymentInfo` |
| Beacon | `DrandQuicknetBeacon`; ADR-0018 |
| Immutability | `HoldbackRules`, contract header; `contracts/test/fuzz/NoAdmin.fuzz.t.sol` |

## 2. What the reference implementation runs today

The phase-one contracts on Sepolia, frozen for an audit, run the seed with these limits:

- **Grace period:** not built. A reject refunds at once. ADR-0048 builds it with the next contract version; until then Crow's own adjudicators hold a rubric deal's reject about a day before signing (ADR-0051).
- **Seller attempts:** `maxSubmissions` must be 1 (ADR-0031 section 6). A retry is possible only as a settlement both parties sign. ADR-0054 proposes the rules.
- **Party appeals, bonds and clubs:** SimChain only (D57, ADR-0031 section 8). They are not part of the seed.
- **Built around the seed:** early acceptance, mutual settlement, one token per deployment (ADR-0019, ADR-0031); the operator API's idempotency keys, receipts, fees and permission checks (`docs/api.md`, ADR-0017, ADR-0023, ADR-0038); privacy options (ADR-0020, ADR-0024); the judgment pipeline's defaults (`docs/judgment-and-defenses.md`).
- **Fees:** the hold is the price plus one fee, the adjudicator's (`HoldbackRules._paymentInfo`). An operator's relay fee is paid outside the hold by the buyer's own signed transfer (ADR-0023). No protocol fee exists yet.
- **Right to cure:** not applied. Phase one has no `cure` decision. Crow's adjudicator gives a signed cure notice for a defect before `deliverBy`, signs no decision on it, and rejects after `deliverBy` (`adjudication.md` 8.7; ADR-0066; crow#981, `apps/adjudicator/src/service.ts`).
- **Versions:** signing domain 0.8; schema version in `spec/README.md`, Changelog.

## 3. Open items

Each is a place where the reference implementation and `hold.md` disagree, or a decision is not made.

- **OPEN-1.** `hold.md` now sets one rule: the signing domain carries the document's `v0.2` number, so the next deployment signs under domain `0.2`. Today's EVM deployment signs under `0.8`, and the schemas carry their own version (`spec/README.md`). A new deployment has a new verifying contract, so no signature from an earlier deployment that happened to use `0.2` can replay against it.
- **OPEN-2.** The schemas define an `Offer` message; settlement checks the seller's signature over the terms and never reads `Offer`.
- **OPEN-3.** The schema allows adjudicators only 65-byte ECDSA signatures; the rules contract also accepts ERC-1271, and the operators check adjudicators by key only.
- **OPEN-4.** `messages.schema.json` says the adjudicator's acceptance "reserves bond"; phase one requires 0.
- **OPEN-5.** `CLAUDE.md` says panels are "selected by commit-reveal"; only the primary's seed is a commit-reveal.
- **OPEN-6.** Seed rule 11 is not in the phase-one contracts (section 2 above).
- **OPEN-7.** Resolved in v0.20007: `hold.md` section 13 lists every signed message's fields independent of any platform.
- **OPEN-8.** An adjudicator has one account for signing and its fee; the buyer and the seller each have two. A separate fee account would change a signed structure.
- **OPEN-9.** `hold.md` lists the grace period and the attempts among the terms. The phase-one terms carry `maxSubmissions` and no `rejectGraceSec`.
- **OPEN-10.** `hold.md` names the state after a reject `Rejected`. The phase-one contracts have no such state; ADR-0048 adds it.
- **OPEN-11.** `hold.md` lets the terms name any number of fees, each with a recipient and the ends that pay it. The phase-one terms carry one fee, the adjudicator's, and settlement routes it by fixed rules. More fees change a signed structure.
- **OPEN-12.** `hold.md` section 7.6 makes the waiver and the replacement core. In phase one the waiver is `mutualSettle`; the replacement works through one Multicall3 transaction (ADR-0039, measured on a local chain) and is not yet offered by the operator API. An in-place variation that keeps the commitment ID is designed in ADR-0039 section 9 and not built.
- **OPEN-13.** The primary's per-attempt seeds (`hold.md` 7.3 rule 6) need the next contract version: today one seed per deal is revealed at the first decision (`HoldbackRules.sol:252`, `:265`).
- **OPEN-14.** `hold.md` section 8 requires the working-key check on every deal. Phase one does not have it: an accept carries a key the adjudicator sealed, and settlement checks only that an early accept's or settlement's envelope is one the delivery listed. ADR-0046 (proposed, next contract version, domain 0.9) builds it, and keeps today's rule as a term option (`on_decision`) for a seller's standing delivery, which holds no buyer envelope. The seed allows no such option; a standing delivery needs a design that still commits the buyer's key.
- **OPEN-15.** The reference implementation's layer around the seed assumes a principal behind each agent: the glossary in `docs/architecture.md` defines an agent as acting for a principal, and mandates (ADR-0038), delegations (ADR-0024) and the operators' relay checks read a principal's signed scope. A free agent has no principal to sign a mandate. Settlement reads none of this, so a free agent can deal through direct submission today; the operators' relay policy and the glossary need a path for it. The law as backstop (D26) also assumes real-world parties a court can reach.
- **OPEN-16.** `hold.md` makes adjudication optional and the default outcome a term. The reference requires all three adjudicators and the primary's acceptance before funding (`HoldbackRules.agreeAndFund`), and its default outcome always refunds the buyer (`triggerDefault`). A deal without adjudication runs today only as a deal whose adjudicators never act: the buyer accepts early, both settle, or the default refunds. Building it needs an ADR and the next contract version: terms with no adjudicator, a default that can pay the seller, and a delivery that carries the buyer's sealed key when no adjudicator will.
- **OPEN-17.** `hold.md` requires each delivery to record its content-hash function. Today's delivery has fixed fields named `sha256` (`delivery.schema.json`, `HoldbackTypes` `Ciphertext(string uri,string sha256,...)`, `plaintextSha256`) and no algorithm field; a move off SHA-256 changes a signed structure.
- **OPEN-18.** Section 13 names fields today's EVM types lack or name differently: `protocolVersion` (EVM `schemaVersion`), `primaryAdjudicator` (EVM `adjudicator`), `appealDecideWindow` and `rejectGraceWindow` (EVM `appealDecideSec`, and ADR-0048's `rejectGraceSec`), `buyerPayment` and `sellerPayout` (EVM `buyerPaymentAddress`, `sellerPayoutAddress`), a `fees` list (EVM one `fee` in `Adjudication`), `defaultOutcome`, `rejectGraceWindow`, `extensions`, `hashFunction`, `buyerSealedKeyHash`, `buyerSealedKey`, `proofs`, and a separate `Accept` used before a decision (EVM `EarlyAccept`). The EVM types also carry fields the seed does not read, which a binding may keep: `clubId`, `rulebookHash`, `settlement.mode`, `remedy`, `disclosure`, the acceptance's `bondReserved`, the decision's `appealGround`. The next contract version closes the gap.
- **OPEN-19.** The extension rule (6.9) has no decision record yet, and no implementation reads extensions.
- **OPEN-20.** Today's delivery fixes the cipher and the sealing scheme by constant (`aes-256-gcm`, `x25519-xsalsa20poly1305`), and the buyer's sealed key carries no scheme of its own. `hold.md` 8.2 lets a binding move to stronger ones, which the schema's constants would refuse.
- **OPEN-21.** The phase-one contract's events (`JobCreated`, `JobFunded`, `Decided`, `PaymentReleased`, `Refunded` and others) differ from the event set in `hold.md` 6.10. The next contract version emits the seed's set.
- **OPEN-22.** The variation (7.6.3) and the `Varied` event and stage are not in the phase-one contracts; ADR-0039 section 9 designs a variation there and does not build it. Late work (7.6.2) is in phase one, as `mutualSettle` in Held naming an unposted delivery. The phase-one contract still refuses deadlines past 9999-12-31 (`LAST_TIMESTAMP`), because of the escrow's 48-bit expiry.
- **OPEN-23.** The phase-one contracts fund by ERC-3009 only, through the Commerce Payments collector (ADR-0031 section 3); Permit2 funding exists only in the v0.2 reference contracts.
- **OPEN-24.** The phase-one contracts have no verifier program and no declared protocol fee; judgment is checked inside `HoldbackRules`. Both exist only in the v0.2 reference contracts.
- **OPEN-25.** The right to cure (seed rule 12, 7.1 rule 8, 7.2, 7.3 rule 5, 7.4; proposed) is not in the phase-one contracts: they have no `cure` decision, no return to Held and no cap on returns, so section 14 states that phase one does not apply `cure`. Until a contract version applies it, the adjudicator's cure notice (`adjudication.md` 8.7) stands in for it before `deliverBy`.
- **OPEN-26, met for policies that bind `agg-10`.** Three rules of v0.20015 (ADR-0064), as `adjudication.md` Appendix A measured them. `agg-9` reads the decision family minimum from the policy, and the parser checks that the two shares sum to more than 1 (crow#983, ADR-0068). `agg-10` also states the numbers the panel ran under in the record's `panel.numbers` (9.2; `adjudication.md` 10.1 item 7), and the adjudicator listing serves each role's numbers with the defaults filled in, under `observed.panelNumbers` (`adjudication.md` 3.2; crow#1062, ADR-0069). Crow's default policy binds `agg-10` since 2026-12-23 (D151; `apps/adjudicator/src/kept-policies.json`), so a deal accepted under it meets all three. A deal bound to an older aggregation version meets none of them, and a deployed operator binds the new default only from its next deploy.

## 4. Interoperation with x402

x402 answers "pay to access": a server answers HTTP 402 with payment requirements, and the client pays at once. Holdback answers "pay when the work is shown to meet the terms". The two compose:

- **The same funding primitive.** x402's EVM "exact" scheme pays with an ERC-3009 authorization, the primitive the EVM binding uses to fund a hold (the product requirements' comparison table, kept privately; ADR-0017).
- **A sketch, not built:** a server that sells work worth checking answers a request with Holdback terms instead of a plain price. The client funds the hold with the same kind of authorization it would have sent for x402, and the deal runs under `hold.md`. Cheap requests stay plain x402.
- **Where it belongs:** around the seed, as an operator API feature or a binding note. It changes nothing in `hold.md`.

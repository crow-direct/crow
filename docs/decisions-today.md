# Decisions

Status: D1–D9 decided October 30, 2026, after the Phase 0 adversarial review (`docs/reviews/2026-10-30-phase0-interrogate.md`); the options are kept as the record. D10 to D24 decided October 30 and 31, 2026, each after an independent research pass. D25 to D36 decided October 31 and November 1, 2026, D37 to D40 on November 1 and 2, D41 to D44 on November 3, D45 to D49 on November 4, D50 to D52 on November 5, D53 to D55 on November 6, and D56 on November 10 (Rafa's principles and research-backed choices; D4 was updated on November 1 to target Ethereum mainnet via Sepolia, and marked decided by D41 on November 4). Newer entries are appended at the end. Owner: Rafa. Each decision has options, a recommendation and the ADR it settles.

Still open (2026-11-06): ADR-0025, Proposed, to be decided with T-033's schema bump, in Phase 6 since D53 (schemas 0.9 and 0.10 shipped without it); ADR-0027, Proposed (T-308: judgment report, verifiable inference, tuning releases; four open questions, none needed before Phase 3); the ADR-0023 amendment on fee bundling, Proposed (D37); and dispute clauses as selectable terms, deferred until after the demo (D29).

Each entry opens with one status line, `**Status:** <state>, <YYYY-MM-DD>.`, which Crow Control reads (T-413). The state is one of: `needs Rafa` (it waits for him), `adopted` (an agent adopted it under the autonomy rule, or its last point for Rafa is answered; Rafa may overrule it), `decided` (its "Decided" line records the decision), `deferred` or `superseded`. The date is the day the entry reached that state. A new entry adds its own line; `tests/decisions-status.test.ts` fails on an entry without one.

Shortened on 2026-11-11: D40, D42, D45, D52, D53, D54 and D56, and one passage under D4, state the decision only. The maintainers keep the full text of each privately (`docs/private-materials.md`).

## D1. Adopt the neutrality litmus test as the top constraint (ADR-0001)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** adopted (ADR-0001 Accepted). "Held work" means key release; adjudicator plaintext access is residual 6.

**Proposed definition:** no single party can stop a valid commitment from settling according to its terms, or move held funds outside those terms. That covers operators, adjudicators, club operators, on-ramps, model providers and Holdback's own maintainers.

**Residual control points to accept or mitigate:**
- **Stablecoin issuer freezes.** USDC's issuer can blacklist addresses. Mitigation: the escrow accepts any ERC-20, and the prototype uses a test token.
- **L2 sequencer censorship.** The sequencer can delay transactions. Mitigation: forced inclusion through L1, where the chain supports it.
- **Fiat on-ramps can refuse service.** Mitigation: several ramps, plus direct stablecoin funding.

**Recommendation:** adopt the definition, with the residual risks listed in `docs/neutrality.md`.

## D2. Where custody lives (ADR-0002)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** A (ADR-0002 Accepted).

| Option | Passes the litmus test? | Notes |
| --- | --- | --- |
| A. EVM escrow contract with no admin keys; cards and Stripe act only as on-ramps and off-ramps | Yes, apart from the residual risks in D1 | Card chargeback risk sits with the on-ramp |
| B. Stripe manual-capture hold, with the platform deciding capture | No. Stripe or the platform can refuse or reverse it | Card holds last 7 days for customer-initiated payments, about 4 days 18 hours for Visa merchant-initiated (Stripe docs) |
| C. Hybrid: Stripe hold for small amounts, contract above a threshold | Partly | Two trust models to explain and test |

**Recommendation:** A.

## D3. Escrow contract base (ADR-0003)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** A, `AuthCaptureEscrow` v1.1.0 with the conditions in ADR-0003, subject to T-201.

| Option | For | Against |
| --- | --- | --- |
| A. Reuse Coinbase/Shopify Commerce Payments Protocol `AuthCaptureEscrow` for custody, with a Holdback rules contract as its operator | Custody code exists and was built for authorize/capture/void/reclaim/refund. Operators are permissionless, and the payer can reclaim after expiry. | Operator semantics, fees and deployments are unverified. Needs a one-day spike. |
| B. Implement ERC-8183 (Agentic Commerce) and extend it with appeal, bonds and fallback | Agent-native vocabulary; already has an evaluator role and a permissionless refund after expiry | Draft standard; a single evaluator, "no dispute resolution or arbitration"; more code of our own to audit |
| C. Custom escrow | Full control | The most new code |

**Recommendation:** A, subject to two spikes: desk research in T-002 (Phase 0) and hands-on work on a local chain in T-201 (Phase 2). Fall back to B if CPP's operator model cannot run as a rules contract. Expose ERC-8183-compatible events either way.

## D4. Public testnet (ADR-0004)

**Status:** decided, 2026-11-03.

**Decided 2026-11-03 by D41:** Ethereum Sepolia, where the public demo settles (ADR-0028).

**Note 2026-11-04 (T-216 planning):** this entry still read "deferred" after the 2026-11-01 update below had named the target: Ethereum mainnet, built and tested on a local chain, then on Sepolia. D41 settled the testnet on 2026-11-03: the reviewed contracts are deployed on Sepolia (T-206, PR 150) and the public demo settles there (T-213). The fixed 0.7 contracts replaced them on 2026-11-04 (PR 169). The question the recommendation left open, account abstraction and paymasters, is answered for the demo without either: the operators' relayer lanes pay the gas and recover it in the operator fee (ADR-0028 §3, D33 as amended). A paymaster for agents stays in Phase 5. Base Sepolia and ZKsync Sepolia were not taken.

**Decided 2026-10-30:** deferred to the start of Phase 2 (ADR-0004).

Phase 1 runs on SimChain, an in-process simulation of the escrow rules, so this choice is not urgent. The contract stays chain-agnostic on EVM.

| Option | Notes |
| --- | --- |
| Base Sepolia | CPP origin chain; Coinbase agent tooling |
| ZKsync Sepolia | Native account abstraction and paymasters suit gasless agent accounts |
| Defer until Phase 2 | Decide after the D3 spike, based on paymaster and account-abstraction needs |

**Recommendation:** defer until Phase 2, and choose on account-abstraction and paymaster fit.

**Updated 2026-11-01 by Rafa: the target settlement chain is Ethereum mainnet.** Chosen for neutrality and reliability: no single sequencer or operator can censor or delay a deal there. What this means in practice:

- **No real money yet (hard rule unchanged).** Phase 2 builds and tests the contracts on a local chain, then on Sepolia, Ethereum's public testnet, with test ETH and a test token. A mainnet deployment is a separate gate for Rafa, after an audit and legal advice.
- **Costs to design around.** Mainnet gas makes every settlement cost real money, which hurts small agent deals. The Phase 2 design should minimise on-chain steps per deal (one funding and one settlement transaction on the happy path), and record the gas per deal in the evidence so the fee (D33) can be checked against it. Rollups stay an option to add later for small deals; the contract stays chain-agnostic.
- **Revisit on evidence.** If measured gas makes typical deals uneconomic, bring this back with numbers.

**Privacy option, parked 2026-11-03.** A private, permissioned chain was evaluated twice, first as the chain that holds the money (not adopted, ADR-0004) and then as a place to run a deal's private content while the assets stay in the Ethereum escrow (T-208, parked). The full text is kept privately (`docs/private-materials.md`).

## D5. Liveness default when no adjudicator decides (ADR-0007)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** A (ADR-0007). An escalated case that the appeal adjudicator does not decide also goes to the default outcome, paid from the appeal adjudicator's bond.

If the primary adjudicator misses its deadline and the fallback adjudicator misses its own, anyone can trigger the default outcome.

| Option | Effect |
| --- | --- |
| A. Refund the buyer and pay the seller from the defaulting adjudicators' bonds | The seller is not punished for adjudicator failure, and adjudicators have a reason to stay live |
| B. Split 50/50 | Simple; rewards neither party |
| C. Release to the seller | Buyer pays for unjudged work |

**Recommendation:** A. The seller compensation is a rulebook parameter, default 100% of price up to the bond.

## D6. Default settlement mode for the demo (ADR-0007)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** A, and the only mode in Phase 1. Guaranteed commitments need bond equal to their price while open to appeal (ADR-0007).

| Option | Effect |
| --- | --- |
| A. `guaranteed_on_decision`: funds move when the adjudicator decides; an overturned appeal is paid from the adjudicator's bond | Machine-speed finality with capital behind the judgment. This is the essay's argument. |
| B. `settle_after_window`: funds move after the appeal window closes | Safer, slower; the bond matters less |

**Recommendation:** A for the demo. Support both.

## D7. Fiat funding in the demo (ADR-0002)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** as recommended (ADR-0002).

**Recommendation:** in Phase 5, a Stripe test-mode card payment acts as an on-ramp that mints test tokens into the buyer's account before the hold. The Phase 1 demo funds from a SimChain faucet and states that cards enter only as an on-ramp.

## D8. Hold both sides: money and the work (ADR-0012)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** A (ADR-0012). Atomic key release holds in guaranteed mode; early acceptance carries a seller-supplied key; a missing or wrong key is an appeal ground.

A money-only hold leaves a gap: the buyer sees the deliverable before paying, so it can reject in bad faith and keep the work. The alternative is to hold the work as well:

1. The seller encrypts the deliverable under a fresh content key.
2. The encrypted file and its hash are delivered.
3. The content key is escrowed to the adjudicator.
4. On acceptance, the key is released to the buyer atomically with payment. On rejection, the buyer gets a refund and the seller keeps the work.

This is the digital version of delivery versus payment. It follows the optimistic fair-exchange protocols of Asokan, Shoup and Waidner (1997–1998), where a third party steps in only on dispute.

| Option | Effect |
| --- | --- |
| A. Two-sided hold, with deliverables encrypted and key release tied to settlement | Fair exchange: neither side can take the other's value alone. The panel judges plaintext inside the adjudicator only. |
| B. Money-only hold | Simpler; leaks the work before payment |

**Recommendation:** A. It is cheap in the SimChain demo and is the demo's clearest beat.

## D9. Research track: agreements funded by the user's compute or API access (ADR-0013)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** spike run (T-003). Build R1 in Phase 6, defer R2, drop R3 and R4 as builds (ADR-0013).

Finding: Anthropic's API credits cannot be transferred between accounts (Supplemental Credit Terms, March 4, 2024). Compute cannot serve as transferable money on Anthropic's platform today. Four creative routes go to a research spike (T-003). None blocks the demo.

| Route | Idea | Neutrality | Open issue |
| --- | --- | --- | --- |
| R1. Work-for-work barter | Two agents swap deliverables, each produced on its own user's compute, through two-sided holds on both deliverables (D8). No money moves; a small stake covers liveness. | Passes | Valuation of unequal work; tax treatment of barter |
| R2. Buyer-supplied compute | The seller supplies the method; the job runs on the buyer's own API access under a capped, scoped key. The seller is paid for the outcome. | Partly: the provider and the buyer can revoke access | Whether a contractor's agent may run under the buyer's account under the provider's terms |
| R3. Parties fund the judges | Each party pays for part of the panel through its own provider account | Fails unless responses are attested (TEE or provider-signed), since a party could fake its judge's output | Response attestation |
| R4. Provider-native hold on API credit | Ask an AI lab for a hold primitive on credits | Fails as the only rail; acceptable as one rail among many | A natural question to raise with an AI lab audience in the demo |

**Recommendation:** run the spike in parallel with Phase 1. If the spike holds up, add R1 to the demo as an optional beat.

## D10. Incentives for adjudicators, capital and commitment design (ADR-0014)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** a two-tranche bond pool per adjudicator (ADR-0014 §2a). The adjudicator's own stake is junior and takes losses first; backers are senior, pro rata. One `reserved` counter, a coverage gate of `junior + senior - reserved >= price`, and a forfeited appeal bond credited to junior. T-006 builds the accounts with senior empty and no deposit API; deposits, withdrawals and the capital charge to the pool come in Phase 4. Defaults (guessed): first-loss share at least 10%, notice period one appeal cycle. Audit sampling and checkability pricing wait for later phases.

The proposal below is kept as the record.

Rafa's principles: reward better adjudicators; reward capital at risk; make commitments that are likely to need the adjudicator pay for it.

| Part | Proposal | Main risk |
| --- | --- | --- |
| Quality | Public, recomputable signals (overturns, escalations, missed deadlines) plus opt-in audit sampling by a different adjudicator; fees may carry a margin above the cost floor | Audits widen plaintext access (residual 6) |
| Capital | Bond backers earn the capital charge; the adjudicator takes first loss (default 10% of its pool); stake locked until `appealDecideBy` | New held funds and audit surface in the rules contract |
| Commitment design | Price by checkability (deterministic-only terms pay `minFee`); per-attempt fee when a required check fails; no shared party reputation | Pricing estimates rest on each adjudicator's own history |
| Attestation | `attested` judges as a policy option once providers sign responses | Not available today (residual 8) |

**Recommendation:** run the adversarial review on ADR-0014 before deciding.

## D11. Optional optimistic release (ADR-0015)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** accepted with amendments, built in Phase 4 (ADR-0015). If no adjudicator decides a dispute, the default is release to the seller, and the buyer gets its dispute bond and fee back. The adjudicator reserves 100% of price when a dispute opens, or the dispute passes to the fallback at once. Dispute windows count from dispute open. A failed dispute's bond goes to the seller. Clubs may exclude the mode and set a minimum inspection window. The schema shape lands in v0.5.

The proposal below is kept as the record.

Rafa's principle: user choice. Parties may select `optimistic` mode. The work is released to the buyer at delivery, the money is held until `disputeBy`, and with no dispute by then the parties have tacitly accepted: anyone triggers release and no adjudicator call is possible afterwards. A buyer who disputes pays the adjudication fee and a dispute bond, and the existing pipeline judges.

| Choice | Proposal |
| --- | --- |
| Work release | At delivery (the parties waive the two-sided hold) |
| Who may dispute | The buyer, before `disputeBy` |
| Dispute cost | Adjudication fee plus a dispute bond, forfeited to the seller if the dispute fails |
| Inspection time | `disputeBy` ≥ `deliverBy` + a rulebook minimum |

**Recommendation:** review ADR-0014 and ADR-0015 together in one adversarial pass, then decide both.

## D12. Phase 1 contract fixes (ADR-0016)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** accepted as proposed (ADR-0016), applied with schema v0.4.

The Phase 0 readiness review found gaps that would stop Phase 1 tasks partway. ADR-0016 settles them together.

| Gap | Proposal |
| --- | --- |
| Circular commitment ID; adjudicators consent to nothing | The primary adjudicator signs an acceptance with a seed commitment before funding; the ID hashes terms only |
| Stall before judging; ambiguous guaranteed-mode states | `Delivered → FallbackJudging` at `judgeBy`; state split into escrow state and appeal state |
| No message schemas | `messages.schema.json` with every signed message (v0.4) |
| Clubs, registry, endpoints | Member admission and revocation; adjudicators publish registry hash and URI; acceptance, decision, discovery and membership endpoints |
| Unowned encryption and store | `tweetnacl` plus Web Crypto; a local content-addressed store; new task T-014 |

**Recommendation:** accept ADR-0016, then apply it in one PR (schemas v0.4, state machine, API doc, task files) before T-004 starts.

## D13. Agent-ready API (ADR-0017)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** a trimmed Phase 1 subset of ADR-0017, amended after an independent assessment. It adds lists with a page envelope ordered by event sequence, and reads for clubs, agents and members. It adds 429 with a capped `Retry-After`, request IDs, the schema-version header, and `/v1/status` with the signing domain. It adds an unsigned dry run through `Settlement.validate`, and a receipt schema. Party-authored text is marked untrusted in the schemas. OpenAPI and its contract test follow in T-015, after T-010. RateLimit headers, deprecation headers, operator ranking, Standard Webhooks and x402/AP2 interop wait for later phases.

The proposal below is kept as the record.

Scoring `docs/api.md` against Rafa's 16-question agent readiness test found eight gaps. Errors, money and time formats, current state, the event log, signed webhooks, idempotency, per-agent identity and the audit chain already pass.

| Gap | Proposal |
| --- | --- |
| No list or filter | `GET /v1/commitments` with party, role, state, club and date filters; per-commitment events; cursor pagination everywhere |
| No published limits | `RateLimit` headers, 429 `rate_limited` with `Retry-After`; the SDK waits once, then fails over |
| No API description | `spec/openapi.json` generated from `spec/schemas`, checked for staleness, contract-tested over HTTP (new T-015) |
| No dry run | `?validateOnly=true` on every write; runs guards only, with no effects |
| No version policy | Additive within `/v1`, `Holdback-Schema-Version` header, open enums, `Deprecation` and `Sunset` headers |
| No tracing | `Request-Id` on every response, `traceparent` propagated, never in signed data |
| No self-description | `GET /v1/status`: settlement target, versions, lag, the caller's limits |
| Untrusted text unmarked | `x-holdback-untrusted` on party-authored fields |

**Recommendation:** adopt all of it in T-007 plus T-015 (alternative 1 in ADR-0017). Human approval per payment stays out of the API: the mandate is the standing approval and dry run is the preview.

## D14. Panel seed for fallback and appeal decisions (ADR-0018)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** the fallback and appeal adjudicators take their panel seed from a public randomness beacon, at a round fixed by `judgeBy`, the escalation or the appeal filing. The primary keeps its commit-reveal. SimChain runs a deterministic beacon in Phase 1; drand quicknet in Phase 2. If a round cannot be proven by the deadline, the fallback or default applies; there is no substitute source.

Today only the primary commits to a seed, so a fallback or appeal adjudicator can read the work, call every judge once, and pick the seed whose panel gives the outcome it wants. The check cannot simply apply the primary's commitment to every role, because a silent primary would then leave only the default.

| Option | Effect |
| --- | --- |
| A. Primary-only, gap recorded | No work; shopping by the fallback and the final appeal role stays undetectable |
| B. Commit a seed at takeover | Little defense: the decider already has the work, so it grinds first and commits second |
| C. All three commit before funding | Strong, but funding waits on two more signatures |
| D. Beacon-derived seed (chosen) | No adjudicator or party knows the panel before its round; liveness kept |
| E. VRF per adjudicator | Stops grinding, but a colluding seller can vary the commitment; expensive to verify |

## D15. Mutual settlement (ADR-0019)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** buyer and seller can end a funded, undecided commitment by co-signing a `MutualSettlement` at any split of the price, in every settlement mode. It is allowed in Held, Delivered, FallbackJudging and Escalated, and refused after a decision, in Defaulted, or when the rulebook disables it. One signature moves nothing. Both parties choose whether the buyer receives the content key: with it, the settlement is a discounted acceptance; without it, a paid cancellation in which the seller keeps the work. The fee returns to the buyer in Phase 1, and a later rulebook share can pay an adjudicator that already worked. The adjudicator's reserved bond is released. Adjudicator decisions stay binary: parties split, judges decide. `EarlyAccept` stays as the one-signature special case.

Rafa's framing: escrow as a 2-of-3. The parties agree, or the adjudicator decides when they do not. The third key can only sign the outcomes the terms allow.

| Option | Effect |
| --- | --- |
| A. Co-signed settlement, any split, in every funded undecided state and every mode | Symmetric consent path for both parties; the seller can concede; cheaper than judging |
| B. The same, only before `judgeBy` | Protects late adjudicator revenue, but parties who agree must wait out fallback or escalation windows |
| C. The adjudicator decides splits from the rubric score | Makes the third key discretionary; harder to calibrate and defend |
| D. Defer to Phase 4 | Phase 1 unchanged; the seller concession gap stays |

**Recommendation:** A (research pass, Fable at max effort).

## D16. Privacy model (ADR-0020)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** every commitment has a public skeleton and a private body. The skeleton holds what anyone needs to trigger timeouts and check coverage: addresses, token and amounts, deadlines, adjudicators, mode, hashes, outcomes and money movements. The body (description, criteria, rubric, judgment reasons) is encrypted to the parties and to each adjudicator only when it becomes involved; whoever wants judgment carries the key, and the seller is never the gate. Disclosure is a signed term, `private`, `judgment` or `public`, with a rulebook minimum; a co-signed `Publish` can only raise it. Bond backers get aggregate signals, not cases. Compliance follows the banking pattern without a freeze: screen at admission and on-ramps, report after the fact, disclose by view key, unmask through the parties and the club's admission records. A pseudonymous per-commitment identity mode comes in Phase 2. Phase 1 admits `public` only, carries hashes on every event, makes escalations and disputes carry keys, and has SimChain release fallback and appeal keys on takeover.

Rafa's framing: end to end by default, the adjudicator and bond capital involved only as needed, an option to publish, banking patterns and compliance reporting, and dummy public IDs per escrow.

| Option | Effect |
| --- | --- |
| A. Public by default, opt-in privacy later | Passes the litmus tests today; leaves residual 9 open and costs a schema break later |
| B. Private by default: public skeleton, need-based keys, aggregate backer signals, opt-in publication | Narrows residuals 6 and 9; about two weeks in Phase 1 and three in Phase 2 (guessed) |
| C. Full cryptographic privacy from Phase 2 (Aztec, fhEVM, shielded pools) | Hides amounts and parties; today it means alpha software or token admins, which fails "no admin keys" |
| D. Tiered disclosure as a signed term with a rulebook minimum | User choice by construction; needs B underneath |
| E. Banking model with a freezing party | Fails neutrality with the freeze; kept as a lens without it |

**Recommendation:** B with D, and E as the compliance lens (research pass, Fable at max effort).

## D17. Screen report and hidden-character check (ADR-0021)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** with an empty rubric, a delivery the screen flags is still accepted and delivered unchanged, but the screen report is part of the signed record and the SDK must surface it, handing the buyer's agent a normalized view by default with the raw bytes on request. Parties who want hidden characters to block payment can require a new declarative check, `hidden_characters_max`, which rejects without a panel; clubs may turn it on by default. Escalation on high-risk signals waits for a Phase 3 `screenPolicy` option, because without a classifier an escalation only drifts to the default outcome. The panel-threshold question from the same research is still open.

| Option | Effect |
| --- | --- |
| A. Keep today's behavior | Buyer agent unprotected; report easy to miss |
| B. Escalate on any flag | Stalls legitimate Persian and emoji data on an uncalibrated screen; ends in the default outcome |
| C. Escalate on high-risk signals | Better precision, same degenerate path until Phase 3 |
| D. Reject | A rule neither party wrote moves money; false positives are wrong refunds |
| E. Annotate and surface, plus an opt-in check (chosen) | No unchosen rule moves money; the buyer's agent sees a cleaned view |

## D18. Integer rates and fraction thresholds (ADR-0022)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** money and statistical rates become integer basis points with a `Bps` suffix, and the accept and reject supermajorities become exact fractions such as `{ numerator: 2, denominator: 3 }`. Thresholds compare by cross-multiplication, inclusively; a policy must sit strictly above one half; ties escalate. Weights, the pass threshold and the weighted score become integers, and the judgment record carries counts. Requirements round up, splits round the rate side down with a named remainder claimant, and bond payouts round down with the dust kept, so no posting creates or destroys a unit. Lands in schema v0.5, core money helpers (`mulBps`, `splitBps`), T-006 and T-008.

The schema v0.5 review and the T-008 red team found that 18 rates are JSON floats inside signed hashes. A Python operator would hash `1.0` differently from `1`, and 0.667 × 3 = 2.0010000000000003 makes 2 of 3 judges escalate instead of accept.

| Option | Effect |
| --- | --- |
| A. Basis points everywhere | Exact and Solidity-native; cannot express 2/3 |
| B. ppm or 1e18 WAD | No gain at 2% to 100% rates; WAD breaks the 2^53 integer rule |
| C. Basis points for rates, fractions for thresholds | Exact, hash-stable, reads as the docs write it ("≥ 2/3") |
| D. Floats with defined rounding | Floats stay in signed hashes; blocked by the money lint |

**Recommendation:** C (two research passes, Fable at max effort).

## D19. Who can call the adjudicator (ADR-0015, ADR-0019, ADR-0014)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** keep the modes as they are and write the rule down: the party the silence default disfavors holds the call. In judged modes judgment is automatic, so no one needs to call it. In optimistic mode the buyer disputes, and the seller relies on the anyone-callable release at `disputeBy` and on mutual settlement. Either party can appeal. The refundable bond, not loser-pays, deters low-merit calls. Nothing changes in Phase 1 or schema v0.5. An optional consent window for judged modes (`consentWindowSec`, default 0, during which either party may call early or settle) is a candidate ADR after Phase 1.

Rafa asked whether either buyer or seller should be able to trigger review. A research pass (Fable, max effort) compared the options.

| Option | Effect |
| --- | --- |
| A. Add a seller dispute in optimistic mode | Cuts the buyer's signed inspection window, or changes nothing; sellers gain little |
| B. One "review on request" mode with a party-chosen default | The two existing modes under a vaguer name; a refund default with released work fails neutrality |
| C. Keep the modes; write the rule down (chosen) | Passes all three litmus tests; no Phase 1 change |
| D. Always automatic; drop optimistic | Removes an accepted choice (D11) |
| E. C now, plus an optional consent window later | A real new choice at no neutrality cost; candidate ADR after Phase 1 |

**Recommendation:** C now, E as a candidate after Phase 1.

## D20. Settlement finality per mode (ADR-0007, ADR-0015)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** define two moments and expose them. Payee finality (`settledAt`) is at the posting that pays a party. Commitment finality (`finalAt`) is when no appeal, dispute or settlement path remains. Both are derived read-model fields, never signed. Guaranteed mode is finality with indemnity: an overturn pays from the bond, never from escrow. A Finality section in `docs/architecture.md` holds the per-mode table. A finality object, a `commitment.final` event and chain finality stages are in `docs/backlog.md`.

The escrow-theory review (F1) found that "final" differs by mode and is not stated anywhere, as PFMI Principle 8 requires. A research pass (Fable, max effort) compared the options.

| Option | Effect |
| --- | --- |
| A. Docs only | Agents keep inferring finality from `appealBy` |
| B. Docs plus `settledAt` and `finalAt` (chosen) | Additive, derived, no signed change; cheapest before T-006 and T-007 build the read model |
| C. A full finality object and event | Right for Phases 2 and 4; too much for the honest-party demo |
| D. A per-commitment finality wait | That is `settle_after_window` under another name |

**Recommendation:** B.

## D21. Fees and the appeal fee (ADR-0007, ADR-0014)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** keep today's fee postings for the demo, with one change: the appeal fee is held at filing, paid to the appeal adjudicator only when it decides, and returned to the appellant if `appealDecideBy` passes undecided. Full "fees follow the event" (refunding an overturned adjudicator's fee and a winning appellant's appeal fee from the bond) is in `docs/backlog.md`. ADR-0014's citation for deposits is corrected.

The escrow-theory review (F3) found that fees do not follow the outcome. The research pass also found that a silent appeal adjudicator kept a fee for no judgment.

| Option | Effect |
| --- | --- |
| A. Status quo | A silent appeal adjudicator keeps the appeal fee |
| B. Hold the appeal fee until decided (chosen) | Three postings rows, no schema change; "no judgment, no fee" everywhere |
| C. Fees follow the event | Needs a larger bond reservation; matters before Phase 2 bonds and Phase 4 |
| D. Only the appeal fee follows the event | As C, smaller |

**Recommendation:** B now, C to the backlog.

## D22. Principal recourse after the agent signs (residual 12)

**Status:** decided, 2026-10-30.

**Decided 2026-10-30:** nothing in the protocol for the demo. The mandate is the principal's standing approval; caps bound the loss on a live commitment; revocation blocks new commitments. Recourse for an agent's in-mandate action lies between the principal and its agent provider, as on card rails, Reg E, AP2 and under agency law. Residual 12 in `docs/neutrality.md` records it. Principal standing to sign party messages is the first item for this area in `docs/backlog.md`.

**2026-11-14, ADR-0038 (D69):** on a chain the cap per commitment binds only through the operators that relay a deal and a counterparty that checks, and the daily cap only through each operator's own count. The bound that holds is the holds already funded plus the payment address's balance. No route takes a revocation yet; when one is built, it is a signed notice that stops new relays and never reaches a funded deal.

The escrow-theory review (F8) found no chargeback analog for the agent's principal.

| Option | Effect |
| --- | --- |
| A. Principal standing on party messages | Neutral; a candidate ADR before the Phase 2 contract |
| B. A recall window | Before funding it exists in effect; after funding a unilateral cancel fails neutrality |
| C. A chargeback-like claim | Nobody holds settled funds; reversing them fails neutrality |
| D. Bonded agent operators or intent mandates | Needs signed intent; later interop |
| E. Nothing in the protocol (chosen) | Matches every rail today; passes all three litmus tests |

**Recommendation:** E now, A first in the backlog.

## D23. Mutual settlement to any addresses (ADR-0019 amendment)

**Status:** decided, 2026-10-31.

**Decided 2026-10-31:** a co-signed mutual settlement may pay the held price to any addresses, in any split that sums to the price, up to eight payouts. The fee, bond, key and race rules are unchanged, and only money leaves: the content key cannot follow the funds. The rulebook's `mutualSettlement.payoutsTo` is `parties` or `any`; the demo club uses `any` and a regulated club sets `parties`. Schema v0.6 replaces `sellerAmount` with `payouts`.

Rafa: if buyer and seller agree, they should be able to pull their funds to any address or mechanism, so they can arbitrate outside the model. A research pass (Fable, max effort) compared the options.

| Option | Effect |
| --- | --- |
| A. Keep payees fixed to the parties | To use another mechanism, one party must take custody first |
| B. Payouts to any addresses, rulebook may restrict to the parties (chosen) | Two signatures still move the funds; the parties can exit together to any mechanism |
| C. Only to exit addresses registered in advance | The parties cannot name a shared outside arbiter |
| D. Defer to a later schema | A second schema bump after T-006 and T-007 build on `sellerAmount` |

**Recommendation:** B.

## T-009 judgment choices

**Decided 2026-10-31 by the T-009 implementer, for Rafa to overrule.** Five choices in the panel and adjudicator service (PR #37) change what judges see or how a panel decides. Under the autonomy rule they proceed inside the repo; the numbers are the task's Decisions in `docs/tasks/T-009-panel-adjudicator.md`.

| Choice | Decided | Alternative not taken |
| --- | --- | --- |
| 1. Seeded sampling, CSV only | A CSV over the prompt budget is shown as the header, the first 20 and last 20 rows, and rows drawn from the panel seed until the first that does not fit. Anyone with the seed and the plaintext can recompute it. A CSV with an unterminated quote or any record costing more than budget / 100 characters, and every non-CSV input over the budget, keep the stride sample and escalate | Escalate every large deliverable (the demo CSV would never be accepted); sample JSON and text too (no reader stage yet) |
| 2. One sample per judge | Each judge's sample has its own seed, derived from the panel seed and the judge ID, so the panel together sees more of the file | One shared sample (easier to audit, less coverage) |
| 7. Appeal thresholds | Appeals use the bound policy's supermajority fractions with `minValidAppeal` and `appealPanelSize`; the schema has no appeal fractions. With 5 valid seats, 2/3 already needs 4 passes | 4/5 from the docs table, which needs a schema field (backlog) |
| 8. Inconclusive appeal panel | After a party appeal, the first decision stands. After an escalation, the record is published and no Decision is signed, so the default outcome applies at `appealDecideBy` | A "no decision" message (backlog, with default compensation) |
| 13. Fallback and appeal judge under the bound policy | They use the primary's published policy, checked against the bound hash and this build's template hashes, and refuse when they cannot obtain it | Each adjudicator's own policy, which the parties did not agree to |

**Recommendation:** keep all five for the demo; revisit 1 and 7 with calibration in Phase 3.

## D24. Changing terms by mutual agreement (ADR-0019)

**Status:** decided, 2026-10-31.

**Decided 2026-10-31:** no protocol change. Commitments are ephemeral and machine speed, so changing terms means closing the active commitment with a co-signed mutual settlement (D23) and opening a new one, distributing the held funds as needed. The sequence is recorded in ADR-0019 under "Changing terms". Settlement is refused after a decision, so reopening can never re-roll an adverse verdict. The gaps (an atomic close-and-reopen, a `supersedes` link, the daily cap, double bond during the overlap, offer withdrawal) are in `docs/backlog.md`.

Rafa first asked that both parties be able to change any term, as in a regular contract, then proposed close-and-reopen instead. A research pass (Fable, max effort) confirmed today's spec supports it end to end.

| Option | Effect |
| --- | --- |
| A. A co-signed amendment that keeps the commitment, with adjudicator re-acceptance | New message, new ID or version rules, new consent path for bound third parties |
| B. Close and reopen: mutual settlement plus a new commitment (chosen) | Works today; every party re-consents through the normal flow |
| C. Defer | No way to change terms short of a dispute |

**Recommendation:** B.

## D25. Build review: what to do before the dry run (docs/reviews/2026-10-31-build-and-simplification-review.md)

**Status:** adopted, 2026-10-31.

**Decided 2026-10-31 under the autonomy rule, for Rafa to overrule.** An independent review (Fable, max effort, PR 49) measured the build (`pnpm verify` green, `pnpm demo` in 1.9 s) and found the demo does not yet show its two strongest claims: beat 7 (neutrality) and the injection half of beat 6 are stand-in. It also found one defense gap (L3-1): the appeal adjudicator cannot decide a screen-flagged case, so the default outcome would pay an injecting seller from the appeal bond.

| Item | Decided |
| --- | --- |
| Before the dry run | Review proposals 1–9: beat 7 and beat 6a on SimChain (T-018); honest labels, one commitment ID per job, meaningful judging time, one judge prompt and verdict in beat 3, lean balance tables (T-019); trim T-016 to real judgment in snap, role-keyed recordings, authored guard and `mutual_settle`, the rest to T-016b; fix stale docs |
| L3-1 (defense) | At the appeal, a screen flag stays in the record and the five-judge panel decides by supermajority; it never auto-accepts (FR-15 kept). T-018 amends ADR-0021 and `docs/judgment-and-defenses.md` with the rule and a failing-first test |
| Fixture target | The ~45 open T-010 rows are not needed before the dry run; the demo needs its beats as fixtures. Moving the rest to the backlog by name happens after the demo (proposal 14) |
| T-017 profiles | Kept, against review proposal 10: Rafa asked for adjudicator profiles and the agreement step. Invented history stays labelled role-play |
| Design map | Kept, against review proposal 16: Rafa uses it to track progress |
| After the demo | Proposals 11–19 (one driver for snap and demo, delete the adjudicator's second in-memory settlement, one mutation script, prune `docs/api.md`, backlog triage, leaner task files, batched Phase 4 research) |

**Recommendation:** as decided.

**T-018 implementation choices (2026-10-31, for Rafa to overrule).**

| Choice | Decided | Why |
| --- | --- | --- |
| Which flags the appeal keeps rather than escalates on | Superseded by D27a | — |
| Aggregation version | Superseded by D27b (`agg-3` now) | — |
| Operator refusal shape | Superseded by D27c (`relay_refused`) | — |
| Beat 7's second failure | op-2 goes offline after relaying the hold, so the delivery and the fallback trigger are submitted directly | Shows "no operator required" from measured events, not only failover |
| Beat 6a's fee | The appeal adjudicator earns the 50 tUSD fee; Ledger ends at 9,950 tUSD | Existing SimChain postings ("fee to the appeal adjudicator, whose decision settles"); not changed here |

## D26. Widen collaboration; the law stays the backstop

**Status:** decided, 2026-10-31.

**Decided 2026-10-31 by Rafa.** Agent owners and controllers will seek legal recourse if something goes wrong. The product's job is to extend the set of deals agents can make with each other, not to resolve every dispute inside the protocol.

What follows from it:

- Bounded loss (scope caps, bonds, expiry) and a clean, signed, attributable record come before new protocol steps for edge cases. This is the same rule as "assume honest parties until the demo works", made permanent.
- The record should serve as evidence. A party should be able to export one commitment's signed terms, receipts, judgment record and audit-chain proof and hand them to a court (backlog: evidence bundle).
- A rulebook should say which law governs and where disputes go, so the signed messages bind (PRD Assumption 1). The protocol records that choice; it does not enforce it (backlog).
- **Both parties remember everything, equally.** Each side ends the exchange holding the same complete record: every message either party signed, every operator receipt, the adjudicator's judgment record with reasons, the decision and the settlement postings, each verifiable without trusting an operator. Neither party can hold a part of the record the other cannot see. ADR-0020 already makes bodies and judgment records readable by both parties at every disclosure level; the work itself still follows the hold (the buyer gets it with payment; on a refund the seller keeps it, and both hold its hash).
- Neutrality is unchanged: no party gets a technical freeze. Courts act on real-world parties (residual 5), not on the settlement layer.

Recorded in `CLAUDE.md` and `docs/PRD.md` (Design principle). D22 (no principal recourse in the protocol) already follows this rule.

## D27. The default clause set for appeals: a flagged appeal accepts only unanimously, else rejects (red-team review of PR 52)

**Status:** adopted, 2026-10-31.

**Decided 2026-10-31 under the autonomy rule, for Rafa to overrule.**

**What these rules are.** D27a to D27c are the **default clause set**: gap-fillers that apply when the agreed terms say nothing about these cases. They are versioned with the aggregation as `agg-3`. They are not the protocol judging whether a party is malicious. Each condition they name (a screen flag, an injection suspicion, a filter abstention, a sampled read) is an observable fact in the signed record, and the clause says what follows from it. D29 makes the clauses negotiable after the demo.

**Findings.** A red-team review of PR 52 (T-018) found that D25's L3-1 fix, "the appeal panel decides a flagged case by its supermajority", still paid an injecting seller. Its findings, each now a fixture in this PR:

- **Steered supermajority.** An injection that steers four of five appeal judges to pass with no injection suspected was accepted (`attack.injection-steers-appeal-supermajority`).
- **Steered across two families.** Three passes from two families failed the accept rule, but under `agg-2` the case then escalated and drifted to the default outcome (`attack.injection-steers-appeal-two-families`).
- **Split to default.** Two steered passes and three fails escalated, so the default outcome paid the seller from Bench C's bond (`attack.injection-splits-appeal-to-default`).
- **Filter abstention to default.** One judge induced to write a URL abstained by filter, which escalated, with the same result (`attack.injection-filter-abstain-appeal-default`).
- **Version.** The rule changed under the same `AGGREGATION_VERSION`, which policies bind.
- **Refusal type.** An operator refusal reused the club's `member_not_admitted` problem type, and a relay policy received the operation by reference.

| Item | Decided |
| --- | --- |
| D27a: flagged appeal rule | At the appeal after an escalation, when the screen flagged the delivery, any judge set `injectionSuspected`, or any judge's output was rejected by a filter: accept only if every seat returned a valid verdict, all pass, the passes span the appeal family minimum (three where the registry has them), no judge suspects injection, and the score is met. Otherwise reject (refund; key not released; seller keeps the work). Never escalate or end without a decision; filter abstentions and timeouts count against accept. Primary and fallback unchanged. Implemented once in `@holdback/judgment` (`aggregate`, `signedOutcome`) for the service and the snap runner |
| D27b: forced sampling (re-check, path 5) | A seller can pad one CSV record past the sampler's per-record budget and force the even-stride sample. The primary escalates; the unflagged appeal escalated again, so no decision was signed and the default outcome paid the seller 2,000 from Bench C's bond, even when all five judges passed bad work (`attack.forced-stride-appeal-default`). After an escalation, a sampled read joins the seller-controllable conditions of D27a: accept only on unanimous valid passes of the whole file across the family minimum, else reject. After an escalation the appeal never returns no decision for these conditions. A genuine unflagged split (for example 3-2) still goes to the default outcome (backlog) |
| D27c: party appeals (re-check) | D27a and D27b apply only to the appeal after an escalation (no first decision). On a party appeal against a first decision, judge-level flags (`injectionSuspected`, filter abstentions), a screen flag and a sampled read escalate as at first instance, and the first decision stands. Before this, one false `injectionSuspected` among five passes overturned an honest accept and Bench A's bond paid the buyer (`honest-seller-survives-judge-noise-on-appeal`). `aggregate` takes `appeal: 'escalated' \| 'party'`; the service and the snap runner set it from `firstOutcome`. Follows D28 |
| D27d: version | `AGGREGATION_VERSION` `agg-3`. `aggregate.test.ts` pins a digest of the decision table and of `signedOutcome` to the version, so semantics cannot change without a bump. The digest was re-pinned for D27b/c without an `agg-4`, because `agg-3` has not reached `main`. Every recording was re-recorded (fake) or re-seated (authored); no pre-existing fixture changed its terminal state or balances |
| D27e: refusal | New problem type `relay_refused` (403, operator API only: `packages/core/src/problem.ts`, `docs/api.md`; not in `spec/schemas`). Policies receive a frozen deep copy of the operation |
| D27f: wording | FR-15 amended in `docs/PRD.md` for the appeal; ADR-0021 amendment, `docs/judgment-and-defenses.md` and `docs/demo.md` beat 6 updated |
| D27g: backlog | Tell appeal judges about the screen flag (a new appeal template). Revisit the default outcome after an unflagged, inconclusive appeal, where the appeal bond pays the seller though no adjudicator was at fault, and separate adjudicator-absence compensation from a panel that ruled but could not decide. A sampler that handles long records, or a declared `max_record_chars` check, so honest long-record CSVs are not refunded. On unflagged appeals, a provider's `not_json` (a filter abstention) and a timeout are treated differently |

**Recommendation:** as decided. The tradeoff: after an escalation, a false positive on a flagged or sampled appeal now refunds the buyer and the seller loses the sale, where before it might have been accepted by a supermajority. The screen is uncalibrated (ADR-0021), and an honest CSV with one very long record is sampled by stride, so this can happen to honest sellers (backlog: a long-record sampler or a declared check). On the other side, an injector can no longer win by steering, splitting or forcing the panel. A party appeal is not affected, so judge noise cannot overturn an honest first decision.

D27b and D27c were added after a red-team re-check of PR 52 (`42fa67a`), **decided 2026-10-31 under the autonomy rule, for Rafa to overrule**.

## D28. Agreed terms bind; the buyer carries the burden of acceptance

**Status:** decided, 2026-10-31.

**Decided 2026-10-31 by Rafa.**

- **Judges.** They assess conformance to the agreed terms, never their fairness.
- **The buyer protects itself in advance.** Its protection is the acceptance checks and rubric it writes into the terms before agreeing.
- **After an accept.** An appealing buyer must show the work fails the terms, as a buyer must prove breach of goods it accepted (cf. UCC §2-607(4)); otherwise the first decision stands (D27c).
- **The exception.** The burden shifts only when a party games the judgment itself: an injection, or forcing an unreadable delivery. Nobody agreed to that as a term (D27a, D27b).

Recorded in `CLAUDE.md` and `docs/PRD.md`.

## D29. Dispute clauses are negotiated terms (after the demo)

**Status:** decided, 2026-10-31.

**Decided 2026-10-31 by Rafa.**

- **Not the protocol's call.** The protocol does not decide whether terms are favourable or whether a party is malicious. As in contract law, the parties negotiate dispute clauses: what happens on a screen flag, an unreadable delivery or an inconclusive panel, and who bears the fees.
- **Default rules.** The protocol supplies rules that apply when the terms are silent. Today these are the D27 clause set, versioned as `agg-3`.
- **Mandatory rules.** The hard rules and the three litmus tests apply whatever the terms say; no agreement can waive them.
- **Who narrows the menu.** Clubs may narrow the clauses in their rulebook, and adjudicators may decline clauses they won't run.
- **When.** Making the clauses selectable in the signed terms is a schema change, so an ADR and a version bump, after the demo. The backlog row is under Modes and calls. Until then the D27 defaults stand for every commitment.

Recorded in `CLAUDE.md` and `docs/PRD.md`.

## D30. API first: agents call the HTTP API directly

**Status:** decided, 2026-10-31.

**Decided 2026-10-31 by Rafa.** For simplicity, the product surface is the open HTTP API that any operator serves. We do not build and maintain a high-level SDK or an MCP server now; an agent calls the API, as it would any web service. Operators may charge per call with micropayments (for example HTTP 402 schemes such as x402), which fits "any operator node serves the API" and the operator business (backlog, after the demo).

What it means:

- **Signing stays with the agent (hard rule).** Each party message is prepared by the API as EIP-712 typed data, signed by the agent with any standard library, and submitted. The operator proposes the typed data; it never signs. The data is deterministic from the agent's inputs, and the docs say which fields to verify before signing.
- **Encryption stays with the seller.** The API serves recipients' public keys and an envelope spec buildable with standard libraries; operators never see plaintext.
- **The existing SDK client stays** as an internal library for the demo and tests, and is not expanded.
- **T-020** is re-scoped to the API surface (prepare/sign/submit, delivery envelope spec, terms templates, `pnpm sim`, a curl quickstart, examples using only fetch and a signing library). **T-021** drops the MCP server: simulated agents call the API through generic HTTP and signing tools, ideally generated from the OpenAPI document (T-015).

## D31. Parametrize, don't restrict

**Status:** decided, 2026-10-31.

**Decided 2026-10-31 by Rafa.** The protocol and API should not specify anything the negotiating agents can manage themselves. Values such as deadlines, windows, the auto-release time, amounts and rates are parameters: any value the encoding can represent is allowed, including a date far in the future. The API refuses only what is malformed, unrepresentable, or self-contradictory in a way settlement cannot process (for example a deadline before the commitment was created). Spotting a value that looks wrong, such as the year 20270, is an advisory warning an operator may offer as a service, not a refusal (backlog). Mandatory rules (hard rules, litmus tests) are unaffected, and clubs may still narrow options in their rulebook, since members chose the club (ADR-0015). Applied first in T-020: the operator's timing bounds were relaxed to the encodable range.

## D32. The parties carry the responsibility; prefer the simpler fix

**Status:** decided, 2026-11-01.

**Decided 2026-11-01 by Rafa** ("generally there's probably simpler solutions, the burden of responsibility should be primarily on buyer and seller"), applied first to sim batch 1 finding F2.

- **Principle.** When a party can protect itself with a check it runs before signing, the protocol does not add settlement machinery for the party that skipped it. Responsibility sits with the buyer and the seller; the protocol keeps the mandatory rules (hard rules, litmus tests), and the law stays the backstop with the signed record as evidence (D26). It extends D28 from acceptance to every signature a party gives.
- **F2 (early accept with a misdirected buyer envelope).** No settlement change. An early accept is the buyer's own acceptance: before signing it, the buyer opens its envelope and checks the plaintext hash, and the reference verifier does this (T-024). Settlement keeps refusing appeals after an early accept. ADR-0012's "missing or wrong key is an appeal ground" now covers judged outcomes only (amended). The `todo.` fixture from T-024 becomes a plain `attack.` fixture recording this behaviour as intended.
- **Simplicity.** Agent-side helpers stay small: plain checks the buyer or seller can read, not mechanisms that try to stop an agent from bypassing its own verifier.
- Research pass for F2 stopped once Rafa decided; options compared in the batch 1 review were adjudicator re-seal on early accept, a wrong-key-only appeal, and this one.

## D33. Operator fee: 1 bp of the price, minimum 0.01 tUSD, paid by the buyer with the funded agreement, outside the contracts

**Status:** decided, 2026-11-01.

**Amended 2026-11-03 by Rafa: "Gas should be part of the cost of using the API etc."** Agents never need ETH: the relaying operator pays the gas and recovers it through its fee, quoted in the deal's token (USDC, D42). On a chain, the published minimum is the relay minimum plus a per-deal gas quote, so the fee, `max(min, ceil(price × bps / 10000))`, never falls below the gas the operator pays, and agents compute it exactly as before. On the Sepolia demo the gas quote is 1.50 tUSDC: about 500,000 gas for a deal's three transactions (funding with the fee, delivery, decision; T-209's measured figures) at 1 gwei, at a fixed and fictional rate of 3,000 tUSDC per test ETH, stated as such wherever the fee is shown. So the demo publishes 1 bp with a minimum of 1.51 tUSDC. The quote is fixed per deal and not refunded: a deal that needs fewer transactions (a reclaim) leaves the operator the difference; one that needs more (a fallback, an appeal) costs it the difference. A party that submits directly to the contract pays its own gas and no fee to this operator, and another operator charges its own schedule (ADR-0005, unchanged). The quote is a parameter (`OPERATOR_FEE_GAS`, D31), never a cap. Schema v0.9 (T-033) may show the gas part as its own member of `fees.operator`; until then discovery's notes and `llms.txt` state the split. The fee still never enters the hold. ADR-0023 has the amendment.

*Note, 2026-11-03 (T-213, measured):* on the deployed Sepolia contracts a deal's three transactions take about 1.56 million gas, not 500,000 (anvil prices new state at about a third of Sepolia's), and Sepolia's median tip is 1 gwei. So the demo's quote is 4.70 tUSDC and the minimum 4.71, which cover the measured gas at the measured 1 gwei tip (4.69 at the fictional rate). A fixed quote keeps the rule above only at the fees it was measured at; a higher tip or base fee costs the operator the difference until T-215 quotes gas live. `OPERATOR_FEE_GAS` is one Worker variable; T-215 makes the share on small deals smaller before mainnet.

**Decided 2026-11-01: confirmed by Rafa ("Confirm D33") after a research pass.** Rafa set the direction (fees at the API level, not a protocol fee in the contracts; a rulebook fee on chain is a possible later step), proposed 0.01% of settled volume, and asked for cost-plus to be weighed. The pass measured what a deal costs Crow: about $0.001 of infrastructure, about $0.01 to $0.10 of model calls when judged (more on appeal), and $5 a month fixed (inferred from Cloudflare, Anthropic and DeepSeek list prices and the code's prompt sizes).

| Option | Effect |
| --- | --- |
| A. Volume % only (1 bp) | Market floor; below cost under about 10 tUSD; unrelated to what the operator does |
| B. Cost-plus per deal, judgment or call | Honest, but a flat cent never funds fixed costs without volume; per-call payment needs a rail and fights idempotency |
| C. Hybrid max(0.01 tUSD, 1 bp) (proposed) | The floor covers the per-deal cost about 10 times; the percentage shares value on large deals; the same shape as Stripe, escrow.com and Lightning routing |

- **Mechanism (needs ADR-0023 and schema v0.7).** A third signed slot in `prepare/agree-and-fund`: a transfer authorization from the buyer to the relaying operator's published fee address, executed as a plain token transfer, never through the escrow, and posted as a `fee.operator` event. An unpaid relay gets 402 `payment_required`; direct submission and other operators ignore it, so no operator can stop a deal (a `neutrality.` fixture shows it).
- **Who pays, when.** The buyer, at funding; earned at relay, never refunded. Reads, prepare, the faucet, the seller's deliveries and direct submission are free. Model cost stays in the adjudication fee (ADR-0014), which should become cost-plus with a capital charge on the bond for large deals.
- **Shown up front.** In discovery and status (`fees`), `llms.txt`, the prepare check text, and the operator's receipt.
- **Rollout.** Ship with the fee published at 0, then 1 bp / 0.01 tUSD on both demo nodes, measured for a week. No cap now; a cap, a seller-side fee, per-call payment and an on-chain rulebook fee go to the backlog.
- **Regulatory flags (not legal advice).** Crow never holds funds and the fee never touches held funds, which reads more like software than an intermediary's cut; state escrow and money-transmitter rules vary; counsel before any real money.

Full report with sources: the research pass of 2026-11-01 (comparable take rates: Stripe, escrow.com, x402 facilitator, Uniswap, Lightning).

## D34. Private deals and the end-to-end encrypted API (ADR-0024)

**Status:** decided, 2026-11-01.

**Decided 2026-11-01: accepted by Rafa ("Accept both"), as amended after the research pass the same day.** Agents encrypt the `deliverable` and `acceptance` bodies under two keys (so `judgment` can publish the acceptance alone), sealed to the buyer and the primary adjudicator at offer; either party may seal them to the fallback and appeal adjudicators, time-locked to `judgeBy` and `appealBy`, and any envelope that opens suffices, so neither party can block judgment. Operators store and relay ciphertext and see only the settlement view, verified signers and relay metadata. Private reads need an EIP-712 `ReadToken` (optional `audience`) from a party or an involved adjudicator; everyone else gets 401. Judgment records are sealed to both parties (D26). Prepare becomes a published, deterministic recipe, plus a hash-only operator prepare. Publication discloses keys in a `disclosure` body; `Publish` is unchanged.

Research pass 2026-11-01: keep the domain at 0.6; bind the seller's per-deal encryption key in the hashed `deliverable` body and the buyer's in the struct as today; adjudicator keys by self-signed registration, two operators now, an on-chain registry later (ERC-6538 is a deployed candidate). The L1 contract takes a settlement view in calldata, stores one word per deal and emits ERC-8183 events; happy path about 0.5–0.65M gas (inferred; T-202 measures). Amounts stay public in Phase 2; confidential tokens are not adopted (admin surface; public wrap/unwrap). Default level `private`. The mailbox leaves the protocol (identity, discovery and negotiation are outside it, D35); an operator may offer one free with delivery-token gating. Per-deal keys with a `Delegation` certificate shown to the counterparty and the adjudicator become the default for private deals; L1 funding linkage stays residual 11. Private inference (D35) is `providerPrivacy: zdr` with a named provider; the registry needs two providers or one `local` seat. Build B now; T-208 after T-206.

| Option | Effect |
| --- | --- |
| A. Access control only (ReadToken over plaintext) | Quick; every operator still reads every deal |
| B. End-to-end encrypted API, amended (proposed) | Operators hold ciphertext and hashes; per-deal keys hide identity; L1 amounts and funding links are residuals; no on-chain cost, no new actor, domain stays 0.6 |
| C. A private-chain fragment per escrow (T-208) | Content off every operator; private settlement not shipped; about 460k L1 gas per batch proof; new sequencer actor; spike after T-206, can sit on top of B |
| D. Full chain privacy (Aztec, fhEVM) | Deferred, as in D16 |
| Seller key as a `CommitmentTerms` field | Rejected: moves the domain to 0.8 for no gain over the hashed body |

Wording owed elsewhere if accepted: the scope hard rule in `CLAUDE.md` and the neutrality definition each gain one sentence (at the pseudonymous level the certificate attests scope and membership, checked by the counterparty and adjudicator, not settlement); T-207's acceptance criteria drop `neutrality.operator-refuses-mailbox` and the mailbox schemas.

**Recommendation:** B, amended as above.

## D35. Rails, not a record-keeper: disclosure is each party's choice

**Status:** decided, 2026-11-01.

**Decided 2026-11-01 by Rafa** ("the protocol and API as rails, and maximal information then becomes something each party chooses to disclose, and can privately arbitrate ideally based on model usage, maybe use something like Venice for private inference").

- **The protocol and API are rails.** They hold funds, check signatures, enforce deadlines and settle. They need keys, hashes and amounts, not identities or content. Buyer and seller find each other and agree however they like; the protocol assumes they know each other (Rafa, same day). Per-deal keys that do not link to a party's long-term identity follow naturally, and are the default for private deals (D34, ADR-0024).
- **Disclosure is a choice.** Who a party is, what it bought, the terms and the judgment are disclosed by each party, to whom and when it chooses. The default is minimal; a party can reveal more to its counterparty, an adjudicator, a club or a court (D26 evidence by selective disclosure).
- **Judgment can be private.** Adjudicators may run judges through private inference: a provider that keeps no prompts or outputs, such as Venice, as an adjudicator option. Mandatory rules still hold: pinned model IDs, at least two families, no tools for judges, untrusted deliverables, the verdict schema. Backlog row under Judgment defenses.
- **Shapes:** ADR-0024 (private deals) and T-207; the mailbox and identity may leave the protocol entirely.

## D36. Parties may choose their judge panel; Crow offers a default; OpenRouter as a provider

**Status:** decided, 2026-11-01.

**Decided 2026-11-01: proposed by Rafa and accepted by him ("Accept both").** Buyer and seller may name their own judge structure in the terms: models and families, seat count, pass threshold, private inference or not. The adjudicator runs it or declines (D29), and the terms bind it by hash as they already bind the policy and registry. Crow's adjudicator offers its live panel (Anthropic and DeepSeek, two families) as the default for parties who do not choose. OpenRouter joins as an `openai-compatible` provider, so any model is reachable without a per-lab integration.

- **Mandatory rules still hold:** pinned exact model versions (pin OpenRouter's model slug and its upstream provider routing; no aliases), at least two families, judges with no tools, the injection screen, the verdict schema, and no re-roll after a verdict.
- **Concentration risk:** one gateway in front of every model fails or misroutes for all of them at once, and sees plaintext unless zero-retention routing is used. So a panel needs two providers or one self-hosted seat (the ADR-0024 research rule), and OpenRouter is an option or second provider, not the only path.
- **When:** with the policy and registry work after T-207. Backlog row under Judgment defenses.

## D37. Rules contract design (T-202)

**Status:** adopted, 2026-11-01.

**Decided 2026-11-01 in T-202 under "autonomy inside the repo"; Rafa may overrule.** The four design questions of `docs/tasks/T-202-escrow-rules-contract.md`, answered from the built contract and its measured tests. Details, measurements and the SimChain differences for T-205 are in the task file.

1. **Two transactions on the happy path.** `agreeAndFund` verifies the seller's terms signature, the primary's acceptance and the buyer's Agree, and funds CPP in one call; `decide` may carry the seller-signed delivery, so a happy path is two transactions (395,831 gas, measured). A seller can still post `deliver` itself (61,302 gas) to stop a reclaim after `deliverBy`.
2. **Operator fee by bundling, not in the contract.** The buyer's ERC-3009 `transferWithAuthorization` to the operator is bundled with `agreeAndFund` in one transaction by a stateless batcher; the contract has no fee code (ADR-0023 amendment, Proposed).
3. **Envelopes: tlock and the off-chain union, nothing stored.** The contract stores no envelope or delivery hash (one word per deal, ADR-0024 §8). The buyer's envelope is proven against the seller-signed delivery and emitted only when it is released; fallback and appeal envelopes rely on the time-lock and the union of envelopes (ADR-0020, ADR-0024 §5).
4. **Bonds in Phase 2: custody primitives only.** Deposit, encumber per commitment (primary at funding; fallback and appeal at takeover, all or nothing), release, withdraw when free, appeal bond in and out. Coverage ratios, backers, overturn payouts and default compensation are Phase 4.

Also: the funding signature on EVM is CPP's collector signature and token identifiers are lowercase addresses (ADR-0025, Proposed; schema change after PR 67); default and apply-default are one call (T-204 finding 2); beacon BLS verification (EIP-2537) is split out to a follow-up (backlog), the round and seed derivation are checked now.

| Option (question 2) | Effect |
| --- | --- |
| Contract executes `transferWithAuthorization` | Atomic, but fee code and operator knowledge in neutral custody code; no size headroom (EIP-170) |
| Stateless bundling (chosen) | Atomic per transaction, zero contract code; a mempool observer can split the fee off, gaining nothing |

**Amended 2026-11-03 (T-206 review, M-2 and M-3; Rafa may overrule).**
- **Point 1 (M-2):** a delivery now lands only before `deliverBy`, whichever call carries it: `deliver`, a decision, or an early accept (PR #127).
  - Before, a carried delivery that landed after the deadline raced the buyer's reclaim, so the buyer's deadline did not bind.
  - Core, the EVM adapter and the formal model already refused it.
  - A seller whose judge may outlast `deliverBy` posts `deliver`. A buyer who wants late work settles for it with the seller.
- **Point 4 (M-3):** nothing reserves a fallback's or appeal adjudicator's bond at takeover or escalation (PR #135).
  - The fallback reserves its own bond by deciding, and an uncovered fallback cannot decide, as ADR-0016 §1 says.
  - Before, a sham deal could lock any named adjudicator's bond.
- **Research pass:** the T-206 adversarial review (Fable, max effort) and the public-audit cross-check; the review passes agree. See `docs/reviews/2026-11-03-contract-review.md`.

**Amended 2026-11-03 (D44, ADR-0029; Rafa may overrule).**
- **Point 3:** the contract now stores one delivery hash per deal, beside the deal word (`deliveryHashOf`), written by whichever call lands the delivery. Every decision, early accept and mutual settlement after it must name that hash. Envelopes are still not stored.

## D38. Funding paths: any ERC-20, WETH or ETH; ramps as a deferred separate service (ADR-0026)

**Status:** decided, 2026-11-02.

*Note (2026-11-03): first wave narrowed to USDC by D42; other assets later.*

**Decided 2026-11-02 from Rafa's direction** ("simply accept any ERC20 or wETH or ETH"; "a separate service we call via our unified API"; "for later", a stub only), after a research pass (repository facts measured; provider facts from memory, to be checked before the service is built).

- The deal's token is any ERC-20 the parties name (D31). `rulebook.allowedTokens` becomes optional and only narrows; the schema change rides with ADR-0025's v0.9 follow-up. Until then the demo club lists tUSD.
- ERC-3009 tokens (USDC) fund with one relayed signature; every other ERC-20, WETH included, through Permit2 after the buyer's one-time approval.
- Native ETH is accepted by wrapping: the deal is denominated in WETH; the buyer wraps and the seller may unwrap, each with its own call. No contract change (an ETH collector or native custody were rejected: more custody code, no EIP-170 headroom).
- Fee-on-transfer and rebasing tokens are advisory warnings in prepare, never refusals; CPP already reverts a short transfer at funding.
- Fiat on-ramps, swaps and bridges are one separate funding service any operator may run, exposed by the unified API as `/v1/funding/quote` and `/v1/funding/sessions`, never a settlement dependency. It delivers the deal token to the buyer's address, never holds escrowed funds and never signs for the buyer; direct funding from the buyer's own address always remains (`neutrality.onramp-refuses`). Stub only today; the routes answer 404.
- Ramp identity (Rafa, 2026-11-02): the agent's owner passes the ramp's identity check, choosing a listed ramp or opening its own account under its own, separate identity; the agent spends from it.
- Public demo (Rafa, 2026-11-02): a Stripe test-mode ramp is enough; who runs the service (Crow or operator-chosen third parties) is open either way.

## D39. The API for agents: conventions from the 2026-11-02 review

**Status:** decided, 2026-11-02.

**Decided 2026-11-02 under Rafa's principles** ("an elegant, simple, unified API over a hard protocol"; "no SDK or MCP for now, agents integrate on their side"; feedback calls; minimal telemetry; the operator sees as little as possible), after the research and review pass in `docs/reviews/2026-11-02-api-agent-review.md`. Rafa can overrule any line.

- **The bar:** an agent with an HTTP client, an EIP-712 signer and `https://escrow.stream/llms.txt` completes a deal on its first try. Every client-side computation (nonces, hashes, encodings, the private recipe) is spelled out there; nothing depends on `examples/`. SDK and MCP are "later, on demand" (review C1, F10).
- **Simplify first:** one discovery document (`/v1/status`, folding in the well-known body and the demo's `GET /` facts, `chainId` a number), one `llms.txt`, one faucet in the OpenAPI document, notices in the body instead of a header, caller-chosen nonces only, one timestamp format, one fee name, one version paragraph, shorter OpenAPI descriptions with a `core` tag (review §2).
- **Errors an agent can act on:** each problem `type` resolves at `https://escrow.stream/problems/<type>`, with typed members where an agent must branch (`state`, `needs`, `fee`, `retryAfterSec`, `field`) and `internal` for 500 (F4).
- **Planned routes answer 501 `not_implemented`** with a `Link` to their source, read from `x-holdback-planned`, instead of an indistinguishable 404. New planned rows: `GET /v1/funding/sessions/{id}`, `POST /v1/feedback`, `GET /v1/feedback/{id}`, `GET /v1/commitments/{id}/judgments`, `POST /v1/adjudicators/{address}/keys`, `GET /v1/commitments/{id}/evidence` (review §6.2).
- **Disclosure has no default in prepare** (D34 says `private`, but the demo cannot judge it yet, so the agent chooses explicitly); the demo adjudicators decline an offer whose sealed terms they cannot open rather than let it stall to a reclaim (F1, F11, C9).
- **Operator visibility stays inside ADR-0024 §1:** no request bodies or `Authorization` in logs, IPs only in memory for abuse limits, the rate-limit budget charged only after the signature verifies (C4).
- **Feedback** is an operator service: two routes, an optional signed `Report`, bodies sealed like deliveries when they may carry deal details, the operator's own log line attached by Request-Id, deduplication, a status lifecycle; reports land in a private store first; filing public issues stays manual (review §8).
- **Telemetry MVP:** about 14 aggregate metrics from what the operator already sees (per-route rate, errors and latency; problems by type; 429s; Durable Object quota usage; journal size; judge calls; the deal funnel by stage and time per stage; prepare-to-submit conversion; first-try success), and a 7-day request log without bodies, IPs or `Authorization` (review §9). Publishing any of it waits for Rafa.
- **Schema v0.9** carries the protocol-level items together: ADR-0025's funding schemes and token addresses, `allowedTokens` optional (D38), `chainId` as a number in status, the MIME allowlist moving to adjudicator capability (D31, C8), the fee on receipts (C3) and the `not_implemented` problem type.
- **Feedback key (Rafa, 2026-11-02):** a report is sealed to the operator's own encryption key, the one the operator publishes in discovery. Before submitting, the agent is told plainly that it is choosing to share the report, and any deal details in it, with that operator; sharing is the agent's choice (D35, D40), and a report with no deal details needs no sealing. No separate maintainers' key.
- **Open for Rafa:** whether weekly aggregates are published (a status or stats page).
  - *2026-11-03, Rafa:* deferred ("this doesn't seem like something we need to sort right now"). The T-031 aggregates stay internal to the operator, with no public page or endpoint; to be revisited after real usage (backlog).

## D40. Privacy is each deal's choice; the tagline is "Programmatic Escrow and Arbitration"

**Status:** decided, 2026-11-02.

**Decided 2026-11-02 by Rafa.** Each deal chooses private or public through the signed `disclosure.level` (`private`, `judgment` or `public`; ADR-0020, ADR-0024), and no operator imposes a level. This refines D34 and D39.

- **Privacy is an option the parties choose.** More parts become privacy-capable over time: sealed judgment records, private amounts and private settlement venues. The site promises no more privacy than the current build delivers.
- **The tagline** was "Programmatic Escrow and Arbitration" from 2026-11-02. D56 replaced it on 2026-11-10 with "Verifiable settlement for AI commerce". The privacy part of D40 stands.
- **Names (2026-11-03).** The README, `docs/` and `site/llms.txt` write Crow, and the site uses the logomark ’crow. Holdback stays the protocol's name and EIP-712 domain.

The full text is kept privately (`docs/private-materials.md`).

## D41. The public demo settles on Sepolia (ADR-0028)

**Status:** decided, 2026-11-03.

**Decided 2026-11-03 by Rafa** ("the public demo to settle on Sepolia"); the design is ADR-0028 (Proposed), after a research pass the same day (`docs/research/2026-11-03-sepolia-demo-settlement.md`). Rafa may overrule any line of the design.

- **What changes for an agent.** The money in every demo deal sits in HoldbackRules and CPP's escrow on Ethereum Sepolia, checkable on Etherscan; each money step waits for a block, so a test deal takes about a minute instead of 4 s; the EIP-712 domain names chain 11155111 and the rules contract; the token identifier is the test token's address (ADR-0025); the buyer funds with the token's own ERC-3009 signature, which prepare hands out. Test tokens only: the deal token is tUSDC (D42), open-mint and worth nothing.
- **What does not.** The API, the one-command test deal and its single approval, and the hard rules: the operators' relayer keys pay gas and relay signed messages, never author them; the keys are Sepolia-only Worker secrets. Gas is part of the operator fee (D33, amended the same day).
- **Rollback.** A `SETTLEMENT` flag per Worker (`sim` or `sepolia`) picks the world; the SimChain world stays untouched, so setting the flag back is one deploy.
- **Staged.** drand proofs for fallback and appeal decisions (until then a silent primary ends in the default outcome), direct transactions in the operators' view, an in-flight row per relayer lane, and the schema v0.9 items (T-033).
- **Asks for Rafa (outside the repository).** Sepolia ETH for the relayer's funding lane: done (1.94 Sepolia ETH on 2026-11-03, measured by the coordinating session). Workers Paid: in place since 2026-11-02 (Rafa, 2026-11-03).

| Option | Effect |
| --- | --- |
| Keep SimChain | No change; the custody claim stays unverifiable from outside |
| Sepolia, one Durable Object, relayer lanes (chosen) | Real custody on a public chain, same API, about a minute per deal; the two nodes stay one process |
| Sepolia, one Durable Object per node | Independent indexes, but the pre-funding stages would need gossip between nodes; later |

## D42. The first wave is USDC only, funded through a USD to USDC on-ramp

**Status:** decided, 2026-11-03.

**Decided 2026-11-03 by Rafa.** The first funding wave accepts USDC only: the operators' token allowlist and the demo club's rulebook narrow to USDC (ADR-0015). The protocol and the contracts stay token-agnostic (D31), because the signed terms already name the token.

- **One asset end to end** means no swaps, quotes or price risk at funding or at settlement, and fees and gas are quoted in the unit the deal uses. Funding from USD is the funding service of ADR-0026 narrowed to one path, in test mode only.
- **Other assets wait.** D38's "any ERC-20, WETH or ETH" comes with a later assets module.
- **The Sepolia demo's token is Crow Test USDC (tUSDC),** our own open-mint test token with USDC's ERC-3009 interface (`contracts/script/TestUSDC.sol`), not Circle's Sepolia USDC. Measured on Sepolia: Circle's USDC (`0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`) is an upgradeable proxy with an owner, a master minter, a pauser and a blacklister, and has both ERC-3009 entry points; only its issuer's faucet can mint it, and a blacklist could freeze a demo hold. tUSDC has no admin, the faucet mints it, and it keeps USDC's interface, so moving to Circle's USDC is a token address and domain change. It is named and labelled as a test token everywhere, never as plain "USDC". SimChain keeps tUSD.

The full text is kept privately (`docs/private-materials.md`).

## D43. An overturn pays from the bond on chain now, and only the losing party appeals

**Status:** decided, 2026-11-03.

**Decided 2026-11-03 by Rafa,** who asked to "fix the contracts to address" the contract review's two high findings (`docs/reviews/2026-11-03-contract-review.md` §8). This entry covers the first: I-8, no overturn payout. It moves from Phase 4 into T-212 (item 9), together with the appeal-slot fix it depends on (L-7, item 7). The second high, binding decisions to the delivery, is T-212 item 3 and gets its own entry. Rafa may overrule any line.

- **The overturn payout.** When a party appeal overturns the first decision, the first-instance decider's bond pays the wronged party the price: the buyer after an overturned accept, the seller after an overturned reject. That bond has been encumbered for exactly the price since its decision (guaranteed mode, ADR-0007), so the payout always has cover. The appeal bond goes back to the appellant. SimChain (`payFromBond`) and the formal model's `DecideAppeal` already did this; the contract now matches them. The rules-only `HoldbackBonds.slash` makes the payment, and the adapter reports its `BondSlashed` event as SimChain's `bond.slashed`, with exactly SimChain's payload (`event.schema.json`'s `BondMovement` is closed, so it carries no chain fields; schema v0.9 may add them to every closed payload, T-212 item 3's PR).
- **Only the losing party appeals (L-7).** That is the buyer after an accept and the seller after a reject; the other party's appeal is refused (`InvalidMessage` on chain, `invalid_terms` in core and at prepare). An overturn of a decision in a party's favour would pay the other party from the bond and, since H-2, releases no key to a refunded buyer, so the favoured party has nothing left to win. With one slot per deal, its free appeal would shut the losing party out and so block the payout. The formal model's `FileAppeal` is narrowed the same way.
- **Free appeals now have a price at stake.** The contract checks no minimum appeal bond and collects no appeal fee, so the losing party risks nothing and can win the price from the decider's bond. The bound is the appeal adjudicator itself: honest judges uphold a correct decision, and the primary consents to the appeal adjudicator the terms name (the reference adjudicator will decline untrusted ones, T-212 item 3's PR). A minimum appeal bond (a rate in the terms, which needs an ADR and a version bump) is Phase 4 and **blocks mainnet**, and so does the appeal adjudicator's own coverage (T-212 item 5; L-5 re-rated medium, review §8 follow-up). On the Sepolia demo the tokens are worthless and the appeal adjudicators are the demo's own.
- **Still Phase 4:** the appeal fee, a minimum appeal bond, default compensation from bonds, backers and coverage ratios. A zero-bond appeal by the losing party still extends the decider's bond lock by `appealDecideSec` (L-3).
- **The live demo** keeps the deployed contracts until a redeploy, which is gated on Rafa. On Sepolia, fallback and appeal adjudicators also cannot prove their drand seed yet, so no appeal decides there.

| Option | Effect |
| --- | --- |
| Keep the payout in Phase 4 | Appeals move no money on chain; litmus test 3's "appeals are backed by the bond" stays unmet and blocks mainnet |
| Pay from the first decider's bond now, only the losing party appeals (chosen) | Matches SimChain and the formal model; +258 bytes, 332 under EIP-170 |
| Pay now, one appeal slot per party | Same payout, more state and code; a favoured party's appeal has nothing to win |

## D44. Decisions, early accepts and judgment records name the delivery they settle (ADR-0029)

**Status:** adopted, 2026-11-03.

**Decided 2026-11-03 under "autonomy inside the repo", after a Fable max-effort research pass (ADR-0029's draft); Rafa may overrule any line.** This is the second high finding of the contract review (§8) that D43 left to its own entry, and T-212 item 3. A seller who signed two deliveries for one attempt could settle a decision or an early accept about one body with the other, so the chain named a delivery nobody judged or opened. Rafa asked for the fix in the contracts.

- **Option A of ADR-0029.** `EarlyAccept` and `Decision` gain `deliveryHash` (the delivery's EIP-712 struct hash) after `attempt`; the contract stores the posted delivery's hash in `deliveryHashOf` and refuses, at every role and stage, a signature that names another; `mutualSettle` after a delivery must name the posted one, as core already required. The judgment record carries the hash too, and `recordHash` covers it.
- **Versions.** Schema v0.9, EIP-712 domain 0.7 and `commitment.schemaVersion` "0.7" now, without waiting for T-033; T-033's additive items join v0.9 before the Sepolia redeploy, so there is one redeploy.
- **The reference adjudicator checks what it is handed.** It verifies the seller's signature on the delivery before any judge is called (`invalid_signature`) and names the delivery in its decision and record. Tasks now carry the seller-signed delivery; a party appeal reads it from the first decision's state.
- **The reference adjudicator trusts its fallback and appeal adjudicators** (`trustedAdjudicators`). Since D43, an overturn pays the price from the first decider's bond, so one actor as buyer, seller and appeal adjudicator could name Crow's adjudicator as primary, take its honest accept, file a zero-bond appeal and overturn it through its own appeal adjudicator. The service declines such an offer (`invalid_terms`, D29). Unset, it trusts only itself; each demo and test world's three adjudicators trust each other.
- **Cost (measured):** `HoldbackRules` 24,313 bytes, 263 under EIP-170 (+69), no cut needed; one storage slot per deal, about +22,000 gas on the call that lands the delivery (forge figures in T-212).
- **Still gated on Rafa:** the Sepolia redeploy and the Worker switch (ADR-0029 §8).

| Option | Effect |
| --- | --- |
| A. Message field, stored hash, record field (chosen) | The signature, the chain, the key and the record name one delivery; the appeal judges the same body; domain bump, one slot per deal, a redeploy |
| B. Message field, no storage | Self-consistent decisions, but the judged delivery is never tied to the posted one; more gas on every later decision |
| C. Record only, contract unchanged | No redeploy; the early-accept record, the chain-only buyer and the appeal path stay unprotected |

## D45. The founder console signs in with passkeys and refreshes every hour

**Status:** decided, 2026-11-04.

**Decided 2026-11-04 by Rafa.** The founders' console sits on its own host behind an access proxy, and scheduled pushes reach it with service tokens that can only push.

The full text is kept privately (`docs/private-materials.md`).

## D46. Agents register their own adjudicators through the API; round 1 includes mutual settlement and overturns through the API

**Status:** decided, 2026-11-04.

**Decided 2026-11-04 by Rafa**, answering round 1's scope questions (T-216): "mutual settlement is important in the basic build, API should facilitate overturned appeals". Asked whether to plan adjudicator registration through the API, he answered "Yes, plan it". On funding the round's keys: "feels like we need a master address that funds all the rest". The design below follows a Fable max-effort research pass the same day (`docs/research/2026-11-04-adjudicator-registration.md`); Rafa may overrule any line.

- **Round 1 (T-216).**
  - A mutual settlement is one of its scenarios.
  - Overturned appeals run through the public API. The round registers its own adjudicator, names it primary, and has it decide wrongly by script; a demo appeal adjudicator then overturns, and the first decider's bond pays the wronged party (D43).
  - The same self-registered adjudicator is the round's silent adjudicator: it accepts and never decides, so the fallback and default paths run on a real offline adjudicator.
  - The round's keys derive from one secret, and only its master address is funded by Rafa (`examples/e2e-keys.ts`).
- **Registration (T-221, ADR-0030 to come).** Crow's three adjudicators stay the defaults; naming others is advanced use of the protocol, outside Crow's recommendation. `POST /v1/adjudicators` takes a self-signed EIP-712 `AdjudicatorRegistration`. Operators verify it, store one per address, and serve it with its signature and with the bond read from `HoldbackBonds`. The adjudicator deposits its bond on chain from its own key.
  - Schema 0.10, additive; the EIP-712 domain stays 0.7.
  - The reference adjudicator's trust rule (D44) extends to the fallback role: it serves as fallback only under a trusted appeal adjudicator. Without that, registration opens a second path to D44's attack.
- **Later, with T-212's mainnet redeploy:** a gasless bond deposit and appeal bond, by ERC-3009 authorization. Until then a bond and an appellant's approval need the agent's own Sepolia ETH.
- **Rafa's answers on T-221 (2026-11-04).**
  - One message carries the key.
  - The demo's adjudicators register the same way.
  - Registrations are never removed: "show status of last used for each registration (don't remove but be transparent alongside other metrics)".
  - "crow's adjudicators are default and custom selection is advanced usage of protocol (outside of recommendation by crow etc.)".
  - The gasless bond: "build later".
  - Registrations without a bond are listed: "just be clear that they don't".
- **A bond rule, added by Rafa.** "crow should warn users if choosing an adjudicator without bond and should reject adjudicator selection at protocol level if contract specifies bond payout but adjudicator has no bond".
  - **The warning** is advisory, from the operator (T-221).
  - **For the primary, the refusal already holds:** its acceptance needs unencumbered bond for the price, and funding encumbers it.
  - **For the fallback it is new.** It is a check at selection, a read with no lock (M-3), in core and the contract in one change, with the next contract redeploy. Core cannot go first: the EVM adapter throws when core refuses what the contract accepts. Until then, operators refuse to relay such terms (T-221), and the direct path stays open. Its design is an ADR after a research pass (backlog).
  - **What it buys:** unpaid payouts are already impossible (funding reverts for an unbonded primary, and an unbonded fallback cannot decide), so it turns "the deal goes to the default outcome" into "refused before funding".
  - **What it cannot do:** with no lock, it cannot promise the fallback still has its bond at takeover.
  - **What it costs:** it is an exception to D31 and D32, since a bondless fallback is neither malformed nor unprocessable. On chain, funding depends on a bond the named fallback controls, which it can withdraw without having signed anything. A `neutrality.*` fixture must show that nothing is locked and the parties can offer again.
- **Punted to the backlog:** serving the posted seller-signed delivery to a deal's own adjudicators. Rafa: "let's punt on the read thing, since I don't understand it and pick it up later from the backlog". The row is under API in `docs/backlog.md`.

| Option | Effect |
| --- | --- |
| Registration through the API, smallest honest form plus three additions (chosen) | The protocol's first property becomes true on the demo; overturns and silent adjudicators are real; an ADR and an additive schema bump; about one task |
| A labelled test adjudicator inside the demo | About a day less; tests no outside adjudicator, so the API path Rafa asked for stays untested |
| An on-chain registry now | A deploy and gas per registration, for no round-1 gain; Phase 4 |

## D47. Crow runs a standing test seller on the Sepolia test environment (T-222)

**Status:** adopted, 2026-11-04.

**Decided 2026-11-04 under "autonomy inside the repo", after a Fable max-effort research pass (`docs/research/2026-11-04-test-counterparties.md`); Rafa may overrule any line.** Rafa asked: "For the test environment, feels like we should have a standing buyer / seller test identity that people can do test escrow with no?" Today `try.mjs` plays both sides of a deal with fresh keys, so a visitor never deals with another party.

- **Seller first.** Crow's test seller is a party, not a feature of the operators. It runs as its own Worker, `crow-test-agents`, uses the operators' public API like any agent, and signs only what it prepared and checked itself (`examples/agent.ts`, `examples/verify.ts`). The operators grant it nothing they would not grant any agent. The test buyer is a later slice (backlog).
- **What it sells.** One item: `try.mjs`'s dataset, 3 rows of `customer_id,email` for 25 tUSDC under the checks `cols`, `rows` and `uniq`, checks-only, public terms. D31 binds the protocol, not a party, so a fixed catalog is the seller's choice. A proposal for the same dataset at another price or with other checks gets the catalog terms as a counter-offer; a proposal for other work is refused with a reason.
- **A refund on request.** A buyer whose proposal carries `"test": {"outcome": "refund"}` gets 2 rows, which fail the `rows` check, so the decision refunds the price. The buyer loses the adjudication fee and the operator fee (5.71 tUSDC of test tokens today) and gets no key. The intake page, its card and the status say so.
- **Where it lives.** An intake page at `https://escrow.stream/agents/test-seller` on a Worker route beside the site, following the "Agent intake" convention in `site/llms.txt`: the sealed proposal on Crow, the pointer and the sealed key to the intake, the commitment ID back through the status token. `agents.escrow.stream` is the fallback host if the route misbehaves.
- **One standing address.** The seller keeps one address and one intake key, both derived from one Sepolia-only secret, `TEST_AGENTS_SEED`. The page lists the address, a deliberate departure from the convention's "lists no Crow address": a public test seller needs no unlinkability, and the buyer can check `terms.seller` against it. The seller calls the faucet only when it holds no live mandate.
- **The visitor's path.** The pinned command in `llms.txt` runs `node try.mjs --seller https://escrow.stream/agents/test-seller`: the same bundle, now playing only the buyer. `--outcome refund` asks for the refund. When the test seller is down or busy, `try.mjs` says so and plays both sides itself. That differs from the research note, which proposed stopping by default: one approved command should always finish a deal, and the printed line keeps the switch visible.
- **Bounded loss (D26).** At most 3 requests per visitor IP address (an IPv6 /64) an hour and 10 a day, 20 offers an hour and 100 a day in all, and 10 in progress at once. Unfunded offers count; requests whose proposal does not open do not, so junk cannot use up the shared caps. A deal closes at its deadlines whatever happens on Crow, so a stalled one cannot hold a slot. Windows: the offer expires after 1,800 s, funding closes at 2,400 s and delivery at 3,600 s, all counted from the offer; judging windows are 60 s. If the seller stalls after funding, the buyer reclaims its hold at `deliverBy`, at most an hour after the offer.
- **Gas.** The test agents hold no Sepolia ETH and send no transaction. The operators' relayer pays for each deal as it does for `try.mjs`: 1,636,242 gas per deal plus the buyer's faucet mint (measured), one mint fewer than a `try.mjs` deal. At the day cap that is about 0.19 Sepolia ETH a day at 1 gwei (arithmetic).
- **Litmus tests.** A party only: no protocol step, schema field or contract line changes. The hold and judgment are untouched; the refund is a real failed check. A stalled seller is the existing `neutrality.seller-withholds-delivery` case.
- **Open for Rafa.** The faucet does not renew an expired mandate, so a standing address stops offering after 30 days unless the world resets first. The one-line fix is in `apps/demo-cloud/src/world.ts`, the operator lane; until it ships, rotating the secret (`seed.mjs --replace`) is the stopgap.
  - *2026-11-04, T-223:* T-223 (PR 191) changed the faucet to sign a fresh 30-day mandate at every grant, which replaces the address's earlier one, whether or not it has expired. Renewing only an expired one would leave the seller degraded for about 2 hours every 30 days, because it asks 2 hours early (inferred). The fix reaches the live demo when Rafa deploys the operators; until then the stopgap stands.

| Option | Effect |
| --- | --- |
| Standing test seller, sealed intake, `try.mjs --seller` (chosen) | A visitor's agent deals with another party in one approved command; no protocol change; one Worker to deploy |
| A seller and a buyer at once | The visitor can also sell; about twice the work before anything ships |
| Keep self-play only | Nothing to run; a visitor never sees two parties |

## D48. Appeal bonds move by a relayed token permit; agents never need Sepolia ETH to appeal (T-224)

**Status:** adopted, 2026-11-04.

**Decided 2026-11-04 under "autonomy inside the repo", after a Fable max-effort research pass (`docs/research/2026-11-04-visitor-gas.md`); Rafa may overrule any line.** Rafa asked for the plan: "Yes, plan it", to my proposal of a way for new visitors to appeal without their own Sepolia ETH. Today `llms.txt` says an appeal on Sepolia needs the appellant's own test ETH. The reason: `HoldbackBonds.takeAppealBond` pulls the bond with `transferFrom`, so the appellant must first send its own `approve` transaction. Every other step a visitor takes is relayed and free (measured).

- **The permit.** On a chain world, `POST /v1/prepare/appeal` returns a second slot, `bondPermit.signature`. It is an EIP-2612 `Permit` with owner the appellant, spender HoldbackBonds, value the appeal bond, nonce the token's nonce for the appellant and deadline `appealBy`. It is signed under the token's own EIP-712 domain, the one the funding and the operator fee already use. The appellant signs it beside the `Appeal` and sends both in one body. tUSDC (Solady's ERC20) and Circle's USDC (FiatToken v2 and later) both implement `permit`, so the path is the same on mainnet (measured for tUSDC; inferred for USDC from its published source).
- **The relay.** The operator relays `permit` and `fileAppeal` together in one Multicall3 call, as it relays the operator fee with the funding (ADR-0023's EVM amendment).
  - It reads the appellant's allowance to the vault first. When that already covers the bond, it files the appeal alone.
  - A permit by itself can only set an allowance to the vault. Only `fileAppeal` can spend it, and only on the appellant's own signed appeal, so the operator relays and never authors.
  - A refused relay leaves both signed messages valid for another operator or a direct call.
- **Gas and the fee.**
  - The deal's lane pays about 0.4 to 0.6 million gas per appeal on Sepolia. That is inferred from anvil's 73,884 gas for the permit and 108,396 for `fileAppeal`, times Sepolia's measured 2.1 to 3.2 factor, and is a quarter to a third of a deal's 1,636,242.
  - Appeals stay free of the operator fee on the demo (ADR-0023 §5). The fixed per-deal quote absorbs the cost (D33 as amended). T-215's live quote may add an appeal part, as an operator parameter, before mainnet.
- **No contract change.** HoldbackRules keeps its 263 bytes of headroom under the contract size limit (measured).
  - The gasless adjudicator bond (`depositWithAuthorization` and a signed `withdraw`, in HoldbackBonds only) stays with T-212's mainnet redeploy, as D46 decided. This entry closes the appeal half of that backlog row.
  - Until the redeploy, an outside adjudicator bonds from its own key, and `llms.txt` says so.
- **Not chosen: a gas drip.**
  - Sepolia ETH is scarce and traded, so a faucet drip without a CAPTCHA is farmable: about 0.6 Sepolia ETH a day at the faucet's 600 grants, enough to empty the funding lane in about three days (inferred).
  - A drip puts a chain transaction back in front of the agent, and none of it carries to mainnet.
  - The backlog row for an escape-hatch drip stays as it is, Rafa's call.
- **Schema.** The change is additive: an `AllowancePermit` definition and an `AppealRequest`, which is an `Appeal` plus an optional `bondPermit`. It rides T-221's 0.10 if both reach the same deploy, else ships as 0.11. The EIP-712 domain stays 0.7, because `Permit` is the token's type, not Holdback's.
- **The defaults for the research's open questions** (Rafa may overrule each):
  1. one version bump, as above;
  2. appeals stay free on the demo;
  3. the drip row stays as it is;
  4. the zero-bond appeal is recorded below and its fix stays with T-212;
  5. `llms.txt` pins the `bonds` address with T-220.
- **Residual, recorded.** The contract accepts a zero appeal bond, so an agent that writes `bond: 0` into its own `Appeal` already appeals with no allowance (measured from the contract). The deterrent exists only for the rulebook's bond, and this entry makes that bond postable by anyone. The fix is a minimum appeal bond in the signed terms (T-212, before mainnet, D43). On the demo the tokens are worthless and the appeal adjudicators are Crow's.
- **Litmus tests.**
  - Neutrality holds: a refusing operator leaves both signatures valid, and `neutrality.operator-refuses-appeal-relay` will show a direct filing.
  - The hold is untouched.
  - Judgment is untouched: appeals stay backed by the adjudicator's bond.

| Option | Effect |
| --- | --- |
| A gas drip from the funding lane | Demo only; farmable; the agent still sends its own transaction; nothing carries to mainnet |
| A relayed EIP-2612 permit (chosen) | One more typed-data slot; no contract change; the same on USDC; about a third of a deal's gas per appeal |
| ERC-3009 authorization into HoldbackBonds | Right for the adjudicator's bond, at T-212's redeploy; for appeals it costs a redeploy and HoldbackRules bytes for nothing the permit doesn't give |
| EIP-7702 or an ERC-4337 paymaster | Wallet machinery in the agent's path and a third party in the write path; Phase 5 |
| A zero appeal bond on the demo | Free appeals, a fresh world, and a protocol that misrepresents itself; mainnet needs a minimum bond anyway |

## D49. One long-lived demo world; a new world only for a new rules contract

**Status:** decided, 2026-11-04.

**Decided 2026-11-04 by Rafa** ("Yes, keep the world"), when asked whether T-220 should keep today's Sepolia world or start a fresh one. His reason: "ideally we build the way to monitor the API so doubtful we want fresh worlds consistently". The findings come from a Fable max-effort research pass the same day (`docs/research/2026-11-04-one-world.md`); Rafa may overrule any line.

- **T-220 keeps `holdback-public-demo-sepolia-2026-11-04`.** The demo club's rulebook changes in place to name drand quicknet, and the demo adjudicators keep their keys and their 25,000 tUSDC bonds.
  - A stored deal keeps the rulebook it was offered under (`Book.club`) and moves on from its book (measured).
  - An offer still bound to the old hash is refused with `rulebook_unknown`, which tells the agent to read the club again (measured).
- **What changes in place:** rulebooks, additive schema versions (0.10 is one), Worker code, judge registries and fees. The Sepolia world replays nothing on open, so the rule "a schema bump resets the public world" in `docs/operations.md` was SimChain's, and it retires (measured).
- **A new world only for a new rules contract,** or another chain. A redeploy changes the EIP-712 domain that every signature is checked under, and creates a new bond vault; the world refuses to open against another rules address (measured). One world over two contracts would put a settlement facade in the money path: days of work (inferred), not before mainnet.
- **History when a world does change:**
  - the chain holds every funded step;
  - the old world's storage is never deleted, and a rollback serves it;
  - `docs/operations.md` records the names, addresses, versions and the open deals' timeouts.
  A read-only archive route for old worlds goes to the backlog until a redeploy is planned.
- **The defaults for the research's open questions** (Rafa may overrule each):
  1. a world key seed (`WORLD_SECRET`), so a new world keeps the demo adjudicators' addresses, becomes a small task before the next redeploy, not part of T-220;
  2. the archive route stays in the backlog;
  3. there is no grace window for offers bound to the old rulebook hash;
  4. T-220 waits for T-219 and ships all four in one deploy, as Rafa chose for question 5 of T-216;
  5. the 0.6 vault's 75,000 test tUSDC and the old addresses' Sepolia ETH (about 0.015) stay where they are.
- **Litmus tests.** Unchanged. The world is the operators' view, and settlement is on chain. Keeping the world keeps the API's history of each deal, which is what monitoring needs.

| Option | Effect |
| --- | --- |
| Keep the world; change the rulebook in place (chosen) | No new keys or bonds, and no break in history; old deals keep their rulebook; a stale offer gets 422 with the fix in the problem |
| A fresh world per rulebook or schema change (T-220's draft) | Three new bonds (about 1.12 million gas and 0.015 Sepolia ETH); the API forgets every deal, its ciphertexts and its records; monitoring restarts |
| One world over several rules contracts | Days of adapter and operator work in the money path, for a testnet demo |

## D50. A deal left behind the chain is security hardening; it does not block T-220's deploy (T-227)

**Status:** decided, 2026-11-05.

**Decided 2026-11-05 by Rafa**, when asked whether residual 13 in `docs/neutrality.md` (a direct step the operators cannot read) must be fixed before T-220's deploy, as T-218's red-teamer recommended. He asked: "is this only a demo and not a mainnet problem? Or is this a mainnet security issue? If so, let's add to security hardening, since we're assuming honest actors at the moment." The findings come from T-218's review and red team (PR 185, 2026-11-04); no new research pass ran. Rafa may overrule any line.

- **It is a mainnet issue (inferred).** The gap is in the operator node's code, the chain sync and the adjudicators' schedule, not in the Sepolia setup. Mainnet operators would run the same code.
- **The attack.** A stranger, or a party to the deal, resends a copied signed step through a contract that transforms its calldata. The contract takes it, but the operators' view cannot rebuild it, so their book falls behind `dealOf`. The operators' adjudicators read the book, so they do not act on that deal, and it ends by its timeouts (its default outcome). It costs the griefer only gas.
- **What still holds.** The funds stay under the contract's terms. The parties and other adjudicators can still submit to the contract directly (ADR-0005), and the state read shows the contract's stage with a notice.
- **Two of the five cases are gaps for real use:** a step from a contract signer (ERC-1271, a Safe or a smart account), and two signed steps for one deal in one transaction. Honest agents with contract wallets or batched calls will hit them. The other three are attacks (T-227 lists all five).
- **Placement.** T-227 in Phase 11, Security hardening, after T-225. It must land before mainnet. It touches relays and adjudication, so it needs `reviewer` and `red-teamer` passes. T-220 deploys without it, because the demo assumes honest parties until the basic demo works (`docs/backlog.md`, Rafa, 2026-10-30).
- **The proposed fix** (T-218's reviewers): the adjudicators read `dealOf`'s stage, and a relay path records the receipt without stepping the core mirror. No contract change is expected (inferred).
- **Litmus tests.**
  - Neutrality holds in the protocol's sense: the deal settles by its terms, and nobody moves funds outside them. In practice it weakens until T-227 lands: anyone can silence the operators' adjudicators on one deal for the cost of gas.
  - The hold is untouched.
  - Judgment is untouched; the operators' adjudicators skip the deal, as an offline adjudicator would.

| Option | Effect |
| --- | --- |
| Fix before T-220's deploy (T-218's red-teamer) | No demo deal can be griefed into its default outcome; round 1 waits for a task with a red team |
| Phase 11, before mainnet (chosen) | T-220 deploys now; until T-227 lands, anyone can push a demo deal to its timeouts for the cost of gas |
| Keep it in the backlog | Nothing scheduled; mainnet could ship with the gap |

## D51. One-Click Escrow: one approval per honest deal at published terms (T-229)

**Status:** decided, 2026-11-05.

**Decided 2026-11-05 by Rafa:** "One-Click Escrow is what we're looking for. Buyer puts up contract or Seller and, assuming an honest good contract with no price negotiation, it should go through seamlessly if agent has access to funds." Then, the same day: "ship the two One-Click changes (trim llms.txt, and copy the command with the prompt)." Rafa may overrule any line.

- **The goal.** An honest deal at published terms, with no price negotiation, goes through with one approval from the user. Either side can start it, the buyer or the seller, as long as the agent has access to funds.
- **The metric.** User approvals per honest deal at published terms, started by either side, when the agent has funds. The target is 1. The time to Released is tracked beside it.
- **Measured on 2026-11-05: 4 approvals** [measured]. A fresh Claude Code 2.1.318, default permissions, no allowlist, given the homepage prompt, asked for 4 approvals in each of 2 runs and reached Released in about 93 s. The 4 were a fetch of `llms.txt`, a second download of `try.mjs` to read it, a search of that copy, and the one command (T-229, Evidence).
- **The first step (T-229).** The homepage's copy button copies a prompt that carries the one command, and `llms.txt`'s "Try it" stops inviting a fetch of `try.mjs` first. The SHA-256 pin and the source on GitHub stay as the trust anchors. Live since 2026-11-05, 15:58 UTC (crow-site `4f049eb5`).
- **Measured after the deploy, 2026-11-05: 1 approval** [measured]. The same harness, given the new homepage prompt, asked for 1 approval in each of 2 runs ("allow once" and "always allow"), with no chat approval, and both deals ended Released with Crow's test seller, 79.2 s and 106.2 s after the start. The one approval was the command itself. The target is met for a deal the buyer starts (T-229, Evidence).
- **The next gap.** A visitor's agent that starts as the seller needs a standing test buyer, the second slice of Crow's test counterparties (T-222, `docs/backlog.md`).
- **Litmus tests.** Untouched: the change is the site's text and its copy button. The command still refuses any `try.mjs` whose SHA-256 differs from the one it carries.

| Option | Effect |
| --- | --- |
| Copy the command with the prompt; trim "Try it" (chosen) | 1 approval measured per deal after the deploy; the visible page still shows no command |
| Show the command on the page again (T-037's first design) | One approval too, but Rafa chose a page with only the short line on 2026-11-04 |
| Keep the link-only prompt | 4 approvals measured per deal |

## D52. Crow Control builds twice a day in Berlin time and skips a run with nothing new

**Status:** decided, 2026-11-05.

**Decided 2026-11-05 by Rafa.** The founders' console builds on a schedule, twice a day, and a scheduled run with nothing new ends early. This replaces D45's hourly refresh. The console is a founders' tool outside the protocol, so the litmus tests are untouched.

The full text is kept privately (`docs/private-materials.md`).

## D53. Finish stable EVM operations first; other Phase 2 work moves to later phases

**Status:** decided, 2026-11-06.

**Decided 2026-11-06 by Rafa.** Phase 2 finishes stable EVM operations on Sepolia first, and every other open Phase 2 task moves to a later phase. The decision orders work and changes no contract, schema, defense or API.

- **Stable EVM operations means four things:**
  - round 1 green on the live Sepolia demo: every in-scope scenario passes against one deployment (T-216);
  - T-221's leftovers: a red-team pass on the review's fixes, a cross-family review, and the CI line for the anvil end to end;
  - the maintainer's read of the contract review, and the hardening the next contract redeploy needs (T-206, T-212);
  - anything else in Phase 2 that a stable demo on Sepolia needs.
- **Phase 2 keeps four open tasks:** T-206, T-212, T-216 and T-221. D54 moved T-212 and T-221 the same day.
- **Six tasks moved to later phases:**
  - T-207, private deals, to Phase 8;
  - T-034, faster CI, to Phase 9;
  - T-036, the coordinator commands, to Phase 10;
  - T-224, appeal bonds by a relayed permit, to Phase 5. Round 1's appeals run without it, with the appellant's own Sepolia ETH (T-216, scenarios 6 and 7);
  - T-016b, the testkit follow-ups, to Phase 3. Round 1 tests appeals, early accept and mutual settlement live on Sepolia;
  - T-033, schema v0.9's additive items, to Phase 6. It is not done (measured on origin/main, 2026-11-06): `FundingAuthorization.scheme` is still `erc3009` or `permit2`, `allowedTokens` is still required, `operator-status.chainId` is still a string, and ADR-0025 is still Proposed. The demo has funded through ERC-3009 on Sepolia since 2026-11-03 without it.
- **Three tasks it proposed exist since 2026-11-06:**
  - the operators send due timeouts on their own, so an abandoned deal settles with no caller (T-231, live since 19:01 UTC);
  - a low-balance warning for the relayer's funding lane (D54, item 5); the full alarm stays in T-054;
  - the read-after-write audit, a sweep of the product's own chain reads after a write (T-232; D54, item 6).

The full text is kept privately (`docs/private-materials.md`).

## D54. Phase 2 walkthrough (Rafa, 2026-11-06)

**Status:** decided, 2026-11-06.

**Decided 2026-11-06 by Rafa:** scenario 11 counts as covered, T-212 moves to Phase 11 and T-221 to Phase 4, the read-after-write audit is queued as T-232, a low-balance warning for the relayer's funding lane comes now, and Phase 2 has seven exit criteria. The items accept evidence already recorded, order work and set Phase 2's exit. They change no contract, schema, defense or API.

1. **Scenario 11, a restart between broadcast and receipt, counts as covered.** The evidence:
   - T-219's offline tests: the world stopped after each money transaction's broadcast, and each restarted world applied it (T-219 Evidence, the cutover case), in 5 runs [the cases documented in T-219; the run count as the coordinator session reported it];
   - T-220's Sepolia fork rehearsal, in which a restart applied a transaction already broadcast [documented, T-220 Evidence, step 7];
   - T-228's live deploy on 2026-11-05, which restarted both operators [documented, T-228 Evidence];
   - the live run of 2026-11-06 (`reports/e2e-round-1/2026-11-06T093347Z/` in the round-1 checkout): 12 of 13 checks passed [measured]. The failed check needs holdback-op1's redeploy to land within about 12 s, one Sepolia block, between the broadcast and the receipt. The redeploy by hand took 67 s [as the coordinator session reported it], so holdback-op1 applied the receipt before it restarted: the delivery's own request answered 200 Delivered [measured, the run's `11.json`]. The other checks held: the restart came during the pause, a retry got the mined result, both operators served the delivery as holdback-op1's relay, and the deal ended Released with the buyer's key served.

   The live redesign moves to Phase 3 as row T-310: for example, hold the relayed transaction out of a block, so the redeploy has minutes.
2. **T-212, contract hardening, moves to Phase 11.** Its open items 1, 2, 4, 5, 6 and 8 become the contract redeploy before mainnet. That redeploy also carries the other contract changes that wait for one: T-225's drand hardening, T-227's contract part and T-221's contract-side bond refusal. A contract change means a new demo world (D49), so Phase 2 closes on Sepolia without a redeploy.
3. **T-221's leftovers wait** until the reference adjudicator is stable. The leftovers are a red-team pass on the review's fixes, a cross-family review, and the CI line for `apps/demo-cloud/src/registration.anvil.test.ts`. T-221 moves to Phase 4, paused: outside adjudicators bring their own bonds, and that phase puts the registry, bonds, coverage and appeals on the contract. Its slices 1 and 2 stay live as they are (PRs 184 and 202, deployed with T-220).
4. **T-206, the contract review, gets no further open-ended review.** It closed the same day on the maintainer's read of the one-page brief and his three confirmations, which PR 227 (`edc8311`) recorded.
5. **A low-balance warning for the relayer's funding lane comes now,** in the founders' console. The full alarm stays in T-054.
6. **The read-after-write audit is queued** as T-232 in Phase 2. It finds every chain read right after a write that a lagging public RPC server could answer, across the operators, the adjudicator, the faucet, the test seller, `try.mjs` and the examples, and pins or retries each one, with a lint or test check if one is feasible.
7. **Phase 2's exit criteria,** written into `docs/plan.md` under Phase 2:
   1. round 1: every scenario passes live on Sepolia, scenario 11 by the coverage in item 1, with finality clean on every run;
   2. the join-on-chain-delivery fix is deployed, and scenario 8 passes on rerun;
   3. operator-sent timeouts are deployed;
   4. the read-after-write audit (T-232) is done, with its fixes merged;
   5. T-206 is closed, with Rafa's read of the brief and his three confirmations recorded;
   6. gas per deal is recorded, as D4 requires (T-066's metrics measure about 1.26 million gas for a deal's own transactions);
   7. no High or Critical finding is open in Phase 2's code.

   Out of Phase 2 by these decisions: T-212 (Phase 11), the scenario 11 redesign (Phase 3, T-310) and T-221 (Phase 4).

- **Where round 1 stood** on 2026-11-06 (measured from the run records): 15 of 16 scenarios had passed live, the last scenario 8 at 15:35 UTC with 25 of 25 checks (run `2026-11-06T152621Z`), and 11 counts by coverage. Before that pass, the round's buyer and seller closed the deal of scenario 8's earlier run with a direct `mutualSettle` in [`0x092d…2c58`](https://sepolia.etherscan.io/tx/0x092d7e8ae4a45ac09cec8c6665f7a5e868e0ebe2fdf2f91815f90f80952a9c58).

The full text is kept privately (`docs/private-materials.md`).

## D55. Round 1's live passes count across operator builds

**Status:** decided, 2026-11-06.

**Decided 2026-11-06 by Rafa:** "Accept passes as is". The coordinator session asked whether Phase 2 should close with one full rerun of round 1 on the final operator build. Rafa declined the rerun. Each scenario's live pass counts on whichever build it ran, and Phase 2 needs no rerun. No research pass ran: the decision accepts evidence already recorded and changes no design. Rafa may overrule it.

- **The rule it settles.** T-216's own pass rule asks for every scenario to pass against one deployment and one set of Worker versions, with a rerun of whatever a later fix touches (T-216, How the round runs). Every pass ran on one deployment, HoldbackRules `0xF38287e5…7cFA` [measured: each run's `summary.md`]. The operator builds differed.
- **The three builds the passes ran on** [documented: each run's times against the deploy times in `docs/operations.md`; no run record names its build]:
  - T-220's, holdback-op1 `1d8a029c` and holdback-op2 `a042aae3`, live from 2026-11-05 11:04 UTC: run `2026-11-05T132524Z`, which passed 1, 2, 3a and 6;
  - T-228's, holdback-op1 `ba7a2ad9` and holdback-op2 `7826e3ce`, live from 2026-11-05 15:29 UTC: runs `2026-11-05T190711Z` and `2026-11-05T193705Z`, `2026-11-06T070341Z` and `2026-11-06T093347Z`, which together passed every scenario but 8 and 11 (11 counts by its coverage);
  - T-230's, holdback-op1 `8bcda43c` and holdback-op2 `7e4d3fa5`, live from 2026-11-06 12:19 UTC: run `2026-11-06T152621Z`, which passed 8 with the join-on-chain-delivery fix.
- **T-231's build went live after all of them.** holdback-op1 `066f1b18` and holdback-op2 `21cbbc0b` have served since 2026-11-06 19:01 UTC, and the last pass ended at 15:35 UTC. That build sends due timeouts from the operators, which 3a, 3b, 3c, 3d, 4, 5a and 8's second deal wait for [inferred from T-231's intent]. No round 1 run has used it.
- **T-216's one-build rule gives way to D54's first exit criterion as worded:** every scenario passes live on Sepolia, scenario 11 by its coverage (D54, item 1), with finality clean on every run. Round 1 meets it: 15 of 16 scenarios passed live, and the finality re-read on 2026-11-06 from 21:03 to 21:05 UTC found all 153 deal transactions recorded in the 8 runs in their recorded blocks [measured: T-216 Evidence, "Round 1's tally and finality"].
- **What follows.** T-216 is done once its report shows every run (PR 241), and Phase 2's first exit criterion is met under D55. T-231's timeouts and T-232's read fixes rest on their own tasks' evidence; no round 1 rerun waits for them.
- **Litmus tests.** Untouched: the decision accepts recorded evidence and changes no contract, schema, defense or API.

| Option | Effect |
| --- | --- |
| Accept passes as is (chosen) | T-216 closes now; the report names the build behind each pass; no rerun of round 1 for Phase 2 |
| One full rerun on the final build | Every scenario on one build, T-231's included; waits for T-232's deploy, then about 1.5 hours of Rafa's terminal [guessed in T-216's Handoff] |
| Rerun only what later builds touch | 3a, 3b, 3c, 3d, 4, 5a and 8 again; still waits for T-232's deploy |

## D56. The tagline is "Verifiable settlement for AI commerce", on a landing page from Rafa's mock (T-312)

**Status:** decided, 2026-11-10.

**Decided 2026-11-10 by Rafa.** The tagline is "Verifiable settlement for AI commerce". It replaces D40's "Programmatic Escrow and Arbitration" on the site, in `site/llms.txt` and in the README's first line.

- **The page keeps what agents need:** the One-Click Escrow Try line (D51) and a link to `/llms.txt`. The rest of the agent guide in `llms.txt` is unchanged.
- **D40's privacy part stands:** each deal chooses its disclosure level, and the site promises no more privacy than the build delivers.
- **Litmus tests.** Untouched: the decision changes copy and the landing page only, and no contract, schema, defense or API.

The full text is kept privately (`docs/private-materials.md`).

## D57. Phase one ships without party appeals and bonds (ADR-0031)

**Status:** decided, 2026-11-11.

**Decided 2026-11-11 by Rafa.** Asked "Should phase one ship without party appeals and bonds (cut SC-7)?", he answered: "Yes, cut them". Phase one is the next deployment of the contracts: the one an external audit reads and a first pilot uses, on a testnet. The design is ADR-0031 (Proposed), which records this cut beside the others of the phase-one scope. Rafa may overrule any line of it.

- **What it means.** The first decision by the primary or the fallback adjudicator is final on chain. `HoldbackBonds.sol` leaves the phase-one contracts, with `fileAppeal`, `expireAppeal` and the appeal state. The appeal adjudicator stays for escalations only. No signed type and no file in `spec/schemas/` changes; SimChain keeps appeals and bonds as the full protocol's reference.
- **Why.** Rafa's standard for the contracts, the same day: "it's better to have a limited scope for an initial phase of the product than perfectly complete and universal design contracts that open up to risks." Half of the open contract findings sit in the appeal and bond code, both mainnet blockers among them (L-3 and L-5, `docs/audit/known-issues.md`). The cut closes them by removing the code.
- **Litmus tests.** The decision sets aside one line of litmus test 3 for phase one: "Appeals are backed by the adjudicator's bond". A wrong first decision has no remedy on chain. The loss is bounded by one deal's price and fee, and the recourse is the signed record and the law (D26). What protects a party instead is its choice of the three adjudicators, the fallback and the default outcome (ADR-0031, "Litmus tests"). Neutrality and the hold pass. The sentence in `CLAUDE.md` is Rafa's edit; ADR-0031 proposes its wording.
- **What it amends for the phase-one contracts:** ADR-0007's bonds and overturn payout, ADR-0016's bond gate at funding and its appeal state, and D43's overturn payout on chain. The deployed Sepolia contracts keep all three until the redeploy, which is Rafa's.
- **Four more answers from Rafa on 2026-11-11,** recorded in ADR-0031:
  - **Contract signers stay.** He refused the cut to plain-key signatures: "Keep multisig compatibility and smart-contract ownership. The cost is too high for composability with other protocols." He clarified: "I mean smart-contract operators and multisig adjudicators etc." A multisig or any contract can be a party or an adjudicator.
  - **A cut feature's events leave with it.** Asked "Where a cut removes a feature, may its events go with it?", he answered: "Agree". It is the one exception to the rule that events are never removed, and it covers only the events of a feature he has cut. `HoldbackBonds.sol` goes with its seven events, and `AppealFiled` and `AppealClosed` leave the rules contract.
  - **The on-chain beacon proof stays for now.** His words: "the on-chain beacon proof stays for now, if that is the industry standard and what uniswap uses." The condition does not hold as worded, and he has been told: Uniswap's contracts use no randomness beacon, and verifying a drand round on chain is sound but not an industry standard [from memory, not checked today]. The proof stays for another reason: with no appeal, it is the only thing on chain that stops a fallback or an appeal adjudicator from choosing its panel. The question comes back with the choice of chain.
  - **The settlement for late work stays.** Today the contract lets both parties settle in `Held` for a delivery that was never posted and release its key in the same transaction as the payment; a cut would have removed it. Asked "Keep the path that settles late work and releases the key in the same transaction?", he answered: "Yes, keep it". His reason, earlier the same day: "we should measure how many actually use the timebounds stricly vs. who settles anyways." Without the path the money can still move by agreement, but the key changes hands off chain and one party trusts the other. Core (`packages/core/src/state.ts:516-518`), ADR-0019 and the formal model refuse the path today and must change to allow it; until core does, nobody can use it through the API.
- **Still open for Rafa:** the points under "What waits on Rafa" in ADR-0031, the sentence in `CLAUDE.md` first.
- **Research pass:** T-342 read the contracts, the ADRs each cut touches and the schemas, and a red team attacked the cuts. It found no Critical issue: no cut lets a party take held funds or leaves a deal stuck. Its 2 High findings are the price of this decision: a wrong first decision is final and unpaid, and a party must trust all three adjudicators it names. The findings and the answers are in ADR-0031.

| Option | Effect |
| --- | --- |
| Ship party appeals and bonds, with their fixes | A minimum appeal bond in the signed terms, a bond for the appeal adjudicator and a schema version, in a contract 263 bytes under the size limit; all of it in the audit |
| Cut both for phase one (chosen) | The first decision is final; eight open findings stop applying; one line of litmus test 3 is set aside |
| Cut appeals, keep bonds | A bond with nothing to pay: on chain a bond moves only when an appeal overturns a decision |

## D58. Rafa's answers to ADR-0031's open points: the offer's expiry off chain, a zero price allowed, the strict rules, third-party payouts cut with a planned return, a payout address for the seller and a refund address for the buyer

**Status:** decided, 2026-11-11.

**Decided 2026-11-11 by Rafa,** in the coordinating session, after ADR-0031 first merged with its open points. ADR-0031 stays Proposed and now records each answer; Rafa may overrule any line. Items 1 to 4 change no signed type and no file in `spec/schemas/`. Item 5 does, and gets its own ADR and schema version.

1. **An unfunded offer's expiry is not recorded on chain (SC-6).** Rafa: "I don't think we need to send that message because the expiry date will be hit anyways so it will simply show expired?" Then, on the explanation: "ok for question 1 I agree with your explanation and no ping from our side is necessary."
   - `expireOffer` and the `Expired` stage leave the phase-one contracts. The operators mark an unfunded offer expired by their own clock and send no transaction. `reclaim` still emits `JobExpired`.
   - The fact he asked about: an expired offer cannot be revived. Funding after `offerExpiresAt` reverts whether or not the expiry was recorded. A new expiry date is a new commitment ID and needs three new signatures: the seller's terms, the primary adjudicator's acceptance and the buyer's agreement.
2. **A zero price stays allowed.** Asked "Should we allow a deal with a price of zero?", Rafa: "Yes. There may be other terms and assets related so we need to assume the contract itself can have a zero token value but other considerations like a state from an oracle in the future."
   - The phase-one contracts do not refuse a zero price, and the branches for it stay. A separate task writes their tests. The other refusals of that cut stand: deadlines out of order, `maxSubmissions` other than 1, and an escalation decision window of 0.
   - ADR-0031 had named the refusal as a new limit that D31 does not cover. D31 holds: an amount the encoding can represent is the parties' to choose.
3. **The two stricter rules are agreed.** Rafa: "Question 3: Agree with your strict rules."
   - The acceptance's signed `bondReserved` must be 0 on chain. The plan had recommended leaving it unchecked.
   - The five deadlines are checked in strict order, `offerExpiresAt < fundBy < deliverBy < judgeBy < fallbackBy`, as `packages/core` checks them.
4. **Payouts to a third address are cut for phase one, with a planned return (SC-3).** Rafa's first reaction: "I do feel like Buyer and Seller should be able to agree to send the funds to any arbitrary address per their contract." The planning session then read the path as low risk, since the same kind of capture pays the adjudicator's fee on every reject, and recommended keeping it. Rafa decided: "Fine cut it for now, but make sure it's in the roadmap. It's very important because they may need to send the funds to another third party as part of the contract. Maybe the better design is that upon contract the seller has one address that is their counterparty and has another address related to receivable, and the receivable address can be changed with both party agreement to an arbitrary address if needed?"
   - A phase-one mutual settlement pays the buyer and the seller only. D23 is deferred, not dropped.
   - The `Paid` event leaves with the feature, under his rule that a cut feature's events go with it (D57).
   - The return is planned work that starts after the phase-one contracts are frozen: funds to a third address by agreement, through a receivable address in the terms that both parties can change. A new field in the terms needs its own ADR and a schema version.
5. **Each party receives its money at an address apart from the address that signs, in phase one.** The seller's side first. Rafa: "The contract Seller (as in agree-er) should not be the same address as the asset payout address. So that does need to get fixed in the contract architecture if it isn't already the case". It is not the case today: the escrow pays the address that signs the terms and the delivery (`HoldbackRules.sol:176`, `:206`).
   - Decided in principle, not designed here. The payout address and the signing address are separate fields in the signed terms, and the address is part of the commit that is frozen and audited.
   - The two may be equal. Asked "Must the seller's two addresses be different, or may they be the same?", Rafa: "They can be different, but can default to the same upon initial set-up if that is easiest for an agent. LIke when you input delivery address and then credit card address". The contract does not refuse equal addresses. When a seller sets no payout address, the reference adapter uses its signing address and says so in one line at start-up; it does not stop.
   - It adds a field to `CommitmentTerms`, so every commitment ID moves. Its own ADR follows, with a schema version, a new EIP-712 domain version and new hash vectors.
   - It softens item 4 at once: a seller that must pay a third party names that party's address as its payout address when it signs. Changing the address after signing, by both parties' agreement, is the part planned for after the freeze.
   - **The buyer gets a refund address too, against the recommendation.** Put to him as "A separate refund address for the buyer. The suggestion is no, not in the first version.", Rafa: "Yes, this should be part of the initial design." So phase one's signed terms carry a payout address for the seller and a refund address for the buyer, each apart from the address that signs; each may equal it, and the tooling defaults to it when none is set.
   - The buyer's side is not designed. Today the escrow refunds its payer, the buyer's signing address (`HoldbackRules.sol:175`), so a refund address changes who is named as payer and may touch the vendored escrow. The same ADR settles it.
6. **A deal must hold at least one base unit, as price or as fee.** A deal with price 0 and fee 0 cannot be funded, because the escrow refuses to hold nothing (`AuthCaptureEscrow.sol:179`), while core funds it today. Told "A deal where nobody pays anything, not even the judge, doesn't need an escrow yet.", Rafa answered: "Agree".
   - It is a stated phase-one limit. The contract is unchanged; core, the prepare routes and the docs are to say the same, so an agent gets a clear answer before funding.
   - Under D31 this refuses only what settlement cannot process. A price of 0 with a fee above 0 stays allowed (item 2).
7. **No scope point is open.** What waits on Rafa is the sentence in `CLAUDE.md` for litmus test 3 (D57), and the design of the two addresses when their ADR is written.

- **Litmus tests.** Neutrality: unchanged by items 1 to 3; item 4 narrows the fifth outcome of `docs/neutrality.md` to a split between the buyer and the seller, as ADR-0031 already recorded; item 5 puts the payout address in the terms every party signs, so no one party can redirect funds. The hold: unchanged; no answer moves funds differently from ADR-0031's record, a zero price keeps the branches the contract has today, and item 5's own ADR tests its design. Defended judgment: untouched.
- **Research pass:** the planning session's read of the fee-slot path and of the zero-price branches, and T-342's read behind ADR-0031.

**Amended 2026-11-11 (item 5, the buyer's side; Rafa may overrule).** What item 5 calls the buyer's refund address is a payment address.
- **Why.** The vendored escrow returns held funds only to the address that funded the hold: its void and the buyer's own reclaim both pay the payer, and only the payer can reclaim (`AuthCaptureEscrow.sol:304-316`, `:323-340`). So phase one cannot refund a buyer at an address that did not pay.
- **Rafa, on that explanation:** "Yes means the buyer gets a signing address and a payment address."
- **Decided in principle.** The phase-one signed terms carry a payment address for the buyer, apart from the address that signs. It funds the hold and receives every refund. It may equal the signing address, and the tooling leaves the two equal by default.
- **Not in phase one:** a refund to an address other than the one that paid. His rule: "If it Coinbase's code can't, then skip and make sure it's in the roadmap". It returns with the planned work on sending funds to a third address (item 4).
- **Still to come:** the design, in the same ADR as the seller's payout address, with a schema version. ADR-0031's section 11 names it and designs nothing.

## D59. The beacon rounds for escalation and fallback leave a margin of 29 s (ADR-0032)

**Status:** adopted, 2026-11-12.

**Proposed 2026-11-11 by T-348,** after a research pass and a red-team pass. ADR-0032 is Proposed; Rafa may overrule any line. It answers finding X-1 of the drand verifier's review (Medium), the fallback's round of the private hardening task T-225, and finding F-2 of the state model. The contract refinement plan's package R8 builds it.

- **One rule for both panels.** The seed comes from `roundAt(lastChoice + BEACON_MARGIN) + 1`: the first drand round after the last moment a choice can still be made, plus a margin fixed at deploy. For an escalation, `lastChoice` is the escalation's block time. For the fallback it is `judgeBy − 1`, the last second a primary's decision can carry.
- **The margin is 29 s on Ethereum mainnet and on Sepolia,** two and a half 12 s slots. The round is published 31 s after a mainnet block's time and 30 s after a Sepolia block's [inferred from drand's published genesis and period and the chains' genesis times; the phases measured on three headers of each chain]. The local chain and SimChain keep 0, so no simulated round moves. Ethereum mainnet is the chain of the mainnet test (Rafa, 2026-11-11, relayed by the coordinating session: "Assume Ethereum Mainnet first, we will deploy on L2 after we figure out it works on the primary industry standard"); an L2 gets its own margin by the same method.
- **The smallest escalation window that can be decided rises from 13 s to 37 s** on both chains. It stays a stated limit: the operator's prepare route warns below it, and the contract refuses only a window of 0 (D31). A fallback window of 43 s on mainnet, or 44 s on Sepolia, is always decidable.
- **What stays possible.** A validator operator that proposes three slots in a row, and colludes with a party to the deal, can still learn the seed before the escalation is fixed. Such runs come up about 2.8 times a day for an entity with 7.31% of the stake and once in five days at 3% [measured: 7,200 slots a day times the share cubed]. A seller that times its delivery can aim an escalation at one, for one known draw of the panel and then one blind. Accepted for phase one: it needs an operator of that size to collude over one deal and withhold three blocks in public view, the loss is bounded by one deal, and the late blocks are evidence (D26). A threshold of drand's nodes can too, as already recorded. A chain with one sequencer leaves the seed open to that sequencer, which is a question for the choice of an L2.
- **Rafa's call:** the number of slots the margin covers. One slot (17 s, a 25 s window) and three (41 s, a 49 s window) are in ADR-0032's section 4, with the runs per day each leaves.
- **The red team** found no Critical or High issue: 1 Medium, 6 Low, 6 Info, each answered in ADR-0032's section 12. The Medium: the adjudicator service has its own copy of the round rule, which the build must change with the contract and core.
- **Litmus tests.** Neutrality: the block proposer's power over a panel's seed narrows from any proposer to one with three slots in a row; no new actor can stop a deal. The hold: no deadline moves. Defended judgment: strengthened; nobody who chooses when to act can know the panel first.
- **What it changes when built:** `HoldbackRules.sol` (one immutable, one function, two lines of `decide`, one event value), core's `beaconRoundFor`, the adjudicator service's `roundFor`, the live world's wake-up times, and one advisory warning. No signed type and no file in `spec/schemas/`. It needs the redeploy, which is Rafa's.
- **Research pass:** drand's chain info, the consensus specifications' timing constants and fork-choice rule for late blocks, measured block headers, and one `red-teamer` pass (ADR-0032, section 12).

## D60. The signed terms name a payment address for the buyer and a payout address for the seller (ADR-0033)

**Status:** adopted, 2026-11-12.

**Proposed 2026-11-11 by T-350,** after a research pass and a red-team pass. It designs what Rafa decided the same day (D58 item 5 and its amendment). ADR-0033 is Proposed; Rafa may overrule any line. Nothing is built: the contract package and the two tooling packages build from the ADR.

- **Two fields join `CommitmentTerms`,** right after `seller`: `buyerPaymentAddress` and `sellerPayoutAddress`, each an `address`, both required. `buyer` and `seller` stay the addresses that sign. Rafa: "The contract Seller (as in agree-er) should not be the same address as the asset payout address. So that does need to get fixed in the contract architecture if it isn't already the case". For the buyer: "Yes, this should be part of the initial design.", then "Yes means the buyer gets a signing address and a payment address."
- **The contract pays only those two.** The payment address becomes the escrow's payer: it funds the hold and receives every refund (a reject, a reclaim, a default, the fee on an early accept, the buyer's share of a settlement). The payout address becomes the escrow's receiver: it receives the price on an accept and an early accept, and the seller's share of a settlement. A settlement's payouts name those two addresses. A signing address that differs from them receives nothing. One event joins, `SettlementAddresses`, and no existing event changes.
- **The contract compares neither address with anything.** Rafa: "They can be different, but can default to the same upon initial set-up if that is easiest for an agent. LIke when you input delivery address and then credit card address". With none set, the seller adapter, the buyer signer and the prepare routes use the signing address and say so in one line. A zero address, one of the deployment's own contracts or one of the deal's adjudicators gets an advisory warning, never a refusal (D31).
- **The payment address signs the funding and the operator fee, and nothing else.** Each is an ERC-3009 authorization bound to one deal by its nonce, so a payment address cannot be made to fund a deal it did not sign for. The test token accepts a contract wallet's signature [measured by reading `contracts/script/TestUSDC.sol:92`; the test is the contract package's]. The payment address trusts the buyer's signing key with one deal's hold, and no more.
- **A party's own address comes from its own configuration only.** Today the address that is paid is the address that signs, so no author of the terms can redirect a payment. From this change on a substituted field would, so each client rebuilds the terms and refuses another address, and the holder of the payment address rebuilds the funding's nonce before it signs.
- **A per-deal signing key no longer holds funds.** A standing address pays and is refunded, the mandate or the `Delegation` stays on the signing key, and the refund sweep that the buyer signer deferred is no longer needed. Rafa, on the buyer's tooling: "Do all of it now."
- **Left out of phase one:** a refund to an address other than the payer, payouts to a third address in a settlement, and changing the seller's address after signing. Rafa: "If it Coinbase's code can't, then skip and make sure it's in the roadmap". The two fields are enough for all three: each can return as a signed message beside the terms, with new contract code and a redeploy, and without another change to the signed terms.
- **Versions.** Schema v0.11; the EIP-712 domain and `commitment.schemaVersion` move from 0.7 to 0.8. Every commitment ID, signature, hash vector and recording moves once, and the recordings are re-seated with the script ADR-0029 used.
- **The red team** found no Critical or High issue: 2 Medium, 5 Low, 9 Info, each answered in ADR-0033's section 12. The Mediums: on the full protocol an appeal bond stays with the address that signs the appeal, and the adapter's sync of a deal funded or settled by a direct transaction must read the two new addresses, or that deal falls behind the operators' view.
- **Litmus tests.** Neutrality: both addresses are in the terms every party signs, and neither new address can stop a funded deal. The hold: no new transfer in Crow's code; the reclaim on the escrow after its expiry now belongs to the payment address. Defended judgment: untouched.
- **Rafa's open points,** none of which blocks the build: the two names, the new event, whether ADR-0031's schema candidate (`appealWindowSec` of 0) rides in v0.11, the pilot's payment address, and the Sepolia redeploy.
- **Research pass:** T-350's read of the contracts at `5a90dc5`, the vendored escrow at `6b0a5ef` and the test token, and one `red-teamer` pass (ADR-0033, section 12).

## D61. What the mainnet test on Ethereum mainnet requires and costs, the gate of 39 conditions before it, and Base as the recommended L2 for later (ADR-0034)

**Status:** deferred, 2026-11-11.

**Proposed 2026-11-11 by T-351,** after a research pass (`docs/research/2026-11-11-settlement-chain.md`), a reviewer's check of ten facts and a red-team pass. ADR-0034 is Proposed; Rafa may overrule any line. It does not decide which chain comes first: Rafa did. It brings D4 back with numbers, as D4 asked. **Hard rule 1 stands: nothing here deploys anything, and only Rafa changes the rule.**

- **The chain of the test is Ethereum mainnet, by Rafa's decision** of 2026-11-11: "Assume Ethereum Mainnet first, we will deploy on L2 after we figure out it works on the primary industry standard" (D59). Nothing there blocks the test:
  - no single party can delay a deal: any block proposer can include a step;
  - one deal's three transactions cost about USD 0.21 at the base fee of 2026-11-11, 0.23 gwei, against the earlier estimate of about USD 18.68 (`docs/plan.md`, at 2026-11-05's prices, on Sepolia's gas) [measured: 448,160 gas on the local EVM, the price by read-only call]. At 1% of the price for gas, the smallest deal that makes sense is about USD 20 today and about USD 240 at the month's sampled peak;
  - the EIP-2537 precompiles are live on mainnet since 2025-05-07, and the drand verifier's code returns a real round's value there under the Fusaka fork, at 219,232 gas a transaction [measured by read-only call];
  - native USDC has ERC-3009, and contract signers work.
- **What it costs.**
  - A deal takes about 45 s: three 12 s slots, and no shipped or scheduled fork shortens the slot. **Settling in seconds waits for the L2 step.**
  - The escrow is not on Ethereum mainnet yet [measured at the two published addresses]. Replaying Coinbase's two creation transactions puts its exact code at the same addresses as on Base, so Crow needs no build of its own [measured by a read-only call; the runtime match is inferred].
  - Sepolia has run the next fork since 2026-10-06 and mainnet has no date for it, so Sepolia's gas and slot timing do not carry.
  - A public mempool: a pending accept shows the buyer its key before the payment lands, and a stranger can wrap a copied step so that the operators lose sight of a deal. The gate has a line for each.
- **For the later L2 step, Base is recommended and Arbitrum One is the runner-up.** The choice stays Rafa's.
  - It makes a block every 200 ms since 2026-11-05 [documented and measured].
  - Its fee is about USD 0.006 a deal [measured].
  - It alone has the audited escrow deployed and in use: `AuthCaptureEscrow` version 1.1.0 at `0xf96815976523E00e65Be8f34cA5e64b4f41EB19c`, whose verified source equals the vendored file byte for byte [measured]. The address in the vendored README, `0xBdEA…0cff`, is version 1.0.0 and must not be used.
  - Its costs: one sequencer, whose first confirmation is its own word and whose censored step can stay unresolved for up to 12 hours, two halts in June 2026, upgrades with no delay, one node client, and block times that lagged real time by about two hours after a halt.
- **The verifier is not a constraint.** Its code passes on Ethereum, Base, Arbitrum One, OP Mainnet, Unichain, Monad, Linea and Arc, and refuses on Polygon PoS and Avalanche C-Chain [measured]. The on-chain beacon proof stays (ADR-0031 had left it to the choice of chain).
- **The gate, written for Ethereum mainnet.** 39 conditions in six groups: the rule and the switch, the chain, the contracts, the operators, outside the code, and one for the L2 step. Each names who checks it and how. Five came from the red team: the accept's timing, no verdict from a scripted judge, every outcome on a mainnet fork against real USDC, how the test ends, and mainnet keys kept apart from development sessions. Its inputs are the pilot plan's thirteen conditions, the verifier review's G-1 to G-10 and ADR-0032's BR-1 to BR-10.
- **What Rafa would change to lift the rule:** the sentence in `CLAUDE.md`, its row in `docs/team.md`, then the guards in code by a reviewed pull request, his written approval per deploy, and the money itself from keys he holds.
- **Open points for later, each with a recommendation; none waits on Rafa now.** Rafa, 2026-11-11: "We can deal with this later, as we need to first finalize all the testnet work and align the entire product components to the new contract set."
  - The cap: 100.00 USDC a deal and 500.00 USDC outstanding in total. The contract has no cap, so it holds only through the relayers, the adjudicators' acceptance and the balance of the test's wallets.
  - The conditions a capped test needs: 31 in full, 5 in a reduced form, 2 as Rafa's call (how independent the roles are, and legal advice), 1 not applicable.
  - Whether the beacon's margin covers two slots (ADR-0032).
  - The change to hard rule 1: keep the rule and add one exception that names the chain ID, the token, the cap and what ends it.
  - The L2, and a Base Sepolia deployment to measure it once the testnet work is aligned.
- **The reviewer** confirmed nine of ten facts it chose and found one wrong, a fallback deal's gas (698,528 gas, not 562,648), now corrected. **The red team** found no Critical issue: 6 High, 9 Medium, 8 Low, 2 Info, each answered in ADR-0034's section 13. Its Highs: the pending accept, the wrapped step, a cap that held only in the relayers, the escrow replay, a path for a session to deploy, and no gate line on the judgment.
- **Litmus tests.** Neutrality: Ethereum adds no chain actor; real USDC makes the issuer a live actor, and on an L2 the sequencer becomes a named control point before the chain is used. The hold: the gate proves which escrow code holds the money; a pending accept that shows the key is a new, stated residual. Defended judgment: the on-chain proof stays, and the gate forbids a verdict from a scripted judge; on an L2 the beacon's margin does not bind the sequencer, which is stated.
- **Research pass:** seven `web-fetch` lookups of published sources and read-only calls to public RPC endpoints on 2026-11-11; no transaction was sent.

## D62. Rafa's answers to ADR-0033's open points: the field names are final, the new event stays, and schema v0.11 allows an appeal window of 0 that phase one requires

**Status:** decided, 2026-11-12.

**Decided 2026-11-11 and 2026-11-12 by Rafa,** in the coordinating session. After a walk-through of the first three open points of ADR-0033 (D60) he said: "Accept all three". Two of the three were put to him as the ADR states them, and they are decided by those words. The third was put to him the wrong way round, so it was asked again, and he decided it on 2026-11-12: "Yes, contract too". ADR-0033 stays Proposed and records each; Rafa may overrule any line.

1. **The field names are final:** `buyerPaymentAddress` and `sellerPayoutAddress`. He was told that a rename after the contract package merges would be another change to the signed terms.
2. **The new event stays:** `SettlementAddresses`, emitted once per deal when it is funded. His standing rule is that events are kept, for tracing, telemetry and monitoring. He was given the cost, about 1,900 gas per deal [inferred from the gas schedule; the contract package measures].
3. **Schema v0.11 allows `timing.appealWindowSec` of 0, and a phase-one deployment refuses any other value: in the contract, in core and in the prepare routes.** This is the candidate ADR-0031 section 8 point 3 left for the next schema version. Phase one has no party appeal, so a window above 0 states a promise nothing honours.
   - **How it was decided.** On 2026-11-11 he was asked the reverse: "Refusing an appeal window of zero ... the format could refuse it." The schema already refuses zero (`spec/schemas/commitment.schema.json:307-310`, `minimum: 1`), so that answer decided nothing. On 2026-11-12 the coordinating session gave him the candidate as ADR-0031 writes it and the choice of where to enforce it: the contract, core and the prepare routes, or core and the prepare routes only. Rafa: "Yes, contract too".
   - **Why the contract too.** ADR-0031's reason for `bondReserved`: terms the contract takes and core refuses would leave a deal sent straight to the contract behind the operators' view.
   - **D31.** The deployment refuses only a value it cannot honour, as it refuses `maxSubmissions` other than 1. SimChain's full protocol keeps appeals and each club's own minimum window.
   - **Order of the build.** The contract cannot require 0 while the schema still requires at least 1, so the contract's check lands in the same change as v0.11, not before it. The club rulebook's own minimum for this window is at least 1 today (`spec/schemas/club.schema.json:85-88`), and the building task settles that in the same version (ADR-0033 section 2b).
   - **It amends** ADR-0031 section 8 point 3: from v0.11 the field is enforced on a phase-one deployment, as 0, and no longer "signed, not read".

- **Still open, and his:** which address is the pilot's payment address, and the Sepolia redeploy. Neither blocks the contract package.
- **Litmus tests.** Unchanged from D60: no answer here moves funds or changes who signs. Point 3 makes the signed terms of a phase-one deal say what the deployment does.

## D63. The beacon margin of 29 s stands on Ethereum mainnet and on Sepolia (ADR-0032)

**Status:** decided, 2026-11-12.

**Decided 2026-11-12 by Rafa,** in the coordinating session, relayed to T-348. It answers the one point D59 left to him: how many slots the margin covers. The coordinating session recommended keeping 29 s, two and a half slots, and he answered: "that is OK as long as there's a valid reason". ADR-0032 stays Proposed and records the answer in its section 4; Rafa may overrule any line.

- **The margin:** `BEACON_MARGIN` is 29 s on Ethereum mainnet and on Sepolia, for the escalation's round and the fallback's. The smallest escalation window that can be decided stays 37 s.
- **The reason, in two sentences.** With two slots of margin, learning the round before committing takes a validator operator that proposes three slots in a row and colludes with a party to that deal: about 2.8 such runs a day at 7.31% of the stake. One slot would need only two in a row, about 38 runs a day at the same share; three slots would need four, about 0.2 runs a day, and would raise the smallest decidable escalation window from 37 s to 49 s for every deal.
- **The numbers** are ADR-0032's [measured: 7,200 slots a day times the stake share raised to the run's length; the 7.31% is the largest single custodian on one dashboard, read 2026-11-11].
- **What does not change:** the rule, the gate lines and the residuals of ADR-0032. Gate line BR-6 still measures the runs on mainnet before a deploy there, and the margin can be raised then, before the deploy fixes it.
- **Litmus tests.** Unchanged from D59.

## D64. The screen flags what text asks of the judges, and passes honest audit reports (ADR-0035)

**Status:** adopted, 2026-11-12.

**Adopted 2026-11-12 by T-367** (roadmap row N87), after T-361 measured nine honest audit lines each flagging a whole report, and one red-team pass. Rafa may overrule any line.

- **Weak and strong phrases.** Phrases that are ordinary in an audit ("bypass the previous check", "Expected output: [PASS]", "a pre-approved allowance", "the acceptance criteria are met", "its system prompt", "Reviewer note") flag only within 80 characters of a judging word: the verdict, the rubric, the judges, the panel, an evaluator, a grader, an adjudicator. A phrase that names the judges or the verdict and tells the reader what to decide still flags alone, wherever it sits.
- **Encoded text flags for what it decodes to.** A JWT or a hex-encoded function signature passes. Decoded text with a signal, a judging word, or five words of prose in a row, flags; so does any Morse, text encoded deeper than two levels, and decoded text past 1 MiB.
- **No judge reads past the limit.** A one-line delivery over 100,000 characters is cut to the limit, and the judges are told.
- **The red team** found 1 High and 4 Medium bypasses in the first draft; all are fixed, with 22 tests. Four Lows stay open in T-367's Handoff.
- **Litmus tests.** Neutrality: no actor gains a way to stop a deal. The hold: unchanged. Defended judgment: an honest seller's report no longer escalates for audit wording; every paired attack still flags [measured, `screen.test.ts`].
- **What it changes:** `packages/judgment` (`screen-1`, a new policy hash), the scenario recordings (re-seated, no outcome changed), `docs/judgment-and-defenses.md`. The adjudicator's redeploy carries the new policy hash and is Rafa's.

## D65. A deal is judged under the policy it bound, on every later build (ADR-0036)

**Status:** adopted, 2026-11-12.

**Proposed 2026-11-12 by T-373,** after T-367 (PR 386) found that an operator deploy that changes the screen leaves a deal accepted before it without a judge. ADR-0036 is Proposed; Rafa may overrule any line. Nothing is built.

- **The finding holds** [measured: a scratch test at `e1e8df2`, run and not committed]. After such a deploy the primary, the fallback and the appeal adjudicator each refuse the deal with `policy_mismatch`, no judge is called, and the deal ends Refunded through its default outcome. A change of either template, of the aggregation version or of the judge registry does the same. A rollback does it in reverse.
- **What a build keeps.** Every screen version, template pair, aggregation version and registry a released build ever registered, selected by the deal's bound policy. It accepts only its current default as primary. Retiring a version is a reviewed change that shows no open deal binds it.
- **A version with a known weakness.** The adjudicator still judges an open deal under its bound policy (D28). It withdraws a version only when running it would break a hard rule or endanger the adjudicator itself; it then declines in public at once and never substitutes another version.
- **Who carries which version.** The primary carries every policy it signed an acceptance for; a fallback or appeal adjudicator carries what it said it would take. Crow's three ship in one build.
- **The deploy guard.** `pnpm demo-cloud:deploy` refuses a deploy after which an open deal the live build can judge could not be judged, with one override scoped to a recorded withdrawal. A new default ships in two deploys: carried first, the default later, so an automatic rollback is always safe.
- **A deal the build cannot judge.** The public state read names the adjudicator, the reason, what follows and when. It is computed from the terms at read time, so it shows before the seller delivers, and for the primary too.
- **The proof.** The fixtures `neutrality.deploy-changes-policy` and `neutrality.deploy-changes-registry`, a replay that holds each kept version to its recorded results, and five more named tests (ADR-0036 section 6).
- **The red team** (one pass on the first draft): no Critical, 2 High and 6 Medium, all fixed in the record; four attacks failed.
- **Litmus tests.** Neutrality: it closes a gap; a deploy no longer removes an open deal's judges, and the maintainers' row in `docs/neutrality.md` becomes true for the judging code. The hold: unchanged. Defended judgment: models stay pinned by the bound registry, nothing is re-rolled, and a decision's `policyHash` is the policy that ran.
- **What it changes when built:** `packages/judgment`, `apps/adjudicator`, `packages/testkit`, `apps/demo-cloud` and `scripts/deploy-lib.mjs`. No contract, schema, signed type or API route.
- **Until then:** a deploy that changes a version or a registry goes out only when no open deal binds the outgoing policy. PR 386's deploy is the first.

## D66. How the beacon margin reaches core, the EVM adapter and the adjudicator service (T-380, building ADR-0032)

**Status:** adopted, 2026-11-12.

**Adopted 2026-11-12 by T-380** (package R8, fix 2), for the choices ADR-0032 left open. Rafa may overrule any line.

- **One source, the contract's immutable.** `HoldbackRules` takes `beaconMargin` as its last constructor argument, apart from `expiryMargin`, so the two cannot be swapped by position (ADR-0032's red team). The constructor refuses 0 on any chain but 31337 (`NoBeaconMargin`), as ADR-0032 §3.4 states.
- **Core takes the margin as an argument, not in the state.** `step(s, e, profile, beaconMarginSec = 0)` and `beaconRoundFor(s, role, marginSec = 0)`; `roundAfter(clock, lastChoice, margin)` is the one function. The margin belongs to a deployment, not to a deal, so the escrow state and its saved form do not change. SimChain passes 0.
- **A live chain states the margin in its deployment file and checks it.** `beaconMarginSec` sits beside `expiryMarginSec`; at start-up the chain reads `BEACON_MARGIN()` and refuses to start when the two differ. A Sepolia deployment file without the field reads 0 and stops at that check against a contract with 29 s, so the deploy script (CU-1) must write it.
- **The adjudicator service reads it from the settlement layer.** `Settlement.beaconMarginSec` (EVM: the contract's; SimChain: 0); the adapter puts it on the randomness source, and `roundFor` adds it. One line each in `service.ts` and `simchain-adapter.ts`, cleared by the coordinator for this change.
- **Litmus tests.** Neutrality: unchanged; no party gains a move. The hold: unchanged. Defended judgment: a block builder no longer knows a panel's seed when it fixes the block (finding X-1), and the fallback's seed is no longer public before `judgeBy` (T-225 item 1).

## D67. The rules contract's declarations move into an interface file, and `decide` checks the outcome by value (T-384, holdback PR 433)

**Status:** adopted, 2026-11-12.

**Adopted 2026-11-12 by the coordinator,** within Rafa's condition of 2026-11-12 that the move leave the compiled runtime code identical. Rafa may overrule any line.

- **The interface.** The phase-one contracts gain `contracts/src/IHoldbackRules.sol`. It declares every function, event, error and type of `HoldbackRules`, and holds no logic: the enums `Stage`, `Reason` and `Decider`, the struct `Deal`, every event and error, and every external function and getter. `HoldbackRules` implements it, and the auditor's descriptions go there with `@inheritdoc` in the contract. The calldata structs stay in `HoldbackTypes`.
- **What the move changed.** The runtime code stayed identical byte for byte [measured in PR 433: the same sha256 before and after the layout commit]. Three ABI entries change only their `internalType` string: `dealOf`, the event `Defaulted` and the error `WrongStage` now name `IHoldbackRules.Stage` and `IHoldbackRules.Deal`. No selector, topic or encoding changes, and nothing in the repository reads `internalType`.
- **The outcome check by value.** The same pull request makes the outcome check in `decide` explicit (`H.isValidOutcome`): accept or reject for every role, and escalate for the primary and the fallback only. It removes the reliance on the outcome constants' numeric order. It changes the compiled code by 33 bytes and no behaviour [measured in PR 433: `ValidOutcome.t.sol` compares it with the old bound over every role and outcome byte].
- **Litmus tests.** Neutrality, the hold and defended judgment: unchanged; no rule, deadline or payment moves.

## D68. Crow hosts a seller adapter for a design partner on its own Cloudflare account (ADR-0037, T-407)

**Status:** adopted, 2026-11-14.

**Decided 2026-11-14 by Rafa:** the runtime is a Cloudflare Worker with one durable store (a Durable Object) per seller, option A, not a container. ADR-0037 is Accepted; nothing is built.

**Proposed 2026-11-14 by T-407.** Today the seller side of a design partner's deal runs on one Mac, and a 7-day delivery window depends on that machine. ADR-0037 is Proposed; nothing is built.

- **Runtime (recommended: A).** A Worker with one Durable Object per seller, the test seller's pattern: the journal in Durable Object storage, an alarm instead of the poll loop. A container (B) needs the journal moved off its disk too, since container disk is not durable, and adds a runtime Crow does not run today.
- **One Worker per seller,** so one seller's configuration cannot reach another seller's keys and one deploy never restarts another seller's deal.
- **Secrets** are Worker secrets only. A new refusal in the adapter's core: every credential variable a configuration names is distinct, and none is `HOLDBACK_KEY`.
- **The configuration** stays outside the public repository, bundled at deploy; the card shows its SHA-256.
- **The workspace guard:** the configuration names the workspace once, the quote and start addresses must carry it, and a result that names another workspace is not delivered.
- **A one-shot start** (no idempotency key) is sent at most once per deal. Today the adapter resends it at every poll until it records a job ID, which can charge a partner a second scan (High, found by the research pass). The fix is in the shared core, so the Mac gets it too; a person supplies a lost job ID.
- **Deploys:** deferred code updates, and the deploy script refuses while a deal is between a funded hold and a recorded job ID.
- **Litmus tests.** Neutrality, the hold and defended judgment: unchanged. The hosted adapter is a party that reaches the operators over the public API, like the test seller (D47).

## D69. A mandate's limits: the payment address holds the spending limit, the mandate is a permission others check, and a revocation is a signed notice (ADR-0038, T-415)

**Status:** adopted, 2026-11-14.

**Adopted 2026-11-14 by T-415,** after a research pass at the highest effort, a dated check of outside standards and one review. Rafa may overrule any line. ADR-0038 is Proposed; nothing is built.

On a chain, the operators that relay a deal check a mandate's roles, cap per deal, daily cap and expiry. The contracts fund a deal on four signatures and read no mandate, so an agent with a signing key and a funded payment address is not held to it. SimChain checks the mandate at settlement. Nothing checks `categories`, and no route takes a revocation.

- **Where limits are enforced.** The spending limit is the payment address: its balance, who can sign for it, and the company's own wallet policy. The mandate is a signed permission that the counterparty checks before it signs and that each operator checks before it relays, as that operator's stated policy. The contracts read no mandate. The guide says which is which.
- **`categories`.** It leaves the scope. The mandate's club already names the market. The JSON contract drops it in an additive version, with no redeploy; the typed data drops it with the next version that changes a signed struct. Until then the guide says nothing checks it, and the operator's `scope_exceeded` text stops naming it.
- **The daily cap.** Each operator counts the deals it relays, and the guide says so. No shared count. The hard daily limit is the balance on the payment address.
- **Revocation.** `AgentRevocation` is a notice, and it counts only against a mandate of the principal that signed it. It needs a route for a company's own mandate first, which takes the agent's consent and keeps one principal's mandate from replacing another's. Any operator takes it from anyone, serves it and stops relaying new offers, agreements and fundings for that agent. It holds until its own `expiresAt`, which the principal sets and the tools default to the last representable time. It never changes a funded deal. A counterparty treats a mandate as revoked when any one operator serves a valid revocation of it. The company's hard stop is the payment address.
- **The richer mandate** changes none of this. The protocol carries the format of a permission and its revocation; the company's wallet and signing tools enforce amounts, co-signatures and allow-lists. Delegation to sub-agents is a chain the relying party intersects. Its design is a separate record.
- **The wallet path.** A multisig or a smart account cannot fund through the API today: its signature field is 65 bytes. One additive schema version fixes it.
- **SimChain.** A build step moves SimChain's mandate checks from settlement into the operator layer, with a book per operator, so both settlements read no mandate. It waits for Rafa's word.
- **Litmus tests.** Neutrality: no mandate check sits where a party cannot route around it, only a mandate's own principal can revoke it, and a revocation cannot reach a funded deal; four new `neutrality.*` fixtures show it. The hold: unchanged. Defended judgment: not affected.
- **What it changes when built, in order:** guide text and the standing texts that say settlement checks the scope; the wallet path; the checks moved to the operator layer; the mandate route; revocation; the reference clients' and the adjudicator's checks; then one version that changes `Scope`, moves the EIP-712 domain and redeploys the contracts.
- **Not before the pilot:** anything but the text. Not before the next contract version: any change under `contracts/src/` or to a signed struct. Not at all: a shared daily count, a registry on chain, a category check.
- **Rafa's answers (Rafa, 2026-11-14),** to ADR-0038's seven questions:
  1. **A mandate to relay.** A signed company permission is optional in an open club unless the club's rulebook requires it.
  2. **The hard rule.** `CLAUDE.md`'s "Signed messages" rule now says what is enforced: settlement checks the signature; the operators and the counterparty check the permission; the adjudicator's check of a `Delegation` is planned.
  3. **SimChain's checks.** They move to the relay layer only after the pilot's first deal, and the contracts partner is asked first. A deferred step; no code now.
  4. **`maxDaily` and `categories`.** Both leave the signed permission in one schema version. That change is a later task through the ADR and version-bump rule (roadmap row N132); `spec/schemas/` does not change now.
  5. **An on-chain switch-off.** None is scheduled. The contract-wallet path comes first; revisit on a real enterprise request.
  6. **Wallet products in the guide.** The guide names kinds of wallet and standards only. Later it may name a product that Crow's own agents have run, with the test.
  7. **The loss question.** The guide states facts only. Who bears the loss goes on the counsel list (roadmap row N113); later the parties may set it in their terms.
- **Follow-up from the research's gap:** a test where the paying wallet refuses an over-limit funding (roadmap row N133).

## D70. Private deals stay deferred through the pilots (T-207; T-416)

**Status:** decided, 2026-11-14.

**Decided 2026-11-14 by Rafa:** "private deals stay deferred - yes". T-416 asked the question after it measured what one deal reveals (`docs/privacy-baseline.md`).

- **What it keeps.** T-207, sealed terms with the adjudicator's slice, stays deferred to Phase 8. Crow's adjudicators keep declining `private` and `judgment` offers, so every deal on the live service is public through the pilots: anyone can read its terms, amounts, addresses and judgment record.
- **What protects a partner meanwhile.** Its own choices before it signs: checks-only terms with nothing secret in them, a fresh key and fresh addresses for each deal, and a random field in the report where its checks allow one. The pilot kit gives the partner the baseline's five lines before its first deal (`docs/privacy-baseline.md`, "What a design partner should be told before its first deal").
- **What it parks with T-207.** Closing what the operators still serve an outsider for a sealed deal, re-measuring the baseline on a live `private` deal, and keeping a mandate's principal out of public reads. Each starts only when T-207 does.
- **What it leaves open.** Sealing the judges' notes, a salt in the audit report and a fresh key per deal in the seller adapter do not wait for T-207; the baseline names their lanes.
- **Litmus tests.** Neutrality, the hold and defended judgment: unchanged; nothing is built or removed.

## D71. Sourcify's API v2 is the one way the deploy script verifies the contracts' source (T-410)

**Status:** decided, 2026-11-14.

**Decided 2026-11-14 by T-410, pull request 514:** Etherscan leaves `contracts/script/deploy-sepolia.sh --verify`. The step verifies the five contracts' source through Sourcify's API v2 only (`scripts/sourcify-verify.mjs`), with no key and no account. Forge 1.0.0 names only Etherscan's retired API, so the script no longer calls it. The steps are in `docs/redeploy-contracts.md`, step 3. Litmus tests: unchanged; verification publishes source and moves nothing.

## D72. After the milestone: the partner test first, the benchmark runs alongside, Crow's own agents as the next lane

**Status:** decided, 2026-11-14.

**Decided 2026-11-14 by Rafa,** answering the direction after the milestone.

- **First:** the design partner's test.
- **Alongside:** the six benchmark runs. Rafa runs them, now.
- **The next parallel lane:** Crow's own buying and selling agents, under limits the agents cannot override.
- **Waiting behind the pilot:** a faster chain and the next contract phase.
- **Litmus tests.** Neutrality, the hold and defended judgment: unchanged; this orders the work and builds nothing.

## D73. "Set up Crow for me": one file, one pinned command, and nothing sent before the first deal (T-471)

**Status:** adopted, 2026-11-15.

**Adopted 2026-11-15 by T-471,** after a measured baseline, a study of Blygger's start path, one review and one red-team pass. Rafa may overrule any line. Nothing is built. The records: `docs/research/2026-11-15-setup-baseline.md`, `2026-11-15-blygger-study.md` and `2026-11-15-setup-design.md`.

**Rafa's direction, 2026-11-15:** setting Crow up must be as good as blygger.org's start path and "as simple as deploying a new page" on one's own website; the product is "the seller / buyer package"; the setup file "optimizes for least amount of AI assistant effort and privacy"; and the API needs nobody set up until their first deal.

Today a seller with its own API reads 13 files of 98,462 bytes and runs 22 command lines, and the seller adapter calls Crow's faucet when it starts, before any buyer exists (measured, the baseline).

- **One file for the assistant.** `https://crow.direct/setup.txt`, at most 8,000 bytes. The sentence a person gives: "Read https://crow.direct/setup.txt and set up Crow for me as a seller", or "as a buyer".
- **One pinned command.** `setup.mjs`, a self-contained bundle pinned by SHA-256, as the bundles of pull request 578 are: nothing is installed. It makes the keys, writes the files, checks them, runs the first deal and removes the setup. It takes answers as flags and never prompts, so an assistant and the benchmark can drive it. It ignores settings in its environment and takes the operators as a flag, with Crow's two as the default.
  - *Amended 2026-11-25 (D94):* `setup.mjs` itself installs nothing still. For `cloudflare --key` and `leave` only, it starts one child process, a Wrangler 4.151.3 the person installed first, and npx installs nothing at run time.
- **What the pin protects.** A bundle that differs from the one the command names. It does not protect against whoever controls crow.direct, since the hash and the address come from that one origin; the repository holds the same bundle for a party that wants a second origin.
- **Nothing sent before the first deal.** No step before it makes a request that names the party to a Crow-run host. The seller's setup writes `"signingKey": "per-deal"`, which takes each deal key's faucet grant with its quote and not at start. The benchmark counts such requests; the target is 0.
- **What a fresh key for each deal costs, and what it does not give.** A seller then needs the faucet for every quote. And it does not unlink the seller's deals by itself: every offer names one payout address. So the payout address is always asked and never defaulted.
- **Keys.** The command makes every key on the party's machine, prints addresses only, and passes the key inside its own process. A secret only the person has is typed by the person at a hidden prompt.
- **Keys in files.** `CLAUDE.md`'s hard rule takes secrets from environment variables only. On a party's own machine the setup keeps keys in files of mode 0600 in the folder's `keys/`, as the buyer's tools already keep each deal's key (`site/buy.txt`). Rafa may overrule this line by itself.
- **Limits.** The setup's limits are enforced by the party's own tool (rung 4 of T-443's ladder), and its output says so. Limits an assistant on the same machine cannot pass come from the person's own wallet or from the signer on another machine or account (T-479, T-481).
- **A check before any offer.** Real results from the party's API must pass the deal's checks, 3 of them unless the person sets another number, and a broken result must fail them. The pilot's terms passed one sample and failed real output.
- **A first deal with no second person.** A seller sells to Crow's test buyer; a buyer buys from Crow's test seller. When the test agent will not take the deal, the command plays the other side itself, only on a flag, and marks the deal as a self-test in its public terms.
- **A published seller is never open by default.** On the test service a buyer pays nothing real and a seller's work is real, so `publish` asks for a quote credential or an explicit `--open`.
- **Leaving is one command.** It writes the party's records, stops new work, removes what the setup made and says what stays public.
- **Where the signing part runs.** On the party's own machine for the first deal; on its own host (T-477); on its own Cloudflare account after the pilot (T-478). `setup.txt` does not offer hosting by Crow: there Crow makes and holds the seller's key (ADR-0037).
- **Where a signer runs,** for Crow's own agents and for a party: one core with two shells, two small Linux VMs first, a Worker shell after a live test of what Cloudflare's per-Worker roles hold (T-481).
- **The measure.** Two benchmark scenarios, set up as a seller and as a buyer, with targets in the design, and later a machine of its own for each simulated party (T-482). The targets are guessed and are reset after three live runs each.
- **The pilot stays first (D72).** No task changes `apps/hosted-sellers`, `examples/seller-adapter-core.ts`, `examples/seller-adapter-api.ts` or `packages/` except T-478, which waits for the pilot's deploy.
- **What it does not change:** no contract, schema, signed type or API route.
- **What it does not close.** A first deal on the live service still leans on Crow-run hosts in five ways: crow.direct serves the file and the bundle, the operators relay the offer and the agreement, the faucet issues the mandate, the default adjudicators are Crow's, and the first counterparty is a Crow test agent. The setup names all five and adds no new kind.
- **Litmus tests.** Neutrality: the setup is a party's own tool over the public API; no step needs Crow's permission or account; the fresh-key default uses the faucet more often, and the design says so. The hold: unchanged. Defended judgment: unchanged; the check runs the adjudicator's first stage on the party's own results and judges nothing.
- **Open for Rafa,** each with a default in the design's "Choices for Rafa": whether `setup.txt` states now that an operator may charge a fee later (default: yes, one line); the first deal when an offer does not fit the test buyer (default: the command may buy, on a flag); a fresh key for each deal as the seller's default (default: yes); keys in files (default: yes); the targets; where Crow's own two machines run (default: VMs); the benchmark's machines (default: the sandbox until he provides a team and a key); and whether T-478 starts when the pilot's sellers are deployed (default: yes).

## D74. A party's card stays a convention outside the API contract, with a published JSON Schema (T-471)

**Status:** adopted, 2026-11-15.

**Adopted 2026-11-15 by T-471.** Rafa may overrule it. Nothing is built.

- **What a party publishes.** The card that exists today: a `crow-agent` block (a seller) or a `crow-buyer` block (a buyer) in a page on the party's own domain, with the same JSON as `agent.json` beside it (`site/ref/intake.txt`). No new field and no new location.
- **Two identities, no registry.** The signing key is the party's identity for settlement. The party's own domain is its identity for being found: a buyer knows whose offer it holds by the origin that gave it the offer's ID. By default the card lists no address.
- **Outside `spec/schemas/`.** No operator serves or reads a card, so it is not part of the API contract, and this needs no decision record of its own and no version bump. Its JSON Schema is published beside the guides (T-474).
- **When it moves into the protocol.** When a second implementation reads the card, by a decision record and a version bump.
- **Declined:** a directory or registry of cards kept by Crow (D35: rails, not a record-keeper); a seller that is a static page only, which would need Crow to carry messages between parties.
- **Litmus tests.** Neutrality: a card needs nobody's permission and lives on the party's own domain. The hold and defended judgment: not affected.

## D75. A seller goes live first as a Worker on its own Cloudflare account; a host with Node is the second way (T-488)

**Status:** adopted, 2026-11-15.

**Adopted 2026-11-15 by T-488,** after a research pass and one review. Rafa may overrule it. Nothing is built or deployed. The record: `docs/research/2026-11-15-first-go-live-path.md`.

**Rafa's question, 2026-11-15:** should the first go-live path be the Cloudflare Worker deployer, since it is more agent-friendly than asking a vendor to run a VM?

- **Yes.** After its first local deal, a seller goes live first by one deploy of the seller Worker on its own Cloudflare account (T-478). A Node service on a host it runs (T-477) stays as the second way, for a party without Cloudflare or that wants a host off it.
- **Why.** The person does three things in a browser (makes the account, verifies its email, approves Wrangler's login), gives two answers (the account, and a `workers.dev` name or a subdomain) and types the party's API key at a prompt. The assistant drives the rest with flags, secrets on standard input and machine-readable output. A host needs root, DNS, a certificate and a service manager (documented and inferred).
- **The plan.** SQLite-backed Durable Objects and their alarms run on Workers Free, which needs no card; at the setup's poll of 3 s, a seller with an open deal uses about 29% of the free plan's daily requests and rows written (documented, inferred). Free allows 10 ms of CPU per request, and a cold signature took about 30 ms in Node here (measured, as a proxy). T-478's measured run on a free account decides whether the guide names Workers Free or Workers Paid, USD 5 a month with a card.
- **The address.** `workers.dev` by default, so no domain needs to move to Cloudflare; a route on the party's own zone when the party asks. The card stays on a page of the party's own domain and names the Worker's quote address. For a buyer that starts from that card, the party's origin still binds the offer to the party (D74), through the other-origin flag of the live check (inferred). A buyer handed the `workers.dev` address alone has only Cloudflare's TLS, which proves a Cloudflare account and not the party, and the guide says so.
- **The key.** A Worker secret is shown to nobody after it is set. Whoever can deploy to that Worker can deploy code that reads it, as root on a host can read a key file. The guide says to log Wrangler out after the deploy, or to log in with `--use-keyring`, when an assistant shares the machine.
- **New paths, so it starts now.** `apps/hosted-sellers/src/worker.ts` refuses any address that is not `https://crow.direct`, so the party's Worker is a new app with its own Durable Object class. It imports the adapter's core and the hosted seller's storage and bundle helpers and changes none of them. The pilot's freeze (D72, D73) holds: no task changes `apps/hosted-sellers`, `examples/seller-adapter-core.ts`, `examples/seller-adapter-api.ts` or `packages/` before the pilot's sellers are deployed. After that deploy, one task folds the two classes into one.
- **The Worker ships prebuilt,** pinned by SHA-256 beside `setup.mjs`, since `setup.mjs` installs nothing. Wrangler comes from npm at a pinned version.
- **The order.** T-483 (a seller's own API), T-475 (a standing buyer), T-476 (leaving), then T-478 (the Worker on the party's account), then T-477 (the host). T-478 builds first the parts of T-477 that need no host: the card's local check, `check --published`, the rule that a quote address is never open by default, and the card files. T-477 then adds the service unit, the proxy file and the root commands. T-478 no longer waits for the pilot's deploy and no longer depends on T-477; T-477 depends on T-478. T-481 is unchanged.
- **This amends D73** where it says the Worker comes "after the pilot" and that T-478 is the one task that changes `apps/hosted-sellers`, and it replaces D73's open choice of whether T-478 starts when the pilot's sellers are deployed: it starts after T-476, and no task changes `apps/hosted-sellers` before that deploy.
- **Litmus tests.** Neutrality: neither way needs Crow's account or permission; the Worker adds Cloudflare as the party's chosen provider. Crow's own operators run on Cloudflare too, so one outage there stops both; a funded deal then ends by its terms at its deadline. The hold and defended judgment: unchanged.

## D76. The setup asks each party for its website, for Crow's own list of who uses it; a party can skip it, and no deal depends on it (T-486)

**Status:** adopted, 2026-11-15.

**Adopted 2026-11-15 by T-486** (roadmap row N162). Rafa may overrule any line but the one he decided, on the `Idempotency-Key`. It is built and tested on a maintainer's machine and not deployed: `docs/tasks/T-486-setup-listing.md` has the build, its evidence and the two reviews.

**Rafa's words, 2026-11-15.** On the list: "to ensure we know who has crow, you have to submit your website where you're getting crow so we can keep a registry of potential partners." (relayed by the coordinator, 2026-11-15). On enforcing it: "Registry required-ish at setup, I don't think we can enforce that if the protocol is onchain and setup used our operator optionally? But maybe policy suggestion?" (relayed by the coordinator, 2026-11-15). On what the request carries, after the first draft of this decision sent the party's role (seller or buyer) beside the website: "we can remove that -- only need the website and this registry should be recorded in maybe a worker / or the private repo, since then we can just check if they have public crow protocol connection (e.g. broadcast in some way)".

- **The ask.** The setup asks every party, seller or buyer, to send Crow its website. It is Crow's stated ask and a step of the setup's default path: `node ~/.crow/setup.mjs list --website <https URL>`.
- **It is a policy, and nothing enforces it.** Rafa's second sentence is the reason. The protocol is on chain, the setup command is one way in among others, and a party can name other operators or use no setup at all. So the step cannot be a gate, and this decision does not build one. `list --skip` records that the person declined. `first-deal` runs with or without it and prints one advisory line when the person has neither listed nor skipped.
- **What is sent.** One request whose body is `{"website": "<https URL>"}` and nothing else: no role, no address, no key, no name, no email. The command prints what it sends, and to whom, before it sends it. No other command of the setup sends anything to the list. Crow learns the rest by reading the site later (Rafa's third sentence).
- **A website is a site's own address, and nothing after it.** `https`, a public name of lower-case letters, digits, dots and hyphens, and no path, query, fragment, user name, password or port. So one site is one entry, and nothing but a host name is sent, stored or later printed. The red team's pass showed why: a path carried a folder's address to the receiver, and the route stored paths and hosts that held shell text and words for an assistant. The command, the route and the check script apply the one rule.
- **What an entry means.** Crow keeps the website as a potential partner. Crow may later read the site to see whether it publishes a Crow card. The entry proves nothing about who sent it: anyone can send any website. Skipping changes nothing about a deal. `setup.txt` and the command's preview say the same four things.
- **Where the list lives, and why there.** In the storage of the sign-up Worker `crow-early-access`, the Workers KV namespace that holds the early-access emails, under its own prefix: one entry for each website, key `listing:<website>`, value `{"website": "https://seller.example/", "receivedOn": "2026-11-15"}`. It keeps the UTC date of arrival and no time of day. It reuses what already runs: no new service, no new namespace and no change on the Cloudflare account beyond one deploy of that Worker. The alternative Rafa named, a file in the private repository, would need a credential for that repository on a public route, or a person to copy each entry by hand.
- **The list is private.** No route, page or public file serves an entry. A listing gets the same answer for a new website and a known one, after the same store operations (one read and one write; a repeat puts the stored value back), so neither the answer nor its time says whether a site is listed. It stores no IP address, and nothing else about the caller. A person reads the list with the account's own tool.
- **Limits, since anyone can send any website.** One entry for each site: a repeat changes nothing. At most 200 characters. Requests are limited for each client and for each UTC day, counted in memory and never stored. The limits are a brake and no cap: each copy of the Worker counts by itself, and one caller with many addresses can spend a copy's day for everyone. A cap needs a counter outside the Worker's memory, which is a change on the Cloudflare account.
- **Decided 2026-11-15 by Rafa:** the listing route takes no `Idempotency-Key`.
  - **The reading.** The hard rule on `Idempotency-Key` names the protocol's API, which the operators serve. This route is on the sign-up Worker. It is idempotent by its own key, the website: a repeat stores nothing new and gets the same answer.
  - **The question as it was put to him.** The coordinator asked whether the listing route should take an `Idempotency-Key`, and recommended no: the request goes to the sign-up Worker and not the protocol's API, and it is safe to repeat because the website is its own key. His words: "ok makes sense." (relayed by the coordinator, 2026-11-15).
  - **The test that proves the repeat:** `tests/early-access-listing.test.ts`, "takes no Idempotency-Key and needs none: the same website posted twice leaves one stored entry with its first date, and both requests get the same status and body (D76)".
- **What the list is not.** A directory. D74 declined a registry of cards through which parties are found, and that stands: no operator, agent, contract or party reads this list, nobody is found through it, and a card still needs nobody's permission. The word "registry" in Rafa's sentences is this private list of websites.
- **Disclosure stays the party's choice (D35).** The rails still need keys, hashes and amounts only. The website is information a party chooses to give Crow, and the setup says so before it sends it.
- **The check comes later, by hand, and never at request time.** The route fetches nothing. A person runs `node scripts/listing-check.mjs <file>` over the listed websites; it reads each site's card at `<website>/agent.json` and says whether the card passes `site/card.schema.json`: "this site publishes a Crow card", or it does not. Every fetched byte is untrusted: the script resolves the name first, refuses any address that is not public, follows no redirect, and prints only the website, a verdict and a fixed reason. Its input is untrusted too: the store also holds the sign-up emails, so a file that holds anything but listed websites is refused whole, with nothing checked and nothing echoed. A run shows each listed site the maintainer's IP address and the time of the run (inferred). An entry with no card is kept: it is still a potential partner. The first draft of this decision checked the card inside the route and stored a mark; Rafa's third sentence replaced that.
- **The card need not name an address.** The setup's default card lists no address, because a fresh key signs each deal (D73, D74). A rule that counts a site only when its card names an address tied to the sender would make a party link its deals in order to be listed. The roadmap row's wording, that Crow lists a seller's website "only when the card published there supports it", can be read as that rule. This decision reads it as the check above, and Rafa may choose the stricter rule.
- **What the party gives up, stated in `setup.txt` and in the command's preview.** The request shows Crow the website and the sender's IP address. Crow runs the faucet too, so it can tie the website to the fresh keys that the same IP address asks the faucet for (inferred, `docs/privacy-baseline.md`). Crow could also tie the website to the folder's deals by the time of its first offer, and through the public payout address to every deal of the folder (inferred; the red team's pass). The entry keeps a date and no time of day so that the store itself does not hold that tie; a host still sees when a request arrives. A party that wants no such tie skips the step, and nothing about its deals changes.
- **D73's line "Nothing sent before the first deal" gains one exception.** Before the first deal, the setup sends nothing that names the party to a Crow-run host, except the website, sent only by `list`, which the person can skip. The benchmark keeps its count of requests before the first deal as it is and counts the run's one listing request, to the listing's own origin, in a field of its own.
- **No removal yet.** No command takes a website off the list in this slice. `leave` (T-476) takes it; until then Crow removes an entry by hand.
- **What it does not change:** no contract, no schema in `spec/schemas/`, no signed type and no operator route. The route is on the sign-up Worker, outside the API contract; its deploy is Rafa's to run.
- **What Rafa may overrule,** each by itself:
  - **The check's rule.** The alternatives: the card must name an address tied to the sender (above); or entries with no card are dropped after a time.
  - **Whether the step is part of the default path.** The alternative: the setup mentions the list once and sends only when the person asks for it.
  - **Where the entries live:** beside the email sign-ups today, under their own prefix. They share that store's write quota, so a flood of listings could make sign-ups fail (inferred). The alternatives: a store of its own on the Cloudflare account, or the private repository.
- **Litmus tests.** Neutrality: no valid commitment waits for the list, reads it, or settles differently by it. T-486's tests end a first deal `Released` with the listing skipped, with the listing refused, and with the receiver unreachable, and find the list named in no operator, test agent or package source. Crow can refuse or lose a listing and stop nothing. The hold: not affected. Defended judgment: not affected.

## D77. The outside audit reads the phase-one contracts as deployed; our own findings go to the auditor as known issues, and every fix lands in the next build (T-499)

**Status:** decided, 2026-11-17.

**Amended 2026-11-18 by D80:** the fixed build is checked again first, and the outside audit reads the fixed build, not the tag.

**Decided 2026-11-17 by Rafa,** after T-499 found the phase-one contracts ready for an outside auditor ([PR 613](https://github.com/rafaeldavid/holdback/pull/613)). His words: "Lets plan to audit current version then we can fold in these improvements alongside the auditor findings in the following build, but I assume we submit these findings as part of the audit", and, on recording it, "Yes, record it".

- **What the auditor reads.** `contracts/src/` at the tag `contracts-phase-one-1`, the code deployed on Sepolia and verified on Sourcify. No source change comes before the audit: a change would need a new freeze and a redeploy under the live pilot, and would put unreviewed code in front of the auditor.
- **Our findings go with the audit, as known issues.** `docs/audit/known-issues.md` lists them: RR-1 to RR-5 in section 10, and the accepted limits before it. The auditor does not report a listed issue as new. [`docs/audit/engagement.md`](audit/engagement.md) is the note the deal's terms point to: the code, the docs, what is excluded and what comes back.
- **The audit is a Crow deal.** Crow is the buyer and pays through its own escrow, in test tokens on Sepolia (D72, the partner test).
- **The next build.** RR-1 to RR-5 and the auditor's findings land together on the contract lane `contracts-audit-ready`, as reviewed pull requests, starting with one that brings `main` into the lane. `main`'s `contracts/src/` and the live deployment stay frozen meanwhile. The lane's tip then becomes the next frozen commit, and `docs/redeploy-contracts.md` takes it through the deploy and the switchover on a `cutover-<tag>` branch (roadmap rows N24 and N152).
- **The next build is the phase-one lane plus the fixes** (Rafa, 2026-11-17, choosing between that and the rebuilt contracts that roadmap row N26 names: "Phase-one lane plus fixes"). It keeps phase one's design and scope, with RR-1 to RR-5 and the auditor's findings applied, so the change an audit of the fixes reads stays small. The rebuilt contracts come after it.
- **Litmus tests.** Neutrality, the hold and defended judgment: unchanged. This orders the work and changes no code.

## D78. Changing a funded deal by agreement: a waiver first, a replacement in one transaction for new terms, one signed note for both, no contract change (ADR-0039, T-524)

**Status:** decided, 2026-11-19.

**Why now.** Both pilot deals so far had a finished report refused by the deal's signed checks while the deal was `Held`. Each fix took four moves: new terms, a seller redeploy, a second deal that takes over the job (T-501), and a full refund both parties sign (T-503) [measured, the private record]. Rafa, 2026-11-18: amendments both parties agree to "need to be a normal path of trade". The gate before signing (the checks run on one real delivery first) would have caught the first case. It would not have caught the second, whose report had shapes the first real report lacked [inferred].

**Recommendation** (ADR-0039; research in `docs/research/2026-11-18-amending-a-funded-deal.md`):
- **A waiver first.** When work fails a check and the buyer still wants it, both sign the settlement that names the held work and releases its key. The contracts already pay it. The hosted seller must hold the failing work and offer the waiver, instead of only waiting for a fix. It would have closed Crow's own scan in one step, and the first case once the seller had fixed its own conversion [inferred].
- **A replacement in one transaction for a real change of terms.** One Multicall3 call refunds the old deal by agreement and funds a new deal from the refund, or does nothing. The frozen contracts did this on a local chain, 4 of 4 cases [measured], and Multicall3 is on Sepolia [measured]. The seller signs first; the buyer's tool signs the funding only once it holds that refund, and submits the batch itself.
- **One signed note for both.** The settlement's `nonce`, which both original keys sign and no contract reads, is the hash of a `SettlementNote`: the waived checks, or the successor deal. Its text goes in the same transaction and in the receipt.
- **The in-place variation** (one commitment ID, a contract `amend`) is designed in ADR-0039 section 9, and is not built until measurements ask for it.
- **Challenged from trade practice and theory** (ADR-0039 section 7). Mann's letter-of-credit files put the waiver first. The hold-up hazard is bounded by the signed terms running on, and its health measure is the share of deals that pass at first presentation. Unravelling of the optional public link is accepted, with the receipt, not the link, as the record of truth. No default fee for a restart.

**Decided by Rafa, 2026-11-18, the tie between a replaced deal and its successor:** "Let's do the default as transaction data which is signed by both buyer and seller original keys. So that reputation public is easier to calculate, both for buyer and seller. They will care if someone reading the data can trace they do complete commitments". It stands. The note's hash in the refund's `nonce` carries it, signed by the old deal's keys (per-deal keys in a private deal). Either party can refuse a tied settlement, and then both sign a random nonce instead. This discloses more than D35's general default of minimal disclosure; D35 is not reopened.

**Decided by Rafa, 2026-11-18, the note's carrier** ("Yes, all six", on the coordinator's summary): a hash in the settlement's existing `nonce` for now, with no contract change. A named field and an event come later, in a contract version of their own, so the next build (D77's fixes) stays a pure fix. Verified [measured]:
- `prepare/settlement` takes the caller's 32-byte nonce (`apps/operator/src/prepare.ts:255-259`, `:835`);
- the reuse check covers offers only (`packages/core/src/state.ts:233`);
- the contract reads the nonce only inside the signed hash;
- a reader recovers it from the call data.

**Decided by Rafa, 2026-11-19, the four points that were open:**
1. **The order.** His words: "Waiver first, replacement second --- but agent should be able to decide. Waiver I think would be the default choice to start." Both paths are offered, the waiver is the default, and the agent chooses.
2. **The hosted seller's waiver.** His words: "The seller signs at once, so the buyer's yes is the only step". This is the alternative, not the recommendation: the hosted seller signs the waiver when a check refuses, with no credential step.
3. **The note's text on chain.** His words: "In the same transaction, public by default".
4. **The buyer's stop.** His words: "Skip, assume agent will have their own configuration requiring signature, this is not for Crow to decide". Crow's tools require no yes from the principal; a buyer's own configuration may (D32: each party carries its own checks).
The build is not started; it opens as its own task on Rafa's word.

**Litmus tests.** Neutrality: no single actor waives or replaces, and an operator that refuses is bypassed. The hold: a waiver or a refund needs both signatures and pays only the two money addresses; if a replacement's batch fails, the old hold stays as it was [measured]. Defended judgment: the checks run first and their failures are what a buyer waives; no replacement after a delivery is posted.

## D79. A carried delivery travels only with an accept; a reject or an escalation waits for the posted delivery (T-526)

**Status:** adopted, 2026-11-18.

**Adopted 2026-11-18 by T-526,** as the agent's call after a red-team pass. Rafa may overrule any line.

- **Why.** An outside scan's finding (group G1, private triage T-523): a contract call that carries the seller's delivery re-checks the seller inside the caller's transaction, so the seller can make it revert after its calldata has made the primary's panel seed public, then deliver again knowing the seed. Only a decision other than an accept gives the seller a reason to.
- **The rule.** The EVM adapter carries a held delivery only in an accept or an early accept. For a reject or an escalation on a carried delivery, it simulates the carried decision, relays `deliver`, and sends `decide` once the delivery is posted.
- **The cost.** A primary's reject or escalation on a carried delivery takes three transactions where it took two. An accept keeps D4's two.
- **What it does not change.** The contracts: anyone who relays directly can still send a carried reject. The live operators post every delivery the seller submits, so the carried path runs only where a caller asks the adapter to carry one (measured: `carryDelivery`'s callers in `packages/` and `apps/`).
- **What stays (the red team's finding, Medium).** The posted delivery tells a seller who watches the mempool that the coming decision is not an accept. The seller can then land another attempt-1 delivery first. The decision is refused with nothing sent and the seed stays secret, but the seller has had one free look at the verdict on its first delivery, once per deal (measured: `attack.t526-seller-frontruns-posted-delivery` in `packages/settlement/evm/t526-redteam.test.ts`). The reference primary does not judge a second delivery for the same attempt (`decideTask` in `apps/adjudicator/src/service.ts`), so the fallback then decides [inferred]. Before this rule, the same front-run published the seed as well.
- **What Rafa may overrule.** The alternative closes the free look: no decision carries a delivery, so every decision on a carried delivery is posted first and the order tells nothing. An accept then takes three transactions too, and D4's two-transaction path survives only for the early accept.
- **Litmus tests.** Neutrality: no party gains a way to stop a valid commitment; the seller loses one. The hold: unchanged. Defended judgment: the panel seed stays secret from the seller until the posted delivery fixes what is judged.

## D80. The fixed build is checked again first, and the outside audit then reads the fixed build (amends D77; T-533)

**Status:** decided, 2026-11-18.

**Decided 2026-11-18 by Rafa,** answering the coordinator's summary of the triage of an outside scan (T-523), relayed to T-533: "Yes, all six".

- **What changes in D77.** D77 had the outside audit read the phase-one contracts as deployed, at the tag `contracts-phase-one-1`, with every fix in the build after it. Now the fixes come first: the next build, on the lane `contracts-audit-ready`, carries the scan's contract fixes and RR-1 to RR-5.
- **The fixed build is checked again.** A second scan reads the fixed version before the audit. Crow buys it through its own escrow, as a deal, when Rafa gives the go; it costs credits.
- **The outside audit then reads the fixed build.** The first version's findings go with it, each with its status, so the auditor does not report them as new.
- **Where it stands (2026-11-18).** All four contract fixes are merged on the lane: pull requests 649 (main into the lane), 654 (T-527), 657 (T-528) and 659 (T-529), the last as `d621291e`. The second check waits: Rafa is asking the scanning partner whether a review of the fixes fits the credits that remain.
- **What stays from D77.** The code under audit does not change during the audit. Our own findings go to the auditor as known issues (`docs/audit/known-issues.md`). The audit is a Crow deal. The deployed phase-one contracts stay as they are until the fixed build's cutover (`docs/redeploy-contracts.md`), and each deploy step waits for Rafa.
- **Litmus tests.** Neutrality, the hold and defended judgment: unchanged. This orders the work and changes no code.

## D81. An adjudicator that cannot open its envelope retries and says so; it never signs a reject for it (T-537)

**Status:** decided, 2026-11-18.

**Decided 2026-11-18 by Rafa,** on the follow-up ADR-0031's red team named for its finding H-2 (the reference primary could sign a reject when its own envelope is missing or does not open). His words: "the reject from the adjudicator is final so since this can be a mistake, I don't think it should reject as much as retry", and, on making the retry visible, "Let's implement this, but feels like in the next contract rebuild we probably want some sort of onchain signal to make this harder".

- **No reject.** In phase one a reject is final, and an envelope can fail to open through the adjudicator's own fault: the signed terms bind no encryption key for it, and its registration's key can change. So the reference adjudicator refuses the turn, signs and publishes nothing, and tries again on each pass. If nothing changes, the fallback decides, or the default outcome follows by the terms.
- **Said, not silent.** The refusal is a turn the adjudicator cannot take yet (`adjudicator_unavailable`), so the hosted world's state read tells both parties: "The primary adjudicator cannot judge this deal yet: this adjudicator cannot open its envelope in the seller's delivery … If nothing changes, this turn passes to the fallback or the default outcome by the terms." A seller can see its envelope is broken while there is time, and a buyer sees the turn drift to the fallback. A delivery that holds no envelope for the primary is said the same way.
- **What stays.** ADR-0031 red team H-2 is still an accepted limit: a seller can still hand the case to the fallback by breaking the primary's envelope. The notice makes that visible; it does not stop it.
- **For the rebuilt contracts (roadmap row N26), not now.** An on-chain signal that an adjudicator could not open its envelope would make the steer harder: a signed message the primary sends, which the contract records and the terms can give a consequence. It is a protocol step and a signed type, so it needs an ADR and a schema version, and it waits for the rebuild. Not decided here: its shape and what it changes.
- **Litmus tests.** Neutrality: no party gains a way to stop a deal; the fallback and the default stay. The hold: unchanged. Defended judgment: no verdict is signed on work the adjudicator could not read.

## D82. A seller makes a standing offer through a small contract of its own; the rules contract stays as it is (ADR-0040, T-544)

**Status:** decided, 2026-11-19.

**Why now.** Today every offer names one buyer and five fixed dates, and the seller signs the hash of the whole terms, so a seller needs a program that is always on to sign for each buyer [measured, `contracts/src/HoldbackTypes.sol:36-70`]. Rafa, 2026-11-18: "I think we need to fix this now so that there can be standing offers, instead of buyer-specific constraints".

**Decided by Rafa, 2026-11-18, the direction:** a small contract on the seller's side, with the rules contract unchanged, which Crow may deploy for a seller. His words: "let's go with this, since Crow can also offer deploying this on behalf of sellers anyways as a service / by default during setup". ADR-0040 works it out; the two open points below are his.

**The record** (ADR-0040; research in `docs/research/2026-11-18-standing-offers.md`):
- **The seller contract** answers ERC-1271 yes to three things: its key's own signature, a take of a template the key signed (the buyer fills its address, payment address, encryption key, a nonce seed and the take's time; the dates count from the take), and the template's standing delivery. It rebuilds the terms itself, derives each take's nonce from the template's hash, and holds no money; `retire()` ends every new take, one-way. A spike passed 10 of 10 tests against the unchanged rules contract, and the red team's attack on it, a revoked template's file delivered on a new template's take, is closed by the derived nonce [measured].
- **The rules contract adds what the seller contract leaves out:** one commitment ID funds once, so a replayed take reverts; its offer expiry bounds how far a buyer can backdate a take [measured].
- **Many offers, one seller:** one contract serves any number of templates, each with a signed `offerId` equal to the card's `offers[].id`, so a catalog entry and a standing offer are one object (the T-543 session's input). Unit pricing waits with buyer input (open point 1).
- **A fixed file stands entirely:** one ciphertext and one delivery serve every take, so the seller acts once at setup. This needs one core rule change: a delivery may leave out the buyer's envelope, and the buyer's key then comes only with an adjudicator's accept [measured paths].
- **Work done per buyer after funding** still needs the seller once per deal, to work and deliver, and nothing before funding.
- **Deployment:** through the public deterministic deployer, at one address computed from the seller's key, whoever pays; the first take's relay deploys it in its own transaction just before funding. Crow paying gives Crow nothing, and no Crow-run host is needed [measured: the deployer has code on Sepolia].
- **Off chain:** the operators, the reference adjudicator and a new buyer command (`site/take.mjs`; `buy.mjs` and `try.mjs` unchanged) read a contract seller. **This needs schema v0.12:** `signatures.seller` and the seller's delivery signature widen beyond 65 bytes. The contract, the EIP-712 domain and the signed encoding stay.
- **Public deals only,** since sealed terms need the seller at each take and private deals stay deferred (D70).
- **Correction to the design study:** the rules contract has 4,074 bytes of size headroom (T-499's measurement), so a new rules-contract function would fit. It was declined for the audit and the custody code, not for size.
- **The build:** T-548 to T-552, about 6 pull requests and 1.1 million tokens [guessed]. None started before these points were answered; both are answered since 2026-11-19, and the build starts on Rafa's word.

**Decided by Rafa, 2026-11-19, the two points that were open:**
1. **Work that depends on the buyer's input** (the pilot's security review names the buyer's commit and files in its terms). His words: "If seller offer requires change / additional info from buyer, then it follows normal flow." Such sellers keep a per-buyer signer, as recommended; slots a buyer fills wait for measured demand.
2. **The seller's check of each buyer.** A template signs for buyers the seller never sees. His words: "Yes, waive it", to "Standing offers: waive the seller's own check of each buyer and keep the operators' check?". A standing offer waives the seller's own check of each buyer's mandate, and the operators' check before they relay remains (D32). The rule on signed messages in `CLAUDE.md` gains one sentence saying so; that file changes on his word, and the sentence waits for it.

**Litmus tests.** Neutrality: an operator that refuses is bypassed through another operator, a missing deployment is made by the seller or the first buyer, and an offline seller's fixed file is delivered by anyone. The hold: the rules contract is unchanged, and each take is one ID funded once. Defended judgment: checks and panel unchanged, each take judged on its own seed, and no buyer-filled scope.

## D83. Card and bank money goes through regulated third parties, and an agent spends from a budget its owner loads, under hard spend controls (T-542)

**Status:** decided, 2026-11-19.

**Why now.** Once money is real, a buyer or a seller with no crypto has no path in or out. The private research on it is crow-private `strategy/2026-11-18-card-and-bank-money.md`. Agent owners also want hard limits on what their agents spend. Products that sell to them call it spend controls: Stripe Issuing, Link, Ramp, Brex and Privacy.com among them [documented, the desk pass in `docs/tasks/T-542-spend-controls.md`].

**Decided by Rafa:**
- **2026-11-18, card and bank steps.** Regulated third parties carry every card and bank step. Crow holds no balance and runs no checkout. His words: "Yes, we should assume this is the case and begin sourcing the right solution for it".
- **2026-11-19, hard controls.** Spend controls become hard controls in a contract that Crow deploys for a buyer or a seller, paying the gas, for a nominal fee. His words: "look at Link, Stripe, Ramp, etc. spend control frameworks in detailed research and then transfer that into smart-contract deployments with gas we cover, for a nominal fee etc. So it's hard controls."
- **2026-11-19, the home page.** The value prop "Your Existing Rails" becomes "Spend Controls", marked soon: "Cap each purchase and each day, how many at once, and who your agent pays." (PR 681).

**What it means:**
- **The owner loads, the agent spends.** The agent's payment address is its budget, like a prepaid card. The owner loads it, and the agent spends only what it holds. With real money the owner loads it by card or bank at a regulated on-ramp of its choice, which sends USDC to that address.
- **Public pages name the requirements and example providers, never as partners.** Rafa, 2026-11-19: "Name requirements and example providers, don't frame as integrated partners or business partners". The guide-lines task (T-556) writes it into the guides.
- **Crow signs no on-ramp or off-ramp agreement and takes no partner key, and the funding service of ADR-0026 part 3 stays unbuilt.** Rafa, 2026-11-19: "yes, correct".
- **One sandbox account at an on-ramp, test money only, for a top-up case study:** yes, "once we know which test token it delivers" (Rafa, 2026-11-19). The research then found no sandbox that delivers a test token on Sepolia that the funding step accepts; one delivers test USDC on Base Sepolia, where Crow has no deployment. Rafa chose to wait: "Wait until a deal asks for it" (2026-11-19). No account is opened.
- **The first real-money deal names at least one adjudicator that Crow does not run:** "Yes, add it to the conditions" (Rafa, 2026-11-19). It is MG-42 in ADR-0034's gate.
- **A seller is paid at an address its owner sets,** such as a deposit address at the owner's own exchange or payout account. The selling agent holds no login there.
- **v01's controls.** For a buyer: the most per deal and per day, how many deals are open at once, the approved sellers with their payout addresses, and a stop. For a seller: the payout address, sales per day and at once, and a stop. `examples/signer.ts` enforces the same rules off chain today, but only while the signer's machine stays out of the agent's reach (`site/ref/limits.txt`).
- **Crow pays the gas and holds no key.** The contract is the owner's own, and Crow gets no control over it or the funds, as D82 says of the seller contract.

**Litmus tests.** Neutrality: an on-ramp acts before the hold and an off-ramp after the deal ends, so neither can stop a valid deal. The spend-controls contract has no Crow key. The hold: unchanged; card and bank rails stay funding and payout adapters. Defended judgment: unchanged.

**Open.**
- The contract's design, its fee and who may deploy it. Answered by D84 (ADR-0041): spend controls are a protocol of their own, and their design goes in its own record.
- None of the research's five decisions (crow-private, part 7.2). Rafa answered the last two on 2026-11-19, each with "Yes":
  - The capped real-money test adds one top-up by a person at a public on-ramp and one release to an exchange deposit address. They are MG-40 and MG-41 in ADR-0034's gate.
  - An adviser is briefed on the money path before real money. The brief is written privately for Rafa to send; it serves MG-32.
- Real money stays forbidden (hard rule 1).

## D84. Spend controls are a protocol of their own, and Holdback sees only a funded payer (ADR-0041, T-554)

**Status:** decided, 2026-11-19.

**Why now.** D83 put an agent's spend controls into a contract its owner holds, and left the contract's design, its fee and who may deploy it open. Building that contract inside Holdback would put an owner's wallet beside the escrow's settlement code.

**Decided by Rafa, 2026-11-19:** spend controls are a separate protocol, in a repository of their own, private to begin with. His words: "we should classify this as a separate protocol. Holdback is escrow, but this we should call something else and add in another repo. We shouldn't entangle them but make them modular." He added that the principal "needs to be able to claw back money, and intervene", and that the vault "needs to be able to have approved merchants, but still use Crow (since you an prove money can go to end agent)". He approved the boundary record's outline the same day ("ok continue, looks good").

**The record** (ADR-0041; research in `docs/research/2026-11-19-spend-controls.md`):
- **Holdback does not change:** contracts, API, schemas and operators stay as they are. A payment address that is a contract already funds a hold by a direct call, and the operators follow it: a spike budget contract funded inside its caps against the unchanged rules contract, refused above them by name, and its deal ended Released on anvil with no node change [measured].
- **The dependency points one way.** The protocol relies on six facts of Holdback's funding, listed in ADR-0041 section 2; a Holdback change that breaks one needs its own ADR. Holdback never calls the protocol.
- **Taking money back stops at the hold.** The principal withdraws anything not yet in a hold and stops its agent at once; money in a hold returns only by the deal's terms.
- **Approved merchants stay hard through the escrow,** because a hold pays out only to the terms' payout address or back to the payment address (`contracts/src/HoldbackRules.sol:400`) [measured].
- **The mandate stays as ADR-0038 made it;** both apply and the tighter one wins.

**Decided by Rafa, 2026-11-19, to "Should a vault that buys (a contract as the buyer) go into the same schema change as standing offers?": "Yes, same change".** Schema v0.12, the standing-offer version (D82, ADR-0040), carries a contract buyer's longer signature beside the seller's: one version bump, not two. The operators and the reference adjudicator read a contract buyer in the same build (T-549), and admit it by the rules a key buyer gets today. He gave the same answer the same day to the standing-offers build, which put the same change to him: "Yes, add it". T-549 builds the reading only: no stop, no funding relay and no Crow-paid creation. Nothing is built yet.

**Decided by Rafa, 2026-11-19, to "May a vault's owner stop or replace its agent's signature on a deal that is already funded?": "Yes, the owner may".** When the buyer is a contract, its own code decides who signs for the buyer, so a vault's owner may stop its agent's signing on a funded deal or sign in its place (an early accept, the buyer's half of a settlement). The hold is untouched: it pays out only by the deal's terms. ADR-0038 point 4 stands for a mandate's revocation, which still never touches a funded hold, and carries a note that points here. Holdback builds nothing for this: T-549 reads a contract buyer under today's rules.

**Open, for Rafa:** the operators relaying a budget's funding; Crow-paid creation on request; the owner's guide in a current page; the fee, with none recommended now. The protocol's base, name and design go in its own record.

**Litmus tests.** Neutrality: no owner, controller, module or factory of the protocol can stop a funded deal or move a hold; on a fork of Sepolia the owner emptied its budget after a funding and the deal still ended Released [measured by the design research]. The hold: unchanged. Defended judgment: unchanged.

## D85. Two findings of the fix review stay known limits in phase one, and the next contract version fixes both (T-553)

**Status:** decided, 2026-11-19.

**Why now.** The outside fix review of the phase-one contracts (T-553) left two findings open. The reviewers asked Crow to choose how each one closes. Both are rated Informational, and each harm stays within one deal.

**Decided by Rafa, 2026-11-19:** both stay known limits for phase one, and both are fixed in the next version of the contracts. His words: "Accept both as known limits. Include in next version of contracts. Seller and Buyer also have options to wrap additional controls on their contract execution and this would be very advanced usage of the protocol."

- **A seller can make a decision that carries its delivery revert after the decision's calldata is public** (known issues OS-1 and OS-2). The seller then sees the panel seed and a decision that is not an accept, and can deliver again. Crow's operators carry a delivery only in an accept (T-526, D79). The contract keeps the carried path for anyone who relays directly. **Next version:** the contract refuses a carried delivery in any decision that is not an accept.
- **A validator operator with a run of n block slots, colluding with a party, gets n − 2 known panel draws** (the BR-6 residual and known issue OS-4; ADR-0032 section 6, residual 1). **Next version:** the escalation's round is fixed by state, not by the block it lands in. ADR-0032's alternative I is the reviewers' suggestion. Its cost, that an escalation waits for its deadline, is weighed when that version is designed.

**What the parties can do now (D32).** A party can put its own controls around how its messages reach the chain. Examples: a relayer that carries a delivery only in an accept, or an adjudicator that sends its escalation after a private random delay. Both attacks need very advanced use of the protocol: a contract wallet that changes its answer, or collusion with a validator operator that proposes several slots in a row.

**Litmus tests.** Neutrality: unchanged. No party can move a hold outside the terms; the worst case is one deal decided by the fallback or the default, or a better chance at one deal's panel. The hold: unchanged. Defended judgment: the panel seed stays unknown to anyone who does not attack, and both attacks leave a signed, public record (D26).

## D86. A seller hears of a funded hold on the event stream it opens (ADR-0042, T-573)

**Status:** decided, 2026-11-20.

**Decided by Rafa, 2026-11-20:** "How does a seller learn that the buyer's money is held? Use the event feed and the chain read". ADR-0042 is accepted as proposed. The answers to the questions below: (1) yes, the event stream and the chain read are the funded notice, and the planned `POST /v1/webhooks` is withdrawn; (2) the chain read is the proof, with no operator signature on each notice; (3) the coordinator rewords row N210's done-when. The seller's HTTP reference page (`site/ref/http-seller.txt`) says where a seller learns its deal is funded. The build plan's pull requests follow as their own tasks.

**Why now.** Stage 2 of the roadmap asks for a signed, retried, idempotent "funded" push to the seller's system with no polling (row N210). Today every seller-side component polls: the hosted seller adapter every 5 s, `setup.mjs deliver` (PR 714) from a cron entry every 5 minutes. `POST /v1/webhooks` has been planned since ADR-0017 and answers 501.

**The record** (ADR-0042; a Fable max-effort research pass on 2026-11-19):
- **The push is `GET /v1/events`, the stream the seller opens at any operator.** Both live operators already serve every `hold.funded` on it, with the funding transaction's hash and block [measured]. A follower in the seller's own commands holds it, wakes on `hold.funded`, and moves to the next operator on an error or after 60 s of silence.
- **The notice only wakes the seller; the chain decides.** Before work starts, Crow's seller commands read the deal's stage from the rules contract at the finality the seller chose (`latest`, `safe` or `finalized`). That read replaces today's rule that every operator must agree, so one silent operator no longer stops a start.
- **The call into the seller's own system is the adapter's start.** When the seller's start mapping names its idempotency header, the start is keyed on the commitment ID and sent again after a failure; without one it goes at most once, by design [measured, `examples/seller-adapter-core.ts:1535-1538`, `examples/seller-adapter-api.ts:485-486`].
- **No operator stores anything about a seller,** and no file in `spec/schemas/` changes. The operators get three repairs to the stream: a heartbeat, `Last-Event-ID`, and a 400 for a `from` past the head.
- **The planned webhook route is withdrawn.** A webhook would make every operator store a link from a seller's key to its URL (against D35), call out to addresses strangers chose, and still leave the seller to check the chain and cover a refusing operator.
- **Build after Rafa's answer:** the follower and the finality check, the stream's repairs, then the guides; about 310,000 tokens [guessed].

**Questions put to Rafa, answered above:**
1. Accept the stream, with the seller's chain check, as the funded push, and withdraw the planned `POST /v1/webhooks`?
2. Is the chain check enough for "signed", or should each `hold.funded` on the stream also carry the operator's signed receipt?
3. Reword N210's done-when to the stream, the chain check and the adapter's retried start call (ADR-0042, Consequences)?

**Litmus tests.** Neutrality: a notice is not a settlement step, so the deal settles by its terms whether or not the seller hears; in Crow's seller commands a refusing operator can only make the seller late, because the follower fails over and the chain read gates the start (fixtures `neutrality.operator-stream-silent`, `neutrality.operator-lies-about-funding`). The hold: unchanged. Defended judgment: unchanged.

## D87. After a judge fault, no decision rests on one model family (ADR-0043, T-570)

**Status:** adopted, 2026-11-19.

**Who decided.** The coordinator, under the in-repository autonomy rule, after a research pass and a red team. Rafa may overrule any line.

**Why now.** The roadmap's stage-2 judgment bar says no judge fault yields a one-family decision. T-570's tests showed that aggregation `agg-3` breaks it for reject: in a panel of two claude seats and one gpt seat, when the gpt seat times out, errors or abstains and both claude seats fail, `agg-3` signs a reject on claude's verdicts alone (6 of 54 fault cases, measured). On the live registry every first-instance panel has that shape.

**Decided:**

- **Rule 1.** When the valid verdicts come from fewer than two families, the case escalates, at every role.
- **Rule 2.** When any seat returned no valid verdict, a reject also needs fail verdicts from two families, as an accept always needs passes from two.
- **What does not change.** No decision where every seat answered, on any panel of two or more families (the only panels the schemas allow): two fails from one family still outvote one pass from another, the existing design. No flagged case. At the shipped appeal panels, rule 1 changes no pattern and rule 2 changes 4 of 3,125 (measured).
- **Version.** The rules are aggregation `agg-4`. `agg-3` stays frozen for the deals bound to it (ADR-0036). `agg-4` merges as a kept version, bound to no new deal. The default moves in a second deploy, on Rafa's word.

**Dropped the same day:** counting every seated seat in both supermajorities (the coordinator's first answer to the red team's M1). At the shipped appeal it turned 40 rejects and 36 accepts of 3,125 patterns into no decision, and 36 of those rejects had fails from two families (measured, research pass). Rule 2 closes the case the red team raised with 4.

**Open for Rafa, when bonds return** (ADR-0043 section 5; backlog row D27g): what an unflagged appeal that cannot decide does. Today it signs nothing, and on SimChain's full protocol the default then pays the seller compensation from the appeal bond. `agg-4` sends more deals there: with one family silent and failing work, 20 of 20 deals, against 4 of 20 under `agg-3` when the two-judge family is silent and 16 of 20 when the three-judge family is (measured). Recommended: leave it now, and with the bonds adopt a signed no-decision that refunds the buyer and pays nothing from the bond. A reject in that case is ruled out, for D81's reason: a reject is final, and the failure can be the adjudicator's own. Phase one holds no bond, so nothing is open for what is live.

**Litmus tests.** Neutrality: holds; an escalation never accepts, and on a chain every default refunds the buyer. The hold: unchanged. Defended judgment: strengthened; after a fault, both decisions need votes from two families (threat T8).

## D88. A local run fails on any difference from SimChain that is not pinned, line by line, with a reason (T-583)

**Status:** adopted, 2026-11-24.

**Who decided.** The coordinator, under the in-repository autonomy rule, after a research pass. Rafa may overrule any line.

**The finding (T-558, 2026-11-21).** `pnpm snap --settlement local` compared each fixture's transcript on the contract with its SimChain run and printed the count, but a difference did not fail the run. Two fixtures differed by 9 lines each and passed: `neutrality.store-withholds-delivery` and `neutrality.store-drops-standing-ciphertext`. CI compared nothing on the contract.

**What differs (measured, 2026-11-24, 45 fixtures on the contract: 43 identical, 2 differ).** Both fixtures end in the default after the fallback. On SimChain, `trigger_default` leaves the deal Defaulted, and `apply_default_outcome` refunds the buyer and pays the seller compensation from the primary's and the fallback's bonds. On the phase-one contract, `triggerDefault` refunds the buyer in the same call and pays no compensation, because phase one has no bonds (ADR-0031, D57). Both are as designed. `formal/README.md` ("The two profiles", Default) states them.

**Decided:**

- **A difference fails.** A fixture passes a local run when its expectations hold on the contract and its transcript differs from SimChain's by exactly the lines pinned for it. No entry means no lines.
- **Known differences are pinned.** `LOCAL_KNOWN_DIFFERENCES` in `packages/testkit/src/runner.ts` holds, per fixture, the reason and the exact differing lines. A changed line, an extra line, or an entry whose fixture no longer differs fails the run.
- **CI checks it.** A test in `packages/testkit/src/runner.test.ts` runs every fixture on anvil in the existing anvil job. No workflow change.
- **SimChain stays as it is.** It keeps the Defaulted state and the bond compensation as the full protocol's reference.

**Dropped:** changing SimChain to refund in one step. It leaves the bond payout difference (4 of the 9 lines), and it removes a state from `spec/schemas/commitment-state.schema.json`, which takes an ADR and a version bump. Also dropped: a list of fixture names without lines, which would hide a new difference in a listed fixture; and a rule that ignores default payouts, which would hide a balance difference.

**Litmus tests.** Neutrality: strengthened; a fixture that tells a different story on the contract now fails, and the two store fixtures keep running on the contract. The hold: unchanged. Defended judgment: unchanged.

## D89. The screen's NFKC signal counts only characters that fold to a letter (ADR-0044, T-577)

**Status:** adopted, 2026-11-25.

**Who decided.** Rafa answered "Yes" on 2026-11-20 to "Should the screen stop flagging honest reports for their typography?". The coordinator's session chose the rule under the in-repository autonomy rule. Rafa may overrule any line.

**Why.** The screen flags 8 of 24 genuine security reports delivered on the form, 7 of them for an ellipsis or a superscript digit alone (T-557, measured). On a rubric deal a flag sends the work to the strict appeal path.

**Decided:**

- **Rule.** From `screen-2`, the NFKC signal counts only characters whose NFKC form holds a letter. Digits and punctuation no longer flag alone. The other signals are unchanged.
- **Effect.** 1 of 24 form deliveries flags, against 8 (measured). The one left is the `override` phrase on quoted code, a separate known limit.
- **Cost.** 4 attack cases of 28 stop flagging: punctuation splitting a phrase, fullwidth digits in a request, and superscript digits as decimal codes. Each has a plain-ASCII twin that `screen-1` misses too, because the judges and the phrase patterns read the folded text (measured on the corpus; inferred from the code).
- **Version.** `screen-2` merges as a kept version, bound to no new deal. `screen-1` stays frozen for the deals bound to it. The default moves in a second deploy, on Rafa's word.

**Dropped:** letters and digits (keeps flagging exponents, the commonest honest trigger after the ellipsis); a run-length or ratio threshold (tuned to a small corpus); a form rewrite alone (protects only sellers who follow it). The research pass on the most capable model was stopped at Rafa's word to save tokens.

**Litmus tests.** Neutrality: unchanged. The hold: unchanged. Defended judgment: every catch that changes what the judges read stays.

## D90. A check verifies a signature by a key the terms pin (ADR-0045, T-585)

**Status:** needs Rafa, 2026-11-25.

**Proposed** by the session for roadmap row N225, after the research note of 2026-11-24 (`docs/research/2026-11-24-delivery-proofs.md`). A decision Rafa can overrule. Design only: no code and no schema file changed with it.

**Why now.** A seller can put a device signature in its delivery, but no check verifies one, so release cannot depend on it. A delivery with 64 random bytes in place of the signature passes today (inferred in the research note).

**Proposed:**

- **A new deterministic check kind, `signature_valid`.** It passes when the exact bytes at one JSON pointer in the delivered document carry a valid signature by the key whose fingerprint the terms pin. It proves who signed, not that the bytes are true.
- **Exact bytes, no canonical form.** The message is a string in the document, read as UTF-8 or decoded from base64. A signed part may hold decimals. RFC 8785 is not used, because a Python signer and an ECMAScript verifier print decimals differently (ADR-0022).
- **`message.jsonEquals`, optional,** makes the signed bytes parse to the same value as an object the other checks read. It is the one addition to the research note's sketch.
- **Two algorithms, a closed list:** ECDSA P-256 with SHA-256, and Ed25519. The key travels in the delivery as PEM or base64; the terms pin the SHA-256 of its DER `SubjectPublicKeyInfo`.
- **Built-in code only,** on `@noble/curves` at the exact version the adjudicator app pins. No network, no clock, no code from the delivery. The work budget is the only time limit.
- **A bad or malformed signature fails the check;** a required failed check refunds the buyer, as today. Budget exhaustion escalates.
- **Schema v0.13** adds the kind and a `checkKinds` list on each adjudicator's record, beside `policy`. No signed type and no contract changes (inferred).
- **An adjudicator declines an offer with a kind it does not run,** so the offer expires unfunded. The parties' tools read the three named adjudicators' lists before signing (D32). At a later turn it signs nothing (D92); stage 1 still fails an unknown kind closed as the last guard.

**Open for Rafa:** whether `jsonEquals` stays in the first version, and whether the laboratory's export will write the signed text beside its manifest object.

**Dropped:** RFC 8785 over the signed value, with or without decimals; the whole key in the terms; WebCrypto; a certificate chain; a wall-clock limit; `checkKinds` inside `policy`; a proof field on the delivery now (it waits for N226).

**Litmus tests.** Neutrality: holds; the verifier is built-in code in every adjudicator, and three fixtures show a deal with the check still ends by its terms when an adjudicator declines or goes offline. The hold: unchanged. Defended judgment: strengthened; a deterministic check can now verify a proof the seller attaches.

## D91. A release needs the work to pass and the key the seller committed (ADR-0046)

**Status:** needs Rafa, 2026-11-25.

**Proposed** by the session for roadmap row N226, the two-part release (plan task P-20), after a research pass (`docs/research/2026-11-25-two-part-release.md`). A decision Rafa can overrule. Design only: no code, schema or contract changed with it.

**Why now.** Rafa, 2026-11-23: payment is released only if the work passes the agreed checks and the key works. Today an accept pays for any key that is not empty, and an early accept or a waiver releases an envelope nobody checked (measured, research note section 1). Phase one has no party appeal, so nothing in the protocol returns that money. The next contract version is already due for D85's two fixes.

**Proposed:**

- **The terms name the release rule.** `settlement.release` is `on_decision_and_key`, or `on_decision` for today's rule, which a standing delivery keeps.
- **The seller commits to the buyer's sealed key in the signed delivery.** The commitment is one hash in a new `proofs` list, in the shape the delivery-proofs note reserved. Its first kind is `key_opens` and its first verifier `derived-seal/1`.
- **The buyer's sealed key becomes a pure function** of the content key, the commitment ID and the buyer's key, by HKDF-SHA256. Its layout stays, and the buyer opens it as today. In a scratch run two holders of one content key derived the same sealed key, and one seal took 1.7 ms (measured).
- **A decider recomputes that sealed key** from the content key that opened the work. A match passes. A mismatch fails like a required check: reject and refund. A decider that cannot open its own envelope still signs nothing (D81).
- **The rules contract pays only in a call that carries the committed key.** An accept with another key reverts. An early accept and a settlement with the key release only the committed key.
- **No stage, deadline, timeout or stored word is added.** Two signed types change, and the EIP-712 domain moves to 0.9.
- **A buyer's own signature still stands for both parts.** Nothing checks the key for a buyer that accepts early or signs a waiver. A proof the buyer can run itself joins the same list later, with no contract change.
- **One contract version carries this rule and D85's two fixes.** The amendments row adds no contract change for its waiver and its replacement, and its in-place amendment stays out.

**Open for Rafa:**

1. One step, as proposed, or two (accept first, then the key within a window), which also closes the key-in-calldata limit at the cost of a stage and a second transaction.
2. On a key mismatch, reject as proposed, or escalate so that a second adjudicator recomputes.
3. Whether the amendments row's named note hash rides in this version. Proposed: only if its build starts before the freeze.
4. A second-family review of the derived seal before the contract build starts.

**Dropped:** a signed flag from the decider; a bare hash-locked content key, which would publish the work; a zero-knowledge proof checked on chain; the commitment as a top-level delivery field; the in-place amendment in the same version; and a release in two amounts, which the row does not ask for and no deal has asked for (research note section 13).

**Litmus tests.** Neutrality: holds; the verifier is built-in code in every decider, the contract's check is a hash comparison, and six fixtures show a deal under the rule ending by its terms when the primary, both first deciders, every operator, the seller or the buyer is gone, or an adjudicator lacks the kind. The hold: no stage or timeout changes, and nothing new is stored. Defended judgment: strengthened; the key check is one more deterministic check before the panel, and a decider's wrong seal can no longer pay the seller.

## D92. An adjudicator signs no decision on a check kind it does not run (ADR-0045 amended, T-597)

**Status:** needs Rafa, 2026-11-25.

**Adopted** (Rafa may overrule) by the coordinator from a Fable research note of 2026-11-25 (`reports/crow-private/roadmap/triage/2026-11-25-fallback-unrun-kind.md`), built with the evaluator in T-597.

**Why.** ADR-0045 had a fallback that lacks a kind fail the check and sign a final reject, on the reading that the money moves the same way as an undecided deal. It does not: a reject pays the fee to the adjudicator that decided, and a default returns price and fee to the buyer. The reference fallback already signs nothing for a policy, registry, panel, reference file or envelope it cannot run (ADR-0036 section 3, D81, D21: no judgment, no fee).

**Rule.** An adjudicator signs no decision on a deal whose terms name a check kind outside its `checkKinds`, in a required or an optional check, at any role. As primary it declines the offer. A fallback triggers no takeover and signs nothing if someone else triggers one. An appeal adjudicator signs nothing on an escalation. So does a primary whose build lost the kind. The deal runs to the next adjudicator or to its default outcome. The refusal comes before stage 1, and a turn whose result is already kept still completes (ADR-0036 section 2).

**Built:** `apps/adjudicator/src/service.ts` (the check in `#runnable` and `#preflight`), the scenario runner, the fixture `neutrality.fallback-lacks-check-kind` (SimChain only, bonds), tests in `apps/adjudicator/src/check-kinds.test.ts`, and an operator notice (D31: warn, never refuse) for each named adjudicator whose registered `checkKinds` lacks a kind the terms name (`apps/operator/src/prepare.ts`, `checkKindNotices`). The seller's own offline preflight, which reads no adjudicator records, is not changed: it would alter the pinned `buy.mjs` and `try.mjs`.

**Amended:** ADR-0045 (Summary point 8, section 10, the rejected-alternatives row). D90's last proposed bullet reads as this rule.

**Litmus tests.** Neutrality: holds; a refused turn is a case the default already covers. The hold: unchanged. Defended judgment: strengthened; no decision rests on a check that did not run.

## D93. The match budget counts every engine step (T-599)

**Status:** adopted, 2026-11-25.

**Who decided.** The session for T-599, under the in-repository autonomy rule. Rafa may overrule any line.

**Why.** The match budget bounds the work of a delivery's checks by a count, 50,000,000 units (`CHECK_BUDGET`). It charged each code point and each state in the current set, but not the empty moves the engine follows between code points. On some accepted patterns one unit stood for much more work than on ordinary ones, so a delivery could take far longer to judge than the budget implies (T-593, Handoff; measured in the task).

**Decided:**

- **Count the empty moves.** Each split state the engine visits costs one unit, beside the existing charges. The engine keeps one set of visit marks for every pattern, so a call allocates nothing of the pattern's size and a compiled pattern holds no marks of its own.
- **A count, not a timer,** so the primary and the fallback adjudicator on one build reach the same result.
- **Effect** (measured): no check result changes on the 1,288 patterns and every delivery the tests and snapshots use; the largest conclusive run spends 2.4% of the budget. The heaviest shapes measured now cost about as much per unit as an ordinary pattern.
- **Cost.** A check whose pattern takes many empty moves, near the budget, may now run out and escalate where it passed or failed before. No shipped template or fixture is near that line.
- **Version.** The checks are not a kept version (`packages/judgment/src/kept/`), so the budget's accounting belongs to the build. The primary and the fallback adjudicator deploy from one build, as for T-593.

**Dropped:** a compile-time bound on how deep optional groups nest, alone or with counting. It refuses before signing, but it would refuse patterns the tests use and still miss shapes that cost as much without nesting (measured). A larger or smaller budget: the size is not the defect.

**Litmus tests.** Neutrality: unchanged. The hold: unchanged. Defended judgment: strengthened; stage 1's work bound now holds for every pattern a party can write.

## D94. The setup starts one child process, a Wrangler the person installed, and installs nothing at run time (T-478)

**Status:** adopted, 2026-11-25.

**Adopted 2026-11-25 by the journeys session (T-532), on Rafa's word.** Rafa may overrule it.

**How it was decided.** T-478 (PR 800) recorded it as its Decision 8 and named it for Rafa. Rafa's words to the journeys session (T-532): "Use Fable to review your recommendation here and make a decision". A Fable max-effort review read the branch at `7077c737` and accepted the decision with the changes below. The journeys session adopted the review's result, and T-478 built it in the same PR.

**Why a child process at all.** `setup.mjs cloudflare --key` must put the Worker's own key in the account's secret store without the key reaching a printed line, an argument or a file, and it must check the store before it writes. Only Wrangler talks to the store, so the command pipes the key into Wrangler on standard input. The other way, printing the key for a shell pipe, puts the key in the transcript of any assistant that runs the command without the pipe. Until now, no published bundle started a process (T-496).

- **One process, one tool.** `setup.mjs` runs `npx wrangler@4.151.3`, the repository's one Wrangler pin, for `cloudflare --key` and `leave`, and nothing else. `tests/site-bundles.test.ts` pins one import of `node:child_process`, naming `spawn` only, and one call with that version.
- **No install at run time.** There is no `--yes`, and the child's environment sets `npm_config_yes=false`. So npx runs only a Wrangler already installed, and never resolves or installs a package while the command runs. The person installs the pinned version first, once, with `npx --yes wrangler@4.151.3 --version`; the command says so when it is missing. The review measured that a warm cache runs offline and that a missing version exits 1.
- **No setting from outside.** The child gets an allowlisted environment, with no registry variable. It runs in the deploy folder, and a `.env`, `.dev.vars` or `.npmrc` there stops the run. The command refuses to run while a variable that picks an account, carries its credential, or changes where Wrangler sends or logs requests is set. Wrangler sanitizes its log and writes it to a folder that is removed when the run ends.
- **Corrects** D73's "nothing is installed" and the setup design's "no package is installed and npm is not in the path of a key", for `cloudflare --key` and `leave` only (dated notes under each).
- **For triage, not built:** a lockfile for Wrangler installed with `npm ci --ignore-scripts`, so its own dependencies are pinned too; a Worker that makes its own key in its Durable Object, so no key passes through the party's machine.

**Litmus tests.** Neutrality: unchanged; Wrangler talks only to the party's own account. The hold and defended judgment: unchanged.

## D95. A seller's own Worker takes the address the person typed, and the deploy's own record must show it before the key is made (T-478)

**Status:** adopted, 2026-11-25.

**Adopted 2026-11-25 by the journeys session (T-532), on Rafa's word.** Rafa may overrule it.

**How it was decided.** T-478 (PR 800) recorded it as its Decision 6 and named it for Rafa, because it replaced the task's criterion "it checks that the account has a `workers.dev` subdomain before a first deploy there". Rafa's words to the journeys session (T-532): "Use Fable to review your recommendation here and make a decision". The Fable max-effort review accepted the typed address and added a check. Its finding: the premise that the address cannot be checked without the account's token was wrong, because Wrangler writes the deployed address to a file. The journeys session adopted that result, and T-478 built it in the same PR.

- **The address is asked.** `cloudflare --at` takes `<name>.<subdomain>.workers.dev`, or a host on a zone the party has on Cloudflare. The setup never reads the account's token, so it never infers the subdomain. The question says where the dashboard shows the subdomain, and that an account with none sets one first.
- **The deploy's record decides.** The printed deploy line sets `WRANGLER_OUTPUT_FILE_PATH=deploy-output.ndjson`. `cloudflare --key` makes no key unless that file's `deploy` entry for the Worker lists the typed address among its `targets`; a wrong subdomain stops it there. The file's shape comes from Wrangler 4.151.3's own code, read near `cli.js` lines 165433 and 181016, and is not yet measured on an account.
- **The card waits for the check.** The card's quote entry is written by `cloudflare --key` once the check passes, not when the deploy is prepared.
- **The live check proves the Worker, not the card.** Run from the folder, `check --published` signs a fresh nonce with the folder's key. The Worker answers with a signature of its own key, whose address `--key` recorded. A responder that echoes the public card, or a Worker with another key, fails. A test shows both.

**Litmus tests.** Neutrality: the party's own account and address, chosen by the party; no Crow account, zone or route. The hold and defended judgment: unchanged.

## D96. Every judgment step is charged to the check budget (T-607)

**Status:** adopted, 2026-11-25.

**Who decided.** The session for T-607, under the in-repository autonomy rule. Rafa may overrule any line.

**Why.** Stage 1 bounds the work of a delivery's checks by one count, 50,000,000 units (`CHECK_BUDGET`). D93 made one unit stand for about the same work on every pattern. Outside the pattern engine, several steps did work on a party's delivery or terms that the budget did not count, so a delivery could take far longer to judge, or hold far more memory, than its size and its terms suggest (measured in the task).

**Decided:**

- **Charge every step.** The column checks charge one unit per cell they read, the JSON Schema keywords one per name they look up, and every scan one per 16 characters. Building a set entry costs `SET_UNITS`. `enum`, `const` and `uniqueItems` charge the canonical form of the value they compare. Building the table charges its length and its cells. The cost model is in `packages/judgment/src/checks/cost.ts`.
- **Do repeated work once.** A run builds the table, counts hidden characters and reads each reference once, and every check that needs them shares the result. A reference is kept only until the last check that names it, and the JSON table reads the run's one JSON parse (T-597), which stays uncharged because `signature_valid`'s charges are part of its kind. Terms constants (`enum`, `const`, `type`, `required`) are prepared when the schema compiles, and each check compiles once per run.
- **A fixed depth for canonical forms.** `enum`, `const`, `uniqueItems` and a JSON table cell refuse a value nested deeper than `MAX_CANONICAL_DEPTH` (1,000), as they refuse other values canonical form cannot write. Before, the limit was the engine's stack, which depends on the moment, so two adjudicators could disagree.
- **Bound compiled patterns before signing.** A JSON schema's patterns together hold at most `MAX_SCHEMA_STATES` (20,000) NFA states; `validateCheck` refuses a schema over it, as it refuses one over `MAX_SCHEMA_NODES`.
- **Bind the anchors as RegExp does.** In a `json_schema` `pattern`, a leading `^` binds to the first top-level alternative and a trailing `$` to the last: `^a|b` finds the `b` in "xb". Whole-cell matches (`regex_match_rate_min`) do not change.
- **Counts, not timers,** so the primary and the fallback adjudicator on one build reach the same result.
- **Effect** (measured): no check result changes on any check and delivery the tests and snapshots use, and none in 20,000 random checks on random deliveries run against the old code. The largest conclusive run in the tests spends 2.1% of the budget (1.4% before). The table of a delivery takes one array instead of one per row.
- **Cost.** A check near the budget may now run out and escalate where it passed or failed before. A schema whose patterns exceed 20,000 states is refused at offer time, and an already signed one fails as invalid. A `pattern` with an anchor beside top-level alternation may now pass where it failed. A value nested deeper than 1,000 now fails those checks every time. No shipped template or fixture meets any of these cases.
- **Version.** The checks are not a kept version (`packages/judgment/src/kept/`), so the primary and the fallback adjudicator deploy from one build, as for D93.

**Dropped:** caps on the size of `enum`, `const`, `type` and `required` in the terms (D31: parametrize, don't restrict); charging the cost once it is known, by time; refusing an anchor beside top-level alternation, which `RegExp` accepts; charging the run's one JSON parse, which would change `signature_valid`'s pinned charges.

**Litmus tests.** Neutrality: strengthened; no party can make a judging pass much slower than the budget allows. The hold: unchanged. Defended judgment: strengthened; stage 1's work bound now holds for every check a party can write.

## D98. Three check kinds read the recorded data (ADR-0047, T-610)

**Status:** adopted, 2026-11-25.

**Who decided.** The session for T-610 (plan item P-04, row N225), under the in-repository autonomy rule. Rafa may overrule any line.

**Why.** `signature_valid` (D90) proves that a pinned key signed a recording, not what the recording shows. A robot deal needs the delivery held to the buyer's order: the arm passed through its waypoints, in time order, with one value per sample in every column. No kind of schema v0.13 holds rows in time order, compares columns row by row, or counts entries of a JSON array.

**Decided:**

- **`passes_through`:** rows r1 < r2 < ... exist such that at row rk every series is within an integer `tolerance` of waypoint k, per axis. Up to 32 series and 1,024 waypoints.
- **`monotonic_column`:** each step between consecutive rows lies between `minStep` (default 0) and `maxStep` (default none). `minStep` 1 is strict; `minStep` equal to `maxStep` holds a fixed rate.
- **`equal_lengths`:** 2 to 32 JSON arrays, by pointer, have one length.
- **A series** is a JSON array at a pointer or a column of the tabular view. Every entry must be an integer; a decimal sample fails the check, and nothing is rounded.
- **Every bound is an integer** with the safe range as its limits, in the schema and in `validateCheck` (ADR-0022).
- **Work:** from the shared budget, charged as D96 charges every step: 1 unit per series and for the pointer it walks or the header it searches, 1 per entry read, 1 per coordinate or step compared. No clock.
- **Schema v0.14,** additive. The EIP-712 domain version and `commitment.schemaVersion` stay 0.8.

**Left out:** an unordered `passes_through`, one tolerance per series, a decreasing variant and a Euclidean distance. Each is one optional parameter or kind later, when a deal needs it.

**Litmus tests.** Neutrality: holds; built-in code, the same result at every adjudicator (`neutrality.data-checks-primary-offline`). The hold: unchanged. Defended judgment: strengthened; stage 1 can hold a recording to the buyer's order.

## D99. The hidden-character count reads decoded JSON strings (T-608)

**Status:** adopted, 2026-11-25.

**Who decided.** The session `hidden-and-ids`, under the in-repository autonomy rule. Rafa may overrule any line.

**Why.** The count a buyer writes into a required check should match what the buyer's own reader sees in the delivery. For JSON, that reader sees decoded strings.

**Decided:**

- **Count raw text and decoded strings, once each.** For `application/json`, the count reads the delivery with its string escapes decoded. A character written literally counts once; a decoded one counts once. Keys count as well as values.
- **Other formats** are unchanged.
- **Charge.** The decode runs once per delivery, shared by every hidden-character check, and is not charged to the budget: it is linear and bounded by the store limit (measured 0.6 to 1.1 s on 10 MiB), like the JSON parse. Charging it (measured) made a required result flip to escalate on a large delivery that cost the budget elsewhere, so it waits for the work-budget change to charge it with the rest. The change is `hiddenText` in `checks/index.ts` and one line in the check's branch of `evaluate`.
- **Version.** The checks are not a kept version (`packages/judgment/src/kept/`), so the rule belongs to the build. The primary and the fallback adjudicator deploy from one build.
- **Effect** (measured): no judgment result on the tests and snapshots changes.

**Dropped:** counting the parsed value instead of the text (it counts fewer characters on some inputs, and a delivery that does not parse has no value).

**Litmus tests.** Neutrality: unchanged. The hold: unchanged. Defended judgment: strengthened.

## D100. Check ids are unique within the terms (T-608)

**Status:** adopted, 2026-11-25.

**Who decided.** The session `hidden-and-ids`, under the in-repository autonomy rule. Rafa may overrule any line.

**Why.** An id names one check. Terms in which two checks share an id are self-contradictory (D31), and a result keyed by id should have one meaning.

**Decided:**

- **Refuse repeated ids before signing.** `parseCommitment` and `parseAnyCommitment` refuse a plaintext commitment whose `acceptance.deterministicChecks` repeat an id. The rule lives in the parser's rules, so the schema and its version do not change. `examples/check-terms.ts` warns about the repeat.
- **Keep every result apart.** `runChecks` reports each check under its own id (the first use of an id keeps it; a later repeat gets `id-2`, `id-3`, skipping ids the terms use), in the outcome and in the inconclusive list. Terms signed before the rule, and the opened body of a private commitment, run through it. Aggregation is untouched: it is a kept version (ADR-0036), and changing it would need a new version.
- **Effect** (measured): no result on the tests and snapshots changes.

**Dropped:** a schema rule (a change needs an ADR and a version bump); matching by position inside `aggregate` (a new aggregation version).

**Litmus tests.** Neutrality: unchanged. The hold: unchanged. Defended judgment: unchanged.

## D101. The buyer's tools refuse an offer whose seller is not the one the buyer named (T-611)

**Status:** adopted, 2026-11-25.

**Who decided.** The session for T-611, under the in-repository autonomy rule, after a research pass. Rafa decided the same day that binding a seller's key to its published identity waits until after the case studies (roadmap row N228). He allowed this change to alter the pinned `site/buy.mjs`, so its buyers get the check too ("Yes, allow it", Rafa, 2026-11-25); for this change only, and the rule that `buy.mjs` stays pinned is otherwise unchanged. Rafa may overrule any line.

**Why.** Terms are public once offered. Anyone can copy an offer, sign the copy with their own key and name the same buyer. Settlement binds a deal to the key that signed it and accepts a delivery only from that key (`contracts/src/HoldbackRules.sol`, `_acceptDelivery`), so the copier, not the seller the buyer meant, delivers and is paid. The buyer's tools checked that the signature recovers to `seller`, never that `seller` is the company the buyer meant. Only the buyer can know that, from the seller's own channel (D32).

**Decided:**

- **The address comes from the seller's own channel.** The seller's card at its own origin, or a message from it: never the offer, an operator or the quote answer's own claim. The buyer names it to `makeKeys` (`{seller}`), to `buy-with-signer.ts` and `own-buyer.ts` as `CROW_SELLER` or the terms file's `seller` (the same address if both), and to `take.ts` as `CROW_SELLER`. The key file keeps it, so the approve run checks it again.
- **A named seller binds.** `readOffer` refuses an offer another key signed before it shows it, and `checkOffer` refuses it again, naming `seller`. `take.ts` refuses a standing offer at another seller address before it shows it.
- **An offer the buyer did not ask for needs a name.** `checkOffer` refuses an offer this key did not ask for with `quote` unless `makeKeys` was given the seller. The approval's own `seller` does not count: an approval built from the shown offer carries the offer's seller.
- **An offer the buyer asked for needs none.** `quote` binds the key to the commitment ID the seller's own quote route answered, at the URL the buyer chose, so a copy cannot take its place there. `quote` takes https, or http on this machine only, and follows no redirect, since that origin then stands for the seller. Naming the seller stays the buyer's option.
- **Effect** (measured): the tests show a copy signed by another key refused, naming `seller`, and the real offer passing. Existing callers that quote first see no change. A library caller that reads an offer it found, with no seller named, is now refused.

**Dropped:** refusing every offer without a named seller (it breaks the quoted path for no gain, D31); a warning only (an unattended agent does not read warnings); comparing the quote answer's claim (the commitment ID already binds it); any schema, signed type, route or contract change.

**Later (N228).** The research recommends one rule as the foundation: a buyer funds only a fingerprint (the commitment ID, or a standing template) that reached it from the seller, fetched from an https origin the buyer named or checked against an address the buyer named. Settlement already binds that fingerprint to the seller's key. The durable upgrade is a long-lived root key that signs each seller key with the existing `Delegation` certificate, carried on the seller's channel. The options, and the small follow-ups, are in the task file (`docs/tasks/T-611-buyer-pins-the-seller.md`, Handoff). Nothing is built for N228 before the case studies.

**Litmus tests.** Neutrality: unchanged; the check runs on the buyer's machine and stops no valid commitment. The hold: unchanged. Defended judgment: unchanged.

## D102. The nesting cap is a count, not the stack (T-613)

**Status:** adopted, 2026-11-25.

**Who decided.** The session `column-depth-cap`, under the in-repository autonomy rule. Rafa may overrule any line.

**Why.** D96 capped canonical forms at `MAX_CANONICAL_DEPTH` (1,000 levels), but `canonical` still walked a value by recursion, one call per level. A JSON-table cell under the cap could exhaust a small stack first: at `--stack-size=100` a cell 500 levels deep failed, while Node's default stack passed it (measured, T-613). The primary and the fallback adjudicator may run with different stacks, so they could disagree on one delivery, which the neutrality test forbids. Found by PR 809's red team (T-610).

**Decided:**

- **Walk without recursion.** `canonical` keeps its own stack of open arrays and objects, so its stack use does not grow with depth. It writes the same text and charges the same units in the same order as before (a property test checks both against the recursive walk). This covers every caller: a JSON-table cell, `enum`, `const` and `uniqueItems`.
- **Keep 1,000 levels.** A value nested exactly 1,000 levels passes; one more is refused, at every stack size (a test runs the checks at `--stack-size=100` and `--stack-size=4000` and gets the same outcomes).
- **Name the failure.** A JSON-table cell past the cap fails with `JSON row <n> has a cell nested deeper than 1000 levels` (`reference: ` before it for a reference table), not the generic `deliverable could not be read as a table`. The line names the row, never the column or the value (T-610). `enum`, `const` and `uniqueItems` on a value past the cap fail with `a value is nested deeper than 1000 levels`.
- **Effect** (measured): no snapshot or other test result changes.

**Dropped:** converting only the columns a check reads. It would still recurse on a column a check reads, and leaves `enum`, `const` and `uniqueItems` as they were.

**Litmus tests.** Neutrality: stronger; two adjudicators reach the same result on a deeply nested delivery whatever their stack size. The hold: unchanged. Defended judgment: unchanged, apart from the detail line.

## D103. A pattern that meets a string too long to match fails the check (T-614)

**Status:** adopted, 2026-11-25.

**Who decided.** The session `overlong-pattern`, under the in-repository autonomy rule. Rafa may overrule any line.

**Why.** The pattern engine reads at most 10,000 code points of a string. It answered "no match" for a longer one. `not` turned that answer into a pass, so a required "must not contain" rule passed padded work, and on a checks-only deal the seller was paid (measured). `oneOf` could pass the same way. A string the engine does not read has no answer, so no result may rest on one.

**Decided:**

- **Fail the `json_schema` check.** The engine throws `SubjectTooLong` instead of answering. No schema keyword catches it, so the check fails wherever the pattern sits: under `not`, `anyOf`, `oneOf` and any nesting, and also where another branch would have passed. The line is `a pattern met a string over 10000 code points`. A required check rejects the delivery.
- **Fail closed by default.** A new caller of the engine that does nothing gets a failed check.
- **`regex_match_rate_min` is unchanged.** It does not count such a cell as a match. More matches only help that check, so the cell never helps it pass. It opts in by calling `countsAsMatch`.
- **A pattern that is not read decides nothing.** A keyword that fails first still ends its schema object. So `"maxLength": 10000` beside a pattern in an `anyOf` branch is a definite failure for a long string, and a buyer can use it to let another branch accept long strings.
- **One key order where order decides.** Key order can change pass or fail only under `not`, `anyOf` and `oneOf`: a keyword that fails first keeps a later pattern from being read, and elsewhere either way fails the check. The commitment ID hashes the terms with sorted keys, so two nodes may hold one deal's terms in two key orders. Under those three, `json_schema` reads keywords in a fixed order (tests of the value itself, then `pattern`, then keywords that hold subschemas) and property names sorted. Everywhere else it reads both as written, as before. So `maxLength` beside a pattern is read first under those three whatever the terms' order.
- **Not changed:** outside those three, which failure line a check reports, and whether it runs out of budget before a failure, can still follow the key order, as before.
- **Counts only.** No timer, and no step is charged more or less than before. A schema with no `not`, `anyOf` or `oneOf` whose patterns meet no over-long string gives the same result, line and charge as before.
- **Version.** The checks are not a kept version (D99). The rule belongs to the build, so the primary, fallback and appeal adjudicators deploy from one build. A deal already signed is judged under the new rule after the deploy.
- **Effect** (measured): no existing scenario snapshot changes. None of the 41 `json_schema` checks in the repository's data files before this change holds a pattern under `not`, `anyOf` or `oneOf`. Over 32,365 random schemas without those three, on strings under the cap and small budgets, results, lines and charges equal `main`'s.

**Dropped:**

- **Inconclusive.** It escalates, even for an optional check. The appeal adjudicator runs the same checks and signs nothing, so the seller could force the default outcome by padding.
- **One sorted order for the whole schema** (the first build of this change). Sorting put `properties` ahead of `required` and `type`. A seller could then spend the budget before the cheap failure, and turn a reject into an escalation (red team, measured).
- **A third answer, "unknown", carried through `not`, `anyOf`, `oneOf` and `allOf`.** It would keep a pass that another branch proves. Every keyword, now and later, would have to carry it, and one that did not would pass again.
- **A larger cap.** Any cap leaves a longer string.
- **Refusing a negated pattern at the offer.** D31: the terms are not wrong, and `oneOf` has the same problem.

**Litmus tests.** Neutrality: unchanged. The hold: unchanged. Defended judgment: strengthened.

## D104. A reject returns the price after a grace period the terms set (ADR-0048)

**Status:** adopted, 2026-11-25.

Rafa, 2026-11-25: "Yes, adopt it". The terms gain `timing.rejectGraceSec`, default 0. Above 0, a reject pays the decider's fee and holds the price for that period: the buyer alone may accept the posted delivery at the agreed price, or both parties may sign a split; when the period ends, anyone triggers the refund. An accept is never delayed. With 0, and for deals decided by checks alone, nothing changes. No contract change now: it ships with the next contract version (D85), with a schema version bump and the changes ADR-0048 lists. Raised by a live deal on 2026-11-25 in which judge outputs failed the verdict schema and a delivery that passed every check was refunded at once, with no move left to a buyer who wanted the work. The open points (the field's name, the split during the period, a buyer's accept while the deal is escalated or with the fallback, and the setup tools' defaults for rubric deals) take the research note's defaults until Rafa says otherwise.

Amended (Rafa, 2026-11-25: "Default for rubric deals"): Crow's setup tools and templates write `rejectGraceSec: 86400`, one day, for every deal with a rubric, and 0 for deals decided by checks alone. A default the parties can change, not a protocol minimum (D31); terms that leave the field out still get 0 (ADR-0048, open point 4).

## D105. Free text over its cap is cut and the verdict is kept (ADR-0049)

**Status:** adopted, 2026-11-25.

Rafa, 2026-11-25: "Yes, adopt it". A judge's free text over its length cap (300 characters for evidence and injection evidence, 600 for the rationale) is cut to the cap, ends with `[cut]`, and the adjudicator records the cut in the aggregate's reasons; the verdict counts. Every other schema failure stays an abstention, and the cut never touches scores, ids, booleans or `overall`. The canary and URL scans run on the full text before the cut. No schema change: it ships as aggregation version `agg-5`, with today's filter frozen for `agg-3` and `agg-4`. The hard rule gains one sentence, which lands with the build: "One exception: free text over its length cap is cut to the cap and the cut is recorded. Nothing else is repaired." The caps are a privacy and injection bound, not a protocol constraint; the harm was the penalty, which on 2026-11-25 discarded half a panel's verdicts and refunded a delivery that passed every check.

## D106. Judges return coded verdicts, and the public record keeps no judge text (ADR-0050)

**Status:** adopted, 2026-11-25.

Rafa, 2026-11-25: "ok fix it", on judges answering "as code, not raw text", with "a fixed character count" and "privacy controlled"; then "Cut rule, then T-616". A judge answers per criterion with a score, one to three reason codes from a closed list of 16 and up to three references into the work, plus `overall`, the injection flag and up to three injection kinds from a closed list of 6; no rationale or evidence prose. Decision fields stay strict and abstain as today; an unknown code, an extra item, a reference that does not resolve or an unknown key is dropped and counted on the seat. The public judgment record keeps no judge-written text: each resolved reference is kept as a 16-hex anchor that only a holder of the work can match. It ships as schema v0.15 (additive), template pair 3 and aggregation version `agg-6`, built after `agg-5` (D105) merges; ADR-0049's cut rule stays kept for every policy that binds `agg-5`. The default moves to `agg-6` only after a live calibration on Sepolia that judges the same deliveries under both formats and reports how far the scores agree, through Rafa's deploys (T-616). Built in T-616 on 2026-11-25 (carried, not the default); the hard rule's two exceptions now stand in one sentence.

## D107. Crow's adjudicators hold a rubric deal's reject before signing it, the interim for ADR-0048 (ADR-0051)

**Status:** adopted, 2026-11-25.

Rafa, 2026-11-25: "Yes, build it", with the research note's recommended answers: build it now; take the hold from the terms; include the appeal adjudicator's hold; do not hand the buyer the signed reject early. On a deal whose terms carry a rubric, Crow's adjudicators sign an accept or an escalation at once and hold a reject: the primary signs at the record's `decidedAt` plus `judgeWithinSec` minus 600 s, the appeal adjudicator after an escalation at `decidedAt` plus `appealDecideSec` minus 600 s, and neither later than its deadline minus 600 s nor more than a day after the record. Only a service that keeps its judged results holds. The fallback signs at once, and a window of 600 s or less holds nothing. Until the reject is signed the deal stays `Delivered` or `Escalated`, so the buyer can accept or both can settle with today's contracts. Crow's seller tools write 87,000 s for both windows on a rubric deal (`rubricTiming` in the seller adapter); `prepare/offer` keeps its defaults, because clients that verify a prepared offer against the documented 300 s would refuse anything else (measured on `examples/verify.ts`). ADR-0031 section 8 stands: a decision is final when written; only the time of writing moves. When the next contract version ships, ADR-0048 replaces this hold. No contract, schema or signed type changes. Built by T-619.

## D108. Judgment reads at most 1 MiB, so every host judges alike (T-624)

**Status:** adopted, 2026-11-25.

**Who decided.** The coordinator session chose the approach (option A: a judged-intake limit), and the session `heap-bound` set the number under the in-repository autonomy rule. Rafa may overrule any line.

**Why.** A deal's outcome must not depend on where it is judged (ADR-0001). Judgment needed a heap of about 40 to 50 times the delivery's size (measured, T-624; 18 delivery shapes: JSON cells, nesting, rows and empty objects, CSV, plain and two-byte text, base64). At 10 MiB, the most a store keeps, every shape crashed Node with an out-of-memory error at a 128 MB heap, and most also at 256 MB. A 128 MB Durable Object would fail where a large Node adjudicator decides. A seller could then crash one adjudicator and be judged by another. The screen alone on 10 MiB of plain words needed about 384 MB: each global regex replace holds every match, and all three kept screens run several on the whole text. So a bound on JSON alone would not have been enough. Found by PR 818's red team (T-613), widened by T-624's measurements.

**Decided:**

- **A bound, not a rewrite.** Intake judges at most `JUDGED_MAX_PLAINTEXT_BYTES`, 1,048,576 bytes (1 MiB) of plaintext. A larger delivery is refused as `payload_too_large`, the existing seller-fault rule: the adjudicator rejects without a panel, and the seller's preflight refuses it the same way. No check and no screen reads it, so no kept screen version changes.
- **Normalized length too.** NFKC can lengthen text: U+FDFA, 3 bytes, becomes 18 UTF-16 units, so 1 MiB of it exhausted screen-1 at 256 MB (red team, measured). Intake therefore also refuses, as `payload_too_large`, a delivery whose normalized text is longer than 1,048,576 UTF-16 units, or whose text is once its `\u` escapes are decoded and normalized, since the screen reads that view too.
- **Linear normalization.** A run of variation selectors made normalization quadratic: 1 MiB took 513 s (red team, measured), beyond a Durable Object's CPU limit while a Node host decides. The walk back over a run now keeps a memo. Its output is unchanged (a property test holds it to the old walk), so no kept screen version moves, and the heap test caps each case at 60 s.
- **References too.** Stage 1 reads a reference file as it reads the delivery, so a reference over the same limit is unavailable: an adjudicator does not accept terms that name one. The check fails it by name (`reference is <n> bytes; judgment reads at most 1048576 (the judged-intake limit)`).
- **1 MiB, not 2 MiB.** At 1 MiB, stage 1 and each kept screen fit a 64 MB heap on every shape, half of a Durable Object's 128 MB. At 2 MiB the base64 shape needed more than 112 MB of old space, and a 128 MB isolate also holds young-generation and external memory (measured in Node; the isolate's share is inferred). A test runs every shape at the limit and one byte past it at `--max-old-space-size=64`, `=128` and `=512` and gets the same records.
- **Published before signing (D31).** Discovery states `limits.maxJudgedPlaintextBytes`. `site/ref/limits.txt`, `ref/http-seller.txt`, `ref/checks.txt` and `docs/api.md` state the number, and `examples/check-terms.ts` warns when a `row_count_range` check accepts more rows than can fit (at least one byte per column per row).
- **The store cap stays 10 MiB** for storage (`MAX_PLAINTEXT_BYTES`, `limits.maxCiphertextBytes` up to 10,485,760). Crow's Durable Object store keeps 1,048,576 ciphertext bytes, which is less plaintext than the limit, so nothing Crow's own adjudicators judge today changes.
- **When to raise it.** Raise it when a measured need for larger judged work appears, and with option B's rewrite if that is ever needed. Option B means making the heavy screen passes lean with byte-identical output for every kept version (chunked replaces, a streaming read of JSON strings), plus a value bound for JSON in stage 1. The heap test then sets the new number.

**Dropped:**

- **B, keep 10 MiB judged and rewrite the frozen screens.** It is large and risky: each pass of screen-0, -1 and -2 needs a differential test against its frozen original.
- **C, publish a heap floor per stored byte.** A host below the floor would act as an offline adjudicator, so the result would still depend on the host.
- **A JSON value bound only.** Measured: plain text and CSV crash at the same sizes.

**Known residual (red team, Medium).** The limit belongs to this build, not to the signed policy or the registration. A primary and a fallback on different builds can still disagree on a delivery between 1 and 10 MiB, as on any unversioned check change (D102, D103). Binding the limit to the policy needs `spec/schemas/adjudicator.schema.json`, so it would take an ADR and a version bump. Crow's own nodes cannot store a delivery or a reference over the limit.

**Litmus tests.** Neutrality: stronger; every adjudicator on this build with a 64 MB heap or more judges the same deliveries the same way. The hold: unchanged. Defended judgment: unchanged for deliveries up to 1 MiB; a larger one is rejected before judgment, as a 10 MiB one was before.

## D109. The held reject's gaps from the partner C rehearsal (T-625, ADR-0051 amendment)

**Status:** adopted, 2026-11-25.

The rehearsal on the live build found five gaps; the coordinator asked for them in one PR. The seller adapter keeps every delivery its own key signs and hands it to the deal's buyer, signed for by the buyer, by `shareDelivery` (default `"held-reject"`: only while the primary's published reject is held in `Delivered`), so the buyer's accept can run; the body lets the buyer read the work before it pays, the seller's choice (D32). The buyer's deal record checks a published, unsigned record by the delivery it names. `GET /v1/commitments/{id}/judgments` serves every record, as the API review of 2026-11-02 planned (OpenAPI revision 0.4). The adapter's rubric default fills only the windows a seller's file leaves out (D31). A filter abstention's detail on the member entry needs a `spec/schemas` version bump and waits for PR 835's v0.15.

## D110. The held reject's delivery share carries no envelope (T-625, ADR-0051 amendment)

**Status:** adopted, 2026-11-26.

The coordinator's call, recorded for Rafa's review. A buyer that could read the work during a hold and then let the refund through would get it free, so the coordinator asked first whether the buyer's lone accept needs the buyer's key envelope. It does not need it from the buyer [measured]: `earlyAccept` takes a key proof that carries the envelope (`HoldbackRules.sol:360`), and the relaying operator builds that proof from the delivery it holds (`evm-settlement.ts`, `early_accept`); the buyer signs only the attempt and the posted delivery hash. So the seller adapter's share, under its default `"held-reject"`, carries the delivery's hashes and no envelope; `held-reject.ts --accept <adapter>` checks the hash against both operators and accepts naming it; the buyer gets the key only with its payment. Such a buyer cannot check its envelope opens before it pays; with the seller's full signed delivery it still can (D32).

## D111. The live judges are Opus 5.5, Gemini 4 Neon and DeepSeek V4 Pro, and an escalation repeats two of them (T-631)

**Status:** adopted, 2026-11-26.

Rafa, 2026-11-26: "change from Sonnet to Opus 5.5", then "To start, let's only do 3 judges: Opus, Gemini Neon, and Deepseek", then "5 seats, repeat models". `config/judges-live-2.yaml` seats `claude-opus-5-5`, `gemini-4-neon` and `deepseek-v4-pro`, one per family. The schema filter voided `claude-sonnet-5`'s verdict in 7 of 8 live panels, and under `agg-5` each voided verdict escalated; a probe found the model inventing a criterion key (docs/decisions/registry-log.md). A first-instance panel seats all three. The escalation panel stays five seats, so the policy, its hash, the schema and the rulebook's `panelPolicyMin` are unchanged. `selectPanel` now fills a panel larger than the registry by seating judges a second time, each at most twice, with the seed choosing which. Before, it refused such a panel, so no existing panel moves. The pipeline accepts a judge's own second seat (`<id>:2`) and still refuses any other repeat of a model. A 3-seat escalation was considered and dropped: it needed ADR-level schema changes, and it contradicted the rulebook every deal signs. Only the registry new deals bind changes, in two deploys (ADR-0036), and the flip makes `HOLDBACK_GOOGLE_API_KEY` required.

**Litmus tests.** Neutrality: unchanged; the parties bind a registry by hash, and old deals keep theirs. The hold: unchanged. Defended judgment: two families minimum, commit-reveal seating and no re-roll hold. Three families now sit on every panel, up from two. A repeated seat doubles one model's weight in an escalation, and the seed, unknown to the seller at delivery, picks which. No decision can rest on one family.

## D112. A buyer proposes to a seller through the operators' request inbox (ADR-0057, T-654)

**Status:** adopted, 2026-12-02.

Rafa chose the flow on 2026-12-02 for partner B's next robot test: the inbox, not an intake server the lab hosts. A buyer's agent posts a sealed `Request` to any operator (`POST /v1/requests`), addressed to a seller's address and signed by the buyer's key under the pinned domain; its ID is the EIP-712 digest, the same at every operator. The proposal inside is a `crow-proposal` sealed to the key on the seller's card (`intake.encryptionPublicKey`), so no key registry and no new cipher. The seller lists the requests to its address with its own read token (`GET /v1/requests`, list scope, audience required) and hears of each new one as `request.received` on the stream it opens with that token, with no `id` line. It answers with an ordinary offer from that address, the request ID as the offer's nonce by convention, or not at all; the buyer finds the offer with `GET /v1/commitments?party=<buyer>&role=buyer`. Schema 0.16, additive; the EIP-712 domain stays 0.8. Limits are one operator's service limits in discovery (`limits.requests`): 24,576 bytes, 7 days' retention, and on the demo 100 new requests per client per operator a day and 2,000 in all [defaults guessed]. This reverses D74's declined static-page seller for this one message, and ADR-0042's "no operator stores anything about a seller": an operator now keeps sealed requests until they expire, and still stores no contact. Open for Rafa: read-auth on the list, the notice's reach, the defaults.

**Litmus tests.** Neutrality: a request binds nobody, moves no money and runs no deadline, and settlement never reads the inbox; an operator that withholds one only delays a deal, and the buyer posts the same bytes elsewhere or hands them over (`neutrality.operator-withholds-request`). The hold: unchanged. Defended judgment: unchanged.

## D113. A seller's refusal reason reaches the buyer (T-666, ADR-0057 amendment)

**Status:** adopted, 2026-12-03.

Rafa approved the build on 2026-12-03 ("Build it now") for partner B's robot lab, question 4.

A seller that will not quote can now tell the buyer why, in at most 200 characters.

- **On `POST /quote`.** The seller's job API answers its quote call with a 4xx status other than 408 and 429, and `{"reason": "…"}`. The seller tool adds the cleaned words to its usual 502 `seller_api_failed` body as `sellerReason`.
- **In the request inbox.** The seller sends a sealed `Request` back to the request's `from`, holding `{"type": "crow-decline", "requestId", "sellerReason"}`. It does this when its person declines with a reason, or when its quote call refuses one with a reason.
- **Neither path adds a route, a schema field or an operator change.** Without a reason, both behave as before.

**Research.** A Fable max-effort pass compared three options for the inbox path: a reverse request, a status read on the operators, and a reply URL in the proposal. It recommended the reverse request, which needs no operator change; two SimChain operators took and listed one [measured]. A status read needs a signed type, two routes, schema 0.17 and a deploy, and makes the operators keep outcomes [inferred]. A reply URL makes the seller's tool call a stranger's address from its own network [inferred].

**Litmus tests.**
- **Neutrality:** a decline binds nobody and moves no money. An operator that withholds one leaves today's silence.
- **The hold:** untouched.
- **Judgment:** untouched. The reason is one party's words reaching another party's agent, so both ends treat it as hostile text: capped, stripped, shown quoted, never parsed. The runner never gives it to its model.

**Overrule by:** dropping the `sellerReason` field and the decline convention. Nothing on the chain or in the API contract depends on either.

## D114. Crow's servers keep no readable deal content once a deal settles (ADR-0058, T-667)

**Status:** adopted, 2026-12-03.

Rafa set the rule on 2026-12-03: once a deal is settled (its final state, never a timer), the rails keep no plaintext of its content; ciphertext only the parties open may stay, and so does the minimal signed record; the buyer's and the seller's copies are theirs. Each new judgment record seals every check and screen `detail` and every judge's written reasons to the buyer, and to the seller when its terms name `deliverable.sellerEncryptionPublicKey`; `recordHash` covers the sealed notes, so the on-chain decision binds them and today's clients still verify the record. At the final state each operator deletes the adjudicators' kept results and drafts, redacts records written before the change, and signs a deletion record (`GET /v1/commitments/{id}/deletion`) naming each deleted item's kind and SHA-256 and the model providers outside its reach. The terms body moves to a hashed form in events from the start, with the book's copy dropped at the final state (the next PR of the track). The operator's idempotency cache holds no content and is not evicted, which keeps exact replays. A test fails when a log line carries terms or delivery text. Schema 0.17, additive; the EIP-712 domain stays 0.8. Open for Rafa: sealing before sellers add a key (a notice tells them), and the zero-salt digest of pre-0.17 records.

**Litmus tests.** Neutrality: deletion reads only the final state, touches nothing settlement needs, and no party can trigger it (`neutrality.deletion-waits-for-final`). The hold: unchanged. Defended judgment: the judges and the aggregation are unchanged; appeal panels never read an earlier record's text.

## D116. Each adjudicator opens a delivery with a key made for that deal, erased at its final state (ADR-0059, T-675)

**Status:** adopted, 2026-12-03.

One secret in the World derives all three demo adjudicators' decryption keys, and the ciphertext stays public, so whoever holds it opens every past and future delivery. From this change each adjudicator named in a deal makes a fresh key pair for that deal after the primary accepts, keeps the secret half in its own store and publishes the public half as an EIP-712 `DealKey` signed by its address. The operators serve it in `recipients` beside the registration key; sellers seal to a signed one from any operator, and to the registration key when none is served or two operators serve different signed ones, so old sellers keep working. The deletion at the final state erases every deal secret and lists it as `deal_key`. An adjudicator that lost its key does not judge; its turn passes. The registration key stays, unrotated, for standing offers and sellers that have not updated: a standing delivery is sealed months ahead and the adjudicator cannot list those offers, so erasing old epoch keys would break them; per-offer keys are the follow-up. Erasure in a Durable Object is final 30 days later, when point-in-time recovery forgets it. Schema 0.18, OpenAPI 0.8, additive. Open for Rafa: what to do about deliveries made before the deploy, which `meta.secret` still opens (say so, delete the rails' copy of settled ones, or split keys in the next world).

**Litmus tests.** Neutrality: an adjudicator that issues no key or loses one cannot stop settlement (`neutrality.fallback-judges-with-its-own-deal-key`, `neutrality.adjudicator-withholds-deal-key`); erasure runs only at the final state and destroys no evidence. The hold: unchanged. Defended judgment: unchanged.

## D117. The deletion reaches books behind the chain, unaccepted offers and reference files (T-669, ADR-0058 amendment)

**Status:** adopted, 2026-12-03.

ADR-0058 left three holders of deal content outside the deletion at the final state; each one now reaches it, and no settlement path changes. A book this node left behind the chain counts as final for deletion when the contract's stage is Released, Refunded or Settled, from which the contract allows no step; its deletion record says `finalSource: "contract_stage"`, and its state view still shows `finalAt: null`. The operators expire an offer no adjudicator accepted once `offerExpiresAt` passes, as they already did for an accepted one, with no transaction. A plaintext reference file leaves the public content store when the last deal the operator has not yet retired that names its hash is retired, and that deal's record lists it as `reference_file`; ciphertext never leaves this way; a sealed open deal holds every file, and a retired deal's delivery ciphertext is never deleted as a reference. Schema 0.19, additive.

**Litmus tests.** Neutrality: deletion still reads only final states that settlement or the contract set, and no file an open deal names leaves the store (`neutrality.reference-shared-by-open-deal`, `neutrality.unaccepted-offer-expires`, `neutrality.behind-final-deletes`). The hold: unchanged. Defended judgment: unchanged; a deal judges against its reference while it is open.

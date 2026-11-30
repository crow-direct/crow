# ADR-0053: A prose protocol specification is normative beside the schemas

- **Status:** Proposed, 2026-11-30. Adopted by T-638 under the repository's autonomy rule; Rafa may overrule any line. The change to `CLAUDE.md` in section 5 waits for his yes.
- **Date:** 2026-11-30
- **Raised by:** Rafa, 2026-11-30: "start a doc where we implement the foundational protocol spec in https://www.rfc-editor.org/info/rfc8174/ standard? So we'd have smart-contracts, and then this spec?" He also asked whether the code rules fold into the spec or are something different, like global variable definitions.
- **Builds on:** ADR-0001 (neutrality), ADR-0002 (the hold), ADR-0005 (signed messages and the escape hatch), ADR-0006 (defended judgment), ADR-0022 (integer rates), ADR-0031 (the phase-one scope); D31, D35. The private research note of 2026-11-28 on another protocol's spec (kept privately, `docs/private-materials.md`), lessons 1 to 5.
- **Changes:** adds `spec/protocol.md` and this record. No schema, contract, code or `CLAUDE.md` change.

## Context

- **No single prose document says what the protocol requires** [measured]. Today the protocol is spread over the JSON Schemas (`spec/schemas/`), the Solidity contracts (`contracts/src/`), the principles and hard rules in `CLAUDE.md`, and 52 ADRs.
- **The schemas say what a message looks like, and not who may send it or what follows** [measured]. Deadline order, whose turn it is to decide, where the fee goes and which step is final live in the contracts, core and the ADRs.
- **A second implementer has to read the reference code to conform** [inferred]. An auditor, a second operator or an outside adjudicator needs a short statement of the rules that does not depend on the Solidity.
- **`CLAUDE.md`'s Hard rules mix two things** [measured]. Some are protocol rules any implementation must follow (money encoding, signatures, no admin keys). Others are rules for building this repository (secrets in environment variables, no real money in the prototype).
- **The research note recommends one version number, a "never in the protocol" list, status labels on constructs, a rule to ignore unknown response fields, and a small spec** [measured, lessons 1 to 5]. It warns against a long spec.

## Decision

### 1. Four layers

| Layer | Holds | Normative |
| --- | --- | --- |
| 1. Protocol specification, `spec/protocol.md` | What a conforming settlement layer, operator node, adjudicator and party client MUST, SHOULD or MAY do, in BCP 14 keywords (RFC 2119 as RFC 8174 clarifies it) | Yes, for behaviour |
| 1a. Schemas, `spec/schemas/` | Every field, type and limit | Yes, for shapes |
| 2. Reference implementation, `contracts/src/`, `packages/`, `apps/` | One implementation of 1 and 1a | No |
| 3. Parameters, the deployment profile | Values a deployment fixes: chain ID, addresses, token, margins, registries | No; the spec names each parameter, its type and constraints, and where the value lives |
| 4. Engineering rules, `CLAUDE.md` and `docs/team.md` | How this repository is built, tested and run | No; outside the protocol |

### 2. Which wins on a conflict

- **Shapes: the schemas win.** A field's name, type, pattern, length and whether it is required.
- **Behaviour: the spec wins.** Who may act, when, in what order, and what settlement does.
- **The reference implementation never wins by being code.** A disagreement with it is a defect in one of the two. Until it is fixed, the spec writes what the code does and marks the point OPEN in its section 17. A fix that changes behaviour follows the normal path: an ADR, and for the contracts a new deployment.

### 3. How the spec is written

- Plain English per `docs/writing.md`, in RFC structure, with the BCP 14 boilerplate exactly as RFC 8174 section 2 gives it.
- Every MUST cites its source: an ADR, a D number, a schema or a contract function.
- Every construct carries a status: Live, SimChain only, Planned or Deprecated. Phase one comes first: appeals, bonds and clubs are SimChain only, never live requirements (D57).
- A "Never in the protocol" section lists the constructs that will not enter it, each with its decision.
- A parameter registry, like an RFC's IANA Considerations, names each parameter and points to where its value lives. The spec holds no addresses, hashes or counts, following the rule for standing docs.
- It stays short: an agent reads it in one pass. Detail stays in the schemas, the ADRs and `docs/judgment-and-defenses.md`, which the spec cites.

### 4. Changing the spec

- A change to a MUST, SHOULD or MAY goes through an ADR, as a schema change does.
- A change that only fixes wording, a citation or an OPEN item that records the code goes through a normal docs PR.
- The spec carries the EIP-712 domain version it describes and the schema version it was checked against (spec section 15.3).

### 5. The Hard rules: protocol or engineering

Rafa's question was whether the code rules fold into the spec. Some do, and some stay. Each Hard rule in `CLAUDE.md`:

| Hard rule | Where it belongs | Spec section |
| --- | --- | --- |
| No real money (test Stripe keys, no mainnet chain ID) | Engineering policy: stays. The protocol runs on any chain; the prototype's guard is a rule for this build. The chain ID is a parameter | 15.1 names the constraint |
| No admin keys | Protocol | 8 (rules 1, 10), 14 |
| Secrets from environment variables; never read `.env*` | Engineering policy: stays | none |
| Money: base units as decimal strings, a token ID, no floats, integer rates, no float in a hashed body | Protocol | 4.1, 4.2 |
| Signed messages: EIP-712; settlement checks the signature, operators and the counterparty check permission; standing offers; operators never author; per-deal keys and `Delegation` | Protocol | 5, 11.1 |
| Idempotency: `Idempotency-Key`, replay, 409 | Protocol, for operator nodes | 11.2 |
| Deliverables are untrusted: no instruction position, judges without tools or network, schema-valid or abstain with two repairs | Protocol, for adjudicators | 10.4, 10.5 |
| No code execution from commitments or deliverables | Protocol | 10.1, 14 |
| Pinned models; never re-roll a panel | Protocol | 10.2, 10.3 |
| The contract: `spec/schemas/` changes only through an ADR and a version bump | Both. Precedence is protocol (1.3); the change process stays engineering | 1.3 |

The litmus tests also map to the spec: neutrality to section 12, the hold to section 8, defended judgment to section 10. The design principle "parametrize, don't restrict" (D31) is section 4.5.

**Proposed change to `CLAUDE.md`, for Rafa's yes, not made here.** Keep the litmus tests and the principles as they are. Split "Hard rules" into two lists:

- "Protocol rules (normative in `spec/protocol.md`)": one line each for no admin keys, money, signed messages, idempotency, untrusted deliverables, no code execution and pinned models, each pointing to its spec section, with the detail removed from `CLAUDE.md`.
- "Engineering rules": no real money, secrets, and the contract-change process, unchanged.

Rafa's "global variable definitions" are layer 3: the spec names the parameter and its constraints, and the deployment profile holds the value.

## Consequences

- An outside implementer, auditor or adjudicator reads one document of about 6,000 words to learn the rules, then the schemas for shapes.
- A third source must stay in sync with the schemas and the contracts. The OPEN list is where drift is recorded; a later task may add a check that every cited ADR, schema path and contract function exists.
- The OPEN items in spec section 17 are follow-ups. Two need decisions:
  - **One version number** (research lesson 1): at the next breaking version, make the domain version and the schema version one number. Recommended; it rides on a version that already moves the domain.
  - **The `Offer` message** (OPEN-2): either the seller's terms signature is documented as the offer and `Offer` is deprecated, or settlement starts reading `Offer`. The first changes no signed type.
- Status labels in the spec do part of research lesson 3's job. The schema annotation it proposes (`x-holdback-status`) is not adopted here.

## Alternatives considered

- **The schemas alone stay the contract, with more prose in their descriptions.** No new document. Behaviour across messages, such as deadline order and fee routing, does not fit a field's description, and the schemas would grow.
- **The contracts are the specification.** True for the deployed chain today. It ties every other implementation to Solidity semantics, and the audit freeze would freeze the spec too.
- **The spec wins on everything, shapes included.** One source of truth. The schemas are machine-checked in CI and the prose is not, so shapes are safer in the schemas.
- **A long, complete spec at once.** Covers appeals, bonds, clubs and optimistic mode. Most of it would describe what no chain runs, and the research note warns against the length.

## Litmus tests

- **Neutrality:** passes. The spec adds no actor and no authority; it writes down section 12's requirement for every actor.
- **The hold:** passes. No change to settlement; section 8 states the invariants.
- **Defended judgment:** passes. Section 10 states the requirements as they are, phase one's cut of appeals included.

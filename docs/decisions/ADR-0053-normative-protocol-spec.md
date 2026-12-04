# ADR-0053: The protocol's seed is a short normative spec

- **Status:** Proposed, 2026-11-30. Adopted by T-638 under the repository's autonomy rule; Rafa may overrule any line. The change to `CLAUDE.md` in section 4 waits for his yes. Amended 2026-12-04 (T-703): the spec repository holds the one copy, and this repository pins it.
- **Date:** 2026-11-30
- **Raised by:** Rafa, 2026-11-30: "start a doc where we implement the foundational protocol spec in https://www.rfc-editor.org/info/rfc8174/ standard? So we'd have smart-contracts, and then this spec?" Then, on the first draft: "Can you further simplify this to only core protocol?" and "Like the minimum requirement for agent-to-agent commerce with work verification escrow to be possible? It should be the single seed that everything else wraps around, the non-negotiable pieces of the smart-contract and API and website implementation etc." He also asked whether the code rules fold into the spec or are something different, like global variable definitions.
- **Builds on:** ADR-0001 (neutrality), ADR-0002 (the hold), ADR-0005 (signed messages and direct submission), ADR-0006 (defended judgment), ADR-0022 (integer rates), ADR-0031 (the phase-one scope); amends ADR-0004 (chain-agnostic EVM) at the protocol level; D28, D31, D35. The private research note of 2026-11-28 on another protocol's spec (kept privately, `docs/private-materials.md`), lessons 1 to 5.
- **Changes:** adds `spec/protocol.md` and this record. No schema, contract, code or `CLAUDE.md` change.

## Context

- **No single document says what the protocol requires** [measured]. It is spread over the JSON Schemas, the Solidity contracts, `CLAUDE.md` and 52 ADRs.
- **The schemas give shapes, not behaviour** [measured]. Deadline order, whose turn it is to decide and where the money goes live in the contracts, core and the ADRs.
- **`CLAUDE.md`'s Hard rules mix protocol rules with rules for building this repository** [measured].
- **A first draft of about 6,400 words covered the API, permissions and SimChain's full protocol** [measured]. Rafa asked for the minimum instead: the seed every implementation wraps around.

## Decision

### 1. The spec is the seed

`spec/protocol.md` holds only what agent-to-agent commerce with a work-verifying escrow needs to be possible. Eleven seed rules (its section 4): signed terms bind, and change only by a change both parties sign (Rafa, 2026-11-30: "2 out of 2"); every state change is signed; the hold is neutral; every hold ends; work is committed before it is judged; the key must work; verification is defended; settlement happens once; money is exact; no one is required; a failed judgment can be revisited as the terms say (a grace period, ADR-0048, and seller retries, ADR-0054, proposed; added at Rafa's request on 2026-11-30). The rest of the spec says how a deal meets them: messages, terms, steps, whose turn, where the money goes, the work's key, verification and neutrality.

Everything else wraps around the seed and MUST keep every seed rule: early acceptance, mutual settlement and contract signers in the contracts; idempotency, receipts, fees and permission checks in the API; privacy options; the judgment pipeline's defaults; and the SimChain-only appeals, bonds and clubs. The spec lists them with their ADRs (its section 10) and does not specify them.

### 2. Layers and precedence

| Layer | Holds | Normative |
| --- | --- | --- |
| The seed, `spec/protocol.md` | The one protocol definition, in BCP 14 keywords (RFC 2119 as RFC 8174 clarifies it) | Yes; it takes precedence over every other part of the project |
| Schemas, `spec/schemas/` | Every field, type and limit, derived from the seed | Downstream: a schema that contradicts the seed is a defect in the schema |
| Implementations: contracts, operator API, agent pages, website | The seed plus features around it | Downstream |
| Parameters, the deployment record | Chain ID, addresses, token, margins | Downstream; the spec names them only |
| Engineering rules, `CLAUDE.md` and `docs/team.md` | How this repository is built and run | Outside the protocol |

- **The seed is the sole precedence** (Rafa, 2026-11-30: "This draft should be the sole precendence of all other parts of the project so schema should be downstream from this spec in the future."). Schemas, contracts, the API and the website derive from it. On any conflict the seed wins, and the other part changes to match, through its own process (a schema version, a new contract deployment).
- **Until the seed defines a shape itself, the schema fills the gap.** Where the seed is silent, a schema's shape stands as derived detail. A shape the seed needs to state, such as a signed struct's fields, moves into the seed, and the schema then follows it.
- **While the seed is a draft, it records what the code does.** A disagreement found now is marked OPEN in the seed, and resolved by an ADR that says which side changes. After Rafa accepts the seed, the code is the side that changes.
- Every MUST cites an ADR, a D number, a schema or a contract function. BCP 14's boilerplate appears exactly as RFC 8174 section 2 gives it.
- **A home of its own.** Rafa chose on 2026-11-30 a public repository for the seed alone: `rafaeldavid/crow-v0.2`, Apache-2.0, created the same day with `protocol.md`, a README and a changelog. The definition is written there from now on; this repository's `spec/protocol.md` is a copy of it, and the copy and the commit it came from are named in each change. A later task replaces the copy with a pinned version and a check that the two match.

### 2a. The seed stands alone, with two companions

Rafa, 2026-11-30: "Put all ADR references in a separate document, as this needs to be core and not dependent on any other documents." And: "This protocol needs to be cross referenced with the historical reading material on escrow to represent a historical continuation of escrow at machine speed for machine-to-machine agreements."

- **`protocol.md`** cites nothing but external standards (BCP 14, RFC 8785, EIP-712, ERC-1271, ERC-3009). It defines its own terms, so it reads without this repository.
- **`sources.md`** (`spec/protocol-sources.md` here) maps each rule to its ADR, D number, schema or contract function, says what the reference implementation runs today, and holds the OPEN items. It is informative.
- **`lineage.md`** (`spec/protocol-lineage.md` here) places each seed rule in the history of escrow, from the reading list of 2026-11-18 (`docs/research/2026-11-18-reading-list.md`): the escrow deed, the letter of credit, the bill-broker, the merchant court, cotton arbitration, Babbage's cost of checking, Holmes on agreed words. It says what changes when both sides are machines. It is informative.
- **`standards.md`** (`spec/protocol-standards.md` here) lists the external standards: the few the core names, those the EVM binding names, and the reference implementation's own choices (Rafa, 2026-11-30). It is informative.
- Every MUST still has a source; the source now lives in `sources.md`.

### 2b. The seed is VM-agnostic

Rafa, 2026-11-30: "The protocol spec must also be EVM agnostic, it must be able to be implemented in any VM."

- The seed's rules hold for any virtual machine. Its section 4 names twelve primitives a settlement platform must provide, such as an account, program-account authorization, a domain-separated typed signature, a structure hash, a funding authorization, a clock, beacon verification and immutable programs.
- A **binding** maps those primitives onto one platform. It defines the signature scheme, the hash functions, the integer widths and the funding message, publishes test vectors, and keeps every seed rule.
- The EVM binding is the reference: EIP-712, keccak256, ERC-1271, ERC-3009 and Commerce Payments' escrow (seed section 11.1). Bindings for other virtual machines are written as their own documents when a deployment needs one.
- **This amends ADR-0004 at the protocol level.** ADR-0004's "contracts target the EVM" stays true of the reference implementation; the protocol no longer assumes it.
- **What is still EVM-shaped** (seed OPEN-7): the signed structures' field lists live only in the EVM code and the schemas. A VM-neutral list of each structure's fields moves into the seed next, so another binding encodes the same messages.

### 3. Changing the seed

- Adding, removing or weakening a seed rule needs an ADR and Rafa's yes, since every implementation depends on it.
- A feature around the seed follows its own ADR, and its review checks the seed rules.
- Wording fixes and OPEN items that record the code go through a normal docs PR.
- **One version number for the document** (Rafa, 2026-11-30: "The protocol document should have a version up top, and named v0.2XXXX (incresing v0.2 for now)"). The seed's top line carries `v0.2` and a four-digit counter, and every published change adds one: v0.20001 was the first public draft, v0.20003 the first to carry the line. The `v0.2` part moves only by Rafa's decision. Since v0.20007 the signing domain carries the `v0.2` number itself: the domain version for `v0.2` is `0.2`, and a change to a signed message's fields moves `v0.2`. Agents pin one number. The seed also gains conformance levels (L0 settle, L1 judge, L2 revisit), a robustness rule, an extension rule, a field list for every signed message independent of any platform, and a rule that it leaves draft only when two independent implementations interoperate (Rafa, 2026-11-30: "implement them").

### 4. The Hard rules: seed or engineering

| Hard rule in `CLAUDE.md` | Where it belongs | Spec |
| --- | --- | --- |
| No real money | Engineering: stays. The network is a parameter | 12 |
| No admin keys | Seed | 3.3, 4.11, 10 |
| Secrets from environment variables | Engineering: stays | none |
| Money: base units, decimal strings, integer rates, no floats in signed data | Seed | 3.8, 5.5 |
| Signed messages: a domain-separated signature (EIP-712 in the EVM binding), settlement checks it, valid from any submitter | Seed | 3.2, 4.3, 5, 11.1 |
| Signed messages: permission checks by operators and the counterparty, standing offers, per-deal keys | Around the seed: settlement never reads them. Stays | none |
| Idempotency keys | Around the seed: an API rule. Stays. Settle-once is the seed's own rule | 3.7 |
| Deliverables are untrusted | Seed | 3.6, 8.4 |
| No code execution | Seed | 8.1, 10 |
| Pinned models, never re-roll | Seed | 8.2, 8.3 |
| `spec/schemas/` changes only by ADR and version bump | Precedence is in the seed; the process stays engineering | 1 |

Rafa's "global variable definitions" are the parameters: the spec names them, and the deployment record holds the values.

**Proposed change to `CLAUDE.md`, for Rafa's yes, not made here.** Keep the litmus tests and principles. Split "Hard rules" into "Protocol rules (the seed, `spec/protocol.md`)", one line each with a pointer, and "API and engineering rules": idempotency, relay permission checks, no real money, secrets, the schema-change process.

## Consequences

- An implementer, auditor or outside adjudicator reads about 2,000 words to learn what cannot change.
- The contracts, API and website gain one test for every feature: does it keep the eleven rules?
- A third source must stay in sync. The OPEN list records drift; a later task may check that each citation exists.
- Two OPEN items need decisions: one version number at the next breaking version (research lesson 1, recommended), and whether to deprecate the unused `Offer` message (recommended; it changes no signed type).

## Alternatives considered

- **The schemas alone stay the contract.** Behaviour across messages does not fit a field description.
- **The contracts are the specification.** Ties every other implementation, and the website and API, to Solidity; the audit freeze would freeze the spec too.
- **A complete spec at once.** The first draft. It mixed what cannot change with what is a feature, and most of its length described the API and SimChain.

## Litmus tests

- **Neutrality:** passes. Seed rules 3 and 9 and spec section 8 state it.
- **The hold:** passes. Seed rules 3, 4 and 7.
- **Defended judgment:** passes. Seed rule 7 and spec section 7, with phase one's cut of appeals stated.

## Amendment, 2026-12-04: one copy, pinned (T-703)

Section 2's "A home of its own" planned this step: replace the copy with a pinned version and a check that the two match.

- **`rafaeldavid/crow-v0.2` holds the one copy of the prose:** `protocol.md` with the EVM binding's table (section 11.1), `lineage.md`, `standards.md` and the changelog. It is renamed `crow-spec` when it moves to the organization. Its v0.20013 names itself as the canonical copy, and its `CONTRIBUTING.md` takes comments by issue or Discussion and changes by pull request.
- **This repository keeps no copy.** `spec/protocol.md`, `spec/protocol-lineage.md` and `spec/protocol-standards.md` are removed; all three were byte-identical to v0.20012 [measured, `diff`]. Where this record names those paths, read the file of the same name at the pinned tag.
- **`spec/protocol.pin.json` pins the spec:** its repository, tag, commit and each file's SHA-256. `scripts/protocol-pin.mjs` checks that the tag names that commit and that each file fetched at that commit matches its hash; `node scripts/protocol-pin.mjs --update <tag>` moves the pin to a new tag. The check needs the network and `pnpm test` runs offline, so it runs in its own workflow, `.github/workflows/protocol-pin.yml`: on a pull request or push that changes the pin, the script or the workflow, daily, and on demand. It is not a required check.
- **`sources.md` lives here**, as `spec/protocol-sources.md`: it maps each rule to this repository's ADRs and code and changes with them. The spec repository drops its copy and lists each implementation's map in its README, so the spec names no single implementation as its source.
- **The machine-readable files stay here:** `spec/schemas/`, the OpenAPI document, `spec/test-vectors/` and `spec/examples/`. In the 30 days to 2026-12-04, 25 of the 26 changes to them shipped with code [measured]. Section 11.1 of the spec links to `spec/test-vectors/` at a tag of this repository; the vectors move to the spec repository when a second implementation appears.
- **Changing the spec:** a pull request to the spec repository, a new `v0.2NNNN` tag after the merge, then a pull request here that moves the pin and updates `spec/protocol-sources.md` if a rule moved.

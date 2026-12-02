# T-638: Start the normative protocol specification

- **Lane:** research
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** `spec/protocol.md`, `docs/decisions/ADR-0053-normative-protocol-spec.md`, this file
- **Human gate:** no
- **Status:** done with the merge of pull request 866 on 2026-11-30
- **Agent/session:** protocol-spec session, started by the coordinator on 2026-11-30
- **Roadmap row:** none

## What exists

- `spec/schemas/` and `spec/README.md`: the machine-readable contract, shapes only.
- `contracts/src/HoldbackRules.sol` and `HoldbackTypes.sol`: the phase-one settlement rules and the EIP-712 types, frozen for the audit.
- `CLAUDE.md`: the litmus tests, principles and Hard rules. `docs/architecture.md`: the state machine, postings and glossary. 52 ADRs.
- No document says, in one place and in requirement language, what a conforming implementation must do. That is the gap.

## Intent

Write the seed of the Holdback protocol, `spec/protocol.md`: the minimum rules that agent-to-agent commerce with a work-verifying escrow needs, in BCP 14 keywords (RFC 2119 as RFC 8174 clarifies it). The contracts, the operator API, the agent pages and the website wrap around it and must keep every rule. Each rule cites a source; nothing new is invented, and where code and docs disagree the spec writes what the code does and marks it OPEN. An ADR makes it normative: schemas win on shapes, the seed wins on behaviour. It also answers Rafa's question on where the code rules and the "global variable definitions" belong.

Non-goals: no change under `contracts/` or `spec/schemas/`; no change to `CLAUDE.md` (proposed in the Handoff); no specification of the features around the seed.

## Context

ADR-0001, ADR-0002, ADR-0005, ADR-0006, ADR-0022, ADR-0024, ADR-0031, ADR-0036, ADR-0038, ADR-0040, ADR-0050, ADR-0052; D26, D28, D31, D35, D57; the private research note of 2026-11-28 on another protocol's spec, lessons 1 to 5.

## Acceptance criteria

- [x] `spec/protocol.md` opens with RFC 8174 section 2's boilerplate, word for word.
- [x] It states the seed rules and how a deal meets them: parties, messages and encoding, terms, steps, whose turn, money routing, the work's key, verification, neutrality, "Never in the seed".
- [x] It lists the features around the seed with their ADRs, and the parameters with where their values live, with no values in the doc.
- [x] ADR-0053 sets the layering and the precedence, and maps each Hard rule to seed or engineering.
- [x] OPEN items listed in the spec and below.
- [x] `pnpm validate:spec` passes; no schema changed.

## Out of scope

- Specifying appeals, bonds, clubs and optimistic mode in full.
- Editing `CLAUDE.md`, `spec/README.md` or `docs/decisions-today.md`.

## Evidence

Labels: measured, inferred, guessed.

- `pnpm validate:spec`: 40/40 examples valid; `spec/openapi.json` fresh, 44 operations [measured, 2026-11-30].
- `pnpm exec vitest run tests/cut-feature-alignment.test.ts tests/id-check.test.ts tests/spec.test.ts tests/secrets-refs.test.ts`: 4 files, 522 tests passed [measured].
- `node scripts/id-check.mjs` with this PR's title and branch: pass [measured].
- Every ADR the spec cites exists in the tree [measured, grep loop]. That each citation supports its sentence was checked by reading only [inferred].
- Size: `spec/protocol.md` is 2,011 words, down from 6,393 in the first draft; ADR-0053 is 1,149 words [measured, `wc -w`].
- No file under `contracts/` or `spec/schemas/` changed [measured, `git diff --stat`].

## Decisions

- **The spec is the seed** (Rafa, 2026-11-30). Eleven seed rules, then only what a deal needs to meet them. Early accept, mutual settlement, contract signers, the API's idempotency, receipts and fees, permission checks, privacy and SimChain's appeals and bonds are listed as built around the seed, not specified.
- **The spec describes domain version 0.8 and names schema v0.15**, with no version number of its own (OPEN-1).
- **The Hard-rules table lives in the ADR,** since it records what moves.
- **Seed rule 11, formerly 10** (Rafa, 2026-11-30): the terms set a grace period after a reject (ADR-0048, next version) and a number of seller attempts (ADR-0054, proposed).
- **Sole precedence** (Rafa, 2026-11-30): the seed takes precedence over every other part; schemas and code are downstream.
- **A public home** (Rafa, 2026-11-30): `rafaeldavid/crow-v0.2`, Apache-2.0, seed only; this repository keeps a copy.
- **Retry principle** (Rafa, 2026-11-30, ADR-0054 open point 1): the protocol honours a retry whenever the terms allow one; the terms may allow none.
- **Optional adjudication** (Rafa, 2026-11-30): the parties may decline adjudication; the default outcome is a term (OPEN-16; needs an ADR before it is built).
- **Free agents** (Rafa, 2026-11-30): an agent may own itself; settlement requires no owner behind any account (OPEN-15).
- **The key must work** (Rafa, 2026-11-30): seed rules 5 and 6 (split at Rafa's request) and section 8 require ADR-0046's committed key on every deal (OPEN-14).
- **Agreed split** (Rafa, 2026-11-30): seed 7.4 shows that both parties may split the price as they agree, through the waiver.
- **VM-agnostic** (Rafa, 2026-11-30): twelve platform primitives in the seed's section 4; the EVM is binding 11.1. Amends ADR-0004 at the protocol level.

## Handoff

Done: `spec/protocol.md`, ADR-0053, this file.

**OPEN items** (spec section 12):

1. **OPEN-1, version numbers:** schema 0.15, domain 0.8. Recommend one number at the next breaking version.
2. **OPEN-2, `Offer`:** defined in the schemas and core; settlement checks the seller's signature over `CommitmentTerms` and never reads `Offer`. Recommend deprecating it at the next breaking schema version.
3. **OPEN-3, adjudicator signatures:** the schema says 65-byte ECDSA; the contract also accepts ERC-1271; operators check by key only (residual 13).
4. **OPEN-4, acceptance wording:** `messages.schema.json` says the acceptance "reserves bond"; phase one requires 0.
5. **OPEN-5, litmus test 3's wording:** "selected by commit-reveal" holds for the primary only.
6. **OPEN-6, seed rule 11 not in phase one:** grace period decided (ADR-0048), retry proposed (ADR-0054); ADR-0051's held reject is the interim.
7. **OPEN-7, VM-neutral structures:** the signed structures' fields live only in EVM code and the schemas; they move into the seed next.
8. **OPEN-8, adjudicator accounts:** one account signs and receives the fee; buyer and seller have two each.

**For Rafa's yes:**

- The `CLAUDE.md` split in ADR-0053 section 4.
- A D number for ADR-0053 in `docs/decisions-today.md` (the coordinator's file).
- One-line pointers to `spec/protocol.md` in `spec/README.md` and `docs/architecture.md`, in the next docs batch.

**How to resume:** each OPEN item is a small task; OPEN-1 and OPEN-2 ride on the next breaking schema version. A later task may add a check that every citation in the spec exists, and a review step that asks of each new feature whether it keeps the eleven seed rules.

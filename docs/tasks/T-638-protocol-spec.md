# T-638: Start the normative protocol specification

- **Lane:** research
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** `spec/protocol.md`, `docs/decisions/ADR-0053-normative-protocol-spec.md`, this file
- **Human gate:** no
- **Status:** review
- **Agent/session:** protocol-spec session, started by the coordinator on 2026-11-30
- **Roadmap row:** none

## What exists

- `spec/schemas/` and `spec/README.md`: the machine-readable contract, shapes only.
- `contracts/src/HoldbackRules.sol` and `HoldbackTypes.sol`: the phase-one settlement rules and the EIP-712 types, frozen for the audit.
- `CLAUDE.md`: the litmus tests, principles and Hard rules. `docs/architecture.md`: the state machine, postings and glossary. 52 ADRs.
- No document says, in one place and in requirement language, what a conforming implementation must do. That is the gap.

## Intent

Write the first normative prose specification of the Holdback protocol, `spec/protocol.md`, in BCP 14 keywords (RFC 2119 as RFC 8174 clarifies it). It states what a settlement layer, an operator node, an adjudicator and a party client MUST, SHOULD or MAY do, citing a source for each requirement. It invents no behaviour: where the code and the docs disagree it writes what the code does and marks the point OPEN. An ADR makes it normative beside the schemas: schemas win on shapes, the spec wins on behaviour. It also answers Rafa's question on where the code rules and the "global variable definitions" belong.

Non-goals: no change under `contracts/` or `spec/schemas/`, no change to `CLAUDE.md` (proposed in the Handoff), no full specification of SimChain-only constructs.

## Context

ADR-0001, ADR-0002, ADR-0005, ADR-0006, ADR-0022, ADR-0024, ADR-0031, ADR-0036, ADR-0038, ADR-0040, ADR-0050, ADR-0052; D26, D28, D31, D35, D57; the private research note of 2026-11-28 on another protocol's spec, lessons 1 to 5.

## Acceptance criteria

- [x] `spec/protocol.md` opens with RFC 8174 section 2's boilerplate, word for word.
- [x] It covers roles, the lifecycle and state machine, the hold, signed messages and delegation, money encoding, idempotency, judgment, neutrality, security considerations and "Never in the protocol".
- [x] Each construct has a status; appeals, bonds and clubs are marked SimChain only.
- [x] A parameter registry names each parameter and where its value lives, with no values in the standing doc.
- [x] ADR-0053 sets the layering and the precedence, and maps each Hard rule to protocol or engineering.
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
- Every ADR, schema file and contract function the spec cites exists in the tree (a grep loop) [measured]. That each citation supports its sentence is checked by reading, not by a tool [inferred].
- Size: `wc -w spec/protocol.md` gives 6,393 words, table markup included [measured].
- `git diff --stat` touches no file under `contracts/` or `spec/schemas/` [measured].
- Snapshot diffs: none; no code changed.

## Decisions

- **The spec describes domain version 0.8 and names schema v0.15**, and adds no third version number of its own (spec 15.3, OPEN-1).
- **The Hard-rules table lives in the ADR,** since it is the decision of what moves; the spec cites the Hard rules where they apply.
- **The neutrality fixtures rule is engineering.** The spec states the behaviour each actor's refusal must still allow (spec 12) and leaves the fixture requirement in `docs/neutrality.md`.
- **Section 11.3 states "ignore unknown fields in responses" as a SHOULD** for nodes to tell clients. It is research lesson 4; the agent pages do not say it yet (OPEN-6).

## Handoff

Done: `spec/protocol.md`, ADR-0053, this file.

**OPEN items** (spec section 17), each where the sources disagree:

1. **OPEN-1, version numbers:** schema 0.15, domain 0.8. Recommend one number at the next breaking version.
2. **OPEN-2, `Offer`:** the schema and core define an `Offer` message; the rules contract checks the seller's signature over `CommitmentTerms` and never reads `Offer`. Recommend documenting the terms signature as the offer and deprecating `Offer` at the next breaking schema version.
3. **OPEN-3, adjudicator signatures:** schema says 65-byte ECDSA; the contract also takes ERC-1271 for adjudicators; operators check by key only (residual 13).
4. **OPEN-4, acceptance description:** `messages.schema.json` says the acceptance "reserves bond"; phase one requires `bondReserved` 0. A description fix at the next schema version.
5. **OPEN-5, delegation check at the adjudicator:** ADR-0024 §7 says it checks; no code does.
6. **OPEN-6, unknown response fields:** no agent page tells clients to ignore them.
7. **OPEN-7, litmus test 3's wording:** "selected by commit-reveal" holds for the primary only; fallback and appeal seeds come from the beacon.

**For Rafa's yes:**

- The `CLAUDE.md` split in ADR-0053 section 5: "Protocol rules (normative in `spec/protocol.md`)", one line each with a pointer, and "Engineering rules" (no real money, secrets, the contract-change process).
- A D number for ADR-0053 in `docs/decisions-today.md` (the coordinator's file).
- A one-line pointer to `spec/protocol.md` in `spec/README.md` and in `docs/architecture.md`'s opening, in the next docs batch.

**How to resume:** each OPEN item is its own small task; OPEN-1 and OPEN-2 ride on the next breaking schema version. A later task may add a check that every ADR, schema path and contract function the spec cites exists. Sections to grow next: SimChain's full protocol (appeals, bonds) when a chain phase brings them back, and private deals (ADR-0024) in more detail.

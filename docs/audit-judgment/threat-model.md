# Threat model of the verdict engine

**The engine protects one thing: that the signed decision is the one the signed terms and the delivered bytes support, once, for the right deal.** This page lists who attacks that, what they control, where the trust boundaries are, and the attack classes the review of 2026-12-22 worked through. It sits beside the contracts' threat model ([`docs/audit/threat-model.md`](../audit/threat-model.md)) and the operators' ([`docs/operator-threat-model.md`](../operator-threat-model.md)). Findings are in [`known-issues.md`](known-issues.md); the properties and their tests are in [`invariants.md`](invariants.md).

Labels: **measured** (produced by the named test or command), **documented** (stated in the doc cited), **inferred** (concluded from reading).

## The engine in one picture

```mermaid
flowchart LR
  subgraph parties["The parties: untrusted input"]
    T["Signed terms<br/>(checks, rubric, text)"]
    W["Delivered file<br/>(sealed, hash signed by the seller)"]
    R["Reference files"]
  end
  subgraph engine["The verdict engine (in scope)"]
    I["Intake<br/>decrypt, hash, MIME, size, normalize"]
    C["Coded checks"]
    S["Screen"]
    P["Panel<br/>prompt, seats from a seed"]
    A["Aggregation"]
    K["Store of results"]
    G["Signature<br/>Decision or Verdict"]
  end
  M["Model providers<br/>(out of scope, untrusted answers)"]
  X["Rules contract<br/>(docs/audit)"]
  B["Buyer's checker<br/>verdict.mjs"]
  T --> I
  W --> I
  R --> C
  I --> C --> A
  I --> S --> A
  I --> P --> M --> P --> A
  A --> K --> G
  G -->|Decision| X
  G -->|signed verdict file| B
```

Two products leave the engine. The **Decision** is an EIP-712 message under the domain "Holdback", which the rules contract checks in `decide`. The **signed verdict** is a file of EIP-712 messages under the domain "Signed Verdict", which moves no funds and which a party checks offline with `verdict.mjs`.

## Actors

| Actor | Controls | Wants |
| --- | --- | --- |
| **Seller** | The delivered bytes, their MIME type among the allowed ones, when it delivers, how many of its attempts it uses; half of the terms | An accept the work does not deserve; or to stop a reject from being signed |
| **Buyer** | Half of the terms; reference files, where the terms name them | A reject or an escalation for good work; the work without paying |
| **Author of the terms** | The text of the description, the rubric and its anchors; each check's definition (patterns, schemas, bounds) | Terms that judge unfairly once signed, or that cost the adjudicator its time |
| **Stranger** | Any request to the public API; a copy of anything public | A decision for a deal it is not part of; another party's terms, work or verdict; the service's time and its judge calls |
| **Relay or operator in the path** | What reaches the adjudicator, in which order, and the discovery document | To read the terms; to make a client trust another judge |
| **One model provider, or one fooled model** | The text one or more seats return | To tip the panel |
| **The adjudicator itself** | Its keys, its store, its registry, its policy, the panel seed | Named here because a party must know what it trusts ([`known-issues.md`](known-issues.md), part 3) |

The parties sign the terms. A term one party wrote and the other signed binds both (D28, D32 in `CLAUDE.md`), so "the author of the terms" is an attacker only for what signing cannot show: hidden text, cost, and text aimed at the judges.

## Assets

| Asset | What breaks it |
| --- | --- |
| **A1. The decision follows the terms and the bytes** | A check that passes what it should fail; a panel steered by the delivery; an aggregate one seat can tip |
| **A2. One decision per deal and stage** | Two signatures over opposite outcomes for one commitment, role and attempt, or for one set of terms, attempt and piece of work |
| **A3. The decision is bound** to the chain, the contract, the deal, the terms, the delivery, the role, the attempt, the outcome and the policy | A signature that verifies somewhere else, or for something else |
| **A4. The panel is not chosen by a party** | A seed a party can predict or grind before it commits |
| **A5. The service keeps deciding** | A delivery or a request that stops it, for one deal or for all |
| **A6. Confidentiality** of sealed terms, the work and the judges' notes | A reader who is not a party or the named adjudicator |
| **A7. The buyer's check means what it says** | "This verdict checks out" for a file the user should not rely on |

## Trust boundaries

1. **Party input to intake.** Everything in the terms and in the delivery is hostile bytes. Intake checks the seller's signature over the delivery, decrypts, compares the plaintext's SHA-256 with the signed one, binds the MIME type to the agreed format, and caps the size (`packages/judgment/src/intake.ts`).
2. **Delivery to the judges.** The delivery goes only into the data position of the prompt, between two lines that carry a boundary drawn from the panel seed, with every line datamarked; the terms' text is quoted as JSON in the system message (`prompt.ts`, `untrusted.ts`). The judges get no tools, no network and no secrets [documented: `CLAUDE.md`, hard rules].
3. **Judges to aggregation.** A model's answer is hostile text. It is parsed by a strict reader; anything else is an abstention (`verdict.ts`, `coded.ts`). A provider that names another model than the pinned one counts as an error (`pipeline.ts`, `servedOther`).
4. **Process memory to the store.** A result exists for others only once the store holds it. The models in [`model/`](model/README.md) check that order.
5. **The engine to the chain.** The rules contract checks the signer, the role, the attempt, the delivery hash, the seed and the outcome again; it does not read the record ([`docs/audit/state-model.md`](../audit/state-model.md)).
6. **The service to the buyer's checker.** The checker verifies signatures and hashes offline. Whatever it takes from the service unverified is finding VJ-16.

## What a party must trust the adjudicator for today

Crow operates the adjudicator service the parties name. A party that names it trusts it for:

- **the outcome.** The record shows what each step answered, and a reader can check it against the signature, the seed against the commitment, and the seats against the draw. No reader can check that the models were asked, or said what the record says.
- **one answer.** One verdict per attempt and one decision per stage hold while the adjudicator's store is not set back and one service uses the key (KJ-1, KJ-3).
- **its seed.** The primary commits to a seed it chose (DS-1 in the contracts' known issues). The fallback and the appeal adjudicator take theirs from a drand round the contract proves.
- **its three roles.** The primary, the fallback and the appeal adjudicator Crow offers are one operator with keys from one value (KJ-5).
- **confidentiality.** It reads the terms and the work, and so do the model providers it calls.
- **availability.** If it stops, a deal on chain goes by its deadlines to the fallback and then to the default, a refund. A signed-verdict request simply gets no verdict.

What a party does not have to trust it for: the funds. The contract holds them and settles on a signature it checks or on a deadline ([`docs/neutrality.md`](../neutrality.md)).

## Attack classes

Each row names the class, the defence, and where it stands. "Holds" means the review's tests found no way through; it is not a proof.

### TJ-1. The delivery attacks the panel

| Attack | Defence | Stands |
| --- | --- | --- |
| Close the data block and write instructions | A boundary from the panel seed on the two delimiter lines; a datamark on every data line | Holds over 1,500 generated hostile texts across every template pair, MIME type, sampler and role [measured] |
| Hide text from a human reader and show it to a model | Normalization strips and counts hidden characters; the screen reads the stripped text and what was removed | Two gaps: VJ-11 |
| Encode an instruction (base64, Morse, escapes, look-alike letters) | The screen decodes and screens again | A heuristic. Not flagged: HTML character references, one percent-escape per word, `\u{69}` escapes, a steer with no listed phrase [measured] |
| Make a judge echo its canary, to silence it | An echo is an abstention and flags the screen | Holds, and it never helps a seller; it can cost an honest seller an escalation (TJ-3) |
| Forge the prompt's own lines | The boundary is not known before delivery | Holds for the boundary; the screen does not flag the attempt (VJ-12) |
| Text over the panel's window, so the judges see part | A seeded row sample for CSV; other text is read at fixed lines and never accepts | Holds [measured across 24 version pairs]; the cost to the seller is KJ-6 |

### TJ-2. The terms attack the panel

| Attack | Defence | Stands |
| --- | --- | --- |
| Instructions in the description, a criterion or an anchor | The terms' text is quoted as JSON in the system message; the screen reads the terms' text and a signal flags every judgment of the deal | Holds for the quoting; three line separators pass raw (VJ-12). Nothing refuses such terms before the primary signs its acceptance: `validateTerms` has no caller outside tests [inferred]. Both parties sign the text (D32) |

### TJ-3. One compromised or fooled model

| What one seat can do | Under the default numbers (3 seats, 2 families, 2 of 3) | Stands |
| --- | --- | --- |
| Accept alone | No. An accept needs pass votes from two families | Holds over 208,192 seat patterns per aggregation rule [measured] |
| Reject alone, at first instance | No, with the others passing | Holds for 24 kinds of answer under all 8 aggregation versions [measured] |
| Force an escalation | Yes: suspect injection, echo the canary, or answer outside the schema | By design (D27). At an escalated appeal a flagged case is accepted only unanimously, so one seat there turns honest work into a refund |
| Two seats of one family | They reject alone when all three answer; they never accept alone | By design. The first live registry gives one family two seats in every panel of three [documented: `config/judges-live.yaml`] |
| Stay silent where it would have failed | Under agg-7, the default, two passes then accept | VJ-19 |
| Write text into the signed record | Prose policies (agg-3 to agg-5) put a judge's text in the record; coded policies put none there. No version puts it in the reasons or the screen signals | Holds [measured] |

### TJ-4. The coded checks as parsers

| Attack | Defence | Stands |
| --- | --- | --- |
| Two runs on the same bytes disagree | No clock, no locale, no shared state; the budget is counted in steps | Holds: 14 check kinds, 1,500 generated cases each, same outcome, detail and units spent on two runs [measured] |
| A pattern that never finishes | Every pattern from the terms goes through `safe-regex.ts`; a subject over 10,000 code points never matches | Holds: 6,000 generated patterns answer as `RegExp` does, and 38 unsupported spellings are refused [measured] |
| A schema keyword that is ignored, so the check passes | Every keyword outside the subset is refused | Holds: 8,000 generated schemas decide as Ajv 2020-12 does [measured] |
| A file that reads two ways | Byte-order mark, line ends and NUL do not change a reading; invalid UTF-8 is refused | Three differences: VJ-3 (fixed), VJ-14 |
| A file that exhausts memory or time | The check budget; size caps at intake | VJ-2 (fixed), VJ-15 |
| A check that throws | A throwing check is a failed check | Holds, except one shape the schema refuses first (VJ-18) |

### TJ-5. The signature

| Attack | Defence | Stands |
| --- | --- | --- |
| Replay on another chain, contract, deal, role or attempt | The domain carries the chain and the contract; the message carries the rest | Holds: no test moved a signature across any of them [measured] |
| A Decision accepted as a verdict, or the reverse | Two domains and two type sets | Holds under three Holdback domains [measured] |
| Change the record after signing | The signature covers the record's hash over its canonical JSON; one value has one serialisation | Holds [measured] |
| A second, opposite decision for one stage | The store of judged results is read before the judges are asked and written before anything is published or signed | VJ-1 (fixed); KJ-1 and KJ-3 are its limits |
| The TypeScript and Solidity encodings differ | The type strings of 16 types match the Solidity source, and a hand mirror reproduces the vector `Vectors.t.sol` pins | Holds on the TypeScript side [measured]; no Solidity run was made for this package |

### TJ-6. The service under failure

| Attack or fault | Defence | Stands |
| --- | --- | --- |
| A crash between the judges' answers and the store | Nothing is released before the store holds it | Holds in both models; the cost is a second panel (KJ-2) |
| A provider that fails, times out or answers nonsense | The seat counts as silent; no path gives an accept or a reject from provider failure alone, and none signs with no valid verdict except an escalation | Holds for nine kinds of failure on the desk [measured] |
| More verdicts than the terms allow, or work after `workBy` or after an accept | The desk counts attempts in the stored row | Holds [measured; in the model] |
| A stranger spends a seller's attempts | Only the seller's signature over the work starts a judging; a replay answers `decided` | Holds [measured] |
| A seller probes the panel for free | A stopped judging shows no seed and no verdict | Holds [measured] |
| The seed of a later attempt from an earlier one | A hash chain revealed backwards | Holds [measured]; VJ-9 after a lost row |

### TJ-7. The buyer's checker

| Attack | Defence | Stands |
| --- | --- | --- |
| A file whose signatures, hashes, seed, seats or notes were changed | `verifySignedVerdict` and the draw check refuse it | Holds for 14 kinds of change [measured] |
| A file that is whole but about other parties or another judge | `check --judge` | VJ-16 |
| Text from the service printed to a terminal | Control characters are removed | Holds, tested on the built bundle [measured] |
| A path from the service | Attempt numbers that look like paths are refused | Holds [measured] |

## What this model does not cover

- **The model providers' own behaviour.** No live model was called. Nothing here says how often a real model obeys an injection.
- **The Worker runtime.** Memory and processor limits were measured in Node.
- **The operators' API,** which [`docs/operator-threat-model.md`](../operator-threat-model.md) covers, and the contracts, which [`docs/audit/`](../audit/README.md) covers.
- **Private deals' key handling** beyond what the signed-verdict path uses.

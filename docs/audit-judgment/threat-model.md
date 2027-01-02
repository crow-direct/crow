# Threat model of the verdict engine

**The engine protects one thing: that the signed decision is the one the signed terms and the delivered bytes support, once, for the right deal.** This page lists who attacks that, what they control, where the trust boundaries are, and the attack classes the review of 2026-12-22 worked through. It sits beside the contracts' threat model ([`docs/audit/threat-model.md`](../audit/threat-model.md)) and the operators' ([`docs/operator-threat-model.md`](../operator-threat-model.md)). Findings are in [`known-issues.md`](known-issues.md); the properties and their tests are in [`invariants.md`](invariants.md).

**Where it stands.** Nothing the review found lets a stranger obtain a decision for a deal it is not a party to, or binds a decision to another deal, other terms or another delivery [inferred]. The review found four findings that let a delivery reach an accept that the signed terms do not support [measured: each finding's test]. The fix for VJ-19 is written: the default moves to agg-10 in crow#1478, and it takes effect only when the operators are deployed, which is not done here. VJ-3 is fixed and released. VJ-11(a) is fixed and released for the check `hidden_characters_max`, and VJ-14 for its parts (a) and (b); decimals past double precision stay a documented limit of VJ-14. The release is `certified-2026-12-23-7c5ef7a` ([`known-issues.md`](known-issues.md)). TJ-1, TJ-3 and TJ-4 say where each sits.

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
| **A6. Confidentiality** of sealed terms, the work and the judges' notes | A reader who is not a party or the named adjudicator (TJ-8) |
| **A7. The buyer's check means what it says** | "This verdict checks out" for a file the user should not rely on |

## Trust boundaries

1. **Party input to intake.** Everything in the terms and in the delivery is hostile bytes. The service checks the seller's signature over the delivery before intake: `#preflight` in `service.ts` runs `verifyMessage` on the `Delivery` for a deal on chain, and the desk's `#work` runs `verifyVerdictWork` for a signed verdict. Intake itself checks no signature. It decrypts, compares the plaintext's SHA-256 with the signed one, binds the MIME type to the agreed format, and caps the size (`packages/judgment/src/intake.ts`) [inferred].
2. **Delivery to the judges.** The delivery goes only into the data position of the prompt, between two lines that carry a boundary drawn from the panel seed, with every line datamarked; the terms' text is quoted as JSON in the system message (`prompt.ts`, `untrusted.ts`). The judges get no tools, no network and no secrets [documented: `CLAUDE.md`, hard rules].
3. **Judges to aggregation.** A model's answer is hostile text. It is parsed by a strict reader; anything else is an abstention (`verdict.ts`, `coded.ts`). A provider that names another model than the pinned one counts as an error (`pipeline.ts`, `servedOther`) [inferred; measured for the parsers: `verdict-parse.audit-a.test.ts`].
4. **Process memory to the store.** A judged result exists for others only once the store holds it. The models in [`model/`](model/README.md) check that order [measured]. One path is outside it: the service publishes a cure notice and never stores it first (VJ-22). The models leave that path out.
5. **The engine to the chain.** The rules contract checks the signer, the role, the attempt, the delivery hash, the seed and the outcome again; it does not read the record [documented: [`docs/audit/state-model.md`](../audit/state-model.md)].
6. **The service to the buyer's checker.** The checker verifies signatures and hashes offline. Whatever it takes from the service unverified is finding VJ-16.

## What a party must trust the adjudicator for today

Today Crow operates the adjudicator service the parties name. A party that names it trusts it for:

- **the outcome.** The record shows what each step answered, and a reader can check it against the signature, the seed against the commitment, and the seats against the draw. No reader can check that the models were asked, or said what the record says.
- **one answer.** One verdict per attempt and one decision per stage hold while the adjudicator's store is not set back and one service uses the key (KJ-1, KJ-3).
- **its seed.** The primary commits to a seed it chose [documented: DS-1 in `docs/audit/known-issues.md`]. The fallback and the appeal adjudicator take theirs from a drand round the contract proves.
- **its three roles.** The primary, the fallback and the appeal adjudicator Crow offers are one operator with keys from one value (KJ-5).
- **its signing key.** No message in this package rotates or withdraws an adjudicator's key. Whoever holds a copy signs as the adjudicator for every deal that names it (TJ-5) [inferred].
- **its judges, one model at a time.** On the default policy one model that sits on both panels turns an accept into a refund (KJ-10) [measured].
- **confidentiality.** It reads the terms and the work, and the model providers it calls read the work and the terms' text (TJ-8) [inferred].
- **availability.** If it stops, a deal on chain goes by its deadlines to the fallback and then to the default, a refund. A signed-verdict request simply gets no verdict.

What a party does not have to trust it for: the funds. The contract holds them and settles on a signature it checks or on a deadline ([`docs/neutrality.md`](../neutrality.md)).

## Attack classes

Each row names the class, the defence, and where it stands. "Holds" means the review's tests found no way through; it is not a proof.

### TJ-1. The delivery attacks the panel

| Attack | Defence | Stands |
| --- | --- | --- |
| Close the data block and write instructions | A boundary from the panel seed on the two delimiter lines; a datamark on every data line | Holds over 1,500 draws over 288 combinations of template pair, MIME type, data cap, role, sampler and stride. Each draw is one hostile text under one combination, and the run reaches all 288: about 5 texts for each [measured: `prompt-escape.audit-a.test.ts`] |
| Hide text from a human reader and show it to a model | Normalization strips and counts hidden characters; the screen reads the stripped text and what was removed | Does not hold in three places. VJ-11: code points the hidden list leaves out reach the judges uncounted and split a phrase the screen would flag, and a run of 8 tag characters after a black flag is not counted. Since crow#1459, released, the check `hidden_characters_max` counts those code points; the screen does not. VJ-25, low: the check does not count 80 control characters, such as the escape that starts a terminal's conceal sequence. VJ-26, low: the screen does not decode `\u` escapes in an earlier copy of a repeated JSON key [measured: `screen-gaps.audit-a.test.ts`] |
| Encode an instruction (base64, Morse, escapes, look-alike letters) | The screen decodes and screens again | A heuristic. Not flagged: HTML character references, one percent-escape per word, `\u{69}` escapes, a steer with no listed phrase [measured] |
| Make a judge echo its canary, to silence it | An echo is an abstention and flags the screen | Holds [measured: `pipeline.test.ts`, "a judge that echoes the canary abstains and adds a canary_echo signal"]. It never helps a seller; it can cost an honest seller an escalation (TJ-3) |
| Forge the prompt's own lines | The boundary is not known before delivery | Holds for the boundary [measured: `prompt-escape.audit-a.test.ts`]; the screen does not flag the attempt (VJ-12). The defence rests on the seed staying unknown until the delivery is posted. OS-1 in `docs/audit/known-issues.md` is the path by which a seller learns a primary's seed and delivers again: fixed off chain for deals relayed through the operators, open for a seller who relays to the contract directly [documented: `docs/audit/known-issues.md`, OS-1] |
| Text over the panel's window, so the judges see part | A seeded row sample for CSV; other text is read at fixed lines and never accepts | Holds [measured across 24 version pairs]; the cost to the seller is KJ-6 |

### TJ-2. The terms attack the panel

| Attack | Defence | Stands |
| --- | --- | --- |
| Instructions in the description, a criterion or an anchor | The terms' text is quoted as JSON in the system message; the screen reads the terms' text and a signal flags every judgment of the deal | Holds for the quoting [measured: `prompt-escape.audit-a.test.ts`]; three line separators pass raw (VJ-12). Nothing refuses such terms before the primary signs its acceptance: `validateTerms` has no caller outside tests [inferred]. Both parties sign the text (D32) |

### TJ-3. One compromised or fooled model

| What one seat can do | Under the default numbers (3 seats, 2 families, 2 of 3) | Stands |
| --- | --- | --- |
| Accept alone | No. An accept needs pass votes from two families | Holds over 208,192 seat patterns per aggregation rule [measured] |
| Reject alone, at first instance | No, with the others passing | Holds for 24 kinds of answer under all 8 aggregation versions [measured] |
| Force an escalation | Yes: suspect injection, echo the canary, or answer outside the schema | By design (D27). At an escalated appeal a flagged case is accepted only unanimously, so one seat there turns honest work into a refund [measured: `one-judge.audit-a.test.ts`, "holds (design limit, D27a and D27b)..."]. One model that sits on both panels does it alone: KJ-10 |
| Two seats of one family | They reject alone when all three answer; they never accept alone | By design. The first live registry gives one family two seats in every panel of three [documented: `config/judges-live.yaml`; measured: `panel-seats.audit-a.test.ts`] |
| Stay silent where it would have failed | Under agg-10, the default after crow#1478, the panel escalates, as it does when the seat fails. Under agg-6 and agg-7 two passes then accept | Holds for the default policy after crow#1478 [measured: `one-judge.audit-a.test.ts`, `under the default policy a seat that goes from fail to silent never raises the decision`]. Does not hold for a deal bound to agg-6 or agg-7: VJ-19, medium, fix written: the default moves to agg-10 in crow#1478; it takes effect only when the operators are deployed, which is not done here [measured: the same file, `kept as released (VJ-19): ...`]. A provider that blocks a delivery's content silences its seat, so the seller's bytes can cause it [inferred from `providers/live.ts`]. agg-8 to agg-10 count the silent seat against the accept |
| Write text into the signed record | Prose policies (agg-3 to agg-5) put a judge's text in the record; coded policies put none there. No version puts it in the reasons or the screen signals | Holds [measured] |

### TJ-4. The coded checks as parsers

| Attack | Defence | Stands |
| --- | --- | --- |
| Two runs on the same bytes disagree | No clock, no locale, no shared state; the budget is counted in steps | Holds: one property for each of the 14 check kinds, 1,500 draws each under one seed, 21,000 draws in all, with the same outcome, detail and units spent on two runs [measured: `checks/determinism.audit-b.test.ts`]. One order effect stays: VJ-14(c) |
| A pattern that never finishes | Every pattern from the terms goes through `safe-regex.ts`; a subject over 10,000 code points never matches | Holds: 6,000 generated patterns answer as `RegExp` does, and 38 unsupported spellings are refused [measured] |
| A schema keyword that is ignored, so the check passes | Every keyword outside the subset is refused | Holds: 8,000 generated schemas decide as Ajv 2020-12 does [measured] |
| A file that reads two ways | Byte-order mark, line ends and NUL do not change a reading; invalid UTF-8 is refused | Does not hold in one place: decimals that differ past double precision read as one number, a documented limit of VJ-14. Before the release of 2026-12-23 it also failed for a repeated JSON key (VJ-3), and for an integer past 2^53 and a CSV column named twice (VJ-14(a) and (b)). Each passed a check on a reading the terms do not support, which could end in an accept; they are fixed and released (crow#1448, crow#1460) [measured: their tests] |
| A file that exhausts memory or time | The check budget; size caps at intake | VJ-2 stopped the process; it is fixed and released (crow#1444). VJ-15 (open) costs about 9 s of processor time [measured in Node] |
| A check that throws | A throwing check is a failed check | Holds [measured: `checks/hostile-terms.audit-b.test.ts`], except shapes the commitment schema refuses first (VJ-18) |
| A check whose parameters have the wrong type | The commitment schema types every parameter | `validateCheck` does not refuse them all: three check kinds pass with such parameters [measured: the `open VJ-18` tests]. The schema refuses those terms first [inferred for every path in] |

### TJ-5. The signature

| Attack | Defence | Stands |
| --- | --- | --- |
| Replay a `Decision` on another chain, contract, deal, role or attempt | The "Holdback" domain carries the chain and the contract; the message carries the rest | Holds: no test moved a signature across any of them [measured: `decision-binding.audit-c.test.ts`, `second-decision.audit-c.test.ts`] |
| Show a signed verdict at another service, or to another reader | None. Only the `Decision`'s domain carries a chain and a contract. The "Signed Verdict" domain has neither and names no service. The verdict binds the terms ID, which covers the parties, the adjudicator and a nonce | By design: a signed verdict verifies anywhere, at any service of the same key and for any reader [measured: `signed-verdict.audit-c.test.ts`, "holds: the domain names no chain and no contract, so the same bytes verify wherever they are shown"]. It moves no funds |
| A Decision accepted as a verdict, or the reverse | Two domains and two type sets | Holds under three Holdback domains [measured: `decision-binding.audit-c.test.ts`, `signed-verdict.audit-c.test.ts`] |
| Change the record after signing | The signature covers the record's hash over its canonical JSON; one value has one serialisation | Holds [measured: `decision-binding.audit-c.test.ts`]. For a deal on chain the hash leaves out `recordUri`, so that one field can change (IJ-14) [inferred] |
| A second, opposite decision for one stage | The store of judged results is read before the judges are asked and written before anything is published or signed | VJ-1 (fixed, merged) and VJ-21 (fixed, merged, for the path that existed) are the two paths found; KJ-1 and KJ-3 are its limits. The defence covers judged results. A cure notice is published before anything is stored, and a restarted service publishes a second one (VJ-22). No decision is signed from a cure notice, and after `deliverBy` one reject is signed [measured: `cure-republish.audit-d.test.ts`] |
| The TypeScript and Solidity encodings differ | The type strings of 16 types match the Solidity source, and a hand mirror reproduces the vector `Vectors.t.sol` pins | Holds on the TypeScript side [measured: `decision-binding.audit-c.test.ts`]; no Solidity run was made for this package |
| The same signature in another encoding | The verifier refuses uppercase hex and the 64-byte compact form | A high-s twin and a parity of 0 or 1 verify, and no ID changes: VJ-24, info [measured: `signed-verdict.audit-c.test.ts`] |
| A copy of the adjudicator's signing key | None in this package: no message rotates or withdraws an adjudicator's key, and the checker holds no list of withdrawn keys | Open by design; it has no finding ID, and [`known-issues.md`](known-issues.md), part 3, lists it. The holder signs a verdict under any terms that name the address, and a party can do nothing about such a file: it verifies. On chain the signed terms name the adjudicator's address, so the holder decides each open deal that names it, within that deal's stages and deadlines. New terms can name another adjudicator [inferred from `packages/core/src/signed-verdict.ts` and `apps/adjudicator/src/`]. In Crow's deployment every key derives from one stored value (KJ-4, KJ-5) |

### TJ-6. The service under failure

| Attack or fault | Defence | Stands |
| --- | --- | --- |
| A crash between the judges' answers and the store | Nothing is released before the store holds it | Holds for a judged result in both models [measured: `model/check.sh`]; the cost is a second panel (KJ-2). A cure notice is outside it (VJ-22) |
| A provider that fails, times out or answers nonsense | The seat counts as silent; no path gives an accept or a reject from provider failure alone, and none signs with no valid verdict except an escalation | Holds for nine kinds of failure on the desk [measured] |
| More verdicts than the terms allow, or work after `workBy` or after an accept | The desk counts attempts in the stored row and takes no work once the terms have ended | Holds [measured: `verdict-desk.test.ts`, "counts new work, shows the number, and takes none after the last attempt" and "takes no more work after an accept"; `verdict-desk-failure.audit-d.test.ts`, "holds: work sent before workBy gets its verdict though the judges finish after it, and later work is refused"]. The model has a property for the attempt bound (`AttemptsBound`) and one for an accept (`AcceptIsLast`). It has none for work after `workBy` |
| A stranger spends a seller's attempts | Only the seller's signature over the work starts a judging; a replay answers `decided` | Holds [measured: `verdict-desk-failure.audit-d.test.ts`] |
| A stranger spends the judge calls that all signed verdicts share | Three caps, by default (`apps/demo-cloud/src/limits.ts`, `judges.ts`). One client, an IPv4 address or an IPv6 /64, posts at most 12 new signed-verdict messages and 4 pieces of work a day. All clients together post at most 200 messages a day. Signed verdicts have 30 live judge calls a day (UTC) of their own, apart from the budget of deals on chain | Open by design; it has no finding ID. A stranger signs terms as the buyer and as the seller with two keys it makes, and sends work that needs a panel. A panel of 3 starts only while 6 calls are free and spends 3 when no seat is asked again, so about 9 panels spend the day's 30 calls. That is more than one client's 4 pieces of work and within reach of three clients. Other parties' work is then refused as `rate_limited` until 00:00 UTC and uses no attempt; work whose `workBy` passes before then is never judged. The stranger gains no decision about anyone else's deal, and deals on chain keep their own budget [inferred from the caps; not tested as an attack] |
| A seller probes the panel for free | A stopped judging shows no seed and no verdict | Holds [measured: `verdict-desk-failure.audit-d.test.ts`] |
| The seed of a later attempt from an earlier one | A hash chain revealed backwards | Holds [measured: `verdict-desk.audit-c.test.ts`]; VJ-9 after a lost row |

### TJ-7. The buyer's checker

| Attack | Defence | Stands |
| --- | --- | --- |
| A file whose signatures, hashes, seed, seats or notes were changed | `verifySignedVerdict` and the draw check refuse it | Holds for 14 kinds of change [measured: `signed-verdict.audit-c.test.ts`, `tools/verdict/check.audit-c.test.ts`] |
| A file that is whole but about other parties or another judge | `check --judge` | VJ-16 |
| Text from the service printed to a terminal | Control characters are removed | Holds, tested on the built bundle [measured] |
| A path from the service | Attempt numbers that look like paths are refused | Holds [measured: `tools/verdict/trust.audit-d.test.ts`] |
| A copy of `verdict.mjs` that someone changed | The signed release lists the SHA-256 of every bundle in `certified.json`, and the release's tag is signed [documented: `site/ref/releases.txt`, "Before you update"] | Rests on the user. The tool cannot check its own bytes, and a changed copy prints what its author chose, the line that a verdict checks out included. A user who compares the file's SHA-256 with the signed list is protected; a user who does not is not [inferred] |

### TJ-8. Confidentiality (asset A6)

Each row names what is kept from whom, who can read it all the same, and where that stands. The rows are from reading unless a test is named.

| What | Who can read it | Stands |
| --- | --- | --- |
| The terms of a signed verdict | The tool seals them to three keys: the buyer's, the seller's and the adjudicator's encryption key (`sealVerdictTerms`). The desk opens them in memory and stores their two hashes, not their text (`hashedVerdictTerms`) | Holds for the stored row [measured: `verdict-desk.test.ts`, "stores nothing readable, and erases the work key when the terms end"]. One gap, the next row |
| The adjudicator's encryption key, as discovery names it | The tool takes that key from the discovery answer, which nothing signs. Whoever answers discovery can name a key of its own, read the terms and pass them on | VJ-16(c), open [measured: `tools/verdict/trust.audit-d.test.ts`]. The work stays sealed to the key in the signed acceptance |
| The work of a signed verdict | The seller seals it to the key in the signed acceptance (`workEncryptionPublicKey`), one key per set of terms. The desk opens it in memory and stores the work message, which holds its hash and its MIME type, not its bytes. The private half of that key sits in the row `vd:<terms ID>`, not sealed, until the terms end or `workBy` passes | Holds against a reader of the API [measured: `verdict-desk.audit-c.test.ts`, "holds: what a reader gets holds no terms text, no work and no key"]. A reader of the stored rows who also holds the sealed work can open it while the terms are open [inferred from `VerdictRow.secret`, `#keep` and `sweep`]. The key is erased after that [measured: `verdict-desk.test.ts`, "erases the work key once the last moment for work has passed"] |
| The work of a deal on chain | The seller wraps the content key for the recipients its delivery lists. An accept carries the key for the buyer (`keyForBuyer`), and an escalation carries it for the appeal adjudicator (`encryptedKeys`); both are fields of the signed `Decision` | By design [inferred from `#sign` in `service.ts`]. Key handling of private deals was read in part only ([`README.md`](README.md), "Not covered") |
| The model providers | Each seat's provider reads the delivered text, whole or as a sample of at most 100,000 characters, and the terms' description and rubric. A prompt carries no key, no seed and nothing of another deal | By design: a party that names an adjudicator accepts the providers in its registry [documented: `CLAUDE.md`, hard rules, for what a judge gets; inferred from `prompt.ts` for what a prompt holds]. Not measured: no live provider was called, and what a provider keeps is outside this package |
| The judges' notes | The record seals the judges' free text to the buyer and the seller (`sealJudgment`); for a deal on chain the seller is a reader when the terms carry its encryption key (`notesReaders`). Scores, check outcomes, reasons and the decision are in the record, not sealed. The adjudicator wrote the notes, so it has read them | By design [inferred]. Two places hold a panel's answers outside a sealed record. Since crow#1443 the desk holds them in memory until the verdict is stored. And when a record cannot be built, the service keeps the panel's result in its store: sealed to its own key for a deal that hides its terms, not sealed for a deal whose terms are public [inferred from `#judge` and `#sealDraft`] |
| The stored rows | Whoever reads the adjudicator's stored data: the service and the host of that storage. The rows hold the signed-verdict rows above, the judged records, and in Crow's deployment the one value every key derives from (KJ-4). A reader of the store therefore holds the adjudicator's encryption key too | A trust assumption, with no finding ID: the store is as private as the keys [inferred; documented for the one value: crow#1337] |
| The read token | A token names the viewer, the terms and an expiry. Whoever holds a copy reads those terms' verdicts until it expires, at any desk of the same key that holds them, and the desk caps no token's life | VJ-23, low [measured: `verdict-desk.audit-c.test.ts`, the two `open VJ-23` tests]. `VerdictRead` has no audience field. A token shows outcomes, scores and hashes, and no terms text, no work and no key |
| A stranger who asks for terms by ID | The read answers the same way for terms that exist and terms that do not, and for a token of someone who is not a party | Holds [measured: `verdict-desk.test.ts`, "answers a stranger the same way for an ID that exists and one that does not"; `verdict-desk.audit-c.test.ts`] |

## What this model does not cover

- **The model providers' own behaviour.** No live model was called. Nothing here says how often a real model obeys an injection.
- **The Worker runtime.** Memory and processor limits were measured in Node.
- **The operators' API,** which [`docs/operator-threat-model.md`](../operator-threat-model.md) covers, and the contracts, which [`docs/audit/`](../audit/README.md) covers.
- **Private deals' key handling** beyond what the signed-verdict path uses.
- **Confidentiality against the host of the adjudicator's storage and against the model providers.** TJ-8 names both; no test covers either.
- **The cure path** of a deal on chain, beyond VJ-22: the models leave it out.

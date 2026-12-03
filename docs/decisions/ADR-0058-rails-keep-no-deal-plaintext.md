# ADR-0058: Crow's servers keep no readable deal content once a deal settles

- **Status:** Proposed, 2026-12-03 (T-667, roadmap row N278). Amended 2026-12-03 for the three residuals (T-669). Rafa set the rule on 2026-12-03 ("Nothing unencrypted"; "once deal is settled"; "the buyer and seller should be able to keep the information indefinitely") and said "Yes, start building".
- **Date:** 2026-12-03
- **Research:** the investigation in crow-private `security/2026-12-03-deal-data-retention.md` at 76c52e4, which maps every holder with file and line; and a research pass by a Fable max-effort agent on 2026-12-03, given `CLAUDE.md`, ADR-0001, ADR-0020, ADR-0024, ADR-0031, ADR-0049, ADR-0050, ADR-0053, ADR-0057, `docs/neutrality.md`, the investigation and five questions, not a conclusion.
- **Builds on:** ADR-0001 (neutrality), ADR-0020 (privacy model), ADR-0024 (sealed terms, the part cipher), ADR-0031 (phase one: no appeals or bonds on a chain), ADR-0050 (coded verdicts carry no judge-written string), D26 (the law is the backstop), D32 (parties carry responsibility), D35 (rails, not a record-keeper).
- **Changes:** `spec/schemas` 0.16 to 0.17 (additive), then 0.19 in the amendment (additive; T-675 took 0.18); the OpenAPI document 0.6 to 0.7 gains one route, `getDeletion`. The EIP-712 domain stays 0.8, no signed struct changes, and no signature or commitment ID moves. No contract change.

Labels: **measured** (read in the code or run on 2026-12-03), **inferred**, **guessed**.

## Context

- **A robot lab asked what the adjudicators keep.** The investigation found that the adjudicators open a delivery in memory and write no copy [measured], but four other holders keep content in plaintext for as long as the World object lives:
  1. **The judgment record.** Each deterministic check's `detail` and each screen signal's `detail` can quote the delivery (`columns are [...]`, a schema error), and each prose verdict carries `evidence` (300 characters a criterion), `injectionEvidence` and a `rationale` of up to 600 characters. The record is public for every live deal and has no delete path (`world.ts`, `jr:`, `jrr:`; the adjudicator's copy `jd:`) [measured].
  2. **The terms.** The `commitment.offered` event and the deal's book carry the full terms, including the scope text a party writes, such as an order (`e:`, `b:`) [measured].
  3. **Caches.** The operator's idempotency cache keeps full response bodies until a restart; the settlement layer keeps each submission's result, events included, in the book (`Book.replays`) and a relay copy of the submission (`Book.posted`) [measured].
  4. **Logs.** No log line carries content today, by convention only [measured].
- **The rule (Rafa, 2026-12-03).** Once a deal is settled, Crow's rails keep no plaintext of its content. The rails are the operators, the adjudicators, their panels, their logs and caches, and Crow Control. Ciphertext that only the parties' keys open may stay. The minimal signed record stays: hashes, signatures, states, amounts, times and outcomes. The buyer's and the seller's copies are theirs, Crow's included when it is a party.
- **Design lens: coyote time and hitstop.** A small stated forgiveness at a rule's edge, never past a hard limit; and a clear beat people can see at an irreversible moment.

## Decision

### 1. Settled means the final state, never a timer

A deal is settled when its state view has a `finalAt`: Released, Refunded, Settled or Expired. Both settlements already compute it (`evm-settlement.ts`, `finalAt`; `simchain.ts`, `finalAt`) [measured]. On a chain under phase one, a decision is final as soon as it lands (ADR-0031). On SimChain under the full protocol, Released and Refunded become final only when the appeal window closes or the appeal is decided, so deletion waits for that: this is the stated edge, and nothing waits past it. An Expired deal never had a delivery, so only its terms are in scope.

On a chain, the book's state changes only after the transaction is mined with status success and a read of the contract's stage at that block agrees (`evm-settlement.ts`, `send`), or when the chain sync reads the event from a block [measured]. A relay that has not landed changes nothing.

### 2. The judgment record seals its free text to the parties (change D)

An adjudicator built on this repository writes every new record in two parts:

- **The public body** keeps everything a stranger or a court needs to check the outcome: check IDs with `required` and `passed`, the screen's `flagged` and each signal's `kind`, the panel's members with scores, `overall` and `injectionSuspected`, the coded verdicts as they are, the aggregate's decision, scores, counts and reasons, and every hash. It holds no check `detail`, no signal `detail`, and no prose `evidence`, `injectionEvidence` or `rationale`. A prose verdict becomes `{format: "prose-sealed-1", criteria: [{id, score}], overall, injectionSuspected}`.
- **`notes`** holds the removed text, sealed. The plaintext is the RFC 8785 JSON of a `JudgmentNotes` body: a 32-byte random `salt`, and each removed string with the index and ID of the public entry it fills. It is encrypted with AES-256-GCM under a fresh key, with AAD = the commitment ID followed by `holdback/judgment-notes/v1:<role>:<attempt>:<adjudicator>`, the same part cipher as ADR-0024. `notes.hash` is the body's keccak256. The key is sealed in one envelope each to the buyer (`buyerEncryptionPublicKey`) and to the seller when the terms name `deliverable.sellerEncryptionPublicKey`.

`recordHash` stays keccak256 of the RFC 8785 JSON of the record without `recordHash`, `signature` and `recordUri`, so it now covers `notes`, and the decision's `judgmentRecordHash` binds the sealed text. Every reader that recomputes the hash today recomputes it the same way [measured: `examples/deal-record.ts`, `examples/seller-adapter-core.ts`, `mayShare`].

- **Every** `detail` is sealed, not only the ones a check could fill with values. One rule needs no list of which check can echo content.
- **`aggregate.reasons` stays public.** The pipeline writes each reason from check IDs, judge IDs, counts and a filter's structural fault (`criteria[0].id: not a criterion id`), never from the delivery or a judge's text [measured: `aggregate.ts`, `pipeline.ts`, `verdict.ts` `schemaFault`, `coded.ts`].
- **The adjudicators are not readers.** No appeal or fallback path reads an earlier record's text: an appeal panel judges the delivery afresh from the terms (`prompt.ts`, the appeal template) [measured]. Sealing to the adjudicators too would leave a key on the rails that opens the notes, which is what the rule forbids (and G, below, is about).
- **A seller that names no encryption key gets no envelope.** It still sees the outcome, every check's pass or fail and every score, and it can compute every check's detail itself: the checks are deterministic over its own delivery and the terms, which is what the seller's preflight already runs (`preflightDelivery`). Under the default policy (`agg-7`) the judges write no text at all (ADR-0050), so for a default deal the notes hold check details only. A seller that wants the sealed copy names `deliverable.sellerEncryptionPublicKey` before it signs (D32), and `prepare/offer` says so in a notice when the key is absent. Today only the private-offer helper writes that key [measured: `examples/agent.ts`], so most sellers start without it. Refusing offers without the key was weighed and rejected: it would break every current seller. The buyer's key is required in every commitment, so the notes always have a reader.
- **A party may disclose its notes** to anyone, such as a court or the other party, by handing over the opened body: its hash matches `notes.hash`, which the signed record binds.

### 3. At the final state the rails delete what they still hold (changes F, H, L)

When an operator sees a deal's `finalAt`, it deletes what it still holds for the deal. The live World and the local sim world (`pnpm sim`) run the same code (`apps/operator/src/retire.ts`); each checks its deals on every pass, at most 25 a pass on the World.

| Kind | What | How |
| --- | --- | --- |
| `judge_text` | A record written before this change: its check and signal details and its prose free text | The stored record keeps its public fields, `recordHash` and `signature`, and gets `redacted: {at, kinds}`. Its hash no longer recomputes from the served body: a party that kept the original recomputes it from that copy |
| `adjudicator_copy` | The adjudicators' kept results (`jd:`) and any kept panel draft (`…|draft`, never deleted before), with the delivery's content key | Deleted. The adjudicator drops the deal from memory (`#judged`, `#drafts`), and its settlement adapter drops its copy of the terms. No adjudicator acts on a final deal again (`workAt`, `rolesAhead`) |
| `terms_body` | The terms' `deliverable` and `acceptance` in the deal's book, and in a `commitment.offered` event written before this change | Replaced by `prunedTerms`, below |

**The terms (H).** New `commitment.offered` events carry the terms in a hashed form from the start: `prunedTerms: {deliverableHash, acceptanceHash}`, the two hashes the commitment ID already binds (`bodyHashes`), so the ID recomputes and every event hash verifies from the served body. Settlement reads the bodies only from the deal's book, which keeps them until the final state and then takes the same hashed form. The research pass weighed three shapes: pruning the stored body of a hash-chained event breaks every client's event-hash check on a settled deal and, on SimChain, moves every later hash; hashing a view while storing the body needs the transform in every verifier; the hashed form from the start keeps the log append-only [measured: `examples/deal-record.ts`, the event check; `simchain.ts`, replay]. Events written before the change are rewritten once at the final state and marked `termsPruned: true`, in the log, its stored pages, the book's replays and the settlement layer's replay map; their stored hash then verifies only with the parties' bodies put back. The operator and the adjudicators read the terms from the book (`Settlement.terms`), never from the event. The hashed form still recomputes the commitment ID and verifies the seller's terms signature, which the EIP-712 struct binds by the same two hashes [measured: `one-world.anvil.test.ts`]. A client that recomputes the ID from `GET /terms` reads the two hashes from `prunedTerms` once the deal is final (`examples/verify.ts`). The offline evidence check (`examples/evidence.ts`) names a bundle without the bodies, and `fetch --terms <file>` puts the party's own signed bodies back after checking their hashes. A party that wants its terms off the rails from the start still picks `private` or `judgment` disclosure (ADR-0024), which the demo adjudicators cannot open yet (T-207).

**The caches (L).** The operator's idempotency cache holds state views, receipts and notices, never terms or work [measured: `server.ts`, `relay`]. It is not evicted: an eviction would make a retried settling call run again and fail, against the hard rule that the same key and body replay the response. The settlement layer's per-deal replays (`Book.replays`) hold the offered event, so under the hashed form they hold no body; for deals written before it, the rewrite above covers them. One cache stays: a co-signed `Publish` (ADR-0024 §3) keeps the bodies the parties chose to disclose in the operator's memory until a restart; that is the parties' own act of publication, not a copy the rails made.

**Order.** The operator first writes a pending row with every item's hash, then deletes, then writes the signed record and drops the pending row. A deletion cut short by a restart finishes on the next open and keeps the hashes the first run found, which could not be recomputed from deleted bytes. The book is written to storage on the pass after the record; if a restart falls between the two, the next open finds a final book that still holds a body, and prunes it under the record already signed. The same sweep covers deals deleted before the terms change.

**Deletion never stops the world.** A failure is reported and retried when the world reopens; it never reaches the storage write the world needs to keep serving.

### 5. Logs carry no content (change J)

A test runs whole deals with marker strings in the terms and the delivery, captures every log channel (console, telemetry, `onError`), and fails if any line carries a marker; a mutation that logs the deliverable description fails it [measured]. ESLint refuses `console` in `apps/adjudicator/src` and `packages/judgment/src`.

### The red team (2026-12-03)

The red-teamer agent ran 19 attack tests against the first build of D and F (`apps/demo-cloud/src/retire.redteam.test.ts`, `apps/operator/src/retire.redteam.test.ts`, `packages/core/src/notes.redteam.test.ts`). Early deletion, the wrong deal, forgery and replay of the deletion record, moving notes to another record, and appeals, the held reject and the fallback all held [measured].

- **Fixed, High:** a seller that named a low-order x25519 point as `sellerEncryptionPublicKey`, or a party that dealt with itself, made sealing throw on every pass, so no adjudicator built a record. On SimChain's full protocol the seller then triggered the default and was paid 10% of the price from the adjudicators' bonds [measured]. The adjudicator now test-wraps the seller's key and leaves the seller out of the notes when the wrap fails or the seller is the buyer; the record always builds (`attack.seller-low-order-notes-key`, `attack.seller-is-buyer-notes`).
- **Fixed, Low:** a kept row that RFC 8785 JSON cannot encode stopped the deletion for good; its digest now falls back to plain JSON (`attack.retire-poison-row`). The local sim world dropped a deal from its list before the deletion ran, so a failure lost it; it now drops it after.
- **Left, Low:** a pre-change record's `judge_text` digest and its kept `recordHash` confirm a guess at a short detail. That text was public until the deletion (section 4).

## Alternatives considered

| | A. Seal at write, delete the rest at the final state (chosen) | B. Keep plaintext until the final state, then delete | C. Never store any content on the rails |
| --- | --- | --- | --- |
| **Judge text in public before settlement** | Never | Yes, for the life of the deal | Never |
| **Parties keep the reasons** | Yes, sealed in the record, forever | Only if they fetched them before settlement | Only through a channel outside Crow |
| **Signed record verifies for anyone** | Yes: the hash covers the sealed notes | No, once text is removed | Yes |
| **Terms readable during the deal** | Yes, as the parties chose | Yes | Only sealed deals, which no live adjudicator opens yet |
| **Verdict** | Adopt | Reject: the public record quotes the delivery while the deal runs | Reject for now: it blocks every live deal until T-207 |

For the terms in the event log, three shapes were weighed: (a) prune the stored body and keep the event's stored hash (chosen); (b) change the event-hash formula to cover a hashed view of the terms, which re-hashes or forks the log and breaks held receipts; (c) put only hashes in events from the start, which changes what every event reader sees during the deal for no gain at settlement.

For the deletion record: an operator-signed record at its own route (chosen) against a new event in the hash chain. The chain holds settlement events that the settlement layer produces; a deletion is one operator's own act, which another operator may do at another time.

## Consequences

- **The API contract:** schema 0.17. `judgment.schema.json` gains `notes`, `redacted`, `SealedProseVerdict`, `SealedNotes` and `JudgmentNotes`; a new `deletion.schema.json`; `commitment.schema.json` admits pruned terms. The OpenAPI document gains `getDeletion`. Every document that passed 0.16 passes 0.17.
- **Readers:** a record's reasons need the reader's key. `examples/` gains a reader that opens the notes. The pinned bundles embed core's validators and go stale until `node site/build.mjs` runs; that rebuild moves their pins and waits for the coordinator.
- **SimChain worlds** delete their records and adjudicator copies at the final state like a chain world, but their journal (`j:`) keeps each submitted message, terms included, because replay re-verifies them. SimChain worlds run locally and in tests only; the live service settles on a chain.
- **Residuals:** a book left `behind` the chain, an offer the primary never accepts, and reference files in the public content store. The amendment below (T-669) closes each one.
- **Not in this change:** the model providers' retention (E), and per-deal adjudicator keys (G): one World secret derives all three demo adjudicators' decryption keys, so the rails still hold a key that opens a delivery's ciphertext.

## Amendment, 2026-12-03: the three residuals (T-669)

The first build left three holders outside the deletion. Each one now reaches it. Schema 0.18 (T-675) moves to 0.19, additive: `deletion.schema.json` gains the item kind `reference_file` and the optional field `finalSource`. No signed struct changes.

### A book left behind the chain counts as final when the contract's stage is final

- **The gap** [measured]: when this node cannot rebuild a transaction for a deal, its book stops (`behind`) and its state view shows the contract's stage, read with `dealOf`, while `finalAt` stays null. Example on Sepolia: deal `0x53a891546e7795c930cd7fc09e605fe44cd6c9d956fc202307c5326f8352f3d9`, offered on 2026-11-30, reads Refunded on the contract after an `agreeAndFund` whose calldata carried no valid signatures. Its terms would stay on the rails for good.
- **The rule:** for deletion only, a behind book whose last read contract stage is Released, Refunded or Settled is final. The contract allows no step out of those three stages, so the read cannot be overtaken [measured: `HoldbackRules.sol`; every function checks its stage first]. Settlement does not change: the view still reports `finalAt: null`, the book stays behind, and the operators' timeouts already read the contract for such a deal (T-228).
- **The time:** the contract keeps no time for every final step, so the node notes when it first read the final stage (`Behind.finalSeenAt`, kept with the book). The deletion record carries `finalSource: "contract_stage"` and that time as `finalAt`, which is no earlier than the transition.
- **After deletion:** a delivery sent later to rebuild such a book (`join`) is refused, because the terms body is gone and the book has nothing left to settle. The World keeps watching a behind book until its stage is final, instead of dropping it when its own work ends.

### An offer the primary never accepts expires

- **The gap** [measured]: the operators' timeouts sent the expiry only for an accepted offer, so an offer no adjudicator answered stayed Offered on a chain, with its terms.
- **The rule:** the operators now expire an Offered deal once `offerExpiresAt` and the 60 s grace pass. Settlement already allowed it: core refuses an acceptance after `offerExpiresAt` and allows `expire` from Offered after it [measured: `state.ts`, `adjudicatorAccept`, `step`], and any party could already send the trigger. The step changes only the book: one block read and one `dealOf` read confirm the contract holds nothing for the deal, and no transaction or gas is spent. Expired is final, so the deletion removes its terms.

### Reference files go when no open deal names them

- **The gap** [measured]: a `reference_row_match_min` check names a file the buyer uploads to the public content store (`POST /v1/ciphertext`, `ct:`), in plaintext, readable by anyone with the hash. Several deals may name one file, so it is no single deal's content.
- **The rule:** when a deal is retired, the operator collects the reference hashes its readable terms name (`reference_row_match_min` only). It deletes a file from its store, and lists it as `reference_file` in the deal's deletion record, when three things hold: the stored bytes are UTF-8 text (a reference is plaintext; every ciphertext the store holds is AES-GCM output, which is not), no deal it has not yet retired names that hash anywhere in its state, and no retired deal's delivery ciphertext is that hash. It checks again just before writing the pending row, after the settlement prune. Otherwise the hash waits in a row (`rfp:`), and each pass retries it. A file deleted on a later pass is listed in no record: the record of the deal that named it is already signed. The item's SHA-256 is the file's store ID.
- **Why "not yet retired":** a deal stays a holder until its own deletion runs, so the last deal to close lists the file, and a pass between a deal's final state and its retirement cannot remove a file the deal will list.
- **What a deal counts as naming:** for a deal not yet retired, any `sha256:` store ID in its state (terms, inputs, delivery, signed messages) or in this node's relay copy of its delivery. The operator reads each deal's IDs once and caches them by object, so a check costs one lookup. A deal whose terms are sealed counts as naming every file, since the operator cannot read them. For a retired deal, only its delivery's ciphertext counts, so naming another deal's delivery ciphertext as a reference never deletes it.
- **Re-upload:** a later deal that names a deleted file needs the bytes again. Its primary declines the offer until the store holds them (T-327), and a party re-uploads with `POST /v1/ciphertext`. The store ID is the hash, so the same bytes return to the same ID.
- **Left out:** a reference named only inside sealed terms or in `sealedChecks` is invisible to the operator, so its file stays. No adjudicator runs sealed checks today. A sealed open deal holds every file until it closes, so a far-future sealed offer keeps reference files on the rails (Low, privacy only). Files a deliverable's `inputs` name are not deleted.
- **Residual (Low):** a stranger who knows a public reference's hash can name it in an offer of its own and let the offer expire, which deletes the file before a buyer's later offer names it. The buyer's primary declines until the buyer uploads it again; no funds move (`residual: a stranger who knows a public reference's hash…`, `apps/demo-cloud/src/retire-files.redteam.test.ts`). The file is public by design (D35).

### The red team (2026-12-03)

The red-teamer agent ran 9 attack tests against the first build (`apps/demo-cloud/src/retire-files.redteam.test.ts`, `apps/operator/src/retire-files.redteam.test.ts`). Payouts, the behind-book path and the unaccepted-offer expiry held [measured and inferred, per its report].

- **Fixed, High:** a stranger named any store object, such as a standing seller's delivery ciphertext stored once at publish, as a deliverable input or a reference in an offer of its own, let the offer expire, and the operator deleted the object. Later takes of that standing offer could not deliver. Now only references are deleted, and only when their bytes are UTF-8 text (`attack.stranger-deletes-unnamed-file`).
- **Fixed, High:** each waiting file serialized every deal before the first that named it, on every pass; 40 offers of 4,000 inputs each made one pass's sweep take 4.2 to 5.0 s with 120 waiting files [measured by the red team]. The operator now caches each deal's store IDs and looks a file up in one index; the same flood with 19 waiting files sweeps in 60 ms [measured] (`attack.inputs-flood-stalls-passes`).
- **Fixed, Medium:** 128 or more shared files went into one storage write, past the Durable Object's 128-key limit, so the deletion failed for good. The rows are written in chunks (`attack.many-shared-files-block-deletion`).
- **Fixed, Low:** a resumed deletion, or one that a new deal raced during the prune, removed a file an open deal had just named. The check runs again before the pending row (`attack.pending-reference-resumed-after-reuse`, `attack.reference-named-during-retire`).
- **Left, Low:** each `expire_offer` makes two chain reads outside the per-pass read cap; offers Crow's primary accepted already had this path. Left for a follow-up.

### Fixtures

- `neutrality.reference-shared-by-open-deal` (`apps/demo-cloud/src/retire-files.test.ts`): a file two deals name stays while the second is open, the second still judges against it and settles, and its deletion record lists the file.
- `neutrality.unaccepted-offer-expires` (`apps/demo-cloud/src/timeouts.anvil.test.ts`): an offer whose primary never answers expires with no transaction, its terms are deleted, and a funded deal beside it is Released.
- `neutrality.behind-final-deletes` (`apps/demo-cloud/src/timeouts.anvil.test.ts`): a delivery sent straight to the contract leaves the book behind; the operators' fallback and default refund the buyer on the contract; the deletion runs on the contract's stage with `finalSource: "contract_stage"`, and the view keeps `finalAt: null`.
- `packages/settlement/evm/timeouts.test.ts`: a behind book is not pruned before its contract stage is final, and its `finalSeenAt` survives a restart.

## Litmus tests

- **Neutrality: passes.** Deletion reads only the final state, which the settlement layer sets; no party, stranger or call can start it, and it never touches the contracts, the event chain's links, the funds or anything settlement needs. A deal that is not final keeps everything. Each party keeps its own copy of the terms it signed and the delivery, and from this change the sealed reasons in the signed record. Neither party can destroy the other's evidence: deletion runs on the rails only. Fixture: `neutrality.deletion-waits-for-final` (`apps/demo-cloud/src/retire.test.ts`): on SimChain's full protocol a Released deal keeps every record and adjudicator copy while a party may still appeal, the deletion runs only once `finalAt` is set, and the payout stands. Sealing does not break appeals: an appeal panel judges the delivery afresh and reads no earlier record's text, and an appellant reads its own sealed notes.
- **The hold: not affected.**
- **Defended judgment: not affected.** The judges' inputs and the aggregation are unchanged; only where the record keeps their text moves.
- **Hard rules.** No admin key; no new state-changing message from an agent; idempotency kept for every open deal; no float in a hashed body; deliverables never reach an instruction position, and the notes are untrusted data to whoever opens them.

# ADR-0057: A buyer proposes to a seller through the operators' request inbox

- **Status:** Accepted, 2026-12-02 (T-654, roadmap row N268, which brings back parked row N227). Rafa chose the flow on 2026-12-02: the inbox, not an intake server the seller hosts.
- **Date:** 2026-12-02
- **Research:** a research pass by a Fable max-effort agent on 2026-12-02, given `CLAUDE.md`, ADR-0005, ADR-0020, ADR-0024, ADR-0042, D35 and `docs/neutrality.md`, and the brief's four questions, not a conclusion. Its findings are folded in below; it read the code at `134e73bd`.
- **Builds on:** ADR-0001 (neutrality), ADR-0005 (two operators, the escape hatch), ADR-0024 (the read token), ADR-0042 (the event stream), D74 (the seller's card), D101 (the buyer pins the seller).
- **Amends:** D74's declined "seller that is a static page only, which would need Crow to carry messages between parties", for this one message. ADR-0042 and D86's "no operator stores anything about a seller": an operator now stores sealed requests addressed to an address until they expire. It still stores no contact and calls out to nobody. ADR-0024 section 7's optional operator mailbox, narrowed to one message.
- **Changes:** `spec/schemas` 0.15 to 0.16 (additive: the `Request` message and one clause in `ReadToken`'s description); the OpenAPI document 0.5 to 0.6; two routes and one stream notice. The EIP-712 domain stays 0.8, and no signature or commitment ID moves. No contract, settlement or state-machine change.

Labels: **measured** (read in the code or run on 2026-12-02), **inferred**, **guessed**.

## Context

- **The first robot deal had no way to find the seller or negotiate.** On 2026-12-01 design partner B's deal was Released, but Crow's buyer found the seller only because the lab sent its address over Telegram, and the price was the seller's.
- **The next test needs no person in the loop.** Crow's buyer reads the lab's catalogue card on its website, proposes the catalogue price minus 1 tUSDC, the lab's agent hears of it and answers with an offer, and the deal settles. The lab hosts no server.
- **What exists** [measured]: a convention for a sealed proposal (`crow-proposal`, `site/ref/intake.txt`) posted to the seller's own `intake.api`; the card's `intake.encryptionPublicKey`, an x25519 key (`site/card.schema.json`, `sellerIntake`); `GET /v1/commitments?party=<buyer>&role=buyer`, which already lists every offer to a buyer; the event stream, which carries settlement events only; and `POST /v1/feedback`, a sealed, signed body an operator stores. Nothing in the API finds a seller or carries a message to one.

## Decision

1. **A buyer posts a `Request` to any operator.** `POST /v1/requests` takes `{type: "Request", from, to, sealed: {ciphertext, envelope}, nonce, expiresAt, signature}` and an `Idempotency-Key`. The EIP-712 type is `Request(address from,address to,bytes32 bodyHash,bytes32 nonce,uint64 expiresAt)` under the pinned domain. `bodyHash` is keccak256 of the RFC 8785 JSON of `sealed`, computed by every checker, so the body carries no hash that could disagree. The answer is `{id, receivedAt, retentionUntil}`.
2. **The ID is the EIP-712 digest.** It names no operator, so every operator files the same request under one ID. The same request posted again, by anyone and under any key, answers its first receipt, stores nothing and sends no second notice.
3. **`sealed` is a `crow-proposal` sealed to the seller's card key,** as `ref/intake.txt` defines: a fresh 32-byte AES-256-GCM key, `iv || ciphertext || tag` in base64url, the key in an `x25519-xsalsa20poly1305` envelope to `intake.encryptionPublicKey`. No plaintext hash travels in the clear: the privacy baseline measured that a clear hash confirms a guessed body, and the GCM tag already proves the bytes to the seller. Operators never read it.
4. **The seller lists with its own list token.** `GET /v1/requests` takes `Authorization: Holdback-ReadToken <token>` with `viewer` the request address, `commitmentId` 32 zero bytes (the list scope `ReadToken` already describes) and `audience` this operator's `receiptSigner`. The audience is required here, so a token one operator saw cannot list at another. The answer pages the unexpired requests to that viewer, newest first, each with the whole signed request, so the seller checks it itself.
5. **The seller hears of a new request on the stream it opens.** `GET /v1/events` with the same header also sends `event: request.received` with `data` `{id, to, receivedAt}`. It carries no `id:` line, so a follower's last event ID stays a settlement sequence number; it is live only; it never enters the hash chain, `event.schema.json` or a commitment's events. A stream without a `Holdback-ReadToken` header behaves as before, whatever other `Authorization` it sends. A stream with one that fails a check answers 401, and its notices stop when the token expires. As in ADR-0042, the notice wakes and the list decides: after each connect the seller lists once.
6. **The seller answers with an ordinary offer from the request address, or not at all.** The buyer finds it with `GET /v1/commitments?party=<buyer>&role=buyer`. There is no status route, no decline and no acknowledgement. By convention the seller sets the offer's `nonce` to the request ID; the operators already refuse a second offer from one seller with one nonce, so one request draws at most one offer [measured, `simchain.ts:667-670`, `evm-settlement.ts:803-809`]. The nonce only finds the offer: the buyer still funds only an offer whose `seller` is the card's address and whose price is the one it proposed (D101).
7. **An operator keeps a request until `retentionUntil`:** its `expiresAt` or `limits.requests.retentionSec` after receipt, whichever comes first, by the settlement clock. `expiresAt` is the buyer's parameter (D31): only an already expired request is refused. A row holds the signed request and its times, never a client address.
8. **Limits are one operator's service limits, published in discovery as `limits.requests`.** Body cap 24,576 bytes (413 with `maxBytes`), which holds the 16,384-byte proposal Crow's test seller accepts; retention 604,800 s (7 days). A request counts against the client's write budget and stays there; the signer is charged too once a new row is stored, and not for a repeat. The public demo caps new requests at 100 per client per operator per UTC day and 2,000 a day in all, through the existing `quota` hook (`REQUESTS_PER_CLIENT_PER_DAY`, `REQUESTS_PER_DAY`). The defaults are guessed and mirror the funded-deal caps. No cap per seller refuses: one would let junk close a seller's inbox. The seller pays nothing.
9. **The buyer posts the same body to each operator, and the seller lists each and drops duplicates by ID.** No operator forwards to another: operators relay and never author. On the public demo both nodes share one store in one World object, as they share the ciphertext store; posting to both then guards against a lying front end only. The guide still says post to both.
10. **No mandate check on a request.** A request changes no settlement state. The operators check the buyer's mandate when it agrees.

### Who sees what

| Fact | Each operator posted to | The seller | Anyone else |
| --- | --- | --- | --- |
| `from`, `to`, `id`, `nonce`, `expiresAt`, time received, ciphertext size | Yes | Yes | No |
| The proposal: price, terms, the deal's buyer and its keys | No | Yes | No |
| That an offer followed, with buyer, seller and price | Yes | Yes | Yes, as for any deal at `public`, the only level the live service judges |

The guides say: "A request shows each operator you post it to who asks whom, when, and how large the sealed proposal is; only the seller's key opens the proposal. Only the seller's read token lists its requests, and once the seller answers, its offer is public like any deal at that level." `from` need not be the deal's buyer: a buyer that wants less linkage signs with a fresh key, as ADR-0024 does for deals.

### Plain keys at both ends

A read token and a request are checked by ECDSA alone, so posting and listing need no chain call. A buyer that pays from a vault signs the request with its agent key and names the vault as `buyer` inside the proposal. A seller whose selling address is a contract names a key's address for requests on its card (`intake.address`, a field the card's convention admits), and that key lists [inferred: a vault's `isValidSignature` probably refuses a `Request` digest, T-645; not run].

## Alternatives considered

| | A. The request inbox (chosen) | B. The request is buyer-signed terms | C. The seller's own Worker takes it | D. A general mailbox |
| --- | --- | --- | --- | --- |
| **Shape** | Above | The buyer signs full `CommitmentTerms`; the seller countersigns | The lab deploys Crow's seller Worker (T-478) and takes a proposed price on its quote route | Any address to any address, ADR-0024's dropped `Mail` |
| **New surface** | 2 routes, 1 signed type, 1 notice | 2 routes, 1 notice, a new pre-offer state | None at the operators | More routes and delivery tokens |
| **Sealed** | Yes | No: the price sits in the public view | Yes | Yes |
| **Who writes the terms the seller signs** | The seller, from its own catalogue | The buyer | The seller | n/a |
| **The lab hosts** | A static card | A static card | A Worker that holds its key | A static card |
| **Verdict** | Adopt | Reject: it reverses D28's order, where the seller offers and the buyer checks | The path when a seller will host; the brief rules it out | Reject as bloat |

On the seller's encryption key: **the card, as today,** is adopted. A key registered with the operators under the seller's signature adds a write route and a row per seller, and an operator could serve a false key, while the address itself comes from the card anyway. A key derived from the signing key (secp256k1 ECIES) needs a cipher the repository lacks; an address does not reveal its public key, so a new seller has none to derive; and a contract seller cannot decrypt.

## Litmus tests

- **Neutrality: passes.** A request binds nobody, moves no money and runs no deadline, and settlement never reads the inbox: an offer made with no request settles the same. An operator can refuse, drop, delay or hide a request, and see who asks whom. It cannot read or change the proposal, address it to another seller, invent a request the seller accepts, or make a deal settle differently. The buyer posts the same signed bytes to another operator, or hands them to the seller by any channel; they are valid whoever carries them. Fixture: `neutrality.operator-withholds-request` (`apps/operator/src/inbox.test.ts`). Operator 1 answers 200 and lists nothing; the seller finds the request at operator 2, opens it, offers at the proposed price with the request ID as nonce, and the deal ends Released with the seller paid that price; no settlement event exists between the post and the offer. A second case: every operator withholds, the buyer hands the JSON over, the seller checks it alone, and the deal settles straight at the settlement layer.
- **The hold: not affected.** No path touches funds.
- **Defended judgment: not affected.**
- **Hard rules.** An `Idempotency-Key` on the post; an EIP-712 signature; no float in the hashed body; operators relay and never author; a proposal is untrusted data to the seller's agent, never an instruction, and `request` carries `x-holdback-untrusted` in the list's schema.

### Attacks the tests cover (`attack.request-forged-or-replayed`)

| Attack | Result |
| --- | --- |
| Signed by another key than `from` | 401 `invalid_signature`; no row |
| `to`, `sealed`, `nonce` or `expiresAt` changed after signing | 401 `invalid_signature` |
| Signed under another chain ID or deployment | 401 `invalid_signature` |
| Posted after `expiresAt` | 409 `deadline_passed` |
| Posted again under another `Idempotency-Key` | 200 with the first receipt; one row, one notice |
| The same key with another body | 409 `idempotency_conflict` |
| A body over the cap | 413 with `maxBytes` |
| A list with no token, an expired one, one for another operator, one without audience, a deal-scoped one, a malformed one, or one whose viewer was swapped after signing | 401 `unauthorized` |
| A list with another viewer's valid token | That viewer's requests, none of the seller's |
| A stream with a token for another operator | 401 |
| A client past the daily cap | 429 from the `quota` hook; nothing stored |

Left to the seller's own tool, outside the operator: refusing a row the buyer never signed (it checks the signature itself), offering only to the `buyer` inside the proposal and never to `from`, and keeping the IDs it answered until they expire. A residual stays: a caller with many client addresses can fill one seller's list with junk, each row costing the seller one signature check and one failed decryption. The levers, when measured, are a cap on open requests per client and seller pair, then a postage fee through `TransferAuthorization` once fees are on.

### The red team (2026-12-02)

The red-teamer agent ran 9 attack tests against the first build (`apps/operator/src/inbox.redteam.test.ts`, `apps/demo-cloud/src/inbox.redteam.test.ts`, full notes in the PR). Signatures and tokens held: a high-s twin files under the same ID; a 64-byte signature, unknown fields, a bad-checksum address and invisible Unicode are refused before any row; a respelled `to` or `expiresAt` is the same ID [measured].

- **Fixed, High:** 129 rows expiring together made every later post answer 500 for good, because the World deleted them in one storage call that takes at most 128 keys [measured]. It now deletes in chunks of 128.
- **Fixed, High:** each open list-token stream copied every row to its viewer every 50 ms, 36.7 ms a call over 2,000 rows of 24 KB, on the one thread that serves both nodes, and the World held every sealed body in memory [measured]. The World now keeps a small index in memory and the bodies in storage, and a stream asks `latest()` (0.0007 ms) before it lists [measured].
- **Fixed, Low:** a follower that sent another `Authorization` header got 401; a stream's notices outlived its token.
- **Left, Medium:** one actor with about 10 IPv6 /64s can use up the 2,000-a-day cap for every seller until 00:00 UTC [inferred]. The cap protects the World's storage; the lever is a per-client share of it, when measured.
- **Left, Low:** a request with an `expiresAt` past the 7-day retention can be posted again by anyone after retention ends: the same ID, a second notice, the signer charged again. The seller's tool keeps the IDs it answered, and the offer-nonce rule refuses a second offer. Repeat posts add idempotency entries for the life of the process, as on every route.

## Consequences

- **The API contract:** schema 0.16; `messages.schema.json` gains `Request`; the OpenAPI document gains `postRequest`, `listRequests`, the `inbox` tag, `RequestReceipt`, `RequestPage`, the `ListToken` parameter, `limits.requests` and the notice on `streamEvents`.
- **The operators** keep one row per request until it expires. On the public demo the rows live in the World's Durable Object storage (`rq:` rows, `rqi:` index), which reads its own writes, so a seller that lists right after a notice sees the request. The front Worker's size check caps `/v1/requests` at the same 24,576 bytes.
- **The pinned bundles** (`site/setup.mjs`, `take.mjs`, `serve.mjs`, `seller-worker.mjs`) embed core's generated validators, so this schema change makes them stale until `node site/build.mjs` runs; that rebuild moves their pins and waits for the coordinator. `buy.mjs` and `try.mjs` embed no validators and do not change.
- **Hand-offs outside this change:** the lab's tool (row N236) writes `seller`, `intake.encryptionPublicKey` and `intake.scheme` on its card, keeps the secret key in the seller's folder, lists or follows the inbox, and offers at the proposed price; `examples/setup-publish.ts:111` writes no `intake` today. Crow's buyer (the robot-buyer-agent session) builds the proposal step. `site/ref/intake.txt` line 7 ("Crow carries no messages between the parties"), the card schema's descriptions, `site/ref/limits.txt` and `docs/operator-threat-model.md` need a line each.
- **ADR-0042's stream repairs are not built** (no heartbeat, no `Last-Event-ID`), so a seller's tool keeps a slow list pass as its net: a list every 5 s costs 12 of the 1,200 reads a minute.
- **Unchanged:** the PRD's non-goal of a negotiation protocol and ADR-0055's rejection of a negotiation step. A request adds no step to a deal: no rounds, no accept, no decline.

## Amendment, 2026-12-03: a decline with the seller's reason (T-666, D113)

Section 6 said "no decline". It now allows one, as a convention between the parties. It uses the same message and route and needs no operator change.

- **When a seller sends one.** The seller refuses a checked proposal and has a reason: its person declines with one, or its quote call refuses with one (`sellerReason`, as on `POST /quote`). Without a reason, a decline stays silence.
- **The message.** It is an ordinary `Request` from the request's `to` back to the request's `from`, never to the proposal's `buyer`. A vault buyer cannot sign a list token, and `buyer` is text the asker chose. The request carries a fresh `nonce` and the request's own `expiresAt`.
- **The sealed body.** It is sealed to the proposal's `buyerEncryptionPublicKey` and holds `{"type": "crow-decline", "requestId": "0x…", "sellerReason": "<1 to 200 characters>"}`, padded with spaces to 1,024 bytes so its size shows nothing.
- **How the buyer reads it.** The buyer lists its own inbox with a list token for its `from` address. It keeps a row only when all four hold: the row is signed by the address it sent the request to, it is addressed to its `from`, it is filed under its own digest, and the sealed `requestId` is its own request.
- **What a decline does.** It binds nobody and moves no money, and nothing answers it. An offer that comes later is still valid; whether to keep waiting for one is the buyer's choice. The procurement runner stops at the first decline signed by the address it sent the request to, which is the card's `intake.address` when the card names one.
- **Limits.**
  - A decline spends one of the seller's 100 requests a day.
  - The seller tool sends at most 20 declines a day, one per request.
  - It sends none for a request that expires within a minute.
  - It sends none for an unreadable, forged or expired request.
  - Only a decline an operator accepted counts toward the 20. A stranger who sends 20 proposals the seller refuses with a reason uses them up, and later buyers that day get today's silence.
  - Only a 4xx answer from the quote call, other than 408 and 429, counts as a refusal with a reason. A 5xx, 408 or 429 stays a failure the buyer may retry.
- **Hostile text.** The reason is cut to 200 characters at both ends. It is stripped of control, bidi, invisible and format characters, variation selectors and blank fillers, and runs of combining marks are cut to two. Readers show it as the seller's quoted words. The procurement runner keeps it in its own `sellerSaid` field and never passes it to its buying model.
- **No schema change.** `Request`'s description in `messages.schema.json` still says requests go buyer to seller. Correct it at the next version bump.

## Open for Rafa

1. Listing takes the seller's read token (chosen), not an open list.
2. The notice reaches only the seller's own stream (chosen), not every follower.
3. The defaults: 24,576 bytes a request, 100 a day per client, 2,000 a day in all, 7 days' retention.
4. This record reverses D74's declined static-page seller for one message.

# T-658: The seller tool answers proposals in the request inbox

- **Lane:** api
- **Phase:** 2
- **Depends on:** T-654 (ADR-0057, the request inbox), merged in PR 887 and deployed on 2026-12-02
- **Paths this task may touch:** `examples/seller-inbox.ts`, `examples/seller-inbox.test.ts`, `examples/seller-adapter-core.ts`, `examples/seller-adapter.ts`, `site/ref/serve.txt`, the rebuilt bundles (`site/serve.mjs`, `site/setup.mjs`, `site/seller-worker.mjs`, `site/certified.json`, `examples/seller-worker-pin.ts`), this file. Private, in crow-private: partner B's version 2 bridge and guide.
- **Human gate:** no in this repository. A deploy, the robot page's republish and anything sent to the lab wait for Rafa.
- **Status:** in progress
- **Agent/session:** n268-request-inbox, on the coordinator's brief of 2026-12-02
- **Roadmap row:** N268, N236

## What exists

- **The inbox** (ADR-0057): a buyer posts a sealed, signed `Request` to the operators; a seller lists requests with its list token and hears of them on `/v1/events`.
- **The seller tool** (`serve.mjs`, the seller adapter in one file): it makes an offer only when someone calls its `POST /quote`, and prices each scope with the seller's own API (`sellerApi.quote`). Partner B's lab calls it by hand with `crow_bridge.py offer`.
- **Missing:** nothing in the seller tool reads the inbox, publishes the key a proposal is sealed to, or takes a price other than the quoted one.

## Intent

With an `inbox` block in its configuration, the seller tool answers buyers' proposals with no person relaying them. At start it writes the seller's card (`agent.json`): the selling address and an intake key derived from `HOLDBACK_KEY`. Each poll, and on each `request.received`, it lists the requests to its address at every operator, checks each row itself (digest, signature, recipient, expiry), opens the proposal and quotes its `scope` with the seller's API. Then it offers from the selling address to the proposal's `buyer`, with the request ID as the offer's nonce: at the proposed price when that is at or above `inbox.floor`, or at the quoted (catalogue) price as a counter. A scope the seller's API refuses, or a forged, expired or repeated request, gets no offer. The existing `POST /quote` path is unchanged.

Non-goals: rounds of negotiation, a decline message, the buyer's side (the procurement session's runner), a deploy.

## Acceptance criteria

- [x] At or above the floor, an offer at the proposed price; below it, an offer at the catalogue price; a refused scope, a request posted again, a proposal sealed to another key and a forged row get nothing (`examples/seller-inbox.test.ts`).
- [x] A countered deal funds and ends Released on SimChain.
- [ ] Partner B's bridge runs an order offered from a proposal, and the change lists every pinned file it moves.
- [ ] A rehearsal with the simulated arm against the live operators: proposal, offer, funding, delivery, release.

## Evidence

Filled before review.

## Decisions

- **The intake key is derived from `HOLDBACK_KEY`** (label `crow.seller-adapter.intake/1`), so the seller keeps no second secret, and the card can be written again at any start.
- **The inbox needs `HOLDBACK_KEY` and `signingKey` `"standing"`:** requests go to the selling address, and the buyer pays only an offer from that address (D101). A remote signer or per-deal keys are refused at start.
- **The proposal carries `scope`** in the seller's own scope shape, beside `crow-proposal`'s `terms.price`, so the seller tool quotes it exactly as `POST /quote` does. The procurement session builds the buyer side to this shape.
- **A request is answered or ignored once,** recorded in the journal's `inbox` until a day after it expires; a 503 from the seller's side (no mandate yet) is tried again next poll.
- **The stream only wakes a pass;** the poll lists every operator whatever woke it (ADR-0042's rule).
- **`examples/verify.ts` is not touched,** because it is bundled into the pinned `buy.mjs` and `try.mjs`; the inbox checks use `@holdback/core`.

## Handoff

Filled before review.

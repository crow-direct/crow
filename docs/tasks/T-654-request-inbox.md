# T-654: A buyer proposes to a seller through the operators' request inbox

- **Lane:** api
- **Phase:** 2
- **Depends on:** ADR-0042 (the event stream), ADR-0005 (two operators, the escape hatch)
- **Paths this task may touch:** `site/ref/requests.txt`, `site/ref/intake.txt` (one sentence), `docs/decisions/ADR-0057-request-inbox.md`, `docs/decisions-today.md` (one entry), `spec/schemas/`, `spec/openapi/`, `spec/openapi.json`, `spec/examples/`, `spec/README.md`, `packages/core/src/` (the signed type, the parser, generated validators), `apps/operator/src/`, `apps/demo-cloud/src/` (the world's inbox store), `docs/api.md`, `docs/neutrality.md` (one row), `docs/what-a-deal-can-do.md` (one line), `site/llms.txt`, `site/ref/http-seller.txt`, `site/ref/http-buyer.txt`, tests and fixtures beside the code
- **Human gate:** no (the deploy that serves it waits for Rafa)
- **Status:** in progress
- **Agent/session:** n268-request-inbox, started by the coordinator session on 2026-12-02
- **Roadmap row:** N268

## What exists

- **Finding a seller:** nothing in the API. A buyer learns a seller's address out of band (on 2026-12-01 partner B's lab sent it over Telegram). Discovery (`/.well-known/holdback.json`) describes the operator, not sellers. The catalogue card (`site/card.schema.json`, T-474) lives on the seller's own site.
- **Negotiating a price:** nothing. The seller offers terms (`POST /v1/commitments`, signed `CommitmentTerms`) and the buyer agrees or does not. A standing offer (ADR-0040) is one price for every buyer.
- **Hearing of something addressed to you:** `GET /v1/events` (ADR-0042) streams settlement events only. No operator stores anything about a seller.
- **Finding the answer:** `GET /v1/commitments?party=<buyer>&role=buyer` already lists every offer made to a buyer, so the seller's answer needs no new read.
- **A sealed message to an operator:** `POST /v1/feedback` takes `sealed` (`apps/operator/src/feedback.ts`), built like a delivery's envelope. It is sealed to the operator, not to a party.

So the gap is one thing: a signed, sealed note from a buyer to a seller's address that the seller can list and hear about, with no server of the seller's own.

## Intent

A buyer's agent posts a proposal addressed to a seller's address, signed (EIP-712) by the buyer's key and sealed to the seller, to any operator; it counts against that key's write budget. The seller lists the proposals to its address and hears of each new one on `/v1/events`. It answers with an ordinary offer from the same address, which the buyer already finds with `GET /v1/commitments?party=<buyer>&role=buyer`. Silence is a decline. No money moves and no settlement state changes before the offer, so an operator that drops a proposal only delays a deal: the buyer posts the same signed proposal to the other operator.

Non-goals: a status route, a decline message, negotiation rounds inside the protocol, any contract change, any change to `buy.mjs`, `try.mjs` or a pinned bundle, a deploy.

## Context

ADR-0057 (this task's record), ADR-0042, ADR-0005, ADR-0020, ADR-0024, D35, `docs/neutrality.md`.

## Acceptance criteria

- [ ] ADR-0057 and its decisions entry; the schema version moves and the new body has a schema and an example.
- [ ] Both operators accept, list and stream a proposal on a local run.
- [ ] `neutrality.operator-withholds-request` and an `attack.*` test for a forged and a replayed proposal pass.
- [ ] `site/llms.txt` and the seller and buyer pages carry the steps in the fewest tokens.
- [ ] `pnpm typecheck && pnpm test` and `pnpm snap` pass; the PR is open with CI green.

## Out of scope

- Crow's buyer agent's proposal step (the robot-buyer-agent session builds it once this shape is fixed).
- The lab's seller tool making the offer at an accepted price (row N236, under the setup page's hash pin).

## Evidence

Filled before review.

## Decisions

- **The research pass's shape, adopted whole** (ADR-0057): two routes, one signed type, one opt-in notice; the card's key; read-auth on the list; defaults 24,576 bytes, 7 days, 100 per client per node a day, 2,000 in all. Rafa may overrule each in D112.
- **The list token's `audience` is required,** so a token one operator logged cannot list at another. A seller signs one token per operator.
- **A stream sent with any `Authorization` header must carry a valid list token,** or it answers 401; a stream with no header is unchanged.
- **Requests expire and are kept by the settlement clock,** as read tokens and registrations are, so a SimChain world and a chain world behave alike.
- **The stream polls the inbox store** each 50 ms pass, as it polls the settlement log, so two nodes that share one store (the live World) both notify.
- **Core gains `sealProposal`, `openProposal` and `requestId`,** so Crow's buyer agent and the lab's tool seal, open and name a request with the same code the tests use.
- **The four pinned bundles are not rebuilt** (`site/setup.mjs`, `take.mjs`, `serve.mjs`, `seller-worker.mjs`): they embed core's generated validators, so `node site/check.mjs` reports them stale, and rebuilding moves setup's hash pin, which the brief forbids. Asked the coordinator on 2026-12-02.

## Handoff

Filled before review.

# T-654: A buyer proposes to a seller through the operators' request inbox

- **Lane:** api
- **Phase:** 2
- **Depends on:** ADR-0042 (the event stream), ADR-0005 (two operators, the escape hatch)
- **Paths this task may touch:** `site/ref/requests.txt`, `site/ref/intake.txt` (one sentence), `docs/decisions/ADR-0057-request-inbox.md`, `docs/decisions-today.md` (one entry), `spec/schemas/`, `spec/openapi/`, `spec/openapi.json`, `spec/examples/`, `spec/README.md`, `packages/core/src/` (the signed type, the parser, generated validators), `apps/operator/src/`, `apps/demo-cloud/src/` (the world's inbox store), `docs/api.md`, `docs/neutrality.md` (one row), `docs/what-a-deal-can-do.md` (one line), `site/llms.txt`, `site/ref/http-seller.txt`, `site/ref/http-buyer.txt`, tests and fixtures beside the code
- **Human gate:** no (the deploy that serves it waits for Rafa)
- **Status:** done with the merge of pull request 887 on 2026-12-02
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

All measured on 2026-12-02 in this worktree unless labelled.

- **A local run with two real operator processes** (`node apps/operator/dist/sim-bin.js --port 9780 --operator-ports 9787,9788`, script `reports/scratch/n268-local-run.mjs`, not committed): one signed request of 840 bytes posted to both nodes answered 200 with the same `id` at each, in 7 ms and 6 ms; a stream opened at each node with the seller's list token received `event: request.received` with that `id`; `GET /v1/requests` at each node listed 1 item, which opened with the seller's key to the proposed price 9000000; a list with no token answered 401 `unauthorized`.
- **Tests:** `apps/operator/src/inbox.test.ts` 15 passed, among them `neutrality.operator-withholds-request` (2 cases, both end Released with the seller paid 1,999,000,000 base units) and `attack.request-forged-or-replayed` (11 cases); `apps/demo-cloud/src/inbox.test.ts` 1 passed (post through node 1, list through node 2 and after the World reopens, each response checked against `spec/openapi.json`); the daily request cap in `apps/demo-cloud/src/limits.test.ts` 2 passed; the HTTP contract flow now hits `postRequest` and `listRequests`.
- **Suites:** `apps/operator` and `apps/demo-cloud` 52 files passed; `packages/core` 25 files, 1,088 tests passed; `pnpm snap` 73 passed, 0 failed; `pnpm lint` clean; `pnpm validate:spec` 41 of 41 examples valid; `node site/check.mjs` PASS with the bundles rebuilt locally (the seller's first-deal path at 5,000 of 5,000 tokens).
- **Red team:** 9 attack tests; two High findings in the World's store (a 129-row expiry wedge, a per-stream copy of every row each 50 ms) and two Low ones fixed, one Medium and two Low left (ADR-0057, "The red team"). After the fixes: `apps/operator` and `apps/demo-cloud` 55 files, 624 tests passed; `latest()` 0.0007 ms a call.
- **The four bundles, rebuilt in the last commit** on top of main at `860a4b67`, and rebuilt again after merging main at `c74a94eb` (PRs 883, 885, 888, 889) with a byte-identical result, so the hashes below stand (the coordinator chose this on 2026-12-02; `buy.mjs` and `try.mjs` do not move). SHA-256 before and after, measured:

  | Bundle | Before | After |
  | --- | --- | --- |
  | `site/setup.mjs` | `f3e7410f9983c4ea48d1834edda0ea0cea4566f2db99e13af70a4e26544faf54` | `e321b4a1e3764d64e36561aae23914119c80e6814a038518362244172d5f9ed4` |
  | `site/take.mjs` | `3684b1e90ee43e014292ed1454b92e257f3134a7f5c69dbfc3fa29add44e07cd` | `ac436f2b2e4711f3337a7134a47f782dd8f25fbf91300163398760a695fc6dfd` |
  | `site/serve.mjs` | `ecca0274834a3a905c4cec6807df9afbc2a07a4086450aca9ffa167cb1c955a3` | `cb1af432f813a51c0c64281ec9048b571133d3191093e3cfe3a0b3c370b6a90a` |
  | `site/seller-worker.mjs` | `3d00a028e2fa1db87d85779507b94b80805eb5c4b0bb603955a5c370c3722c38` | `1cbdb49c4bfa6aef7e1e87846bce7b36704d3deeced0e3eb6c7045c3b12ebc85` |
  | `site/buy.mjs` | `3ec8f768b9a2d5782e2ed095b6cb8517d79aee3d92fda41cdfaac0e7c645d627` | unchanged |
  | `site/try.mjs` | `1a28ba21fdd494c03098a3deeecad112cda23f855b731cf62309940d667d0731` | unchanged |

  `site/certified.json` and `examples/seller-worker-pin.ts` move with them. A later merge of main that touches `site/` needs `node site/build.mjs` again.

## Decisions

- **The research pass's shape, adopted whole** (ADR-0057): two routes, one signed type, one opt-in notice; the card's key; read-auth on the list; defaults 24,576 bytes, 7 days, 100 per client per node a day, 2,000 in all. Rafa may overrule each in D112.
- **The list token's `audience` is required,** so a token one operator logged cannot list at another. A seller signs one token per operator.
- **A stream sent with any `Authorization` header must carry a valid list token,** or it answers 401; a stream with no header is unchanged.
- **Requests expire and are kept by the settlement clock,** as read tokens and registrations are, so a SimChain world and a chain world behave alike.
- **The stream polls the inbox store** each 50 ms pass, as it polls the settlement log, so two nodes that share one store (the live World) both notify.
- **Core gains `sealProposal`, `openProposal` and `requestId`,** so Crow's buyer agent and the lab's tool seal, open and name a request with the same code the tests use.
- **The four bundles that embed core's generated validators are rebuilt in a separate last commit** (`site/setup.mjs`, `take.mjs`, `serve.mjs`, `seller-worker.mjs`): the coordinator chose this on 2026-12-02, since main must not hold a stale bundle; it republishes the partner pages and the seller-worker pin after the deploy. `buy.mjs` and `try.mjs` embed no validators and do not move.

## Handoff

- **Done:** ADR-0057 and D112; schema 0.16; the two routes and the stream notice on every operator; the World's shared store and caps; tests, the neutrality and attack cases; `docs/api.md`, `docs/neutrality.md`, `docs/what-a-deal-can-do.md`, `site/ref/requests.txt` and the pointers; `intake.address` in `site/card.schema.json`, a line in `site/ref/limits.txt`, and a row, a limit and item 9 in `docs/operator-threat-model.md`.
- **Not done:** a deploy (Rafa's); the lab's tool and Crow's buyer step (rows N236 and the robot-buyer-agent session).
- **For the tools that use it:** `@holdback/core` exports `requestId`, and `@holdback/core/crypto` exports `sealProposal` and `openProposal`. A seller signs one list token per operator. A seller's tool keeps a list pass every few seconds as its net, since the stream has no heartbeat yet (ADR-0042's repairs).
- **Triage, from the red team (Medium, not a blocker on a test network):** one actor with about 10 IPv6 /64s posting to both nodes uses up the shared 2,000-a-day request cap, and every buyer then gets 429 until 00:00 UTC [inferred]. No money or deal is at stake. Proposed fix: keep the 2,000 as a storage bound, but refuse on it only clients that already hold more than a share of it (for example 5%, 100 rows, of the rows kept), so a client under its share always posts while the World has room; and count per operator node, not both together, so one node's flood leaves the other open. Measure the World's storage first: the cap exists to keep it bounded (`docs/operator-threat-model.md`, "What the limits do not stop", item 9).
- **Left, Low:** a request re-posted after its 7-day retention notifies again and charges its signer again; the seller's tool keeps the IDs it answered.
- **Open for Rafa:** the four points at the end of ADR-0057.

# T-666: A seller's refusal reason reaches the buyer

- **Status:** done (merged in pull request 917 at `94cb3a3`; deployed 2026-12-03)
- **Kind:** feature (seller tool, inbox convention, procurement runner, docs)
- **Lane:** examples/seller-*, tools/procure, site/ref; the Slack app in its own repository
- **Roadmap row:** N268 (the request inbox, which this amends)
- **Asked by:** Rafa ("Build it now", 2026-12-03), relayed by the coordinator, for partner B's robot lab, question 4

## Intent

When a seller will not quote, the buyer learns only that no quote came. On `POST /quote` that is a generic 502 ("the seller could not price this scope"). In the request inbox it is silence. The lab's tool knows why, but keeps the reason in its own log.

This task passes the seller's short reason to the buyer on both paths. It treats the reason as hostile text, because it is one party's words reaching another party's agent:
- capped at 200 characters, plain text, with control and bidi characters stripped;
- in one fixed field, shown as the seller's quoted words;
- never parsed for actions, and never placed in an instruction position.

## Acceptance criteria

1. A seller's job API that refuses a quote with a 4xx status other than 408 and 429, and `{"reason": "…"}` makes `POST /quote` answer its usual 502 `seller_api_failed`, plus `sellerReason`. Without a usable reason, the body is the same as before.
2. In the request inbox, a seller can send its reason as a decline the buyer can read, with no new route or schema field. This happens when its person declines with a reason, or when its quote call refuses a proposal with one.
3. The procurement runner shows the words as `sellerSaid` on `quote.failed` and `job.end`, and never passes them to its buying model.
4. The Slack app shows "The seller said: “…”", escaped, on the not-bought line and in #alerts.
5. Tests cover:
   - the length cap and the stripping;
   - escaping;
   - an instruction-shaped reason that changes nothing in the buyer's decision;
   - an absent reason that behaves as today.
6. The red-team pass and the kind's local checks are done.
7. The seller docs and the agent ref pages are updated, with agent tokens measured before and after.
8. `buy.mjs` and `try.mjs` are unchanged.

## Decisions

- **Field names.** The seller's job API sends `reason`. The seller tool sends `sellerReason`. The runner's job lines carry `sellerSaid`.
- **The inbox decline is a reverse `Request`** (ADR-0057 amendment, D113), after a Fable max-effort research pass.
  - It goes from the request's `to` to the request's `from`, sealed to the proposal's `buyerEncryptionPublicKey`.
  - The body is `{"type": "crow-decline", "requestId", "sellerReason"}`, padded to 1,024 bytes.
  - It is sent only with a reason, at most 20 a day.

## Evidence

- **Seller tool** [measured]: `pnpm vitest run examples/seller-adapter.test.ts`. The new cases cover a reason passed, the 200-character cap, stripping, refusals with no usable reason answering as before, an instruction-shaped reason that makes no offer, and a priced answer whose free text is not read.
- **Inbox** [measured]: `pnpm vitest run examples/seller-inbox.test.ts`, 14 of 14 on the sim world.
  - A person's reason is cleaned and capped, sealed to the buyer, signed by the seller, and read back from the buyer's own inbox. The sealed body is exactly 1,024 bytes.
  - A decline without a reason sends nothing.
  - A reason with no text left is refused with 400.
  - In floor mode, a refusal by the seller API with a reason reaches the buyer, and no offer is made.
- **Runner** [measured]: `pnpm vitest run tools/procure`, 136 of 136.
  - The words appear in `sellerSaid` on `quote.failed` and `job.end`, and nothing is funded.
  - The model's transcript never contains them, and a scripted model that would buy on seeing them finishes instead.
  - With no reason, there is no `sellerSaid`.
  - Unit tests cover the quote refusal check and the decline reader.
- **Slack app** [measured]: `node --test test/*.test.ts`, 89 of 89, in rafaeldavid/crow-slack-app pull request 8. An instruction-shaped reason with `<!channel>`, `<@…>` and a newline is shown only escaped.
- **Agent ref pages**, bytes before and after [measured]. Tokens are estimated as bytes divided by four [inferred].
  - `site/ref/seller-adapter.txt`: 21,297 to 21,745, about +112 tokens.
  - `site/ref/requests.txt`: 3,359 to 4,205, about +212.
  - `site/ref/serve.txt`: 4,976 to 5,195, about +55.
  - The first-deal paths (llms.txt with buy.txt or sell.txt) are unchanged.

## Handoff

**Deploys, each waiting for Rafa:**
- **Hosted sellers and the test agents:** their bundles carry the new seller tool code.
- **The own-seller Worker** (`site/seller-worker.mjs`) and `serve.mjs`: published with the site.
- **The procurement runner:** pull and restart it on the machine that runs it.
- **The Slack app:** after its pull request merges.

**For the lab's Worker:** to refuse a quote with a reason, answer the quote call with a 4xx status other than 408 and 429 (422 suits) and `{"reason": "<text>"}`. To decline an inbox request with a reason, call `POST /requests/<id>/decline` with `{"reason": "<text>"}`. The tool keeps at most 200 characters.

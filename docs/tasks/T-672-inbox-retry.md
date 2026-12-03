# T-672: The seller tool asks again when its own pricing is briefly busy

- **Lane:** demo (the seller tool and the hosted sellers that share its core), with the requests ref page
- **Phase:** 2
- **Depends on:** T-658, T-666
- **Paths this task may touch:** `examples/seller-adapter-api.ts`, `examples/seller-adapter-core.ts`, `examples/seller-inbox.ts` and its test; `site/ref/requests.txt`; the bundles and pins `node site/build.mjs` writes; this file
- **Human gate:** no for this pull request. The site deploy, the partner pages' repinning and any hosted seller redeploy are Rafa's.
- **Status:** review
- **Agent/session:** t-triage-fixes-1203 (Rafa, 2026-12-03: "Start all five")
- **Roadmap row:** none (crow-private triage note `roadmap/triage/2026-12-03-lab-seller-requests.md`, partner B's question 13)

## What exists

The seller tool answers request-inbox proposals by calling the seller's own pricing API (`sellerApi.quote`). When that call answered 503, the client threw a plain error, `notPriced` turned it into a 502 "the seller could not price this scope", and the inbox marked the request `ignored` for good. A 503 the adapter raises itself (no mandate) already waited for the next poll. The hosted sellers run the same core (`apps/hosted-sellers/src/worker.ts`), so they had the same gap.

## Intent

When the seller's pricing answers 503 or 429 for an inbox request, the tool asks again on a later poll, after the Retry-After delay, until the request expires, instead of ignoring it. This is a small, stated forgiveness at the edge for a seller that is briefly down; it never passes the request's own expiry.

- Bounds: at most 5 attempts in all; Retry-After honoured between 10 s and 900 s; 30 s when the answer gives none.
- Retry-After is read as whole seconds or an HTTP date; anything else counts as absent.
- If the next attempt would fall at or after the request's `expiresAt`, the tool gives up at once.
- Non-goals: `POST /quote` keeps answering 502 `seller_api_failed` as before, and other failures (timeouts, 5xx other than 503) stay final.

## Acceptance criteria

- [x] A request whose pricing answers 503 with Retry-After waits as `waiting` in the journal, is not asked again before the delay passes, and gets its offer once the pricing answers.
- [x] After 5 busy answers the request is ignored and never asked again.
- [x] The delay bounds and the Retry-After formats are tested.
- [x] Each wait logs one line with the next delay, the attempt and the expiry, and emits `request.waiting`.
- [x] The requests ref page states the rule for any seller.
- [x] `buy.mjs` and `try.mjs` are unchanged; the changed bundles are named below.

## Out of scope

- The adapter's own 503 (no mandate) still waits at every poll with no cap, as before.
- Retrying a busy price call on `POST /quote`: the buyer there gets the answer at once and can ask again itself.

## Evidence

- **Inbox** [measured]: `pnpm exec vitest run examples/seller-inbox.test.ts`, 18 of 18. Four new cases run on the sim world: two 503 answers with `Retry-After: 12` cost exactly 3 price calls and end in an offer, with no call before each delay passes; always-503 stops at 5 calls; the bound and expiry cases; the Retry-After reader.
- **Kind checks** [measured]: `pnpm typecheck` clean; ESLint on the four changed source and test files clean; `pnpm exec vitest run examples/seller- examples/setup- examples/serve.test.ts apps/hosted-sellers apps/own-seller site`: 34 files, 451 passed, 4 skipped.
- **Site** [measured]: `node site/build.mjs && node site/check.mjs` PASS. The first-deal paths are unchanged, at 5,096 and 5,070 of 5,100 tokens. `site/ref/requests.txt` grew from 4,205 to 4,438 bytes, about +58 tokens [inferred, bytes divided by four].
- **Bundles** [measured]: `serve.mjs`, `seller-worker.mjs` and `setup.mjs` change, and so do their pins in `site/certified.json` and `examples/seller-worker-pin.ts`. `buy.mjs` and `try.mjs` are byte-identical (sha256 `ed36dbd7…` and `c454e8d6…`, as on main).

## Decisions

- **429 counts as busy too.** It is the same "ask later" answer, and the client already treated 408 and 429 as not a refusal.
- **The busy state rides on the existing refusal.** `Refused` carries the `QuoteBusy` cause, so `POST /quote` answers exactly as before, and only the inbox pass acts on it.
- **Five attempts, 10 to 900 s.** Ten seconds is the shortest delay worth a new price call; fifteen minutes keeps a one-hour request within reach of a few attempts. A seller that wants more time can say so in Retry-After up to the cap.

## Handoff

Done: core, tests, ref page, rebuilt bundles. To ship it, each step is Rafa's:
1. Deploy the site, so the new `serve.mjs`, `seller-worker.mjs` and `setup.mjs` are served.
2. Repin the partner pages that pin those bundles' hashes.
3. Redeploy the hosted sellers so their worker carries the new core.

Partner B's own seller Worker gets the change only when the lab takes the new `seller-worker.mjs`.

# T-658: The seller tool answers proposals in the request inbox

- **Lane:** api
- **Phase:** 2
- **Depends on:** T-654 (ADR-0057, the request inbox), merged in PR 887 and deployed on 2026-12-02
- **Paths this task may touch:** `examples/seller-inbox.ts`, `examples/seller-inbox.test.ts`, `examples/seller-adapter-core.ts`, `examples/seller-adapter.ts`, `examples/setup-cloudflare.ts`, `apps/own-seller/src/worker.ts` and its test, `apps/hosted-sellers/src/bundle.ts`, `site/ref/serve.txt`, the rebuilt bundles (`site/serve.mjs`, `site/setup.mjs`, `site/seller-worker.mjs`, `site/certified.json`, `examples/seller-worker-pin.ts`), this file. Private, in crow-private: partner B's version 2 bridge and guide.
- **Human gate:** no in this repository. A deploy, the robot page's republish and anything sent to the lab wait for Rafa.
- **Status:** review (resumed 2026-12-02: partner B's robot test needs it. Crow's Slack buyer, an address the lab does not know, posts a buy request; the lab approves it by hand and offers)
- **Agent/session:** n268-request-inbox, on the coordinator's brief of 2026-12-02
- **Roadmap row:** N268, N236

## What exists

- **The inbox** (ADR-0057): a buyer posts a sealed, signed `Request` to the operators; a seller lists requests with its list token and hears of them on `/v1/events`.
- **The seller tool** (`serve.mjs`, the seller adapter in one file): it makes an offer only when someone calls its `POST /quote`, and prices each scope with the seller's own API (`sellerApi.quote`). Partner B's lab calls it by hand with `crow_bridge.py offer`.
- **Missing:** nothing in the seller tool reads the inbox, publishes the key a proposal is sealed to, or takes a price other than the quoted one.

## Intent

With an `inbox` block in its configuration, the seller tool answers buyers' proposals with no person relaying them. At start it writes the seller's card (`agent.json`): the selling address and an intake key derived from `HOLDBACK_KEY`. Each poll, and on each `request.received`, it lists the requests to its address at every operator, checks each row itself (digest, signature, recipient, expiry), opens the proposal and quotes its `scope` with the seller's API. Then it offers from the selling address to the proposal's `buyer`, with the request ID as the offer's nonce: at the proposed price when that is at or above `inbox.floor`, or at the quoted (catalogue) price as a counter. A scope the seller's API refuses, or a forged, expired or repeated request, gets no offer. The existing `POST /quote` path is unchanged.

**Manual approval** (`inbox.approve: "manual"`, added for partner B's test): each request is quoted with the seller's API on arrival, so an order the seller does not run is dropped, and then held. The seller's person sees the asking address, the order and both prices on `GET /inbox` (or `GET /requests`), and approves (at the proposed price or another) or declines with `POST /requests/<id>/approve` or `/decline`, using the `inbox.approveAuth` credential. Approval makes one offer from the selling address with the request ID as nonce; a decline sends nothing. The own-seller Worker (`setup.mjs cloudflare`) serves the same card with the intake key at `/agent.json` and keeps polling while an inbox is set.

Non-goals: rounds of negotiation, a decline message, the buyer's side (the procurement session's runner), a deploy.

## Acceptance criteria

- [x] At or above the floor, an offer at the proposed price; below it, an offer at the catalogue price; a refused scope, a request posted again, a proposal sealed to another key and a forged row get nothing (`examples/seller-inbox.test.ts`).
- [x] A countered deal funds and ends Released on SimChain.
- [x] Manual approval: a held request offers nothing until approved; approval at another price makes one offer at that price; a second approval returns the same offer; a decline sends nothing; the routes need the credential; an order the seller API refuses is never held.
- [x] The own-seller Worker's card carries `seller` and the intake key, and `setup.mjs cloudflare` signs with the standing key for an inbox.
- [x] Partner B's bridge runs an order offered from a proposal (built and tested, not committed; parked as a patch, Handoff).
- [x] A rehearsal with the simulated arm against the live operators: proposal, offer, funding, delivery, release.

## Evidence

All measured on 2026-12-02 in this worktree.

**Manual approval, after resuming:**

- `examples/seller-inbox.test.ts` passes 10 of 10: 6 for floor mode and the forged row, 4 for manual approval. `apps/own-seller` passes 14 of 14, including the Worker's card, its credential and its alarm.
- The local rehearsal (`rehearse-inbox.ts`, SimChain, simulated arm): the request was held 5 s after it was posted, then approved at the proposed price of 19,000,000. The offer came from the card's seller, and the deal funded, ran, delivered and ended Released at 19 s. The lab's verifier said VALID.
- The bridge in manual mode: `test_bridge_proposals.py` 13 of 13, `test_bridge_validation.py` 217 of 217, `test_bridge_http.py` 62 of 62.
- The patched `crow_bridge.py` hashes: LF `97117f1ec14685b2a781a799f6da3b90e8cfe2c73c74e2eea882399fb1420e1e`, CRLF `cb1208ec156c1ed8ab334e2e92c6147352a2cf466a7a877a761ec065b2977f49`.

- **The bundles, rebuilt in the last commit** on main at `e440276f`, SHA-256 before and after, measured:

  | Bundle | Before (main) | After |
  | --- | --- | --- |
  | `site/serve.mjs` | `cb1af432f813a51c0c64281ec9048b571133d3191093e3cfe3a0b3c370b6a90a` | `57dcc49584a1f2806c7dd76cd736f8685e421528ef5cf96d5d12388ea173b4f3` |
  | `site/setup.mjs` | `e321b4a1e3764d64e36561aae23914119c80e6814a038518362244172d5f9ed4` | `7adc84a68ae082dd352194b86f03e1ee8c643f33638387a2b8e32ca431782706` |
  | `site/seller-worker.mjs` | `1cbdb49c4bfa6aef7e1e87846bce7b36704d3deeced0e3eb6c7045c3b12ebc85` | `f5beb7e1a4345d7c41eb545736de381125dcb018f346831e98970cb59fbe272e` |
  | `site/take.mjs`, `buy.mjs`, `try.mjs` | unchanged | unchanged |

  `site/certified.json` and `examples/seller-worker-pin.ts` move with them.

- **End-to-end rehearsal with Crow's procurement runner** (T-649) on Sepolia, against both live operators, on 2026-12-02.
  - Setup: the stand-in lab ran this branch's seller tool in manual mode, the version 2 bridge in proposals mode, and the kit's simulator; its seller was `0x6c4acd33130759b64eb8e5d8b3beab98bf6e2917`. Rafa's buy message in Slack went through the runner, and the buyer was its vault `0xbed696d077092ebed07e1eb1151c8d9e39ab80b1`.
  - The first two offers went unfunded for reasons on the buyer's side. One model read "under 20 tUSDC" strictly, and one agent had no gas; the procurement session fixed both.
  - The third request, `0xe112f85a6d7917e16975b6975ee4b7710aae799ffbb67213b410af08d501e303`, was posted at 15:55:21Z and held at 15:55:23Z. It was approved by hand at 15:55:45Z, at the proposed 19,000,000.
  - Offer `0xeb2974e868d807429d00232d0bd3abd6f96a8b6bb3390c8fdb194c540f7a5a58` had the request ID as its nonce. The adjudicator accepted it at 15:55:48Z.
  - The hold was funded at 15:56:00Z (tx `0xa514b48f9af1baa449e94e2626e3c8e6ca2cabce0982da31dbf20e35749d733f`). The simulated run started at 15:56:17Z.
  - The 176,141-byte delivery landed at 15:56:36Z (tx `0x060bcda356d16c89bdd8b9a0c71ff39ec54acab672cbb1de42af0b1d45f08f2a`).
  - The adjudicator accepted it and both operators show Released at 15:57:12Z (tx `0x749965e064c5478785b4197cd7cac40b15c53755f27f9fa48d1ae27b51fcdf0a`): 1 minute 51 seconds from the request.

**Before the pause:**

- `examples/seller-inbox.test.ts`: 6 of 6 pass. At or above the floor the offer takes the proposed price; below it the offer counters at the catalogue price, and that deal funds and ends Released on SimChain. A refused scope, a request posted again and a proposal sealed to another key get no offer; a per-deal signing key is refused at start; a forged row (wrong ID, another seller, expired, changed after signing) is refused by the tool itself.
- The seller adapter, serve, setup-bundle and own-seller tests: 15 files, 209 tests pass. `pnpm lint` is clean. `node site/check.mjs` passes.
- **Rehearsal on Sepolia** against `api.crow.direct` and `api2.crow.direct`, with the simulated arm (the kit's `fake_dobot.py`), a throwaway seller and buyer, a rehearsal order and the rehearsal terms, using `rehearse-inbox.ts` and the bridge's proposals mode (both parked, Handoff):
  - The buyer read the card and proposed 19,000,000 base units against a catalogue price of 20,000,000.
  - Both operators took request `0xcc12a47fc65474b44c8569e0c1282f6b686af62db9f4473e4889ee582fef3dbf`.
  - The seller tool answered 4 s later with offer `0xe8c31c7fa2454ae364e19382fafde431b06d5027d8c933ef59bcf450d11995eb` at 19,000,000, from the card's seller.
  - Then the buyer funded, the run delivered 175,140 bytes, and both operators show Released at 15:16:12 UTC, 72.6 s in all.
  - The adjudicator passed all 12 checks, the lab's `verify_episode.py` said VALID, and none of the 32 files the run wrote holds a token or the seller key.
- **The same rehearsal on SimChain:** Released in 20.2 s.
- **The bridge in proposals mode** (parked): `test_bridge_proposals.py` 15 of 15, `test_bridge_validation.py` 217 of 217 and `test_bridge_http.py` 62 of 62 pass.
- `pnpm typecheck && pnpm test`: 7,137 tests passed in 339 files; 2 tests failed, both stale-bundle checks (`examples/setup-bundle.test.ts`, `examples/serve.test.ts`), because the rebuilt bundles are left out of this parked draft.
- At the pause, the rebuilt bundles were left out of the draft; they are in the last commit now.

## Decisions

- **The intake key is derived from `HOLDBACK_KEY`** (label `crow.seller-adapter.intake/1`), so the seller keeps no second secret, and the card can be written again at any start.
- **The inbox needs `HOLDBACK_KEY` and `signingKey` `"standing"`:** requests go to the selling address, and the buyer pays only an offer from that address (D101). A remote signer or per-deal keys are refused at start.
- **The proposal carries `scope`** in the seller's own scope shape, beside `crow-proposal`'s `terms.price`, so the seller tool quotes it exactly as `POST /quote` does. The procurement session builds the buyer side to this shape.
- **A request is answered or ignored once,** recorded in the journal's `inbox` until a day after it expires; a 503 from the seller's side (no mandate yet) is tried again next poll.
- **The stream only wakes a pass;** the poll lists every operator whatever woke it (ADR-0042's rule).
- **`examples/verify.ts` is not touched,** because it is bundled into the pinned `buy.mjs` and `try.mjs`; the inbox checks use `@holdback/core`.

## Handoff

Resumed on 2026-12-02 for partner B's robot test. The backlog row is removed (crow-private `19ce7af`). The parked bridge work, reworked for manual approval, is committed privately (crow-private `96c68c1`). The paused notes below are kept for the record.

- **Done, on branch `t-658-serve-answers-proposals`:** `examples/seller-inbox.ts`, the adapter's `inbox` block, the card, the stream follower, the tests and `site/ref/serve.txt`, "Answer proposals".
- **To resume:**
  1. Merge main.
  2. Run `node site/build.mjs` as the last commit, and list the moved bundle hashes.
  3. Rerun the tests.
  4. Mark the PR ready.
- **Parked privately:** partner B's bridge in proposals mode, with `test_bridge_proposals.py`, `rehearse-inbox.ts`, `LAB_GUIDE.md` step 9b and a README section. They are a patch against crow-private `169a047`, `t658-bridge-proposals.patch`, in the coordinator's side-session notes folder. Nothing was committed to the lab's folder. The patched `crow_bridge.py` has the LF SHA-256 `4adba3a67a8643cb905554294a7a7bba36fb5d753f18f1471da5d2e87455e248`.
  - That patch makes a quote single-use: a second commitment ID under one quote runs nothing.
  - It names window 2's offer in the ENABLE line.
  - In proposals mode, any buyer's order inside the kit's limits can be offered a run; the person at the arm still types ENABLE.
- **Agreed with the procurement session (T-649):**
  - The proposal carries `scope` in the seller's scope shape, `terms.price`, `buyer` (the vault) and the deal key.
  - The buyer matches an offer on nonce = request ID, `seller` = the card's and `buyer` = the vault.
  - Open: their runner compares the offer's checks with the ones it sent. The tool builds its checks from the seller's own template, so the two must agree, or the owner is asked.
- **Not done:** the vendor verifier the procurement session proposed (`vendor-verify-robot.py`) is not shipped with the lab's side.

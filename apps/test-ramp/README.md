# Test ramp: test fiat in, test tUSDC in a Crow Vault out

**This branch is for Holdback 0.9 on Base Sepolia and is not deployed.** The live page still serves Ethereum Sepolia; the results below dated before 2026-12-16 are from there. `vault/docs/switch-to-0-9.md` has the switch's steps and the rehearsal, `scripts/rehearse-vault.ts`.

**State:** demo (T-710), live at https://approve.crow.direct as a Cloudflare Worker since 2026-12-05. Test money only: a Stripe test-mode card payment, and Crow's open-mint tUSDC on Sepolia, which is worth nothing.

The test ramp is the onboarding step before a Crow deal. A principal pays with a Stripe test card; once Stripe confirms the payment, the ramp mints the same amount of tUSDC into the principal's Crow Vault (1 test USD = 1 tUSDC = 1,000,000 base units). An agent then spends from the vault within the grants the principal sets. The plan and the provider research are in crow-ops-private `research/2026-12-04-fiat-to-vault.md`.

## The flow

1. The principal creates a vault from the pinned factory (`vault/deployments/11155111.json`, field `factory`).
2. `POST /checkout` with `{"vault":"0x…","usd":"25"}`. The ramp checks on chain that the address is a vault from that factory holding tUSDC, then opens a Stripe Checkout Session in test mode and answers `{"id":"cs_test_…","url":"https://checkout.stripe.com/…"}`.
3. The principal pays on Stripe's hosted page with test card `4242 4242 4242 4242`. The ramp never sees the card.
4. Stripe sends `checkout.session.completed` to `POST /webhook`. The ramp checks the signature, refuses live-mode events, requires `paid` and `usd`, checks the vault again, and mints `amount_total × 10,000` base units of tUSDC to the vault.
5. `GET /checkout/<session id>` answers the mint record with its transaction hash. Stripe's retries mint once: each mint is keyed by the session ID.

## Test-money guarantees

Each guarantee has a test in `src/ramp.test.ts`.

- Refuses to start unless `STRIPE_SECRET_KEY` starts with `sk_test_` and `STRIPE_WEBHOOK_SECRET` with `whsec_`; refuses any live Stripe key in a `STRIPE_*` variable.
- Refuses to start, and to mint, unless the RPC answers chain ID 84532 (Base Sepolia) or 31337 (a local chain), or when the pinned contracts are on another chain.
- Refuses any Stripe event not marked `livemode: false`.
- Mints only into a vault from the pinned factory whose token is tUSDC.
- Money is integers only: whole test dollars in, base units out.

## Custody

The ramp is a funding adapter before the hold. It never holds tUSDC: the mint lands in the vault. Card data stays on Stripe's page. The gas key only pays gas for an open mint, so it guards no value. Anyone can mint tUSDC directly, so the ramp going offline stops no deal. In production each party uses its own regulated ramp that delivers USDC to the vault's address; the vault needs no change for that.

## Set up by talking to an agent (request links)

Any agent, even a chat window with no tools, can prepare the whole setup:

1. The agent reads `/agents.txt` (also served as `/llms.txt`). It tells the agent to ask every question first (organization, agent name, budget, limits, duration, how much to add), then send one link.
2. The link is `/r?org=…&agentName=…&total=…&perPurchase=…&perDay=…&days=…&fund=…`. The page checks it, fills safe defaults, and warns in plain words about unusual values; it never refuses a value just for being unusual.
3. The person creates a passkey and approves once. One request deploys the passkey wallet, creates the vault and sets the agent's budget. The signed request waits 3 s in the browser with Undo before it is sent.
4. The agent makes its own key, keeps the private key in its own secret store, and puts only the address in the link (`agent=`, required). The page shows the first and last characters so the person can check them, then the Stripe step, then the vault balance and a budget bar. Crow never sees or shows a private key.

**After setup the agent is the interface.** The page only shows the vault's balance and the agent's budget, lists things to "Ask your agent", and approves what the agent prepares:
- `GET /agent/<agent address>` returns the agent's vaults, budget numbers, balances and ready-made links. It reads the chain: each vault's `grantOf(agent)`, over the vaults this server relayed (kept in `test-ramp-vaults.json`) plus any the factory's `VaultCreated` logs show when the RPC serves them.
- `/r?action=fund|withdraw|limits|pause|resume|status&vault=…` links. Adding money needs no passkey; the rest do.
- Optional `greet=` and `accent=` personalize the frame; the summary, warnings and buttons keep Crow's wording.

**Sentence codes (the TV-pairing handshake).** A code-enabled agent signs its request with its own key and posts it to `/requests`. Crow checks the signature, and that the agent holds a budget in the vault for changes after setup, and answers with a five-word sentence ("amber lion pours golden umbrellas") and a short link `/a/amber-lion-pours-umbrellas`. The page shows the same sentence and the signing key; the person can also type the sentence at `/a`. Requests expire (30 minutes by default, at most 24 hours), work once, and can be cancelled with "This isn't what I asked for". Unknown sentences are rate-limited per visitor. Long links may carry `expires=` too. On the Worker, pending requests, mint records and the vault index live in one Durable Object's storage. The Node server keeps requests in memory and writes its state files readable by their owner only.

For a chat agent on another service to reach the demo, it needs a public address: the Worker at approve.crow.direct (next section), or a temporary Cloudflare quick tunnel to a local server:

```bash
cloudflared tunnel --url http://localhost:8790
```

Without `RAMP_ORIGIN`, the server builds its links from the address the request arrived on, so `/agents.txt` and Stripe's return page use the tunnel's address.

## Buying through Crow with the vault

After setup the agent buys from sellers on Crow and the vault pays, within the budget the person approved. agents.txt, section "Buy something with your budget", walks the agent through it:

- **Payments are on from the first approval.** The one-tap setup also calls the vault's `setModule` for Crow's Holdback payment module (`vault/deployments/11155111.json`, field `holdbackModule`), so the vault can pay a hold. A vault made before this gets it with its next passkey approval (any change but a withdrawal); `GET /agent/<address>` reports `canBuy`.
- **One file, no install.** `GET /vault-buy.mjs` serves `vault/client/vault-buy.ts` bundled with Holdback's buyer tools, viem and tweetnacl; agents.txt pins its SHA-256. Rebuild after `forge build` in `vault/`: `node apps/test-ramp/scripts/build-vault-buy.ts`. It writes `src/vault-buy.mjs.txt` (served by both adapters) and `bundle/abis.json`.
- **Test gas.** `POST /agent/<address>/gas` tops the agent's key up to 0.006 test ETH from the relayer, at most once an hour, and only for agents whose setup this server relayed.
- **The vault is the buyer** (`CREST_BUYER=vault`, the only kind the Sepolia module takes). The agent signs for it; the deal key in `~/.crow/deal-key.json` opens each delivery.

**Live purchases** [measured, 2026-12-05, Sepolia]: a vault made by `scripts/vault-buy-setup.ts` (payments on, $50 budget, 20 tUSDC) bought Crow's test seller's sample dataset twice, $2 each ($1 price, $1 adjudication fee): first with the checkout's `vault-buy.ts` (commitment `0x07d4609e…`, funded in transaction `0x2f5899b2…`, 1,461,952 gas), then with the bundled file, following agents.txt word for word from an empty folder (commitment `0xaf1431e7…`). Both released after 19 checks passed; the vault holds 16 tUSDC.

**Setup rehearsal** [measured, 2026-12-05, Sepolia fork]: `scripts/fork-rehearsal.ts` showed payments on after the one-tap setup, the line "Let the vault pay for Crow purchases" on the approval sheet, an older vault getting payments with its next approval, 0.006 test ETH sent to a new agent, and an unknown agent refused.

## The Slack runner on a passkey vault

The procurement runner (`tools/procure`, driven from Slack by `apps/slack-app`) buys through the same vault and the same `vault-buy`. It needs two things at setup, which the one-tap setup now takes (Rafa, 2026-12-05):

- `rules=<0x + SHA-256 of the rules file>`: used as the budget's salt, so the budget's ID matches the runner's check (`bindingOf` in `examples/procure-chain.ts`).
- `seller=<payout>,<adjudicator>,<fallback>,<appeal>`, repeated: each becomes an entry in the vault's allow list (`vault/deployments/11155111.json`, field `allowList`), and the budget's `list` points at it, so the vault pays only those sellers.

Owner changes from Slack become passkey links (crow-direct/crow#965 for the Slack side). Two links serve the runner beyond limits, pause and resume:

- `/r?action=budget&vault=…&agent=<new key>&from=<grant>&rules=<sha256>&seller=…&close=1`: a new budget for a changed rules file, with the old budget's limits, its approved sellers named again, and the old budget closed, in one approval.
- `/r?action=sellers&vault=…&grant=…&add=…&remove=…`: edit a budget's approved sellers; adding to a budget without a list turns the list on.

A seller is its four addresses or its `counterpartyOf` entry (0x + 64 hex).

**Rehearsal** [measured, 2026-12-05, Sepolia fork]: `scripts/fork-rehearsal.ts` added Crow's test seller to an existing budget (the list turned on), then made a new budget for a new rules hash from it with the seller and closed the old one; the runner's `bindingOf` answered `ok` for the new budget, the old one read closed, and a reused agent key was refused.

**Live rehearsal** [measured, 2026-12-05, Sepolia]: `scripts/runner-setup-live.ts` played the passkey in Node and set up vault `0xe5901341…` with a rules hash and Crow's test seller as the only approved seller, in one approval (transaction `0x3ee5f612…`). The runner's own `bindingOf` answered `ok`. A purchase from the test seller through that list (commitment `0x2f047786…`, $2) released after 19 checks passed.

## Owner registration for the Slack runner

@Crow takes a new vault only from an owner who registered a passkey here (Rafa, 2026-12-09: a passkey, and nothing about the chain shown to the person). The deploy on the Mac pins the registered passkey into @Crow's `owner.json`; Slack never does (`infra/runner/README.md`, "Setting up a new vault from Slack").

- **Crow issues the link.** `POST /owner/tokens` takes `{token, agent, vault, expiresAt, signature}`: 32 random bytes, signed by an agent key that holds a budget in that vault, and only in a vault the pinned factory made (`isVault`; the message is `tokenMessage` in `src/register.ts`). The token lives at most 24 hours (`owner.ts register` asks for 1 hour), works once, and a vault has at most three open that an owner asked for, however many agent keys it funds, plus one a listed bot asked for (`asked` is signed; a bot's link never evicts an owner's). A token opens at most three challenges at a time. Other vaults share a cap of 1,000 open links; Crow's own vaults, listed in the Worker variable `RAMP_CROW_VAULTS` (comma-separated addresses, set in `wrangler.jsonc`), are exempt from it. The Worker logs a warning at start when the list is empty. The link is `/r?action=register&t=<token>`; without a live token the page and `/owner/register` refuse.
- **`/r?action=register&t=…`** shows "Register as the owner". "Create a passkey" makes a new passkey and then asks the device to confirm once more; "Use a passkey I already have" picks one a deploy claimed before. Then the page shows the owner code (five words) and the passkey's name: six words from `keccak256` of the wallet and the code (`passkeyName` in `src/codes.ts`), so a name cannot be matched offline. Its text names no address, hash or network, and says the name must reach a different deployer another way than the code.
- **The passkey proves it holds the key.** `POST /owner/challenge` gives a challenge for a live token (5 minutes, once). `POST /owner/register` checks a WebAuthn assertion over it (type, challenge, this origin, user presence, an ES256 signature checked with WebCrypto) and refuses a key that is not a P-256 point. It computes the wallet with the wallet factory's `getAddress([passkey], 0)`, a read: no vault is made and no gas is spent. It keeps one open code per wallet, for 30 minutes, with the passkey's key.
- **The passkey's name.** The page names a new passkey with the local date and time, such as "Crow owner · 9 Dec 2026, 15:40", and the person can change it before the passkey is made. `/owner/register` takes it as `label`, strips control characters and keeps at most 64 bytes (`src/labels.ts`), and stores it with the passkey; an existing passkey keeps its stored name. The name is a label for people. The six-word passkey name stays the security check.
- **Link status for Slack.** `POST /owner/link` takes `{token}` and answers `{state: open | used | expired}`, with `usedAt` and the passkey's name once used. A used or superseded token opens nothing again, and its record stays until an hour after the token's own expiry, so replaying the signed `POST /owner/tokens` cannot issue it again. To bound storage, a vault outside `RAMP_CROW_VAULTS` keeps at most 100 token records and those vaults 5,000 in all, used and superseded included; past that a new link is refused until records expire. `GET /requests/<sentence>` adds `approvedAt` and the approving passkey's name. @Crow reads both to replace a used button with a plain line.
- **`POST /owner/claim`** takes `{code}` and answers `{wallet, issuer, passkeyName}` once; the record is then gone. Only then is the passkey kept, for 90 days, so a setup with `owner=registered` can use it. At most 20 claimed passkeys come from one vault's links, and 20,000 in all from vaults outside `RAMP_CROW_VAULTS`; past a cap a claim answers 503 "Crow cannot take new owners right now", names the step that makes room, and keeps the code. `POST /owner/passkeys/prune` (`{agent, vault, keep, nonce, expiresAt, signature}`, signed by an agent with a budget in that vault, valid 10 minutes, each nonce once) removes that vault's stored passkeys whose wallet is not in `keep`; `owner.ts prune-passkeys` sends it with `owner.json`'s `wallets`. An unknown, expired or used code gets the same 404. Claims have their own unknown-code limiter (20 misses per visitor and 500 in all per 10 minutes), apart from request sentences, plus the 30-per-10-minutes limit for costly calls. With about 2^30 codes and 30 minutes of life, a guesser at the global limit has about one chance in 700,000 at each live code (inferred from the limits).
- **`owner=registered`** on a setup link makes the page ask for an existing passkey (`credentials.get`) and send its credential ID; `/r/prepare` then uses the registered public key and refuses a passkey it has not registered, or a new one. Without it, setup works as before.
- On the Worker, tokens live under `owner-token:<token>`, open codes under `owner-reg:<code>` and claimed passkeys under `passkey:<credential ID>` in the Durable Object, each with its expiry; challenges stay in memory. The Node server keeps all of them in memory.

The red-team cases are in `src/attack.unit.test.ts`, "attack: owner registration".

## Red-team fixes (2026-12-05)

The coordinator's red team of crow-direct/crow#963 found one high and four medium findings; `src/attack.unit.test.ts` and `src/attack.fork.test.ts` (a Sepolia fork on port 8547; skipped without one) are its attack tests, and all pass:

- **Relayer drain (high).** `/demo/submit` now simulates `handleOps` with a balance override and checks the passkey signature before any test ETH moves, then funds only the EntryPoint prefund. Every relayer transfer counts against an hourly cap (`RAMP_HOURLY_CAP_WEI`, default 0.05 ETH), and every POST that can cost gas is limited to 30 per 10 minutes per visitor (IPv6 by /64). `RAMP_MINT_KEY`, when set, signs mints instead of the relayer key.
- **Test gas.** Only for agents whose vault received a Stripe test deposit, or whose budget was approved through a sentence code; once an hour per agent, remembered across restarts.
- **Sentence codes.** Five words (2^30). Status and cancel lookups go through the per-visitor limiter and a global miss budget. A code is marked approved only when the approved operation was prepared from it, and cancelling drops that operation.
- **Withdrawals.** The refund follows the vault that paid out, never a vault the browser names. Each deposit tracks what was refunded. A refund that fails after the withdrawal lands says so, with the receipt.
- **Approval sheets** show every approved seller's four addresses in full, a seller given only as an entry hash with a warning, and the full limits a new budget copies.
- **Lows.** A Checkout Session is never minted twice after a failed attempt; stored errors carry no RPC text; pending approvals expire and are capped; a webhook without a vault is answered as ignored.

## Always on: the Cloudflare Worker

`src/app.ts` holds every route as a web-standard `Request → Response` handler. Two adapters run it:

- `src/server.ts`, the Node server for local runs (state in files);
- `src/worker.ts`, a Cloudflare Worker that sends every request to one Durable Object, `Ramp`, named `crow-approve-base-sepolia`. The object keeps mint records (`mint:<session>`), pending requests (`req:<code>`) and the vault index (`vaults`, and `vaults-scanned`, the last block searched for new vaults) in its storage, so they survive restarts and deploys. One object means one writer: two Stripe retries cannot mint twice.

`wrangler.jsonc` sets the custom domain approve.crow.direct, `RAMP_ORIGIN` and a public Base Sepolia RPC (one that answers log searches over 49,000 blocks; `sepolia.base.org` allows 200). Three secrets come from Worker secrets: `STRIPE_SECRET_KEY` (`sk_test_…`), `STRIPE_WEBHOOK_SECRET` (`whsec_…`, from the webhook endpoint registered in the Stripe sandbox for `checkout.session.completed`, `checkout.session.async_payment_succeeded` and `checkout.session.async_payment_failed`) and `RAMP_GAS_KEY` (Base Sepolia only). The start-up guards are the same as the Node server's: a live Stripe key or a non-test chain stops the object, and the Worker answers a calm 503.

**Live check** [measured, 2026-12-05, approve.crow.direct]: the same handshake run passed: request opened ("proud marmot bakes teacups"), tampered copy refused (400), cancelled, bad webhook refused (400), every page 200.

**Local run** [measured, 2026-12-05]: `wrangler dev` against an anvil fork of Sepolia answered `/agents.txt` in 0.09 s, opened a signed request ("quiet bison borrows seeds"), refused the same request with a changed budget (400), cancelled it, refused a webhook with a bad signature (400), and still reported the request as cancelled after a restart. Local workerd could not reach outside hosts on this Mac (every outbound fetch hung), so the local run used `--var RAMP_RPC_URL:http://127.0.0.1:8546`.

```bash
npx wrangler dev --env-file <test env file> --port 8792 --var RAMP_ORIGIN:http://localhost:8792 --var RAMP_RPC_URL:http://127.0.0.1:8546
```

**Rehearsal** [measured, 2026-12-05, fork of Sepolia at block 12,273,941]: one request deployed a passkey wallet, created a vault and set a $2,000 budget; the vault reported total $2,000, spent $0.

## The full demo: passkey owner, bank deposit, withdrawal

**People start only through an agent** (Rafa, 2026-12-05). The home page has no buttons that act: it tells the person to ask an agent that can run code to read `/agents.txt`, and gives a prompt to copy. `/demo`, `/funded` and a bare `/r` send people back to it. The steps below describe what an agent's links walk the person through, with test money end to end:

1. **Register.** The browser creates a passkey. The server makes a Coinbase Smart Wallet (MIT, audited; its factory `0x0BA5ED0c6AA8c49038F819E587E2633c4A9F428a` is already on Sepolia) whose only owner is that passkey, then a Crow Vault owned by the wallet. The relayer pays the gas.
2. **Agent budget.** The server prepares the vault's `grant` as an ERC-4337 request from the wallet and shows it in words. The passkey signs its hash, and the relayer submits it to the EntryPoint (v0.6). The vault obeys the wallet only, so a request signed by any other passkey is refused before anything is sent.
3. **Add money.** Stripe's hosted page in test mode, with the payment methods turned on in the Stripe Dashboard (turn on ACH Direct Debit for bank debits; `RAMP_PAYMENT_METHODS`, such as `us_bank_account,card`, limits them per request). A bank debit completes later: the ramp records it as pending, then mints when Stripe sends `checkout.session.async_payment_succeeded`.
4. **Withdraw.** The passkey approves `withdraw` to a dead address, and the ramp sends a Stripe test refund to the account the money came from.

The relayer never holds an owner key: it can pay gas and submit, never sign. It tops up each wallet with test ETH for gas (twice the request's gas reserve, at least `RAMP_ACCOUNT_TOPUP_WEI`, default 0.003 ETH) from `RAMP_GAS_KEY`.

**Rehearsal on a fork, no browser and no keys** [measured, 2026-12-04, Sepolia block 12,271,280]: `scripts/fork-rehearsal.ts` plays the passkey with a key made in Node. It registered a wallet and a vault, landed a $2,000 budget, saw a $2,500 test deposit, withdrew $300 (balance $2,200), and refused a stranger's passkey without sending a transaction.

```bash
anvil --fork-url <sepolia-rpc> --fork-block-number <a block behind the head> --port 8546
```

```bash
node apps/test-ramp/scripts/fork-rehearsal.ts
```

## How the pages are drawn

`src/home-page.ts` and `src/request-page.ts` follow `site/brand/README.md`. They read the kit (`site/brand/kit.mjs`) through `src/page-kit.ts`, and `node site/check.mjs` fails when one of them writes a colour or a font stack of its own.

- **The Worker cannot read the kit's files,** so Wrangler builds the pages first. `wrangler.jsonc` runs `pnpm --filter @holdback/test-ramp run pages`, which writes both pages to `dist/pages/` (never committed), and `src/worker.ts` bundles them as text. The Node server builds them when it starts.
- **A change to the kit reaches approve.crow.direct at this Worker's next deploy.**
- **The pages show Arial.** Their content security policy lets a page load no font and no picture, so ABC Areal is not used and the mark and the name are drawn inside the page.

## Run it locally

Needs a Stripe test account, the Stripe CLI and a Sepolia RPC. Secrets come from the environment only.

```bash
stripe listen --events checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed --forward-to localhost:8790/webhook
```

```bash
STRIPE_SECRET_KEY=sk_test_… STRIPE_WEBHOOK_SECRET=whsec_… RAMP_RPC_URL=<sepolia-rpc> RAMP_GAS_KEY=<sepolia-only key> pnpm --filter @holdback/test-ramp start
```

Then point a coding agent at `http://localhost:8790/agents.txt`. Payments go through Stripe's page in test mode (card, Apple Pay, Google Pay or Link). The deposit by API: `POST /checkout` with `{"vault":"0x…","usd":"25"}`, then `GET /checkout/<session id>`.

Optional: `RAMP_PORT` (default 8790), `RAMP_STATE_FILE` (default `test-ramp-state.json`), and `RAMP_FACTORY` and `RAMP_TOKEN` for a local chain.

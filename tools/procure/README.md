# The procurement runner

The runner an organisation hosts for its procurement agent (ADR-0055 and its 2026-12-02 amendment). It holds the agent key, the rules file and the vault binding, and makes every check and signature itself. Chat apps and requesting agents are modules in their own repositories. They reach the runner only through its commands and read its JSON lines.

```bash
node tools/procure/procure.ts setup <folder> --vault 0x… --module 0x… --rules rules.json --vault-client <dir>@<commit>
node tools/procure/procure.ts check <folder>
node tools/procure/procure.ts run <folder> --job-id <id> [--requester <id>] [--seller-consent <task>] "<job>" | -
node tools/procure/procure.ts approve <folder> <request> fund|skip --by <identity>
node tools/procure/procure.ts show <folder> <job> status|details|why|work|chart
node tools/procure/procure.ts refund <folder> <job> - < seller-signed-refund.json
node tools/procure/procure.ts resume <folder>
node tools/procure/procure.ts rehearse <folder> --job-id <id> [--requester <id>] [--reuse-today] "<buy lines>" | -
node tools/procure/procure.ts tasks <folder>
```

Exit status: 0 released, or a refund by agreement approved; 3 waiting for an approver; 4 not bought (refused, declined or refunded); 5 refused by the vault; 1 error.

**A rehearsal** runs a structured request up to the approval card and funds nothing. It parses the request, checks the grant, takes the seller's free quote, and checks the offer against the rules, the grant's counts and the vault balance. It ends with one `rehearsal` line: `pass`, every finding, and the `card` an approver would see (the task, the seller, the scope, the total in base units, the delivery time, and whether it buys on its own or asks). `owners: true` marks a finding that is the owners' to fix: a grant that does not cover the rules, or a vault that holds less than the purchase needs (a note, not a failure: the run asks for funds as usual). A pass ends the job `rehearsed` (exit 0) and adds a line to `rehearsals.jsonl`; a failure exits 4. `--reuse-today` answers from a pass earlier that UTC day for the same task, scope and budget, with no new quote.
- It costs one quote: the seller signs an offer that lapses unfunded. Nothing is written on the chain.
- It refuses plain words (they need the models).
- For a task that buys through the seller's inbox it checks the request, the grant and the scope, and asks for no price: an inbox quote is a real proposal, which `resume` would carry on after a restart. A pass then has a note that says so and no `card`, and adds no line to `rehearsals.jsonl`.
- A pass says nothing about the run's price: the run quotes again and makes every check again.

**`tasks`** prints one JSON line per approved task: `task`, `seller` (its name), `fields` (the task's scope rules) and `mostBaseUnits` (the lower of the task's `most` and `mostPerJob`). It prints no address, link or approver.

**A seller that cannot price a quote** may say why in `cause` (`site/ref/seller-adapter.txt`). The runner reports it as `sellerCause` (`{code, apiStatus?, retryAfterSec?}`) on `quote.failed` and `job.end`, with `sellerCauseText`, its own sentence for it, such as "its API answered HTTP 500". It takes only the listed codes and bounded numbers, and writes its own words for them. On the vault client's route it reads the seller's answer from the client's error line and matches only the sentences Crow's seller adapter writes. With `waitSec`, it stops asking at once on a cause that does not clear by asking again.

**A request that names another seller.** The rules choose the seller. When a request names a seller other than the task's approved one, by `from`, `via`, `through`, `trading as` or a `seller:` line, the runner buys nothing and ends the job `refused` with `sellerConsent`: the task, the approved seller, the name the request gave and the most it would pay. A request that names the approved seller by its id, name or alias goes ahead. The classifier always reads the whole request, and says with `onlySeller` whether the seller is the only thing that keeps it from routine. A chat app asks its requester, and on a yes runs the same words again with `--seller-consent <task>`. That run records a `seller.consent` line, tells the buyer model what was agreed, and buys from the rules' seller under every other rule: a request unusual for any other reason still goes to an approver. It asks again when the request matches another task.

## Buying from any vendor

A new vendor is data in the rules file, never new code in the runner. Each vendor gets two entries:

- **A vendor:** its `id`, its signing address (`seller`), `policy`, and optionally `card`, `name`, `aliases` and `payout`, when it is paid at another address than it signs with.
- **A task:** what the organisation buys from it, and how the price is found.
  - **`quote`:** the seller prices each job at an HTTP quote URL.
    - `options` is sent beside the scope, for example a proposed price.
    - `waitSec` keeps asking while the seller answers that a person must approve the quote (202, 429, 502, 503, or `"status": "pending"`), with a backoff from 10 s to 120 s.
    - `credentialEnv` names the runner variable that holds the seller's Bearer credential.
  - **`inbox`:** the runner reads the seller's card at `card`, checks that it names the approved seller, and posts a sealed proposal through the operators' request inbox (`site/ref/requests.txt`).
    - The proposal names the vault as the buyer, the task's `scope` (for an order task: `orderText`, `nonce`, `orderSha256`), its checks and deliverable, and a price: `price`, or else the budget minus the adjudication fee.
    - With `validate`, an https URL the seller publishes, the runner first posts `{"orderText": …}` there and proposes only when the answer says `"ok": true`. Any other answer, or none, ends the job with the seller's errors and nothing proposed.
    - It then waits up to `waitSec` for an offer whose nonce is the request's ID, from that seller, to the vault. The request expires after `waitSec` too, or after 600 s if that is longer.
    - A counter-offer goes through the same rules as any quote: automatic within `autoLimit`, an approver above it, refused above the budget.
  - **`order.template`:** an order the seller carries out, filled with `fixed` values, a fresh `{{nonce}}` and `{{issuedAt}}`, a UTC time one minute before the runner's clock, so a seller whose clock runs behind never sees it in the future. The runner fills `{{orderText}}`, `{{orderSha256}}`, `{{nonce}}` and the `fixed` values into the task's `expect` checks and deliverable, so the offer must name this order. When the seller builds its offer from its own template, `expect` is that template.
  - **`expect`:** the exact checks and deliverable every offer must carry. An offer that differs goes to an approver. So does an offer with sealed checks, or one whose sealed checks the runner cannot read from terms that hash to its commitment ID: a task never expects them. With `"exact": true` it is refused instead, and no approver can fund it: use it when a check pins something the purchase depends on, such as the seller's signing key.
  - **`chart`:** an optional chart drawn from the delivered JSON: `x` and up to 6 `series`, each a JSON pointer with an optional `scale`.
  - **`verify`:** an optional verifier the vendor supplies, run after release.

**The verifier contract.** `verify.command` is run as `<command> <work file> [<order file>] <output folder>`, on copies in a fresh temporary folder, inside a macOS sandbox:
- no network and no new process;
- no program starts beyond the interpreter, its install folder and system folders;
- writes only to the output folder;
- reads only system folders, the temporary folder and the interpreter's and verifier's own folders;
- never home itself, the agent folder, `~/crow-*` folders or `.env` files.

With `verify.pins`, only the pinned files' hashed copies run. Every script the command names must be absolute and pinned.

It prints one JSON line, `{"valid": true|false, "summary": "<fixed words>", "series": {"names": [...], "points": [[x, y1, y2, ...], ...]}}`. The runner draws `series` as a PNG line chart. `verify.pins` maps each of the verifier's files to its SHA-256, and the runner refuses to run a verifier whose pinned files changed. The result is reported in the `verified` line and in `job.end`. It changes nothing paid: the agreed checks already settled the deal.

## Changing the vault from Slack

A chat message alone never changes the vault: the vault's owner approves every change, and the chat app never holds the owner's key. `owner.ts` reads who owns the vault from the chain and takes one of two paths:

- **Owned by a key** (the vault's principal has no code): the owner's key signs each change, on the machine that holds it. Steps 1 to 3 below.
- **Owned by a passkey** (the principal is a smart wallet, as for a vault set up at approve.crow.direct): there is no owner key. `plan` turns the change into an approve.crow.direct link, and the chat app posts it with one sentence of what it does. An owner opens it and approves with Face ID or Touch ID. `request`, `watch` and `sign` play no part.

```bash
node tools/procure/owner.ts show <owner folder>
node tools/procure/owner.ts plan <owner folder> limits <per payment> <per day> <lifetime>
node tools/procure/owner.ts plan <owner folder> seller <name or address>
node tools/procure/owner.ts plan <owner folder> pause|resume
node tools/procure/owner.ts adopt <owner folder> <new agent folder>
node tools/procure/owner.ts request <owner folder> <plan hash> slack:<team>:<user>
node tools/procure/owner.ts watch <owner folder>
```

1. **Ask.** A listed owner, or an agent listed in the chat app's `requesters` by bot ID (Crow's ops agent, for example), types `@Crow show limits`, `@Crow set limits per-payment 250 per-day 250 lifetime 1000` or `@Crow add seller <name or address>`.
   - `plan` makes the change from the chain and from rules files the owner staged in `<owner folder>/staged/`. Adding a seller adopts the one staged rules file that adds it: a new agent key, a new grant salted with the rules file's SHA-256, and its seller-list entries. The old grant stays as it is, unless `owner.json` sets `closeOldGrant` and it has no open deals.
   - Adding a purchase task works the same way, from the Mac only: `owner.ts plan <owner folder> task <task id>` adopts the one staged rules file that adds a task with that ID. Every new grant lists every seller again, because seller-list entries belong to one grant; the plan marks each one new or kept.
   - Before anything is signed, the plan says in plain words what the new rules change against the rules the agent runs now: each purchase added, changed or removed (its seller, what it buys on its own, the most it pays, the checks on each delivery), each seller added, changed or removed, and each changed setting, such as the checks every purchase must carry. The words are part of the plan, so its hash covers them.
   - `plan` refuses a staged file that changes nothing in the current rules, byte for byte or only reformatted.
   - The chat card shows the change and its plan hash. When an agent asked, the card also mentions it.
2. **Approve.** An owner presses "Approve and sign". `request` records the approval. A non-owner, an app or another workspace cannot, and neither can the agent that asked.
3. **Confirm and sign.** `watch` makes the plan again. It refuses if the hash differs from the one approved, or if the plan was already decided. Otherwise it shows the change in its terminal and asks for the owner's confirmation:
   - Touch ID through 1Password's `op` (`key.op` in `owner.json`);
   - on a test network, a typed `yes` with the key file as the fallback (`key.file`).

   Only then does it send the transactions, and the chat card shows them.

`owner.json`: `{"vault": "0x…", "agentLink": "<absolute path of the link to the current agent folder>", "key": {"op": "op://…", "file": "<fallback>"}, "decimals": 6, "closeOldGrant": false, "passkeyOnly": false}`. With `"passkeyOnly": true`, every command refuses unless the chain shows the vault owned by a passkey; the always-on server sets it (`infra/runner/README.md`, "Changing the vault"). The runner and the chat app use `agentLink` as the agent folder, so adopting new rules moves them to the new agent key.

### A vault owned by a passkey

| Chat command | What `plan` prints |
|---|---|
| `@Crow set limits per-payment 250 per-day 250 lifetime 1000` | `<base>/r?action=limits&vault=…&grant=…&perPurchase=250&perDay=250&total=1000&expires=…` |
| `@Crow pause spending` | `<base>/r?action=pause&vault=…&grant=…&expires=…` |
| `@Crow resume spending` | `<base>/r?action=resume&vault=…&grant=…&expires=…` |
| `@Crow add seller …` | `<base>/r?action=budget&vault=…&agent=<new agent>&from=<old grant>&rules=<SHA-256>&seller=<entry>…&close=1&expires=…` |

- The link expires 24 h after `plan` makes it.
- approve.crow.direct takes whole dollars and a per-day limit. `plan` refuses an amount with cents, a grant whose period is not 86400 s, and a token with other than 6 decimals.
- `owner.json` may leave out `key`, and may set `"approve": {"base": "https://approve.crow.direct", "signed": false}`. With `"signed": true`, `plan` signs the request with the agent key (`agent-key.json` in the agent folder) and opens it with `POST <base>/requests`. It then prints the request's own link and its sentence code (five words today), and the chat message asks the owner to approve only if the page shows that sentence.
- Pause and resume work only for a vault owned by a passkey. For a vault owned by a key, `plan` refuses them.
- Adding a seller makes the new agent folder from the one staged rules file that adds it, as for a key vault. The budget link copies the old grant's limits (`from`), salts the new grant with the rules file's SHA-256, and lists every seller entry (`counterpartyOf` for each seller and adjudicator set), at most 20. `close=1` is added when `owner.json` sets `closeOldGrant` and the old grant has no open deals.
- When the current agent folder's `gas-key.json` is a link, as on the always-on server, the new folder links to the same file instead of copying it.
- `plan` marks the agent folder it makes with a `.planned` file. `adopt` refuses a folder without it and removes it after the move, so it never moves the runner back to an older agent.
- `setup` builds an agent folder under a temporary name and renames it into place, so a second `setup` into the same folder fails instead of replacing the first agent key.
- The runner keeps its current agent until the chain shows the new agent's budget, tied to its rules file. `adopt` checks that and then moves `agentLink` to the new folder. The chat app runs it every 30 s for up to 24 h after posting the link, and says in the thread when the new budget is live. After a restart of the chat app, run `adopt` by hand.

### A new vault owned by a passkey

`@Crow set up vault per-payment 250 per-day 500 lifetime 2000 fund 2000 days 30` sets up a new vault for the runner, owned by the passkey of a registered owner. `fund` (default: the lifetime) and `days` (default 30) are optional; every amount is whole dollars. The command names no seller: the vault takes its sellers from the one rules file in `<owner folder>/staged/`. Owners and agents in `requesters` can ask; only an owner's passkey approves. `@Crow cancel vault setup` (owners only) drops a waiting setup.

```bash
node tools/procure/owner.ts setup <owner folder> <per payment> <per day> <lifetime> <fund> <days> owner|bot
node tools/procure/owner.ts cancel-setup <owner folder>
node tools/procure/owner.ts adopt-vault <owner folder> <new agent folder>
```

- **A registered owner comes first.** `owner.json` names the owners' passkey wallets in `wallets`. The deploy writes them from `owner.wallets` in the server's Slack config; Slack never sets them. Without them, `setup` refuses with "Register as the owner first: …", and `adopt-vault` adopts nothing. To register:
  - `owner.ts register <owner folder>` mints a one-time token, signs it with the current agent key and stores it on approve.crow.direct (`POST <approve base>/owner/tokens`), then prints the register link, `<approve base>/r?action=register&t=<token>`, valid 1 hour, and one plain sentence for the chat. It takes `owner` or `bot`, who asked: a vault keeps one open link a bot asked for, apart from the owners' links. `@Crow register owner` (owners and agents in `requesters`) runs it and sends the link privately to each owner. It writes no file.
  - `owner.ts prune-passkeys <owner folder>` asks approve.crow.direct, signed by the current agent key, to drop the vault's stored passkeys that `owner.json` no longer lists in `wallets`. A vault holds at most 20; the claim at the deploy says so and names this command when it is full.
  - On the page, the owner creates a passkey or picks the one registered before, and the passkey signs a challenge from the page. The page shows an owner code (five words, valid 30 minutes, readable once) and the passkey's name (six words from the wallet and the code). No vault is made and no gas is spent: the wallet address is computed, and the wallet comes into being with the first vault setup.
  - `owner.ts register-owner <Slack config> <owner code> --issuer <server agent>`, run only by `infra/runner/deploy.sh --register-owner <owner code>`, reads the wallet and the issuing agent for the code once from `POST <approve base>/owner/claim`. It refuses a code whose link another agent than the server's current one made, works out the passkey's name from the wallet and the code itself, refuses if the page named it differently, shows the code and the name, and asks for a typed `yes`. The prompt says the name must reach the deployer another way than the code, unless the owner deploys, the normal case. Only then does it add the wallet to `owner.wallets` in the Slack config. The address goes only to `owner-registrations.log` next to the config. Without a terminal, `register-owner` refuses.
- The setup link carries `owner=registered`, so the page asks for the registered passkey instead of creating a new one, and refuses a passkey it has not registered. The vault it makes is then the one `adopt-vault` looks for.
- `setup` makes a new agent folder `agent-<8 hex digits>` next to the owner folder: a new agent key and deal key, the current `agent.json` with the new key and no vault yet, the staged rules file as `rules.json`, and the current gas key. `procure.ts setup` builds the folder under a temporary name and renames it into place; `setup` then writes the folder's `.planned` mark, with `"kind": "setup"`, the new agent, the rules SHA-256 and who asked.
- It prints the approve.crow.direct setup link: `action=setup`, the new agent, `vaultName=Procurement`, the limits, `days`, `fund`, `rules=<SHA-256>`, one `seller=<payout>,<adjudicator>,<fallback>,<appeal>` per seller and adjudicator set in the staged rules file (at most 20), and `expires`. `setup` always signs the request with the new agent key and opens it with `POST <base>/requests`, so the page shows exactly the query the server planned; it prints the request's link and its sentence code. Its sentence for the chat names the limits, the sellers by name and the funding, and no address.
- approve.crow.direct uses `rules` as the new budget's salt (`apps/test-ramp/src/owner.ts`, `setup`), so the runner's rules check (`bindingOf`) passes for the new folder.
- `setup` refuses amounts that are not whole dollars from 1, more than 99999 days, per payment above per day or per day above the lifetime, a staged folder with no rules file or more than one, and a rules file with no seller the vault could pay. It refuses while another setup waits for approval, except that an owner's setup replaces a waiting setup a bot started. It removes a setup folder 24 h after its link expired unadopted.
- `adopt-vault` never asks approve.crow.direct which vaults exist. For each wallet in `owner.json`, it computes the vault approve.crow.direct creates for that wallet, `factory.addressOf(wallet, token, keccak256(wallet))` (`apps/test-ramp/src/owner.ts`, `setup`), and checks it on the chain: the Crow Vault factory made it (`isVault`), that wallet owns it and is a contract, and it holds a budget for the new agent directly under the vault root (parent 1), salted with its rules file's SHA-256, not closed, not paused, not expired, with `perSpend`, `perPeriod` and `lifetime` equal to the amounts the setup recorded in `.planned`, a period of 86400 s, `mayDelegate` off, an expiry the recorded days after the link opened (within the link's 24 h and 1 h of slack), on the deployment's own seller list (`allowList` in `vault/deployments/<chain id>.json`), with every staged seller entry allowed for that budget. The list cannot be read back whole, so an extra entry is not detected; the signed link keeps anyone from adding one. It adopts the one vault that passes; it refuses if two registered owners each approved one. A vault that fails a check is logged and the answer stays `waiting`; the chat app stops when the setup link expires.
- Like `adopt`, `adopt-vault` takes only a folder with a `.planned` mark, here one `setup` wrote, and removes the mark after the move, so a folder is adopted once and `adopt` and `adopt-vault` never take each other's folders.
- `adopt-vault` does not change `owner.json`. Until the next deploy rewrites it from the new agent folder, limit, seller and pause commands refuse with "the current agent belongs to another vault".
- The chat messages of this flow carry no address or hash; the Slack app's log keeps them.

### A refund by agreement before delivery

A funded deal the seller cannot deliver can come back before its deadline when both parties sign one full refund (`site/ref/after-funding.txt`, settlement by agreement). The seller signs first, for example through its adapter's `POST /deals/<id>/refund`, and the runner signs the vault's half only after a listed approver says yes. This is the interim path until a seller can cancel on its own (crow-direct/crow#1159).

- `refund <folder> <job> -` reads the seller's signed answer on stdin and checks it against both operators: the served terms agree and hash to the job's deal, the vault is the buyer and the payment address, every operator reads `Held`, the settlement pays the whole price, and only the price, to the vault in the pinned token, with `deliveryHash` null and `releaseKey` false, at least 600 s before it expires, and the seller's signature recovers to the terms' seller over the typed data the runner rebuilds under the pinned domain. The amount back must equal the job's hold. It signs nothing. On a pass it writes `refund.json` in the job folder and reports `refund.needed` with a request ID, the amount back and the task's approvers; the chat app posts a card with Approve refund and Decline. Exit status 3 waiting for an approver, 4 refused.
- `approve <folder> <request> fund|skip --by <identity>` answers the card through the purchase path: only a listed approver of the job's task, only before the seller's expiry less 600 s, once. On a yes the vault client checks everything again from the operators, signs the MutualSettlement with the agent key, wraps the signature for the vault (`abi.encode(module, mutualMessage(id, vault, settlement), signature)`, which the vault answers through ERC-1271), asks the vault on chain whether it accepts it, and only then submits to the operators' `/v1/commitments/<id>/settlements`. It reports `refund.settled` once every operator reads `Settled`, and the job ends `refunded` with `refund.byAgreement`. A runner already following the deal ends the job the same way when it sees `Settled`. The same answer again replays; a different one is refused; a decline signs nothing and the deal stays held until its deadline. A submit that may have reached an operator without a confirmed `Settled` reports `refund.unconfirmed`, never "not signed"; the follower still ends the job `refunded` if it settles, and a fresh seller refund (a new nonce) can be staged. One signing runs at a time per job (`.refund-signing`).

### A vault that holds less than the purchase needs

When an offer passes every rule and limit and the vault holds less than its total, the runner does not end the job. It reports `funds.needed` with the total, the balance and the shortfall in base units, and `procure.ts show <job> status` answers `needs_funds`. It reads the vault's balance every 30 s until the offer's funding deadline, less the rules' `minOfferWindowSec`, and for 24 h at most, the add-funds link's longest life. When the balance covers the total, it reports `funds.arrived`, checks the rules and the grant's counts again, and goes on once: to the approval card if the task asks, or to funding if an approver already approved. If the deadline passes first, the job ends `not_bought` with "the offer expired before funds arrived; ask again". A refusal by a cap, the seller list or any other rule is never turned into a request for funds.

A restart ends a waiting job. The waiting runner holds `.funds-wait`, naming its process ID and, on Linux, the process's start time; `resume`, and `procure.ts notices <folder>`, which the chat app runs when it starts and every 5 min, end a `needs_funds` job only when that process is gone, `not_bought`, with "the offer expired before funds arrived; ask again" once its deadline has passed and "the runner restarted while waiting for funds; ask again" before it. `notices` prints one `notice` line per job ended this way, once, and the chat app says it in the purchase thread. An approval that arrives after the deadline reads the job as lapsed. A wait that finds its job ended this way (the `.funds-ended` mark) stops without paying.

A restart does not end an inbox wait. The runner that sent the proposal holds `.inbox-wait`. When that process is gone, `resume` takes the wait over once (the `.inbox-took-<token>` mark), checks the grant and the refuse policies again, and waits for the offer until `inbox.waitSec` after the proposal. It then decides as the run would; a job from plain words goes to an approver, since the buying agent never saw the offer. Past the wait, the job ends `not_bought`. The chat thread does not hear a resumed job's end yet.

```bash
node tools/procure/owner.ts fund <owner folder> <whole dollars> <until, unix seconds>
```

`fund` always opens a signed request with the current agent key, for `action=fund&vault=<owner.json vault>&usd=<dollars>`, expiring at the offer's deadline or in 24 h, whichever is sooner, and prints its `/a/<words>` link and sentence. The link carries no address. The chat app runs it through `infra/runner/owner.sh` when the runner reports `funds.needed`, and posts the amounts in dollars, the sentence and an "Add funds with passkey" button in the purchase thread, mentioning the owners.

On approve.crow.direct, an add-funds request for a vault whose owner is a registered owner passkey asks for that passkey (Face ID or Touch ID) before Stripe's test page: the page signs a one-time challenge for that request (`POST /fund/challenge`), and `/checkout` checks the signature, the passkey's wallet against the vault's owner, and the amount and vault against the signed request. `/checkout` looks up the vault's owner first, for every payment: for a registered-owner vault it takes only that signed add-funds request with the passkey, or a one-time ticket the page got from a passkey-approved setup or limits change with funding, for that vault and amount. If the owner can't be read, it refuses. A code in `/checkout` must be an add-funds request for the same vault and amount, and only then is the request marked approved. A transfer of test dollars straight to the vault on chain stays possible, as for any account: the passkey is the owner's approval of Crow's link, not a lock on deposits.

## Who decides

Rafa set the principle on 2026-12-02: "It's ok if some issues are escalated to model recommendations, as long as either User Primary Agent or the Principal itself (e.g. User / Human) is the one making core decisions."

- **A model's label is a routing recommendation.** The plain-words path asks a classifier from a second model family to label a job routine, unusual or refuse. That label can only add a reason to ask the owner or to refuse. It never decides to fund.
- **Funding is decided by deterministic checks, the vault and the owner.** `decide` in `rules.ts` refuses on any deterministic refusal before it reads a label. Those refusals cover:
  - the seller key, the adjudicators and the required checks;
  - the price against the job's budget, the task's most and `mostPerJob`;
  - the offer and funding windows;
  - the vault's dry run and the grant's own period, lifetime and open-deal counts.

  The job's delivery deadline is a hard limit with no grace. When it is the only refusal, `job.end` carries `late` (`deliverBy`, `deadline`, `lateSec`) and the outcome names the margin, for example "the seller delivers by 12:06:07 UTC, 8 s after your deadline; ask again with more time".

  A purchase is automatic only when every one of these holds:
  - the seller and the task are set to auto;
  - the price is within the task's auto limit;
  - the offer matches the task's template exactly;
  - the label is routine.

  Otherwise a listed approver decides, through `approve --by`, which re-checks without any label, the seller's and the task's refuse policy included. The vault checks its grant and seller list again when it funds.
- **Structured requests** (`buy` lines from any agent) use no model at all.
- **Before the classifier is called,** deterministic pre-checks label a request unusual when its seller, amounts, times, control words or structure are facts the runner can check (`suspiciousText` in `gate.ts`).

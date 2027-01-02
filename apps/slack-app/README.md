# Crow for Slack

Crow's Slack app connects a Slack channel to a procurement runner (`tools/procure` in this repository). It has no model of its own. A person or any agent in the channel asks it to buy something; the runner decides whether the purchase fits the owner's rules and vault, and the app shows each step in the thread. Fork it to fit your own workspace or agent.

It needs Node 22.18 or later and no packages at run time. It talks to Slack through Socket Mode, so it needs no public web address.

It lives in `apps/slack-app/` of Crow's repository, with its history; it was its own repository, `crow-slack-app`, until 2026-12-04. Run the commands below from `apps/slack-app/`.

## What it does

**Buying.** A listed requester mentions Crow in a listed channel:

```
@Crow buy
task: squares
rows: 6
budget: 3 tUSDC
purpose: table for the market slide
```

Plain words work too ("@Crow get me squares.csv with 6 rows under 3 tUSDC"). The runner's gate reads them and asks an approver when they aren't routine.

The app passes the text to `procure.ts run`. A request in `buy` lines is rehearsed first (`procure.ts rehearse`, under the job ID with `.r` added): the runner takes the seller's free quote and checks it against the rules, the grant, the vault and the limits, and funds nothing. A pass of the same task, scope and budget earlier that UTC day counts, so a repeat purchase takes no second quote. For a seller that takes requests through its inbox, the rehearsal checks the request, the grant and the scope and asks for no price; the run then sends the one real proposal. A failed rehearsal runs nothing: the app posts one reply to the requester with the cause, mentions the owners only when the grant or the vault balance is theirs to fix, asks no approver and posts nothing to the alerts channel. A run that still fails before any approval card also stays out of the alerts channel. The thread then shows:

1. **An approval card**, when the purchase is above the automatic limit or unusual. Its first line tags the task's approvers and says what to tap and the exact amount, for example "Tap Approve purchase to hold 2,043.50 tUSDC for zk-diff-review from Pilot diff review seller. Asked by …". The amount is the total the vault holds: the price and the adjudication fee. It has Approve, Decline and Details buttons. An approver can also reply with exactly `@Crow approve` or `@Crow decline` in the thread, when the thread holds one open offer. A hedged reply ("approve? not sure") approves nothing. With two open offers in a thread, or after the app restarts, the buttons are the only way, because each button is bound to one offer.
2. **"Payment held, pending delivery verification."** once the payment is locked.
3. **"Delivered and paid."** with the file attached. If the file is larger than `maxFileBytes`, or `deliver` is `hash`, the thread shows its size and SHA-256 hash instead. A purchase that fails shows "Not bought: …" and the reason. When the seller could not price the request and said why, the line adds the runner's own words for it, such as "Pilot diff review seller could not price it: its API answered HTTP 500".

`@Crow status` in the thread shows where the purchase stands.

**Naming a seller.** A request may name no seller; Crow's rules choose it. The rules decide the seller every time, whatever the request says.

- **No seller named:** Crow buys from the task's approved seller.
- **The task's approved seller named** (by its id, name or alias, as `from …`, `via …`, `through …` or a `seller:` line, with or without more words after it): Crow buys as usual.
- **Another seller named:** Crow buys nothing yet and replies in the thread: "I buy squares only from Crow's test seller, at most 3.00 tUSDC. Reply "@Crow yes" in this thread to buy from them." The reply's code block shows `state: needs_consent`.
  - An exact `@Crow yes` from the same requester, in the same thread, within 1 hour, starts that one purchase under the rules, from the approved seller. Approvals above the automatic limit still apply.
  - Anything else is not consent, including "yes, but from Acme Data". Crow says so in the thread, with the same code block, and buys nothing.
  - A new request in the thread cancels the open question.
  - An agent that asks for someone, such as Crow's ops agent, relays the question to its person and their yes back, as its own reply in the thread.

**How an agent asks.** Mention Crow with plain words or `buy` lines, as above, in a channel where Crow lists the agent's bot ID. `@Crow tasks` lists the approved tasks, one code block each: `task`, `seller`, every scope field with its allowed values, and `most`, the most a purchase of it pays. Listed requesters and owners can ask. An agent that asks with `buy` lines writes `task:`, one line per field, and optionally `budget:` and `purpose:`; every line is `key: value`. Without a budget, the task's `most` applies. Crow answers each step in the thread and mentions the requester; each answer ends with a code block whose `job` and `state` rows give the job and where it stands: `needs_consent`, `needs_approval`, `released`, `refused`, `declined`, `not_bought` and the others above.

**Selling (stub).** With a `seller` section in the config, the app posts each quote request in the sales channel, tags the owners, and keeps one status line, with a colour bar, that it edits in place. An owner answers in the thread with `@Crow offer at 2.50` or `@Crow no`. "No" sends nothing: a request that gets no offer lapses at its own expiry. An offer is the ordinary seller offer, with the request's ID as its nonce. The buyer funds it only at exactly the price it proposed. Until the seller tool reads requests from Crow's request inbox (ADR-0057, rows N268 and N236), an offer goes to a stub that sends nothing and says so in the status line.

## Who can do what

- **Start a purchase:** members in `requesters` by user ID (`U…`/`W…`), and agents by their bot ID (`B…`), only in a channel listed in `channels` of workspace `teamId`. A post made by an app counts as that app's, never as the user it posts for.
- **Approve or decline:** user IDs in `approvers` only. A post made by any bot or app never approves, even when it carries a listed user's ID. Before each button approval the app asks the runner which offer is open, and approves only that one. The runner checks the same person again, as `slack:<team>:<user>`, against the task's `approvers` in its rules file, so both lists must name them.
- **See details or status:** anyone in the channel. Details are shown only to the person who asks.
- **Answer a quote request:** user IDs in `seller.owners`.
- **Ask for a vault change** (show the limits, change them, add a seller, pause or resume spending): user IDs in `owner.owners`, and agents in `requesters` by bot ID. An agent may end its message with `Ref <id>.`, which the app ignores. The app's replies then mention the agent as well as the owners, so the agent sees them as mentions. An agent only asks: it never approves.
- **Ask for the owner register link** (`@Crow register owner`): the same owners and agents. The app sends the one-time approve.crow.direct register link privately (`chat.postEphemeral`) to each listed owner, with plain words and a "Register with passkey" button, and says in the thread only "I've sent the registration link to the owners privately". The link never goes into the shared thread, even when an owner asks. Each owner's message is sent on its own: an owner Slack cannot reach is named in the thread line and in the app's log, and the others still get theirs. The app tells `owner.ts register` whether an owner or a bot asked, so a bot's request never replaces a link an owner asked for. Registering writes nothing on the server: the passkey becomes an owner only through `infra/runner/deploy.sh --register-owner` on the Mac.
- **Approve a vault change:** user IDs in `owner.owners` only. For a vault owned by a key, an owner presses "Approve and sign" and then confirms on the signing machine. For a vault owned by a passkey (set up at approve.crow.direct), the app posts a link with one sentence of what the change does, and an owner approves it on that page with Face ID or Touch ID. The app never holds a key that can change the vault. See `tools/procure/README.md`, "Changing the vault from Slack".

Spending limits live in the runner's rules file and the vault, not in Slack. Slack tokens never reach the runner process.

## Configuration

`config.json` (the path goes in `CROW_SLACK_CONFIG`):

```json
{
  "teamId": "T0123ABCD",
  "channels": ["C0123ABCD"],
  "requesters": ["U0OWNER01", "B0AGENT01"],
  "approvers": ["U0APPROV1"],
  "folder": "/path/to/agent-folder",
  "runner": ["node", "--env-file=/path/to/runner.env", "/path/to/tools/procure/procure.ts"],
  "deliver": "file",
  "maxFileBytes": 50000000,
  "token": { "symbol": "tUSDC", "decimals": 6 },
  "seller": { "channel": "C0SALES01", "owners": ["U0SELLER1"], "decimals": 6, "symbol": "tUSDC" }
}
```

For vault changes, add `"owner": {"dir": "<owner folder>", "owners": ["U…"], "command": ["node", "<path>/tools/procure/owner.ts"]}`. On the always-on server, `"server": "passkey"` in that section keeps vault changes on (`infra/runner/README.md`, "Changing the vault"); the app itself ignores it.

Amounts show to the base unit, in `token`'s decimals and symbol (tUSDC with 6 decimals when it is left out). The app reads its Slack tokens from the environment: `SLACK_BOT_TOKEN` (`xoxb-…`) and `SLACK_APP_TOKEN` (`xapp-…`).

## Alerts channel

With `"alerts": {"channel": "C…"}` in the config, the app posts one line per key event to that channel, with a link to the thread that holds the detail. Without it, nothing changes.

- **Buying:**
  - the seller's answer to a proposal: approved, with the offer's total against the budget, or a counter-offer, with the price proposed;
  - approval needed, tagging the approvers;
  - payment held;
  - delivered and paid;
  - no offer before the wait ended. A seller's decline reaches no one but the seller, so it shows as no offer (ADR-0057);
  - not bought or refunded, with the runner's reason.
- **Selling:**
  - a buy request, before any deal exists, tagging the owners: `Buy request: agent 0x1234…abcd asks <seller> for <task and scope> at <price>.` The seller's name comes from `seller.name` (`Crow's seller` when it is left out). Requests in the inbox are sealed to the seller, so this line comes from the seller tool, which opens them; where the seller half is off, no request line posts. The seller tool is a seller adapter with `"inbox": {"approve": "manual", …}`, reached through `seller.api`: `{"base": "https://…", "credentialEnv": "<variable>"}`, where the variable holds the adapter's approval credential. With `"optional": true` in `seller.api`, a missing credential leaves the seller half quiet instead of stopping the app. Each 10 s poll posts at most 3 new requests; the rest share one line with their count (`47 more buy requests arrived at once. …`), and owners answer those at the seller tool;
  - an offer sent, or not sent with the reason;
  - then the deal as the operator reports it: funded by the buyer, delivered, and released or refunded.

  The app follows an offered deal on the public operator, `GET /v1/commitments/<id>`, every 10 s until it ends. It follows only a deal ID of 0x and 64 hex characters.
- **Every outside buy of a Crow seller:** with `"sellers": [{"address": "0x…", "name": "…"}]` in `alerts`, the app reads `GET /v1/commitments?party=<address>&role=seller` on the operator every 30 s. It posts each new deal once (the buyer's agent, the price and the state) and each later state once: funded, delivered, and released or refunded. This covers every route: a request from the inbox, `POST /quote`, a standing offer, or an intake outside Crow. It needs no seller tool, so it also runs where the seller half is off. It says nothing about the deals it finds at start, nor about deals the seller half already follows or Crow's own buyer bought. A new deal posts on its second sighting, 30 s to 60 s after it opens, so a purchase of Crow's own is claimed before then. With `"vaults": [{"address": "0x…", "name": "…"}]` in `alerts` (up to 20), a deal paid from one of those vaults (the terms' `buyerPaymentAddress`, or `buyer` when it is absent) posts as `Crow vault buy: <name> (vault 0x…) opened deal …` instead of `External buy`: another of Crow's agents bought through Crow's own vault. Anyone who proposes a deal can write that address in its terms, so until the deal is funded the line says `Crow vault buy (unconfirmed until funded)`, and the funded line adds `the Crow vault buy is confirmed`: only the vault can fund it. `"operator"` sets the operator, `https://api.crow.direct` by default.
- **Product feedback:** the app reads `GET /v1/feedback/notices` on the operator every 60 s and posts `New feedback received: report <ref> at <time> UTC.` once per new report. The operator lists only a random 16-hex reference and the time for each report; the report's ID and content never leave the operator, and none reach Slack. To find the report, read the KV key `nf:ref:<ref>` in the operator's `FEEDBACK` namespace: it holds the report's ID. It says nothing about reports listed at start, and waits quietly while the operator has no such route.
- **Left out:** proposals sent, waits, status replies, charts, verifier results, the owner's declines and lapses.

**To set it up:**
1. In Slack, create a channel named `#alerts`.
2. In it, type `/invite @Crow`.
3. Copy the channel ID, from the bottom of the channel's details, into `config.json` as `"alerts": {"channel": "C…"}`. Add `"sellers"` with each Crow seller's address to follow its outside buys.
4. Restart the app.

If the app runs on the always-on machine, the config lives there. Change it on that machine, then restart the app there.

## Live check

1. **Workspace.** Use a test workspace: a Slack Developer Program sandbox, or a free workspace.
2. **App.** At api.slack.com/apps, choose Create New App, then From a manifest, and paste `manifest.json`. Install it to the workspace.
3. **Tokens.**
   - Under Basic Information, then App-Level Tokens, generate a token with the scope `connections:write`. That is the `xapp-` token.
   - Under OAuth & Permissions, copy the Bot User OAuth Token. That is the `xoxb-` token.
   - Make the file with `install -m 600 /dev/null ~/crow-slack/procure.env`, then add `SLACK_BOT_TOKEN=…` and `SLACK_APP_TOKEN=…` in a text editor. Keep a copy in 1Password.
4. **IDs.**
   - Workspace ID (`T…`): in the workspace URL in a browser, or from auth.test.
   - Member IDs (`U…`): a profile, then ⋯, then Copy member ID.
   - Channel ID (`C…`): at the bottom of the channel's details.
5. **Rules.** Add `slack:<T…>:<U…>` to the task's `approvers` in the runner's rules file. Changing the rules file changes its hash, so the vault grant has to be set again for the new rules before the runner will buy.
6. **Config.** Write `~/crow-slack/config.json` as above.
7. **Invite.** In the channel, type `/invite @Crow`.
8. **Start:** `CROW_SLACK_CONFIG=~/crow-slack/config.json node --env-file=$HOME/crow-slack/procure.env src/main.ts`
9. **Try:**
   - A purchase under the automatic limit should end with the file in the thread.
   - A purchase above it should post the approval card. Approve it from a listed approver.
   - Try the same buttons from a member who isn't listed: they should get a private refusal, and nothing should be paid.

## Tests

`pnpm install` at the repository root, then `pnpm typecheck && pnpm test` here, runs the app against a local stand-in for Slack's Web API and Socket Mode (`test/standin.ts`), with no network and no tokens. `test/redteam.test.ts` holds the attack cases: bots approving, hedged replies, ambiguous threads, forged button values, rows injected into the card, and rounded amounts. Dependencies are for development only, and installs refuse any version published less than 14 days ago (`pnpm-workspace.yaml`).

## Known limits

- The app keeps which thread holds which job, and which message holds each offer, in memory. After a restart, buttons still work, because each button carries its request and job, and the runner keeps the state. The thread doesn't show the steps of a deal that finished while the app was down. `procure.ts show <job> status` does.
- An edited message doesn't start or change a purchase; only a new mention does.
- A seller question waits in memory: after a restart, a yes finds nothing to answer, and the requester asks again.
- The seller half offers nothing until the seller tool is wired.
- For a vault owned by a passkey, the app reports only an approved new budget (after "add seller"), by watching for it every 30 s for 24 h. It doesn't report approved limits, pause or resume, and it stops watching when it restarts.

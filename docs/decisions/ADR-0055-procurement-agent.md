# ADR-0055: The procurement agent is a command the organisation runs: a fenced model loop over the buyer tools and its own vault

- **Status:** Accepted, 2026-11-30. Rafa approved roadmap recommendation R16 on 2026-11-26, said "Yes, start all five" on 2026-11-30, and accepted all thirteen open points as recommended the same day: "Accept all". Nothing is built; the build waits for row N233.
- **Date:** 2026-11-30
- **Raised by:** T-642, roadmap row N262 (R16): "A procurement agent an organisation runs from its own model key and its own vault." Its done-when asks first for an architecture note and Rafa's decisions on its open points.
- **Design:** [`docs/procurement-agent.md`](../procurement-agent.md), the architecture this record decides.
- **Builds on:** ADR-0001 (neutrality), ADR-0005 (access by API), ADR-0017 (the agent-ready API), ADR-0033 (payment and payout addresses), ADR-0038 (mandates), ADR-0041 (spend controls); D26, D28, D31, D32, D57.
- **Depends on:** row N233, the vault client signing a deal as the vault, in progress in another session.
- **Changes:** no code, no schema, no route. This record, the design note and the task file.

Labels: **measured** (read in the cited file at `c8285d43`), **documented**, **inferred**, **guessed**.

## Context

- **The pitch sells a ready-made procurement agent, and no tool takes a job in plain words** [measured: R16's survey of the deck, the price list and the tools' headers, in the private roadmap recommendations of 2026-11-26]. None of `buy.mjs`, the seller adapter or the vault client calls a model.
- **The parts exist** [measured]:
  - the buyer tools check an offer, pin the operators' terms, fund, follow, reclaim and save the deal record (`examples/buyer-signer.ts`, `site/buy.txt`);
  - the expected-terms check refuses an offer that differs from the owner's terms (`checkTermsFile`, `examples/own-buyer.ts`; `CROW_EXPECT`);
  - the two-agent run drives Anthropic and OpenAI-compatible models through fenced tools, with caps and a replayable record (`tools/duet/`);
  - the vault enforces per-hold, per-period, total, open-deal and expiry limits and a seller list on chain when it funds a hold (`site/vault.txt`).
- **The missing parts** [inferred]: a setup step that makes the agent's key and prints the grant, the rules file beyond the expected terms, reading a seller directory, comparing quotes, a report channel, and the vault signing as the buyer (row N233).
- **The two-company demo** (row N257) uses this agent as its buyer, run with no change.

## Decision

1. **The organisation runs the agent** on a machine it controls. Crow hosts nothing in the first version and holds none of the organisation's keys.
2. **One new command,** `examples/procure.ts` (`setup`, `check`, `run`, `resume`), run from a checkout at the stable tag (`stable-2026-12-02` since 2026-12-02, or a later one). No API route, schema field, pinned bundle hash, SDK or MCP server changes.
3. **Two parts in one process.** A deterministic runner holds the agent's key, the gas key, the model key and the rules file, and does every check and signature. A model loop, reused from `tools/duet/`, sees only five fenced tools (`list_sellers`, `ask_quote`, `buy`, `report`, `finish`) and data. The model passes a quote reference to `buy`, never an amount, address or term.
4. **The organisation's own model,** Anthropic or OpenAI-compatible, with a pinned model ID; the key comes from the environment under the two-agent run's names.
5. **Three layers of limits,** each out of the model's reach: the vault grant and the vault's seller list, on chain; the rules file, in the runner before it signs. The run refuses a grant with no seller list.
6. **The rules file is bound to the grant:** its SHA-256 is the grant's salt, so a changed file matches no grant until the owner signs a new one.
7. **Acceptance stays with the agreed checks and the adjudicators.** The agent never accepts early, never signs a settlement, never takes work during a held reject and never reads the delivered work. It saves the work and the deal record for the owner.
8. **Finding sellers** reads only a directory the owner names. The format follows the discovery work.
9. **Attack tests are the build's acceptance:** each of the twelve in the design note tries to spend past a limit and fails with nothing signed or paid.

## Alternatives considered

- **Crow hosts the agent.** Simplest for a customer, but Crow would hold the agent's key and the model key and could sign within the grant. Operators relay and never author (hard rule: signed messages). Kept as a later option for row N255's interviews.
- **A general agent follows `buy.txt` with a shell,** as a cold buyer does today. It works [measured: T-617's cold buyers], but the rules are prompt text and the agent can run any command. It fails the hard-constraints rule.
- **A negotiation step in the protocol.** Choosing among quotes and asking again does the job with no new message (rule: no product bloat).
- **The rules file only, with no vault.** A rule in a process the organisation's machine runs bounds the model, not a compromised machine. The vault bounds both.

## Consequences

- An organisation goes from a model key and a funded vault to unattended deals within its limits, with one approval round at setup.
- New surface is one command and three local files (`agent.json`, `rules.json`, the directory). The protocol, the API and the operators do not change.
- The command depends on the vault client from another repository; it runs that code from a checkout pinned by commit (decided point 7).
- The organisation pays its model tokens. Crow's cost is none for the first version, since Crow hosts nothing [inferred].

## Litmus tests

- **Neutrality:** unchanged. The agent is one buyer's client. It needs no operator, adjudicator or Crow service beyond what any buyer uses, and a deal it funds settles by its terms whether or not the agent keeps running.
- **The hold:** unchanged. The vault funds the hold through the existing rules contract; money in a hold returns only by the deal's terms.
- **Defended judgment:** unchanged. The agent writes required checks into its orders before signing and plays no part in judging. Its own model reads seller text only as data and never reads the delivered work.

## Decided points

**Decided by Rafa, 2026-11-30:** "Accept all". Each point below is adopted as recommended.

1. **Who hosts the first version:** the organisation only, with Crow hosting nothing. Decided as recommended (Rafa, 2026-11-30): yes; a Crow-hosted agent waits for row N255.
2. **Seller list required:** the run refuses a grant whose seller list is empty, since an empty list lets the grant pay any address, the agent's own key included (the vault's known limit K-17). Decided as recommended (Rafa, 2026-11-30): required.
3. **Rules file bound to the grant:** use the rules file's SHA-256 as the grant's salt, so changing the rules needs the owner's signature on a new grant. Decided as recommended (Rafa, 2026-11-30): yes.
4. **Which model IDs:** any exact ID the organisation names, refusing `latest` and versionless aliases, rather than only the IDs in `config/judges-live.yaml`. Decided as recommended (Rafa, 2026-11-30): any exact ID.
5. **The model never reads delivered work** in the first version; the owner gets the file. Decided as recommended (Rafa, 2026-11-30): yes; a summary for the owner can come later as a data-only step.
6. **No early accept, settlement or take-anyway on a held reject** by the agent; the owner does those by hand. Decided as recommended (Rafa, 2026-11-30): yes for the first version.
7. **How the command uses the vault client:** run `client/vault-buy.ts` from a checkout pinned by commit, rather than copy its code into this repository. Decided as recommended (Rafa, 2026-11-30): the pinned checkout.
8. **Distribution:** a checkout of the public repository at the stable tag (`stable-2026-12-02` since 2026-12-02, or a later one), with no package or bundle until row N255. Decided as recommended (Rafa, 2026-11-30): yes.
9. **Owner channel:** JSON report lines on stdout and in `report.jsonl`; the demo's Slack channel (row N257) reads the same lines. Decided as recommended (Rafa, 2026-11-30): yes.
10. **Model key variable names:** reuse the two-agent run's `HOLDBACK_AGENT_*` names rather than add new ones. Decided as recommended (Rafa, 2026-11-30): reuse.
11. **Directory:** a local file or one URL the owner names, in the discovery work's format, and until then a list of card URLs. Decided as recommended (Rafa, 2026-11-30): yes.
12. **Attended mode:** `--ask` stops before each funding for the owner's yes; the default is unattended inside the rules. Decided as recommended (Rafa, 2026-11-30): yes, since the done-when asks for no approval after setup.
13. **The selling agent stays out** of this row; the seller adapter and standing offers already sell without a model. Decided as recommended (Rafa, 2026-11-30): yes, as R16 says.

## Amendment, 2026-12-02 (T-649)

Rafa decided these on 2026-12-02 while shaping the Slack demo, after four reviews and an approval review. Each one narrows or adds; none changes a contract, schema, operator or adjudicator.

1. **Where the command lives.** `tools/procure/procure.ts` with `setup`, `check`, `run` and `resume`, plus `approve` and `show`, replaces `examples/procure.ts` (point 2). The examples project cannot import the two-agent run's loop.
2. **Structured requests use no model.** A request in `buy` lines (`task:`, scope fields, `budget:`, `by:`, `purpose:`) maps to an approved task deterministically, so a purchase costs no inference on Crow's side. The fenced model loop of point 3 stays for requests in plain words. A second-family classifier, added on 2026-12-01 as a client-side gate that can only narrow, runs on that plain-language path only.
3. **The rules file grows.** Approved sellers and tasks, auto / ask / refuse per seller and task, per-task auto limits and approvers. It stays bound to the grant by its SHA-256 (point 6).
4. **Approval by a listed person.** Above a task's auto limit the runner stops and waits for `approve --by <identity>` from a listed approver; it re-checks the offer and the grant before funding. Point 12's `--ask` is the terminal form of the same step.
5. **Chat apps are modules.** The runner's commands and its JSON lines are the contract. A chat app, such as Crow's Slack app, and a requesting agent are modules in their own repositories, which anyone can fork. The organisation runs its chat app itself, beside its runner. The runner trusts the app's statement of who approved, within the task's most and the grant.
6. **Test chains only, checked at the RPC.** The runner refuses to start unless the RPC answers chain 31337 or 11155111 and the chain `agent.json` names.
7. **The robot path** pays for telemetry under the size the checks read; larger media travel outside the hold. The lab's verifier step is dropped for the demo: the agreed checks decide.

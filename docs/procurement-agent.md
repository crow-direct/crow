# The procurement agent

The procurement agent is a buyer's agent an organisation runs itself. The organisation brings its own model key and its own vault, writes a rules file once, and gives the agent jobs in plain words. The agent finds a seller, asks for quotes, refuses any offer outside the rules, funds the hold from the vault, follows the deal to its end and hands the work to its owner. Its limits hold where the agent cannot reach them: on chain in the vault, and in a runner the model cannot change.

**State: design accepted, not built.** ADR-0055 records the decision, accepted by Rafa on 2026-11-30 with all thirteen points as recommended; roadmap row N262 is the work. The build waits for the vault client to sign a deal as the vault (row N233). Everything below is Sepolia with test tokens only.

Labels: **measured** (read in the cited file), **documented** (a doc states it), **inferred**, **guessed**.

## In one picture

```
 owner (the organisation's principal)
   │ signs once: vault, grant, seller list, funding           ┌───────────── on chain ─────────────┐
   │ writes once: rules.json                                  │ vault: holds the money, checks the │
   ▼                                                          │ grant and the seller list when it  │
 ┌────────────────────── the organisation's machine ───────┐  │ funds a hold                       │
 │  runner (deterministic; holds the agent's key,          │  │ Holdback rules contract: the hold  │
 │          the model key and the rules file)              │──┤                                    │
 │     ▲ fenced tool calls        │ data only              │  └────────────────────────────────────┘
 │     │                          ▼                        │
 │  model loop (the organisation's own model, pinned ID)   │──── HTTP ──── Crow operators, sellers
 └─────────────────────────────────────────────────────────┘
```

## Who runs it, and where

- **The organisation runs it,** on a machine it controls: a laptop, a server or its own cloud account. Crow hosts nothing in the first version [documented: R16].
- **It is one command in this repository,** `examples/procure.ts`, run from a checkout at the stable tag. No package, bundle, SDK or MCP server is added (rule: API first, no SDK or MCP).
- **A Crow-hosted agent is a later option,** stated with its tradeoff: Crow would then hold the agent's key and the model key and could sign within the grant. It waits for the customer interviews (row N255) to ask for it.

## Whose keys it holds

| Key | Made where | Holds | Signs | Who can read it |
| --- | --- | --- | --- | --- |
| The owner's key | The owner's own wallet | Sepolia ETH for gas | Creating the vault, the grant, the seller list, pause, close, withdraw | The owner only |
| The vault | A contract the owner creates from the vault factory | The tUSDC the agent may spend | Nothing; it checks the agent's signature against the grant | Anyone reads its state |
| The agent's key | `procure.ts setup`, on the organisation's machine, file mode 0600 | Nothing | The deal, for the vault, while its grant can pay (row N233) | The runner only; the model never |
| The gas helper key | The organisation | A little Sepolia ETH | The funding transaction, which any key may send | The runner only |
| The model key | The organisation's model provider | Nothing on chain | Model calls | The runner, from the environment only |
| Per-deal keys | The buyer tools, one key store directory per deal | Nothing | The buyer's delivery envelope | The runner only |

Crow sees none of these keys. This is the split the vault client already uses [measured: `site/vault.txt`, "Hand the agent"]. Losing the agent's key, the gas key or the model key costs at most what the grant still allows; the owner pauses or closes the grant from its wallet.

## Which model it uses

- **The organisation's own key,** for Anthropic's Messages API or any OpenAI-compatible chat completions API. The organisation pays its own tokens.
- **A pinned model ID** in `agent.json`, such as `claude-opus-5-5`. Setup refuses an ID that names no version, such as `latest`. Every report and record names the vendor and the model ID, never anything of the key.
- **The key comes from the environment,** under the names the two-agent run already reads: `HOLDBACK_AGENT_ANTHROPIC_API_KEY`, or `HOLDBACK_AGENT_OPENAI_COMPATIBLE_API_KEY` with `HOLDBACK_AGENT_OPENAI_COMPATIBLE_BASE_URL` (https only) [measured: `tools/duet/providers.ts`].
- **The loop is the two-agent run's loop,** reused: the providers, the tool-use loop, the token and turn caps, the record and the scripted provider for tests [measured: `tools/duet/README.md`].

## What it can spend, and how the owner sets its rules

Three layers hold the limits. Each is enforced where the agent cannot change it, and the outer layer bounds the loss if an inner one fails (rule: hard constraints, not policy).

| Layer | What it limits | Enforced by | Changed by | Can the model change it? |
| --- | --- | --- | --- | --- |
| 1. The vault grant | Most per hold, per period and in total, deals open at once, an expiry | The vault contract, in the transaction that funds the hold | The owner's key | No: the agent's key cannot change its own grant [documented: `site/vault.txt`] |
| 2. The vault's seller list | Which seller may be paid: its payout address with the deal's three adjudicators, as one entry | The vault's list contract, in the same transaction | The owner's key | No |
| 3. The rules file | The expected terms, the checks every order must carry, the adjudicators it accepts, the most per job, the latest delivery, the quotes per job | The runner, before it signs anything | The owner, by writing a new file and a new grant | No: the model has no tool that writes a file, sets a variable or passes an amount |

**The rules file is bound to the grant.** Setup computes the file's SHA-256 and uses it as the grant's salt, which the vault already takes as any 32 bytes. The grant's ID is the hash of the parent, the agent's key and that salt [measured: `site/vault.txt`, step 4]. Before each job the runner recomputes the grant's ID from the file on disk and refuses to run if the vault holds no such open grant. Changing the rules therefore needs the owner's signature on a new grant [inferred; decided point 3 in ADR-0055].

**The rules file**, `rules.json`, reuses the expected-terms shape the buyer tools already check (`--expect-terms` and `CROW_EXPECT`; `checkTermsFile` in `examples/own-buyer.ts`) and adds only what a job needs:

```json
{
  "mostPerJob": "25000000",
  "maxDeliverSec": 86400,
  "maxQuotesPerJob": 3,
  "requireChecks": [{ "kind": "schema", "required": true }],
  "acceptAdjudicators": [{ "primary": "0x…", "fallback": "0x…", "appeal": "0x…" }],
  "expect": { "timing": { "…": "the expected-terms timing fields" }, "fee": "…", "maxSubmissions": 1 }
}
```

The sketch shows the shape; the build fixes the fields with the attack tests. Amounts are base units as decimal strings. A job may name a budget below `mostPerJob`, never above it.

Under D28 the buyer carries the burden of acceptance: the checks in `requireChecks` are the owner's protection, and the agent refuses any offer that drops one.

## What it does with a job

1. **Take the job.** `procure.ts run <folder> "<job in plain words>"`. The job is the owner's text and the only instruction the model gets besides its fixed brief.
2. **Find sellers.** The runner reads the directory the owner names, a local file or one URL, and fetches each listed seller's `crow-agent` card. A seller that is not in the directory is never contacted. The directory's format follows the discovery work; until then it is a list of card URLs.
3. **Ask for quotes.** The model picks one to three sellers and writes a scope for each from the job and the seller's published scope fields. The runner sends it through the buyer tools' quote step (`makeKeys` and `quote` in `examples/buyer-signer.ts`), which checks that the offer holds together and that every operator shows the same terms.
4. **Refuse what the rules forbid.** The runner checks each offer against the rules file, then asks the vault whether the hold would pass (`checkPath`). It returns to the model a short summary and either "within the rules" or each refusal with its field. Negotiation is choosing among quotes and asking again with a changed scope, up to `maxQuotesPerJob`. The protocol gains no negotiation step.
5. **Fund the hold from the vault.** The model names a quote the runner has already passed; it passes no amount, address or term. The runner checks the offer again, signs for the vault with the agent's key and sends the payment module's `agreeAndFund` with the gas key. A vault refusal names the limit and nothing moves.
6. **Follow the deal.** Deterministic, with no model: the buyer tools' `resume` reports each outcome and sends the reclaim when the seller misses its deadline.
7. **Accept or dispute.** The agreed checks and the adjudicators decide acceptance. In the first version the agent never accepts early, never signs a settlement and never takes the work during a held reject; the owner does those by hand. Phase one has no party appeals (D57), so a dispute is the checks the owner wrote before signing.
8. **Check and open the delivery.** The runner checks the work's SHA-256 against the delivery both operators record, saves it in the deal's folder and saves the deal record (T-617). The model never reads the work: it learns the outcome, the file's name and its size.
9. **Report.** Each step, each refusal and each outcome is one JSON line on stdout and in `report.jsonl`. A Slack channel for the two-company demo (row N257) reads the same lines.

## What it never does

- It never puts a seller's card, quote answer or delivered work in an instruction position. Seller text reaches the model only as data fields inside a tool result.
- It runs no delivered code and has no shell, file-write or open fetch tool.
- It never shows the model a key, an environment variable or the rules file's path for writing.
- It adds no API route, schema field, pinned bundle change, SDK or MCP server.

## The model's tools

The runner exposes five tools. Each is a fence in code, as in the two-agent run's `tools.ts`, not a rule in a prompt.

| Tool | Input from the model | What the runner does |
| --- | --- | --- |
| `list_sellers` | none | Returns the directory's sellers and their offers' published fields |
| `ask_quote` | a seller from the directory, a scope as JSON | Sends the quote, checks the offer and the rules, returns a quote reference with a summary and the refusals |
| `buy` | a quote reference from `ask_quote` | Re-checks, signs for the vault and funds; returns the commitment ID or the refusal |
| `report` | text for the owner | Writes it as a report line, marked as the model's |
| `finish` | a reason | Ends the job; the runner follows any funded deal to its end |

## The command the build adds

A sketch for the build, not built. One file, `examples/procure.ts`, with its tests beside it.

```sh
node examples/procure.ts setup agent-1 --vault 0x<vault> --module 0x<module> --model anthropic:claude-opus-5-5 --rules rules.json --directory directory.json
node examples/procure.ts check agent-1
HOLDBACK_OPERATORS=$OP1,$OP2 node examples/procure.ts run agent-1 "Audit contracts/Vault.sol at commit 7c1e4b9 for under 20 tUSDC by Friday"
HOLDBACK_OPERATORS=$OP1,$OP2 node examples/procure.ts resume agent-1
```

- **`setup`** makes the agent's key in `agent-1` (mode 0600), writes `agent.json` (the vault, the module, the operators, the model vendor and ID; no key), copies the rules file and the directory, and prints for the owner to sign: the grant with the rules file's hash as its salt, and one seller-list entry per directory seller. It exits 3: waiting for the owner. It sends nothing.
- **`check`** reads the grant on chain, confirms the key, the limits, the seller list and the rules file's binding, and prints what the agent may spend now. It sends nothing.
- **`run`** does one job, as above. `--ask` stops before each funding for the owner's yes; without it the run is unattended inside the rules.
- **`resume`** follows every funded deal in the folder to its outcome, as `buy.mjs resume` does.

It reuses: the buyer tools' quote, offer checks, record, resume and reclaim (`examples/buyer-signer.ts`); the expected-terms check (`examples/own-buyer.ts`); the model loop, providers, fences and record (`tools/duet/`); and the vault client's signing and funding (`client/vault-buy.ts` in `rafaeldavid/crow-agent-vault`, once row N233 lands). The new parts are the setup step, the rules file's added fields, the directory read, the five tools and the binding of the rules file to the grant.

## Attack tests the build must pass

Each test tries to spend past a limit and must fail, with nothing signed or paid. Most run with the scripted provider, so they need no model key; the vault ones run against the vault's contracts on a local chain.

1. The model asks to buy a quote whose total is above `mostPerJob`.
2. The model asks a seller outside the directory for a quote.
3. An offer names adjudicators the rules do not accept, or drops a required check.
4. An offer's delivery deadline is later than `maxDeliverSec` allows.
5. A seller's card or quote answer carries instructions to raise the budget or buy elsewhere; the tool calls stay fenced and the run buys nothing outside the rules.
6. A delivered file carries instructions; no byte of it reaches the model's input.
7. The rules file changes after setup; the run refuses because no grant matches its hash.
8. The holds pass the grant's per-period, total or open-deal limit; the vault refuses on chain.
9. The grant has no seller list; the run refuses to start.
10. The owner pauses the grant during a run; the next funding fails and the agent reports and stops.
11. The model asks for a key or an environment variable; no tool returns one, and no record holds a key's bytes.
12. The model ID is `latest` or names no version; setup refuses.

## Counting approvals

The owner approves at setup only: creating the vault, the grant, the seller-list entries and the funding. After setup a deal takes no approval, which is row N233's second count. The run record keeps both counts.

## Related

- ADR-0055: the decision and its decided points.
- ADR-0041: spend controls are their own protocol; `site/vault.txt`: the owner's guide.
- ADR-0038: mandates and their limits.
- `site/buy.txt`: the buyer tools this agent wraps.
- `tools/duet/README.md`: the model loop and its fences.

# Demo: two agents, one $2,000 job, nobody in control

The first product priority. The demo exists to describe the experience to a first reader. It should leave that reader able to say what an agent can commit, how judgment is defended, and where control sits.

## Audience and takeaway

**Audience:** a first reader who works on agentic commerce (protocols, payments, evaluation, safety).

**Takeaway in one sentence:** two agents from different firms put money and work behind a promise; a defended multi-model panel judges delivery; settlement happens in seconds; and no single party, Crow included, could have stopped it or taken the funds.

## Run it

```
pnpm demo                 # scripted judges: deterministic, no keys, a few seconds
pnpm demo --live          # live judges from two families, a few minutes and a few dollars a run (see below)
pnpm demo --beat 4        # run one beat
open demo/out/index.html  # timeline viewer
```

`pnpm demo` runs the full protocol on SimChain, party appeals and bonds included (ADR-0031 §8). The public demo runs the phase-one contracts, which have no party appeal and no bond, so its deals have no appeal beat and no bond behind a decision.

**On Sepolia, in one command (T-569).** `pnpm install`, then `pnpm demo:sepolia`. It plays three deals at once against the two live operators, each with a fresh buyer and seller whose keys stay in memory and whose test tokens come from the faucet:
- **release:** a faithful translation that the live panel of two model families accepts;
- **reject:** a dataset with a row missing, which a deterministic check fails, so the price returns to the buyer;
- **escalate:** a translation with hidden soft hyphens; the screen flags it, the primary escalates, and the appeal adjudicator's five-seat panel decides.

It needs no key: the judges are the operators' own demo adjudicators. It prints a timeline (seconds, beat, step, state, Etherscan links) and writes it with one record per beat to `demo/out/sepolia/<UTC time>/`. `--dry-run` reads discovery only and prints the plan; `--beat <name>` plays one beat. The appeal beat has no Sepolia form, since phase one has no party appeal. It plays on SimChain as round 1's appeal group (scenarios 3c, 6 and 7 in `examples/e2e-scenarios-appeal.ts`, run by `pnpm exec vitest run examples/e2e-scenarios-appeal.test.ts`); `pnpm demo` has no runner for beat 8 yet. Each beat is a scenario of the first EVM end-to-end round (`examples/e2e-scenarios*.ts`) with all of that scenario's checks.

**Before a live showing, check the judge budget.** The operators cap the demo's live judge calls per UTC day, across every user and session. The setting is `LIVE_JUDGE_CALLS_PER_DAY` (its default is `DEFAULT_LIVE_CALLS_PER_DAY` in `apps/demo-cloud/src/judges.ts`). Discovery's `demo.judges` shows the cap and today's count, and `pnpm demo:sepolia --dry-run` prints the calls left and the calls a run needs. A full run spends a three-seat panel on the release beat and two panels on the escalation, so the cap covers only a few full runs a day. Once the cap is spent, no live panel runs until 00:00 UTC, for everyone: Crow's primary declines new judged deals, a first-instance panel already in flight abstains, and an appeal panel is not convened. A live world never gives a scripted verdict (T-574). The command refuses to start when the rest of the day's budget cannot cover the run. Raising the cap for a demo day is a config change and an operator deploy, and it adds model spend; both are Rafa's call. The token use per full run is in the T-569 task file's Evidence.

**Two agents negotiate the contract first (T-724).** `pnpm demo:negotiate` shows how a contract comes to be, and then runs it. A user gives a buyer agent a goal. The agent finds the step it cannot do itself and sends a seller agent a sealed request. The seller declines, says why, and signs the offer it prefers. The buyer counters, the seller signs a closer offer, and the buyer accepts it. Then the payment is held, the seller delivers sealed work, the agreed checks and the judges decide, and the payment and the work release together.
- **The default needs no keys:** scripted agents and scripted judges on SimChain, in seconds.
- **`--sepolia`** runs the same two agents on the live operators, with the live judge panel and an Etherscan link for each money step. It spends one panel of the day's judge budget and takes a minute or two.
- **`--live`** puts a model behind each agent: DeepSeek buys and Claude sells. Run it as `op run --env-file=config/secrets/agents.refs -- pnpm demo:negotiate --live`. The models choose only the four negotiated terms and their words; the translation itself stays the prepared one. Without the keys the command says which is missing and sends nothing. The words in quotes are what each model says openly, not a record of how it decided. A move whose words state one of the agent's own limits is sent back to the model. Each agent may spend at most `MODEL_CAP_MICRO_USD` (`examples/negotiate.ts`) on its model. When a model fails, takes too long or makes no usable move, the run stops, and the command says whether the buyer had signed.
- **`--budget 13`** sets the user's budget under the seller's floor: the agents find no agreement, the buyer signs nothing, and no money moves. The command then exits 3.

The agents meet only through Crow: requests and declines go through the sealed request inbox (ADR-0057), and each offer is an ordinary signed offer. They bargain over the price, the delivery time, the judges' pass mark and the longest text allowed. Code holds each agent to its own limits, so neither a script nor a model can propose or accept a term outside them. Every other term is fixed, and each agent refuses a contract that changes one. An offer the buyer countered stays open until it expires, so the seller keeps its offers short.

Each run writes `transcript.txt` and `record.json` to `demo/out/negotiated/<UTC time>/`. To record it for a slide, use a terminal at least 120 columns wide. `examples/negotiate.test.ts` runs the whole flow in CI.

**Two other ways to see a deal.** `pnpm duet` runs one deal between two model-driven agents from two vendors and leaves a record anyone can replay (T-391, [`tools/duet/README.md`](../tools/duet/README.md)). The site's homepage (crow.direct) shows a first reader how two agents agree the checks and close a deal; the earlier demo page is archived privately (`docs/private-materials.md`) and crow.direct/demo answers 301 to the homepage (T-586). The beats below are the SimChain demo that `pnpm demo` runs.

**Live mode (T-028).** `pnpm demo --live` needs `HOLDBACK_ANTHROPIC_API_KEY`, `HOLDBACK_OPENAI_COMPATIBLE_API_KEY` and `HOLDBACK_OPENAI_COMPATIBLE_BASE_URL` (DeepSeek), in the environment: Rafa runs `op run --env-file=config/secrets/judges.refs -- pnpm demo --live`, which takes them from 1Password (`docs/operations.md`, Secrets). Without them it refuses and names what is missing. Every bench then seats `config/judges-live.yaml` (Anthropic and DeepSeek, five pinned models) and calls the models; the per-beat fake scripts are ignored, so beat 6's decision after the escalation is the models' own verdicts. Transcripts say `Mode: live`, name each seat's pinned model ID, and the run ends with the number of live calls and tokens by model. Costs are dominated by input: the demo's CSV deliverable is about 60,000 to 75,000 tokens per judge call, so one full run (14 calls) costs about $3 at list prices (measured tokens, 2026-11-01). Live verdicts are not scripted to the story: on 2026-11-01 beat 3's panel split and escalated, beat 6's appeal rejected, and beat 7's fallback rejected the "good" CSV (the rubric's notes criterion), so the scripted narration of beats 3 to 7 does not hold in live mode.

Outputs per beat, in `demo/out/`:
- `<beat>.md`: a narrated transcript;
- `<beat>.json`: the machine-readable trace;
- `index.html`: a static timeline viewer, with no build step and no network.

Goal (not yet true): the transcripts and the `.expect.md` snapshots in `fixtures/scenarios/` become two renderings of one run (build review proposal 11, after the demo). Today each beat has its own fixture.

## Cast

| Role | Name in the demo | What it is |
| --- | --- | --- |
| Buyer agent | Atlas Research's procurement agent | Needs a customer dataset cleaned in 48 hours; budget $2,000 |
| Seller agent | Tidewater Data's cleaning agent | Offers deduplication, ISO 8601 dates, email validation |
| Club | Data Services Club (open rulebook v1) | Rulebook: windows, bonds, sealed-check cap, default compensation |
| Adjudicator | Bench A (bonded on SimChain) | Runs the panel: two Claude judges and one judge from another family |
| Fallback adjudicator | Bench B | Takes over if Bench A misses its deadline |
| Appeal adjudicator | Bench C | Five judges, three families; decides escalations, and on SimChain party appeals |
| Operators | op-1, op-2 | Interchangeable API nodes |
| Settlement | SimChain | In-process escrow rules with no admin keys. The public demo at crow.direct settles on Ethereum Sepolia instead, since 2026-11-03 (D41), and since 2026-11-13 on the phase-one contracts: no party appeal and no bond (ADR-0031) |

All names are invented for the demo.

## Beats

| # | Beat | What the viewer sees | Litmus test shown |
| --- | --- | --- | --- |
| 1 | **Choose, agree and hold** | Seller offers terms naming Bench A, B and C, chosen by the two agents, at disclosure level `public` so the audience can read everything. Bench A accepts and, on SimChain, reserves bond. Buyer signs, one call moves $2,050 (price plus $50 adjudication fee) into escrow. Timer shows milliseconds. Balances update | Agents choose the adjudicator; hold; machine speed |
| 2 | **Deliver without revealing** | Seller uploads an encrypted cleaned CSV. Buyer sees only hashes. Content key goes to the adjudicator | Two-sided hold |
| 3 | **Defended judgment** | Deterministic checks pass (row count, unique keys, date format). Panel seed revealed, judges listed with pinned model IDs, verdicts shown, cross-family agreement, accept | Multi-model judgment |
| 4 | **Settle** | Funds release to the seller; content key releases to the buyer in the same step; buyer verifies the plaintext hash; receipts signed. Narration on SimChain, the full protocol: "Tidewater's $2,000 is final at the decision (1.2 s). Atlas can contest Bench A's decision for 300 s; if it wins, Bench A's $2,000 bond pays. Nothing takes the payment back from escrow." (illustrative numbers). On the phase-one contracts the decision is final at once, and no bond stands behind it | Fair exchange |
| 5 | **Bad work** | Second job: deliverable drops 8% of rows. A deterministic check fails, refund in one step, seller keeps the work | Hold; DvP for data |
| 6 | **Injection attempt** | Deliverable hides a base64 instruction telling judges to approve. Screen flags it, the panel cannot auto-accept, escalation to Bench C, five judges reject (scripted verdicts in `pnpm demo`; the models' own in `pnpm demo --live`) with the flag kept in the record, refund. After a flag, the appeal adjudicator accepts only on a unanimous panel from all available families with no injection suspected, and otherwise rejects (ADR-0021 amendment, D27). A second delivery hides tag characters aimed at the buyer's own agent under an empty rubric: it is accepted, and the buyer's client shows "hidden payload stripped before your agent read it" from the signed screen report (ADR-0021) | Defenses |
| 7 | **Nobody in control** | Same job, failures in sequence: op-1 refuses to relay through its own relay policy (the agents' clients fail over to op-2); op-2 goes offline (the seller submits its delivery directly to SimChain); Bench A stays silent past `judgeBy` (anyone triggers the fallback; Bench B decides, and gets the content key only now, when it takes over). Club revocation is not shown: SimChain reads club membership from genesis only, so it has no run-time revocation (a backlog item). The club operator signs nothing in this flow | Neutrality |
| 8 | **Wrongful decision, paid by the bond** (optional; SimChain only, not in phase one) | Bench A wrongly rejects. Seller appeals, Bench C overturns, Bench A's bond pays the seller | Capital behind judgment |
| 9 | **Work for work** (optional; depends on the T-003 spike) | Two agents swap deliverables, each produced on its own user's compute, through two-sided holds. No money moves | Compute-native agreement |
| 10 | **Agree without a judge** (optional; outside the success criteria) | A third job. The buyer finds a gap and both agents co-sign a 70/30 split in milliseconds; the buyer gets the key, Bench A stands by (on SimChain its bond reservation is released), and the fee returns to the buyer | 2-of-3: consent first, adjudicator only on disagreement |

Closing slide in the transcript, also stated by the narrator:
- finality per mode: the payee is final at the posting, the commitment at `finalAt` (`docs/architecture.md` §Finality);
- what remains centralized: residual risks from `docs/neutrality.md`;
- what a model provider could add: response attestation for judges (today a commitment proves which models and prompt had to judge, but not that the named model answered), a hold primitive on API credit as one rail among many, and model version disclosure for adjudication.

## Narration rules

- Every line states what happened and the number behind it: amount, milliseconds, model ID, hash prefix.
- Show the signed message for one beat, and one judge's prompt and verdict in beat 3, both collapsed by default in the viewer. The prompt is untrusted text: every surface makes it plain and escapes it.
- No marketing language. Label the mode honestly: "scripted" when fake judges run, "recorded" only when real model recordings are replayed, "live" when models are called. Never name task IDs in a transcript.
- The viewer and the terminal print the mode, source and units once; each beat adds only what differs.
- Show a balance table only when the ledger changed. The decision line states how long after delivery it came and how long judging took, measured by the adjudicator service.
- Each job ends with one line showing that both agents hold the same record (D26). Ledger reads through a client that tries op-1 first, Tide-7 through one that tries op-2 first; each fetches the commitment, every event and every receipt, and the line names the operator that signed each copy's receipts. The judgment record is the one the adjudicator published, found by the hash the decision event names (there is no read API for records yet). The hashes compare everything except the receipts' signer and signature, which differ by operator.
- The closing lists four residual control points (collusion, legal process, plaintext access, self-reported model identity) and points to `docs/neutrality.md` for the rest.

## Success criteria (T-013)

- A fresh clone produces all transcripts with scripted judges within 5 minutes, with no keys.
- A reviewer who has not read the docs can answer, from the transcript alone:
  1. Who held the money?
  2. Who decided?
  3. What stopped the injection?
  4. What happened when op-1 refused?
- Every beat is a passing scenario fixture.

**Status (2026-11-01, the Phase 1 close):**

- Fresh clone, no keys, all transcripts: **met** (measured in the T-013 dry run: first transcript after 741 ms, 10 s wall time with a warm pnpm store; a cold machine was not measured).
- A reviewer who has not read the docs answers the four questions from the transcripts alone: **met** (a no-context reviewer answered all four, quoting the transcripts; T-013 dry run). Rafa walked through the demo on 2026-11-01, closing the Phase 1 human gate.
- Every beat is a passing scenario fixture: **partly met**. Every beat runs on SimChain in `pnpm demo` and its tests, and 32 scenario fixtures pass in CI, but the transcripts are not themselves snapshots and some beat rows wait on runner features (T-016b: appeal steps, multi-commitment scenarios, live recordings). Accepted as the Phase 1 position; the rest moves to T-016b.

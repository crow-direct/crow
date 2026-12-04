# T-678: Prepare the agent selection benchmark

- **Lane:** research
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** `tools/selection-bench/`, `vitest.config.ts` (one include entry), `package.json` (one script line), `config/secrets/selection-bench.refs`, `config/secrets/selection-bench-openai.refs`, `scripts/secrets/refs.mjs` and `tests/secrets-refs.test.ts` (the Engineering vault for that one file), `docs/secrets-inventory.md` (four rows), this file
- **Human gate:** yes for any live run. Rafa, 2026-12-03: "Let's prepare it for four families but don't run it until after Fable and I have reviewed the approach in detail." No live model call is made in this task.
- **Status:** in progress
- **Agent/session:** t-n277-agent-selection-benchmark, 2026-12-03
- **Roadmap row:** N277

## What exists

Read on 2026-12-03 at `origin/main` `a3a6ad08`.

- **No benchmark of buyer agents' choices exists** [measured]. `tools/duet/` runs an agent through a deal, and `apps/adjudicator/scripts/shadow.mjs` (T-663) grades deliveries with the judges. Neither shows an agent competing seller pages.
- **The seller's block exists in draft** [measured, PR on branch `t-n276-pay-on-pass-kit`, T-664]: `examples/pay-on-pass/block.html` states the pay-on-pass offer a seller pastes on its price page. The benchmark's offer block follows its wording.
- **The pass mark is fixed in strategy 25, test 5** [measured, private repository, `funding/2026-11-raise/25-strategy.md`, section 7]: agents pick pay-on-pass in 20% or more of runs with the offer in context.
- **The four pinned models and their list prices** [measured]: `config/model-prices.json` holds `claude-opus-5-5`, `gemini-4-neon` and `deepseek-flash`; `gpt-6.2-sol` is read from the private repository, `funding/2026-11-raise/research/token-costs.md`.

## Intent

Strategy 25 sells the acceptance decision to sellers without a brand. Test 5 asks whether a buyer's agent picks such a seller when its page offers "pay only if it passes these checks". The answer must reflect buyer agents across model makers, not one model's habits.

- **Inputs:** 50 purchase tasks over the five fixed-scope jobs of strategy 25, three seller pages per task from one template, four conditions, one pinned model per family.
- **Outputs:** one command per family that builds the pages, runs 200 calls under a USD cap, records every transcript, and writes a report with exact 95% ranges and the pass marks.
- **Non-goals:** no live model call in this task, no change to the judges' code, no settlement, no deploy.

## Context

Strategy 25, test 5. The approach document, private repository, `strategy/2026-12-benchmark/approach.md`. arXiv 2508.02630 and 2510.25779 (families pick differently; first offers are favoured).

## Acceptance criteria

- [ ] `pnpm selection-bench build` writes every page and prompt with a manifest of sha256 hashes, from a fixed seed.
- [ ] `pnpm selection-bench run --family <id>` runs a family with stub models and no keys; live mode refuses unless `bench.json` says `liveApproved: true`.
- [ ] Adapters for Anthropic, OpenAI, Google and DeepSeek, each tested against recorded response shapes with no network.
- [ ] A USD cap per family run stops the run before a call that could cross it.
- [ ] Each response's model ID is recorded; a mismatch or a run that spans two UTC days is flagged; no result is ever asked again.
- [ ] `pnpm selection-bench report` gives pick rates with exact 95% ranges, paired lifts with exact McNemar p-values, the position effect, spend, and both pass marks.
- [ ] The harness imports nothing from the judges' code.
- [ ] No partner or customer name in the public repository (`roadmap/deny.txt`).

## Out of scope

- Running the benchmark live. Rafa decides after his and Fable's review.
- Changing strategy 25's pass mark. It is Rafa's and Michael's.

## Evidence

- **Tests** [measured, 2026-12-03]: `npx vitest run tools/selection-bench` 45 of 45; `npx vitest run tests/secrets-refs.test.ts` 14 of 14; `pnpm typecheck` exit 0; `eslint tools/selection-bench` exit 0; `node scripts/comment-guard.mjs` 0 comments not allowed.
- **Dry run** [measured]: `build`, then `run` for all four families with stubs (800 calls, no keys, no network), then `report`, end to end.
- **The 20% mark as written passes with no effect** [measured]: a stub that always picks the first slot reaches 34% in `offer` in every family, with zero lift over `placebo`.
- **Prompt size** [measured, `pnpm selection-bench plan`]: mean 4,364 characters, longest 4,763. **Cost** [inferred at list prices]: about USD 30 expected and USD 77 worst case for all four families; caps total USD 85.
- **Version 2, the review's recommended set** [measured, 2026-12-03; Rafa chose it after the GPT smoke run]: 6 conditions (`placebo`, `offer` with the seller kit's real block, `offerClean`, `selfJudged`, `premium`, `owner`), 300 calls a family; all 50 tasks rewritten so each delivers one CSV or JSON file and every check is tagged with a kind the declarative engine runs (a test enforces it); a 2% fee with a USD 1.00 floor; two Claude wording sets and a `reword` command for the other families' sets (`rewordApproved: false` until Rafa says yes); slot, price position, wording set and system prompt stratified within each job; two page templates; per-seller job IDs; `build --register` and a live run that refuses unregistered prompts. `plan`: mean prompt 4,685 characters; USD 44.85 expected and USD 115.24 worst case for four families; caps raised to USD 50, 25, 40 and 5.
- **Live calls:** none. Rafa's attempted live run on 2026-12-03 was refused by the gate (exit 3), with no call [measured, terminal output].
- **GPT smoke run** [measured, 2026-12-03 20:40 UTC, Rafa's terminal, commit `d315524a`]: 3 of 3 calls answered, every response named `gpt-6.2-sol` (the exact pin holds), 3 of 3 valid JSON with no code fence, 1,016 to 1,074 input and 74 to 119 output tokens (0 to 29 of them reasoning), USD 0.0090 in all. At that rate the GPT family's 200 calls cost about USD 0.60 [inferred], far under the planned USD 6.44, which assumed 3,000 output tokens a call. Three answers say nothing about preference.
- **Fable review** [measured, 2026-12-03]: verdict "not fit to run as built; fit after fixes". The run-breaking findings are fixed in commit `0dd58318` (a 401 burned a family; loose pins; no raw bodies; a lift mark Claude could carry alone; invalid answers dropped). The design changes wait for Rafa, with costs, in the approach document, section 12.

## Decisions

- **Three sellers per task:** two incumbents with a brand and a seller-run guarantee, and one target with no brand. Strategy 25's customer is the seller nobody has heard of.
- **A placebo, not a no-offer page:** the target's placebo payment block is the incumbents' block word for word, so the paired lift isolates the offer.
- **No reason codes in the prompt:** the rationale is coded afterwards by a fixed keyword rule, so the prompt does not point at payment terms.
- **No answer is asked twice.** Only a call with no answer at all (network, HTTP 429 or 5xx) is retried, and it is never recorded until it has an answer.
- **The benchmark's keys are separate** from the judges' and the duet agents' keys (`config/secrets/selection-bench.refs`), so its spend shows apart at each provider.
- **The pass marks stay Rafa's and Michael's.** The harness reports strategy 25's mark as written and a proposed lift mark side by side.

## Handoff

- **Done:** the harness, the dry run, the approach document (private repository, `strategy/2026-12-benchmark/approach.md`, commit `0cdf5f0`), the Fable review folded into it, and the review's run fixes in the harness. The smoke run is approved (`smokeApproved: true`) and not yet run.
- **Not done:** any full live run; the rewording calls (waiting for Rafa's yes); the smoke runs of the other three families, whose keys do not exist yet; registration (approach, section 7). Before a full live run: Rafa decides those changes, the pass mark and the payment blocks' wording, creates the three 1Password items named in `config/secrets/selection-bench.refs` (the OpenAI key exists: `selection-bench-openai.refs`), and approves a commit that sets `liveApproved: true` in `bench.json`.
- **Resume:** `pnpm selection-bench plan`, then one `run --family <id> --live` per family inside `op run --env-file=config/secrets/selection-bench.refs`, then `report`.

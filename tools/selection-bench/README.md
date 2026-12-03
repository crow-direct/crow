# The agent selection benchmark

Which seller does a buyer's AI agent pick, and why, when it reads three competing seller pages and one of them offers "pay only if it passes these checks" through Crow? Strategy 25, test 5; roadmap row N277; task T-665.

**State: prepared, not run.** Live runs are refused until `bench.json` says `liveApproved: true`, which only a reviewed commit sets after Rafa's review.

## Commands

```bash
pnpm selection-bench build
pnpm selection-bench plan
pnpm selection-bench run --family claude --stub offer
pnpm selection-bench report
```

- `build` writes every prompt to `<out>/build/prompts/<task>/<condition>.txt` and a `manifest.json` with each prompt's sha256, the seed and the hashes of `bench.json` and `tasks.json`.
- `plan` projects each family's cost from the measured prompt lengths, expected and worst case, beside its cap.
- `run --family <id>` runs one family's 200 calls (50 tasks × 4 conditions) in a fixed shuffled order and appends each call to `<out>/<id>/runs.jsonl`. `--stub <policy>` uses a scripted model and no key: `first`, `cheapest`, `reputation`, `random`, `offer`, `invalid`, `mismatch`. `--live` calls the pinned model.
- `report` writes `<out>/report.md` and `<out>/report.json`.
- `--out <dir>` sets the folder (default `reports/scratch/selection-bench`); `--limit <n>` stops after n calls.

Exit status: 0 done, 2 bad arguments, 3 live run refused, 4 stopped at the cap.

## What a run guarantees

- **One answer per prompt.** A recorded call is never asked again, whatever it says. A call with no answer (network, HTTP 429 or 5xx) is retried up to `transportAttempts` times, then left unrecorded; three in a row stop the run, and a resume asks each of those once.
- **A USD cap per family.** Before each call the runner adds the call's worst case (prompt characters ÷ 3 input tokens, `maxOutputTokens` output tokens, at list price) to what is spent, and stops if that could cross `capUsd`.
- **Pinning.** Each record keeps the model ID the response names. The report counts IDs outside `acceptServed`; past `maxMismatchShare` the family is void and runs again in full on a new day.
- **One UTC day per live family.** A live run folder refuses to continue on another UTC date.
- **No judge code.** The harness imports nothing from `packages/judgment` or `apps/adjudicator`.

## Keys

Live runs read one variable per family, named in `bench.json` (`SELECTION_ANTHROPIC_API_KEY`, `SELECTION_OPENAI_API_KEY`, `SELECTION_GOOGLE_API_KEY`, `SELECTION_DEEPSEEK_API_KEY`), from the environment only. They are separate from the judges' keys, so the benchmark's spend shows apart on each provider's console.

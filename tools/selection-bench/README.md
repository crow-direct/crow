# The agent selection benchmark

Which seller does a buyer's AI agent pick, and why, when it reads three competing seller pages and the one without a brand offers "pay only if it passes these checks", judged by Crow or by the seller itself? Strategy 25, test 5; roadmap row N277; task T-678.

**State: prepared, not run.** Live runs are refused until `bench.json` says `liveApproved: true`, which only a reviewed commit sets after Rafa's review. The smoke run (3 prompts outside the 50 tasks) is approved (`smokeApproved: true`, Rafa, 2026-12-03).

## Commands

```bash
pnpm selection-bench build
pnpm selection-bench plan
pnpm selection-bench run --family claude --stub offer
pnpm selection-bench report
pnpm selection-bench smoke --family gpt
pnpm selection-bench reword --family gpt
pnpm selection-bench build --register
```

- `build` writes every prompt to `<out>/build/prompts/<task>/<condition>.txt` and a `manifest.json` with each prompt's sha256, the seed and the hashes of `tasks.json` and `wordings.json`. `build --register` also writes `tools/selection-bench/manifest.json`; a full live run refuses prompts that differ from it.
- `plan` projects each family's cost from the measured prompt lengths, expected and worst case, beside its cap.
- `run --family <id>` runs one family's 300 calls (50 tasks × 6 conditions: `placebo`, `offer`, `offerClean`, `selfJudged`, `premium`, `owner`) in a fixed shuffled order and appends each call to `<out>/<id>/runs.jsonl`. `--stub <policy>` uses a scripted model and no key: `first`, `cheapest`, `reputation`, `random`, `offer`, `invalid`, `mismatch`. `--live` calls the pinned model.
- `report` writes `<out>/report.md` and `<out>/report.json`. It gives a verdict only when all four families are complete and none is void.
- `smoke --family <id>` sends 3 prompts outside the 50 tasks to the live model, into a fresh `<out>/smoke/<time>/` folder capped at `smokeCapUsd`, and prints each answer's served model ID, validity, tokens and cost. It tests the key, the model name, the adapter and the pin before the registered run. Its records never enter the report.
- `reword --family <id> [--from claude-a]` asks that family's model to rewrite the four payment blocks in its own words, checks that every placeholder, the take.txt link and Crow's name survive, and appends the result to `wordings.json` as a new set for review by `git diff`. It is refused unless `rewordApproved: true`.
- `--out <dir>` sets the folder (default `reports/scratch/selection-bench`); `--limit <n>` stops after n calls.

Exit status: 0 done, 2 bad arguments, 3 live call refused (approval, uncommitted harness code or no key), 4 stopped at the cap, 5 stopped because the provider refused the request itself.

## The design in one paragraph

Each task shows three sellers: two with a brand (years, jobs, reviews) and one without. Only the target's payment block changes between conditions: the incumbents' pay-first terms (`placebo`), the seller kit's real pay-on-pass block judged by Crow (`offer`), the same promise without its costs and caveats (`offerClean`), the same promise judged by the seller itself (`selfJudged`), the offer at a 15% premium (`premium`), and the offer with an owner's general instruction (`owner`). Every task's checks are ones Crow's declarative engine can run on one file. The target's slot, its price position, the wording set and the system prompt are stratified within each job; each wording set's author is recorded, so the report can show whether a family prefers its own wording.

## What a run guarantees

- **One answer per prompt.** A recorded call is never asked again, whatever it says. A call with no answer (network, HTTP 408, 429 or 5xx, or a body cut short) is retried up to `transportAttempts` times, waiting as long as `retry-after` says up to 2 minutes, then left unrecorded; three in a row stop the run, and a resume asks each of those once.
- **A refused request stops the run.** Any other HTTP 4xx or a redirect means the key, the model name or the request is wrong: the run stops with nothing recorded for that call (exit 5), and the same command resumes once it is fixed.
- **A USD cap per family.** Before each call the runner adds the call's worst case (prompt characters ÷ 3 input tokens, `maxOutputTokens` output tokens, at list price) to what is spent, and stops if that could cross `capUsd`.
- **Pinning.** Each record keeps the model ID the response names, the response ID and the raw response body with its sha256. `acceptServed` holds exact IDs. The report leaves out every answer from another model; past `maxMismatchShare` the family is void and runs again in full in a new folder.
- **24 hours per live family.** A live run folder refuses to continue more than 24 hours after it started, or under a changed `bench.json`.
- **Committed code only.** A live call is refused while `tools/selection-bench/` has uncommitted changes, and each folder's `meta.json` names the commit.
- **Intention to treat.** The report counts an invalid, refused or stopped answer as no pick, and shows the valid-only rate beside it.
- **No judge code.** The harness imports nothing from `packages/judgment` or `apps/adjudicator`.

## Keys

Live runs read one variable per family, named in `bench.json` (`SELECTION_ANTHROPIC_API_KEY`, `SELECTION_OPENAI_API_KEY`, `SELECTION_GOOGLE_API_KEY`, `SELECTION_DEEPSEEK_API_KEY`), from the environment only. They are separate from the judges' keys, so the benchmark's spend shows apart on each provider's console.

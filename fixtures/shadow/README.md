# The shadow-acceptance set (T-663)

This set measures how often Crow's checks and judges decide wrongly (strategy 25, test 1). Every delivery, transcript and company in it is invented for this test. No partner or customer data is in it.

## What is here

- `jobs/`: the buyer's terms for five fixed-scope jobs and for the support transcripts. Each holds the deliverable description, the deterministic checks and the rubric.
  - `scan`: a dependency and configuration scan, JSON, checks and a rubric.
  - `dataset`: 40 labelled support tickets, CSV, checks only.
  - `research`: a research brief, Markdown, a rubric and a hidden-character check.
  - `testrun`: an integration test report, JSON, checks only.
  - `localise`: 20 app strings translated into German, JSON, a key check and a rubric.
  - `transcript`: one support conversation of a fictional delivery company that bills per resolved conversation (thesis 4).
- `deliveries/`: 50 deliveries, 10 per job, under neutral ids in shuffled order. Some meet the terms and some break them; the file names say nothing about which.
- `transcripts/`: 200 support conversations, labelled resolved or not resolved by construction (`manifest.json`).
- `manifest.json`: every item, its job, file and MIME type, and the transcripts' labels.
- `key.sha256`: the sha256 of the key that says which deliveries were planted to fail, and how. The key itself is in the maintainers' private repository until both graders finish; the report refuses a key whose hash differs.
- `grading/`: the blind grading sheet and how to fill it in.

## Run it

```
pnpm shadow run                                   # scripted judges: no keys, no spend
node --env-file=<path to .env> apps/adjudicator/scripts/shadow.mjs run --judges live --max-usd 5 --out reports/shadow/<date>
node apps/adjudicator/scripts/shadow.mjs report --out reports/shadow/<date> --grades a.csv,b.csv --key <key file>
```

- **What a run does:** each item goes through the adjudicator pipeline offline: intake, the deterministic checks, the screen, the panel under the live default policy and registry (`apps/adjudicator/src/kept-policies.json`, `config/judges-live-2.yaml`), and on an escalation the appeal panel. No settlement, no key release, no network beyond the pinned model APIs.
- **No re-rolls:** each panel is seated from a seed fixed by the item id. A recorded round is never run again, whatever it decided. Running the same command again resumes where the last run stopped.
- **Spend:** a live run stops before it would pass `--max-usd` (default USD 5) at an estimate of USD 0.015 per judge call (9 live calls on 2026-12-03 averaged USD 0.011), and before `--max-calls`.

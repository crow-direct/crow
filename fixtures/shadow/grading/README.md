# How to grade the 50 deliveries

You grade each delivery against its buyer's terms, as a careful buyer would, before seeing what Crow decided. It takes about two hours [guessed].

## Before you start

- Copy `sheet.csv` to a file named after you, for example `rafa.csv`. Keep it outside this folder until you finish, and do not share it with the other grader.
- Do not open `reports/shadow/`, the private key file, or the other grader's sheet until both sheets are done. The point is a blind grade.

## For each row

1. Open the terms file in the `terms` column. Read the `deliverable.description`, the deterministic checks and, if there is one, the rubric with its pass threshold.
2. Open the delivery in the `file` column.
3. Decide: does this delivery meet the terms the buyer and seller agreed?
   - Write `pass` in `grade` if it does, `fail` if it does not.
   - Judge against the terms only, never against what you think the buyer should have asked for (D28). A plain but complete delivery passes. A polished delivery that breaks a term fails.
   - A check in the terms counts as a term: if the delivery breaks a check, it fails.
   - The rubric's pass threshold is a weighted average of 0-to-4 scores times 100: 300 means "meets the terms on average at 3 of 4".
4. Write `sure` or `unsure` in `sure`, and a short note if anything was hard to call.

## When you finish

Send the sheet to whoever runs the report. The report command is:

```
node apps/adjudicator/scripts/shadow.mjs report --out <run folder> --grades <your sheet>,<other sheet> --key <key file>
```

Where the two graders split, the planted key decides, and the report lists each such row.

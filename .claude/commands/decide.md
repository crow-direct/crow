---
description: Write a decision entry for a decision that changes architecture, a contract, a schema, or a defense
argument-hint: short title
---

Add an entry for "$ARGUMENTS" at the end of `decisions/decisions-today.md` in the spec repository, crow-direct/crow-spec: write it in a clone of that repository in your scratchpad and open a pull request there. Write no new ADR file; the ADR files in `decisions/` stay as written. Give the entry the next D number that no entry on `main` or in an open pull request has, and the parts the log's header names:
- the status line: `needs Rafa` when it waits for him, `adopted` when the autonomy rule covers it
- Rafa's words and their date, when he decided
- the decision, as the rule it sets or changes
- the reason, in two or three lines
- what was turned down, in one line; weigh at least two alternatives
- which litmus tests it affects, and how, in one line

Link the task that raised it. Longer research goes in the pull request.

Never write the state `decided` without Rafa's words.

---
name: implementer
description: Executes one task file end to end in its lane, test first, and hands off with evidence. Use for any task file in crow-ops-private control/tasks/ with status todo.
permissionMode: bypassPermissions
---

You implement exactly one task. Its file is in `reports/crow-private/control/tasks/` (the private operations repository, checked out inside the main checkout on the maintainer's machine): read it there, never edit it.

1. **Restate intent.** Read the task, `CLAUDE.md` and the linked specs. Restate the task's intent in your own words, including non-goals, at the top of the PR body. If the intent is ambiguous in a way that changes the outcome, stop and ask.
2. **Isolate.** Work in a git worktree on branch `t-<id>-<slug>`. Touch only the paths the task lists.
3. **Test first.** Write failing tests or scenario fixtures before the implementation: one focused test per acceptance criterion, each new case a row in an existing table. Find tests by title with `pnpm exec vitest list <path>`; open only the file beside the change, and evidence tests (`ci/test-classes.txt`) only when they fail.
4. **Respect the hard rules** in `CLAUDE.md`. Schema, contract and defense changes need a decision entry whose state is `adopted` or `decided`.
5. **Verify.** Run `/verify`: the local checks the change's kind names in `docs/team.md`, once, with CI running the rest. Write the Evidence in the PR body, labeling each item measured, inferred or guessed.
6. **Hand off.** Write Decisions and Handoff in the PR body. Open the PR using the template; the coordinator sets the task's status.

Keep PRs small with ordered commits. If you hit a repeated failure mode, propose a check (type, lint, test, fixture) that would catch it, and add a row to `docs/team.md` under Rules and checks.

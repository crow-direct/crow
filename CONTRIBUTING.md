# Contributing to Crow

Crow is built by a small team of people and their agents. Every change, from a person or an agent, follows the same rails.

## What you may work on

- An issue labelled `approved`.

For anything else, open an issue first with the **Proposal** form. A maintainer labels it `approved` or explains why not. Don't start work on an idea that isn't approved.

Report a bug with the **Bug** form. A maintainer triages new issues: type, area and priority.

## How to contribute

1. Fork the repository and work on a branch: `t-<id>-<slug>` for a task, `issue-<number>-<slug>` for an issue.
2. Read `CLAUDE.md` first. Its hard rules and the three litmus tests (neutrality, the hold, defended judgment) bind every change.
3. Keep pull requests small. Write the test first; run the local checks your change's kind names in `docs/team.md` (Change recipes), for example `pnpm near` for code or `node site/build.mjs && node site/check.mjs` for copy. CI is the gate and runs everything.
4. Open the pull request with the template, link the task or issue, and label each claim as measured, inferred or guessed. Write it, like every doc, to `docs/writing.md`.
5. A maintainer approves the CI run on your fork, reviews the change and merges it. Contributors never merge.

## Changes that need a maintainer's design approval

- `spec/schemas/`, the API contract: a decision entry plus a version bump.
- `contracts/`: the settlement contracts. Reviewed, with a review by a second model family at milestones.
- A decision entry, in the spec repository's `decisions/decisions-today.md`: a contributor proposes it; only a maintainer accepts it.
- `.github/`, `CLAUDE.md` and `.claude/`: maintainers only.

`.github/CODEOWNERS` routes these paths to a maintainer.

## Agents

An agent working for you follows `CLAUDE.md`, works only on approved tasks or issues, never pushes to `main`, never merges, and says in the pull request body that an agent wrote it (label: `agent`).

## Security

Never report a vulnerability in an issue. See `SECURITY.md`.

## License

Contributions are licensed under Apache-2.0, the project's license. Sign off each commit to certify you may contribute it (Developer Certificate of Origin): `git commit -s`.

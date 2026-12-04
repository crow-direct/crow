# What is kept outside this repository

This repository holds the current build and its technical record: the code, the contracts, the API contract, the decisions, the reviews and the task files with their evidence.

The maintainers keep planning and business material in a private repository. This page lists what is there, so that a reader knows it exists.

## What the private repository holds

- **The roadmap and the plans.** The plan of the current build (until 2026-12-04 `docs/plan.md`, now `control/plan.md` there) and the plan for later phases.
- **The task files.** One per change (until 2026-12-04 in `docs/tasks/`, now in `control/tasks/` there). A pull request carries its own evidence and handoff; contributors outside the team work from issues labelled `approved` (`CONTRIBUTING.md`).
- **The backlog:** work deferred until after the current build.
- **Market and prior-art research,** and the notes behind it. The research notes and the reviews the audit docs do not cite moved there on 2026-12-04, from `docs/research/` and `docs/reviews/`. The reviews the audit docs cite stay in `docs/reviews/`; the report corpus's data and scripts stay in `docs/report-corpus/`, which a test reads.
- **The daily build log:** the coordinator's record of each day, with what waits on the maintainer, what is live and the next steps. The maintainers moved it on 2026-11-11. The entries from before the move stay in this repository's git history, under `docs/log/`.
- **The team's process notes and budgets:** the update-flow table, which lists how a change to one area reaches the others, and the design of an agent pipeline, which is not active. The maintainers moved both on 2026-11-11; the versions from before the move stay in this repository's git history, as `docs/update-flow.md` and under `agent-ops/`. `docs/team.md` stays in this repository: it pairs each hard rule with its check and names the checks each kind of change runs.
- **The cost model and operating costs.**
- **Brand and messaging work.**
- **The cost collector:** the scripts that read the maintainers' provider bills and usage, with their tests and templates. They are business tooling, not part of the product. The maintainers moved them on 2026-11-11. They stay in this repository's git history, under `scripts/costs/`, `tests/costs/` and `config/`.
- **The founders' console:** its code, its deploy records and the notes on its metrics.
- **The full text of documents shortened here.** On 2026-11-11 the maintainers shortened seven decisions and one passage in the decision log (then `docs/decisions-today.md`, now in the spec repository's `decisions/`), and passages of `docs/operations.md`, `docs/PRD.md`, `docs/demo.md`, `README.md` and two task files, to their technical content. The private repository keeps each file as it read before. On 2026-12-04 the product requirements (`docs/PRD.md`), the dated record of the 2026-11-13 cutover, the procurement agent's design and the retired demo pages moved there too.

## What this means for older documents

Task files, decisions and reviews are dated records. Some of them name a file that has moved, such as `docs/backlog.md`, `docs/costs.md` or an entry in `docs/log/`. The maintainers leave those records as written. A moved file also stays in this repository's git history.

## How to ask for access

Reviewers and auditors can ask the maintainer for access:

- through the private contact in [`SECURITY.md`](../SECURITY.md), or
- by opening a GitHub issue in this repository.

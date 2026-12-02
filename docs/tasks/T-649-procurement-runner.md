# T-649: the procurement runner: rules, offer checks, vault binding and the four commands

- **Lane:** agent access (the buyer's procurement agent)
- **Phase:** 2 (roadmap stage 2)
- **Depends on:** T-642 (ADR-0055, the design), T-643 and T-648 (the vault client signs as the vault and saves each record)
- **Paths this task may touch:** `tools/procure/`, `examples/procure-chain.ts`, `vitest.config.ts` (one include line), `docs/decisions/ADR-0055-procurement-agent.md` (an amendment), this file. No contract, schema, operator or live service change; `site/buy.mjs` and `site/try.mjs` untouched.
- **Human gate:** no (live runs use Sepolia test tokens and fresh keys)
- **Status:** in progress (PR 1 and PR 2 in review; the live run next)
- **Agent/session:** the procurement-agent session, a side session of the coordinator, 2026-12-02
- **Roadmap row:** N262
- **Change kind:** 4 (agent and operator-side code), with one red team on the approval path

## What exists

- **Buying with limits that hold on chain:** the vault client (`client/vault-buy.ts`, `rafaeldavid/crow-agent-vault` at `b532227`) quotes, dry-runs the vault, funds, follows and saves the record, refusing any offer not signed by `CROW_SELLER`.
- **The model loop and providers** for Anthropic and any OpenAI-compatible API, with caps, a record and a scripted provider: `tools/duet/`.
- **The design,** ADR-0055 and `docs/procurement-agent.md`.

Nothing yet takes a job, checks it against an organisation's approved sellers, tasks and approvers, binds those rules to the vault grant, and reports each step as lines a chat client can read. That is this task.

## Intent

A runner the organisation hosts. It holds the agent key, the rules file and the vault binding, and does every check and signature. It takes a request, checks it against the rules and the vault, buys automatically under a task's auto limit or stops for a listed approver, holds the payment from the vault, follows the deal and hands over the work, writing every step as one JSON line.

Inputs: a job (structured `buy` lines from any agent, or plain words on the command line), the rules file, the agent folder. Outputs: JSON lines on stdout and `report.jsonl`, a job folder, a funded deal through the vault client.

Non-goals: the Slack app and the requesting assistant (their own repositories), negotiation, a Crow-hosted agent, MCP, vault contract changes.

## Context

- ADR-0055 and its 2026-12-02 amendment; `docs/procurement-agent.md`.
- The 2026-12-02 approval review's conditions (in the session's notes; summarised under Decisions).

## Acceptance criteria

PR 1 (this commit):
- [x] Rules file with approved sellers and tasks, auto / ask / refuse, per-task auto limits, required checks and adjudicators, refusing unknown fields (measured: tests).
- [x] Offer checks and the auto / ask / refuse decision; budget and date read from a job only narrow (measured).
- [x] The grant's ID must equal the hash of its parent, the agent key and the rules file's SHA-256; no seller list, paused, closed or expired refuses (measured).
- [x] The runner refuses unless the RPC answers chain 31337 or 11155111 and the chain `agent.json` names; chains 1 and 100 are tested (measured).
- [x] Attack tests: spending past `mostPerJob`, the task's most, the job's budget, a delivery deadline, an unapproved seller or task, dropped checks, unaccepted adjudicators, a vault refusal, a changed rules file, a seller card or delivered work that carries instructions, a model asking for a key: nothing is funded (measured: 27 tests).

PR 2 (next):
- [x] Structured `buy` requests build no model provider (a test fails if one is called); the parser refuses unknown keys, repeated keys and an unreadable budget or date.
- [x] `--job-id` matches a strict pattern; the same ID replays and asks for no second quote.
- [x] `approve <folder> <request> fund|skip --by <identity>` refuses an unlisted identity, another job's request and a lapsed request (lapse from `offerExpiresAt` and `fundBy`) before it calls the vault client; the same answer twice replays; it re-checks the offer and the grant before funding.
- [x] Approvers per task in the rules (bound to the grant with the rest of the file).
- [x] The job is saved before funding; `resume` follows every funded job after a restart.
- [x] `show <folder> <job> status|details|why|work`; lines carry `seq` and `v`.
- [x] `check` prints the grant's caps, what it has spent and the vault's balance (through `vault-buy limits`); turns come from the record (`requests`, `approvals`).

Live run (evidence):
- [ ] One automatic run on Sepolia from a job in plain words, through the real vault client, ending Released.
- [ ] A later run in the same period refused by the vault at its per-period cap: exit status 5, nothing sent.

## Out of scope

- The Slack app and the requesting assistant: modules in their own repositories (tasks to reserve).
- The lab's verifier and its sandbox (dropped for the demo; Rafa, 2026-12-02).
- The buyer's introduction in the quote request (deferred until after the live run).

## Evidence

- `pnpm exec vitest run tools/procure`: 27 passed, 0 failed (measured, 2026-12-02).
- `npx tsc -p tools/procure` and `npx tsc -b examples`: no errors (measured, 2026-12-02).
- `npx eslint tools/procure examples/procure-chain.ts`: no findings (measured, 2026-12-02).
- No snapshot changes: the change touches no scenario fixture (measured: `git status`).
- PR 2: `pnpm exec vitest run tools/procure`: 40 passed, 0 failed; `npx tsc -p tools/procure` and `npx eslint tools/procure examples/procure-chain.ts`: no errors (measured, 2026-12-02). New tests cover the structured parser's refusals, a run with no model built, job-ID replay, approval by a listed identity (unlisted, unknown, lapsed, replayed, changed grant, skip), offer windows, and resume after a crash between saving and funding.

## Decisions

- **Where the command lives:** `tools/procure/procure.ts`, not `examples/procure.ts`. The examples TypeScript project sets `rootDir` to `examples/` and cannot import `tools/duet/`; `tools/procure` has its own project like `tools/duet`. The viem and tweetnacl parts sit in `examples/procure-chain.ts`, where those packages resolve.
- **The vault client runs as a child process** from a checkout pinned by commit (ADR-0055 point 7); the runner checks the commit and a clean tree before each call.
- **Rafa, 2026-12-02:** all procurement controls live with the agent (rules file and vault grant), not in the chat app; no model on structured chat requests; chat apps and the requesting assistant are modules in their own repositories; the demo relies on the agreed checks alone; "escrow" never appears in the app.

## Handoff

PR 1 commits the runner core with the test-chain check and the ADR amendment. PR 2 adds the contract: `run --job-id` (structured `buy` lines with no model, or plain words through the model loop), `approve --by`, `show`, `resume`, and `check` with the grant's limits. Exit codes: 0 released, 3 waiting for approval, 4 not bought (refused, declined, refunded), 5 refused by the vault, 1 error. Resume with the live run: fresh keys, a vault on the current factory, a grant salted with the rules file's SHA-256, a seller-list entry for the test seller, gas from the coordinator. `docs/procurement-agent.md` still names `examples/procure.ts` and the five-tool loop as the only path; the coordinator may point it at the amendment in its daily docs commit.

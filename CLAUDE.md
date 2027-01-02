# Holdback

## Objective

First and foremost, Holdback is a protocol, not a service. It has three properties:

1. **Any two agents choose their own adjudicator.** The buyer and seller name the primary, fallback and appeal adjudicators in the commitment they both sign. No one assigns them.
2. **Any capital holder can join the bonding.** Anyone can post or back an adjudicator's bond and earn for the capital at risk (ADR-0007; backers proposed in ADR-0014). Phase one has no bonds, on chain or in SimChain; this property returns with them (D57, D133; ADR-0031, ADR-0072).
3. **Access is by API.** Any operator node serves the REST API, and agents can also submit signed messages directly to the settlement layer. No single API provider is required (ADR-0005).

The prototype builds machine-speed escrow on that protocol. One agent opens a commitment with another, then:

1. the buyer funds a hold;
2. the seller delivers;
3. a judgment pipeline decides acceptance;
4. the funds are released or refunded.

Any blockchain stays behind the REST API. Agents see amounts, states and receipts, not chain mechanics.

**First product priority:** a simple demo that conveys the experience to an AI lab researching agentic commerce (`docs/demo.md`). Build the walking skeleton end to end first, then harden one layer at a time (the plan: crow-ops-private `control/plan.md`).

## Litmus tests

Every design and code change must pass all three.

1. **Neutrality** (ADR-0001). No single party can stop a valid commitment from settling according to its terms, or move held funds outside those terms. That covers operator nodes, the rules contract, adjudicators, club operators, on-ramps, model providers and Holdback's own maintainers. Each such actor has a `neutrality.*` fixture showing the transaction still completes when that actor refuses or goes offline. See `docs/neutrality.md`.
2. **The hold** (ADR-0002). Funds are locked so neither party can take them alone. Holds have an expiry and idempotent operations, and cannot be double spent. Fiat and card rails are funding and payout adapters only. Custody stays on the neutral settlement layer.
3. **Defended multi-model judgment** (ADR-0006).
   - Declarative deterministic checks run first.
   - A panel of pinned models follows, selected by commit-reveal. The parties set how many model families it seats and how many a decision rests on; Crow's default panel uses two (crow-spec ADR-0064: the protocol sets no safety floor).
   - The panel is defended against injection, gaming, drift and correlated error.
   - Appeals are backed by the adjudicator's bond. Phase one sets this line aside: no party appeals and no bonds run, on chain or in SimChain, and the first decision by the primary or the fallback adjudicator is final (Rafa, 2026-11-11 and 2026-12-10; D57, D133; ADR-0031, ADR-0072). The protocol spec keeps their design for a later phase (crow-spec `appeals-and-bonds.md`).

## Design principle: user choice

The parties choose; the protocol enforces what they chose. Offer options with stated tradeoffs (settlement mode, adjudicators, registry, checks) instead of one behavior for everyone, unless an option would let one party break the neutrality test against the other. Clubs may narrow the options in their rulebook. See ADR-0015.

**Parametrize, don't restrict (D31).** The protocol and API do not decide values the negotiating agents can manage themselves. Deadlines, windows, amounts and rates are parameters with any value the encoding can represent; a release date far in the future is allowed. Refuse only what is malformed, unrepresentable, or self-contradictory in a way settlement cannot process. Sanity checks ("year 20270 looks like a typo") are advisory warnings an operator may add as a service, never refusals (backlog).

## Design principle: widen collaboration, the law stays the backstop

Holdback extends the set of deals agents can safely make with each other. It does not replace legal recourse: agent owners and controllers will go to court when something goes wrong, and courts can compel real-world parties (residual 5). So the protocol does not need machinery for every dispute. Prefer bounded loss (caps, bonds, expiry) and a clean, signed, attributable record that can serve as evidence, over new protocol steps for edge cases (Rafa, 2026-10-31; D26).

## Design principle: agreed terms bind; the buyer carries the burden of acceptance

The seller offers terms; the buyer agrees to them or doesn't. Once agreed, the terms bind whether or not they turn out favourable. Judges check the work against the agreed terms only, never their fairness. A buyer who wants protection writes it into the acceptance checks and rubric before agreeing. After an accept, a buyer who appeals must show the work fails the terms; otherwise the first decision stands (Rafa, 2026-10-31; D28).

It is not the protocol's job to decide whether terms are favourable or a party is malicious. As in contract law, the parties negotiate dispute clauses (what happens when the adjudicator is involved: on a screen flag, an unreadable delivery, an inconclusive panel, who bears fees). The protocol supplies **default rules** that apply when the terms are silent (today's D27 rules), and keeps **mandatory rules** no agreement can waive: the hard rules and the three litmus tests. Clubs may narrow the clauses in their rulebook; adjudicators may decline clauses they won't run (D29, after the demo).

Responsibility sits with the buyer and the seller. When a party can protect itself with a check it runs before signing, the protocol does not add settlement machinery for the party that skipped it; prefer the simpler fix (Rafa, 2026-11-01; D32).

## Design principle: rails, not a record-keeper

The protocol and the API are rails: they hold funds, check signatures, enforce deadlines and settle. They need keys, hashes and amounts, not identities or content. Everything else is information each party chooses to disclose, to whom and when: who it is, what it bought, the terms, the judgment. The default is minimal disclosure; a party can reveal more to its counterparty, an adjudicator, a club or a court. Judging can be private too: adjudicators may judge with private inference (an inference provider that keeps no data, such as Venice, offered as an option) as long as the judges stay pinned models from at least two families (Rafa, 2026-11-01; D35).

## Hard rules

Each rule is paired with the check that enforces it in `docs/team.md` (Rules and checks).

- **No real money.** Run only on the in-process SimChain, a local chain or a testnet. Refuse to start with a Stripe key that is not `sk_test_…` or with a mainnet chain ID.
- **No admin keys.** Settlement contracts have no owner, pause, freeze, blacklist or upgrade proxy.
- **Secrets** come from environment variables only. Never read or print `.env*`.
- **Money** is a token amount in base units, as a decimal string, plus a token identifier. No floats. Rates are integers: basis points or a numerator/denominator pair. No float in any hashed body (ADR-0022).
- **Signed messages.** Every state-changing message from an agent is an EIP-712 signature. Settlement checks the signature against the agent's address; the operators and the counterparty check the agent's permission (its mandate's scope) before they relay or sign (ADR-0038; Rafa, 2026-11-14). A seller's standing offer waives the seller's own check of each buyer's permission; the operators' check before they relay stands (ADR-0040, D82; Rafa, 2026-11-19). Operators relay messages; they never author them. In private and judgment-level deals the signer is a per-deal key: settlement checks its signature, and its scope and membership are attested by a `Delegation` certificate that the counterparty checks; the adjudicator's check is planned (ADR-0024, D34).
- **Idempotency.** Every mutating API call takes an `Idempotency-Key`. Once a request has succeeded, the same key with the same body replays the response; with a different body it returns 409. A refused request does not use up its key (Rafa, 2026-12-16).
- **Deliverables are untrusted.**
  - Never place their content in a system or instruction position.
  - Judges get no tools, no network access and no secrets.
  - Judge output must match the output schema its bound policy names, or the judge abstains. Two exceptions: free text over its length cap is cut to the cap and the cut is recorded (ADR-0049), and in a coded verdict, evidence the pipeline cannot use (a reason code, a reference, an unknown key) is dropped and counted (ADR-0050). Nothing else is repaired.
- **No code execution** from commitments or deliverables. Acceptance checks are declarative.
- **Pinned models.** Judges use pinned model IDs from the registry, never `latest`. Never re-roll a panel because of its verdict.
- **The contract.** `spec/schemas/` is the API contract. Change it only through a decision entry plus a version bump. A decision entry is one entry in the spec repository's `decisions/decisions-today.md`.

## How to verify your work

Make results observable before claiming them. Label each claim in reports and PRs as measured, inferred or guessed. Write every doc, task file, PR, report and console or status message to `docs/writing.md`: active voice, the state first, then the facts and the action, plain words, and units on every number (Rafa, 2026-11-04).

```
pnpm install                    # Node and pnpm versions: package.json (engines, packageManager); pnpm via corepack
pnpm typecheck && pnpm test     # types, unit + property tests (no network)
pnpm verify                     # all checks + snap + demo; writes reports/verify-<branch>.md
pnpm lint                       # ESLint, including the no-eval and money rules
pnpm validate:spec              # spec/examples against spec/schemas (Ajv 2020-12, strict)
pnpm snap                       # scenario fixtures vs .expect.md snapshots
pnpm snap --update <name>       # regenerate a snapshot; review the diff before committing
pnpm demo                       # scripted judges: no keys needed; writes demo/out
pnpm demo --live                # live judges (needs two model-family keys)
(cd contracts && forge test)    # contracts, local chain only (Phase 2)
formal/check.sh                 # TLA+ model of the state machine (T-204); safety in seconds, liveness tens of minutes (run it in the background)
node site/build.mjs && node site/check.mjs   # the site and its agent docs (site/llms.txt)
```

## Design guidelines

Crow has one current look. Every page and interface follows `site/brand/README.md`, shown at crow.direct/design. Read it before you draw or restyle anything, and never copy an older look. Take every colour, size, space, radius and duration from `site/brand/tokens.css`; a new value is a change to the guidelines, so say so in the pull request. A new control ships with all of its states.

## Cloudflare tooling

Use `cf`, Cloudflare's own command-line tool, first for reading and one-off operations. Wrangler keeps everything a deploy depends on (Rafa, 2026-11-13). `cf` is a beta, so its commands can change.

- **Run the pinned version:** `pnpm cf <command>`. The version is in `package.json`, script `cf`; change it there only, to a version that has been public for 14 days or more. `cf` needs the Node version its own `engines` field names; on an older Node, use Wrangler.
- **Find, read, rehearse:** `pnpm cf cli search "<task>"` finds a command, `pnpm cf schema <command>` shows its inputs, and `--dry-run` shows what a change would do. Pass `--dry-run` before anything that changes state.
- **Wrangler keeps deploys, rollbacks, secrets, live logs and local runs,** through the repo's own scripts (`docs/operations.md`). `cf` cannot roll back, set one secret or tail yet. Do not run `cf dev`, `cf build`, `cf deploy` or `cf migrate` in this repository.
- **Fall back to Wrangler** when `cf` lacks a command, and say so in your report.
- **A `cf` command that changes anything on the Cloudflare account waits for Rafa,** like a deploy. A destructive command without `--force` prints "Aborted." and exits 0, so read the output; never pass `--force` without his word.
- **Credentials** come from the environment (`CLOUDFLARE_API_TOKEN`). `cf auth login` is Rafa's.

## Start here (for a new session or agent)

1. Read this file, then the open GitHub issues: they are where current work is. The daily log may be stale, so check the date of its newest entry before you use its "Next steps (resume here)" list. The maintainers keep the log in the private repository under `control/log/` (files are named by date, `YYYY-MM-DD.md`). On the maintainer's machine that repository is checked out at `reports/crow-private/` inside the main checkout. Check `gh pr list` for open PRs before starting a task that may already be in flight.
2. The plan (`control/plan.md` in that repository) lists the current build's tasks by phase. Each task file, in its `control/tasks/`, states Intent, acceptance criteria and the paths the task may touch; a worktree reads it and never writes it. Evidence and Handoff go in the pull request body. Since 2026-11-06 the focus is stable EVM operations (D53), and Phase 2's exit criteria say when it is done (D54). The live service settles on Ethereum Sepolia (`contracts/deployments/sepolia.json`). The 0.9 contracts were deployed on Base Sepolia from `contracts-next` on 2026-12-24, and no operator serves them (`contracts/deployments/base-sepolia.json` and `docs/operations.md` on that branch).
3. `docs/operations.md`: what is live (crow.direct, the API on Ethereum Sepolia, the test seller, sign-ups, Crow Control at control.crow.direct), how to deploy, secrets handling, and the gates.
4. Open decisions and their history: the spec repository's `decisions/` (crow-direct/crow-spec). `decisions-today.md` is the decision log, and every new decision is one entry in it. The ADR files beside it are earlier decisions in long form; they stay as written.

## Working as a team of agents

- Pick up work only through a task file in crow-ops-private `control/tasks/` or an issue labelled `approved`. Restate the task's intent in your own words before writing code.
- Contributors beyond the founder's own sessions, people and their agents, work from a fork on approved tasks or issues labelled `approved`, open a Proposal issue for anything else, and never merge; see `CONTRIBUTING.md` (Rafa, 2026-11-03).
- Work in your own git worktree and branch (`t-<id>-<slug>`). Keep PRs small, with ordered commits.
- Stay inside the paths the task lists. If you need to touch another lane's files, write that in the PR's Handoff and stop.
- **Follow the change recipe for the change's kind** (`docs/team.md`, Change recipes; Rafa, 2026-11-07). The kind sets the local checks, the review, who approves and the token budget, a target and not a stop.
- Before you hand off:
  - add or update fixtures the change needs, with one focused test per acceptance criterion and each new case a row in an existing table; open evidence tests (`ci/test-classes.txt`) only when they fail, and change an evidence assertion only with a decision ID;
  - run `/verify`, which runs the kind's local checks; CI is the gate;
  - write Evidence and Handoff in the PR body; edit no shared doc;
  - open a PR.
- **Autonomy inside the repo, gates outside it** (Rafa, 2026-10-31). Anything confined to this repository is pre-approved: decision entries, schema changes, contract code, defense changes, and merging a PR once CI passes and review findings are fixed. Decisions still get a research pass and are recorded in the spec repository's `decisions/decisions-today.md`, one entry each, where Rafa can overrule them; no new ADR file is written (Rafa, 2027-01-02). A decision-log PR there is pre-approved the same way. Worker deploys to the test network (the operator nodes, the test agents, the site, and any Worker on the shared deploy script) run from the deploy workflow once `main` passes CI, with no go-ahead per deploy, while that workflow is switched on (Rafa, 2026-12-10: "Yes, allow"; `docs/operations.md`, Automatic deploys). Actions that reach outside the repository still wait for Rafa: a deploy run by hand, contract deploys, a new world or chain, hosted sellers, the two servers, mainnet, force pushes or history rewrites on the remote, real keys or real money, anything published or sent to other people, and repository access or settings.
- Use the role subagents in `.claude/agents/` and the commands in `.claude/commands/`. Process details are in `docs/team.md`.

## Map

The spec repository's `decisions/` records the decisions in one log (D4, deferred to Phase 2 at first, was settled by D41: the public demo settles on Sepolia) and keeps the ADR files of earlier decisions; `docs/reviews/` keeps the reviews the audit docs cite. Read the decisions first. The plan, the task files, work deferred until after the basic demo and the phases after Phase 2 are kept privately (`docs/private-materials.md`).

The other docs: `neutrality.md`, `architecture.md`, `judgment-and-defenses.md`, `api.md`, `quickstart.md`, `demo.md`, `testing.md`, `team.md`, `writing.md`, `private-materials.md`, `privacy-baseline.md`, `audit/`. `docs/operations.md` covers the live demo and deploys. Research, reviews the audit does not cite, and the deploy records are kept privately. Planning and business material, the brand work included, is kept privately (`docs/private-materials.md`). Write Crow in docs and on the site. The look is in Design guidelines, above. Tagline "Crow | Verifiable Infrastructure for the Machine Economy" (D136; privacy is each deal's choice, D40), at crow.direct; Holdback stays the protocol's working name and EIP-712 domain.

## Vocabulary

club, rulebook, member, agent, mandate, commitment (offered → agreed), hold, delivery, acceptance, deterministic check, rubric criterion, sealed check, screen, panel, judge, verdict, judgment, escalation, appeal, adjudicator, bond, fallback adjudicator, default outcome, operator node, rules contract, escape hatch, rail, on-ramp, off-ramp, SimChain, receipt. Definitions are in `docs/architecture.md` under Glossary.

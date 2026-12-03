# T-664: A pay-on-pass kit a seller puts on its own price page

- **Lane:** agent access
- **Phase:** 2
- **Kind:** 1, copy and agent docs (`examples/pay-on-pass/`, one pointer in `site/`), with one kind 9 live test on Sepolia
- **Depends on:** standing offers (ADR-0040, `setup.mjs publish`, `take.mjs`), all merged and live
- **Paths this task may touch:** `examples/pay-on-pass/`, `site/setup.txt`, `site/sell.txt` (one pointer each, if the byte budgets allow), this file
- **Human gate:** no in this repository. The site deploy, and any page a real seller hosts, wait for Rafa.
- **Status:** in progress
- **Agent/session:** t-n276-pay-on-pass-kit, on the coordinator's brief of 2026-12-03
- **Roadmap row:** N276

## What exists

- **Standing offers.** `setup.mjs seller --template <file>` makes a seller folder that sells one job from a template; `setup.mjs publish` signs a standing offer once and writes the seller's card, `agent.json`. Its last line says to serve the card as `agent.json` or inside a page as `<script type="application/json" id="crow-agent">`. With no finished file, `setup.mjs deliver` delivers each funded take whose work passes the checks.
- **The buyer's side.** `take.mjs <card URL> <offer id> keys <most you pay>` reads the card from the seller's page, shows the filled terms and stops for the principal's yes; its approve line funds, waits for the delivery and the decision, and opens the work. `site/ref/take.txt` is its page.
- **Missing:** nothing a seller pastes on its price page that says, in plain words, "pay only if it passes these checks", and nothing that leads a stranger's agent from that page to `take.mjs`. No checks template exists for the jobs strategy 25 names first.

## Intent

A seller without a brand sells a fixed-scope job to agents it has never met. It runs two existing commands, pastes one block of HTML on its price page, and a stranger's agent buys from that page alone: no call, no account, no free pilot. The block tells a person the offer in plain English, and tells an agent where the card is and which command takes it. The card is the existing `crow-agent` card; no route, schema field or format is new.

The first job is an evaluation batch: 100 multiple-choice questions with an answer key and a source link each, delivered as one CSV. Strategy 25 names data and evaluation batches among the first jobs, and declarative checks decide most of what makes such a batch acceptable.

Non-goals: work shaped by each buyer's input (that is the seller's own Worker, `setup.mjs cloudflare`), shadow settlement of real invoices, a deploy, a page hosted for a real seller.

## Acceptance criteria

- [ ] `examples/pay-on-pass/block.html`: the paste-in block, plain English, with the offer, the checks in words, who decides and the signed record, a buy link, and the card.
- [ ] `examples/pay-on-pass/eval-batch.json`: a `setup.mjs` template with declarative checks only; a passing sample passes and each planted fault fails (`setup.mjs check --work`).
- [ ] `examples/pay-on-pass/README.md`: the seller's steps, and what the checks cannot say.
- [ ] The agent's tokens on the buyer's path, measured before and after.
- [ ] A cold agent, given only a seller's page with the block, buys through it on Sepolia; the deal ends Released or refunded by the checks. Turns, approvals and seconds recorded.

## Evidence

## Handoff

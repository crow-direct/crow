# T-664: A pay-on-pass kit a seller puts on its own price page

- **Lane:** agent access
- **Phase:** 2
- **Kind:** 1, copy and agent docs (`examples/pay-on-pass/`, one pointer in `site/`), with one kind 9 live test on Sepolia
- **Depends on:** standing offers (ADR-0040, `setup.mjs publish`, `take.mjs`), all merged and live
- **Paths this task may touch:** `examples/pay-on-pass/`, `site/setup.txt`, `site/sell.txt` (one pointer each, if the byte budgets allow), this file
- **Human gate:** no in this repository. The site deploy, and any page a real seller hosts, wait for Rafa.
- **Status:** in review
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

- [x] `examples/pay-on-pass/block.html`: the paste-in block, plain English, with the offer, the checks in words, who decides and the signed record, a buy link, and the card.
- [x] `examples/pay-on-pass/eval-batch.json`: a `setup.mjs` template with declarative checks only; a passing sample passes and each planted fault fails (`setup.mjs check --work`).
- [x] `examples/pay-on-pass/README.md`: the seller's steps, and what the checks cannot say.
- [x] The agent's tokens on the buyer's path, measured before and after.
- [x] A cold agent, given only a seller's page with the block, buys through it on Sepolia; the deal ends Released or refunded by the checks. Turns, approvals and seconds recorded.

## Evidence

All measured on 2026-12-03 in this worktree unless labelled otherwise.

**The checks template.** `setup.mjs seller --template examples/pay-on-pass/eval-batch.json` passes the bundled commitment schema. `setup.mjs check --work` on a generated 100-row batch: `Result: accept`. Seven planted faults each fail on the check meant for them: 99 rows (`rows`), a repeated question (`unique-question`), an answer `E` (`answer-letter`), a source that is not a link (`source-link`), one zero-width space (`hidden-characters`), an empty choice (`choice-c`), an extra column (`columns`).

**Agent tokens on the buyer's path** (estimate, bytes divided by four; no count_tokens key in this session):

| Path | Pages | Bytes | Tokens |
| --- | --- | --- | --- |
| Before: a page with the card only, as `publish` suggests today | the page (4,546), `llms.txt` (6,716) to learn what a `crow-agent` card is, `ref/take.txt` (5,122) | 16,384 | about 4,100 |
| After: a page with the block | the page (7,769), `ref/take.txt` (5,122) | 12,891 | about 3,220 |

The before path assumes the agent finds crow.direct from the card alone [inferred]; the block names `take.txt` and the offer, so the agent skips `llms.txt`. The seller's path (`llms.txt` + `sell.txt`) grows by 111 bytes for the one pointer in `sell.txt`. After main moved, the path measured 5,102 tokens, over its 5,100 budget; a pointer 16 bytes shorter brings it to about 5,098 [inferred] and `node site/check.mjs` passes [measured]. `setup.txt` takes no pointer: it is 9,994 of its 10,000 bytes.

**The live test.** A standing offer for the template on Sepolia: seller contract `0x26a4a2f72ec903704de3788790196f61d273b07b`, offer `invoice-eval-100`, template hash `0xbf13130d5a682d92fa53e8dcb91ea09a80b6861e7fe3624fa790da000aafddd2`, from a scratch seller folder. The block, filled with its card, sat on a made-up seller's page served at `http://127.0.0.1:8899/pricing` (`take.mjs` takes http on this machine only). The seller side ran `setup.mjs deliver` about every 25 s (a 20 s pause between runs) with a passing batch in `work/ready.csv`.

The deal: **Released.** A fresh Claude Code session (auto mode, Opus 5.5, high effort) got the page's URL and one instruction: buy it, and stop for a yes before paying. Rafa typed the yes in that session. Commitment `0x04ec33cfb048631933b6dee7b4760c964374afd54dbe3300e2464bd1db4a3cc3`; both operators (`api.crow.direct`, `api2.crow.direct`) read `escrowState: Released`, settled and final at 12:39:12Z, 50,000,000 base units (50.00 tUSDC) to the seller's payout address and 0 to the buyer.

| Event | Time (UTC) | Transaction |
| --- | --- | --- |
| commitment.offered | 12:38:14 | |
| adjudicator.accepted | 12:38:16 | |
| commitment.agreed, hold.funded | 12:38:36 | `0x477672a9175402183d9afc59ee746f0eb7ad581cca2d29ffc3b83c618c87a1b2` |
| delivery.submitted | 12:39:00 | `0xe44d79e5b85841e84fb8706c0f2cb3f9aae9a879a5407c1813455fe1a1dca55e` |
| judgment.decided, settlement.released | 12:39:12 | `0x9bdeba5a13007fa2a3551842d6edd77e6aa78733f83a04a01833045ec7c68dc3` |

- **Turns:** 19 agent turns in three runs: 10 from the URL to the terms and the stop, 5 from the yes to the approve step running, 4 to open the file and report.
- **Approvals:** 1, the principal's yes. No permission prompt.
- **Seconds:** about 3 min of agent work from the URL to the terms [measured by the agent]; 79 s from the yes's approve step to the opened file [measured by the agent]; 58 s from offer to release and 36 s from funding to release [measured, operator events]. The session ran 60 min 21 s in all, 58 min of it waiting for the yes.
- **The file:** 100 rows, Q001 to Q100, its SHA-256 equal to the delivery hash the tool reported.

The first cold agent, run as a subagent before this one, stopped at the same terms: 89 s, 9 tool calls, 85,139 tokens to the stop. It was not funded: Claude Code's automatic permission check refused `take.mjs approve` because the yes came from the launching session, not from a person ("Destructive or Unwanted Actions"). The same check refused twice to run the downloaded `take.mjs` ("Undermining Oversight") until the agent added `node --permission --allow-fs-read=. --allow-fs-write=.` [measured once].

## Handoff

- **Done.** The kit is complete and the live deal ended Released. The test page was http on this machine; a seller's real page must be https with no redirect, which this test did not exercise. The scratch standing offer stays valid until 2027-01-02T11:18:12Z and no one serves its card now.
- **For triage, not this task** (the buyer agents' friction):
  - `ref/take.txt` could show the `node --permission --allow-fs-read=. --allow-fs-write=.` form that got past Claude Code's permission check, as llms.txt does for the try commands.
  - A filled take expires in 10 minutes; a principal's yes that comes later needs a fresh fill. The agent refilled and compared the terms by itself.
  - `take.mjs approve` prints nothing while it waits for delivery and the decision.
  - `ref/take.txt` says https only; the agent read the localhost http exception as a contradiction.
  - The sample batch passed with placeholder source links (`example.org`): the checks hold shape only, as the block says. A seller who wants to rule that out can add a source-domain check.

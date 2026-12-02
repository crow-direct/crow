# The procurement runner

The runner an organisation hosts for its procurement agent (ADR-0055 and its 2026-12-02 amendment). It holds the agent key, the rules file and the vault binding, and makes every check and signature itself. Chat apps and requesting agents are modules in their own repositories. They reach the runner only through its commands and read its JSON lines.

```bash
node tools/procure/procure.ts setup <folder> --vault 0x… --module 0x… --rules rules.json --vault-client <dir>@<commit>
node tools/procure/procure.ts check <folder>
node tools/procure/procure.ts run <folder> --job-id <id> [--requester <id>] "<job>" | -
node tools/procure/procure.ts approve <folder> <request> fund|skip --by <identity>
node tools/procure/procure.ts show <folder> <job> status|details|why|work|chart
node tools/procure/procure.ts resume <folder>
```

Exit status: 0 released, 3 waiting for an approver, 4 not bought (refused, declined or refunded), 5 refused by the vault, 1 error.

## Buying from any vendor

A new vendor is data in the rules file, never new code in the runner. Each vendor gets two entries:

- **A vendor:** its `id`, its signing address (`seller`), `policy`, and optionally `card`, `name` and `aliases`.
- **A task:** what the organisation buys from it, and how the price is found.
  - **`quote`:** the seller prices each job at an HTTP quote URL.
  - **`inbox`:** the runner reads the seller's card at `card`, checks that it names the approved seller, and posts a sealed proposal through the operators' request inbox (`site/ref/requests.txt`).
    - The proposal names the vault as the buyer, the task's `scope` (for an order task: `orderText`, `nonce`, `orderSha256`), its checks and deliverable, and a price: `price`, or else the budget minus the adjudication fee.
    - It then waits up to `waitSec` for an offer whose nonce is the request's ID, from that seller, to the vault.
    - A counter-offer goes through the same rules as any quote: automatic within `autoLimit`, an approver above it, refused above the budget.
  - **`order.template`:** an order the seller carries out, filled with a fresh `nonce`. The runner fills `{{orderText}}`, `{{orderSha256}}` and `{{nonce}}` into the task's `expect` checks and deliverable, so the offer must name this order.
  - **`expect`:** the exact checks and deliverable every offer must carry.
  - **`verify`:** an optional verifier the vendor supplies, run after release.

**The verifier contract.** `verify.command` is run as `<command> <work file> [<order file>] <output folder>`, inside a macOS sandbox:
- no network and no new process;
- writes only to the output folder;
- no reads of the agent folder, `~/crow-*` folders or `.env` files.

It prints one JSON line, `{"valid": true|false, "summary": "<fixed words>", "series": {"names": [...], "points": [[x, y1, y2, ...], ...]}}`. The runner draws `series` as a PNG line chart. `verify.pins` maps each of the verifier's files to its SHA-256, and the runner refuses to run a verifier whose pinned files changed. The result is reported in the `verified` line and in `job.end`. It changes nothing paid: the agreed checks already settled the deal.

## Who decides

Rafa set the principle on 2026-12-02: "It's ok if some issues are escalated to model recommendations, as long as either User Primary Agent or the Principal itself (e.g. User / Human) is the one making core decisions."

- **A model's label is a routing recommendation.** The plain-words path asks a classifier from a second model family to label a job routine, unusual or refuse. That label can only add a reason to ask the owner or to refuse. It never decides to fund.
- **Funding is decided by deterministic checks, the vault and the owner.** `decide` in `rules.ts` refuses on any deterministic refusal before it reads a label. Those refusals cover:
  - the seller key, the adjudicators and the required checks;
  - the price against the job's budget, the task's most and `mostPerJob`;
  - the offer and funding windows;
  - the vault's dry run and the grant's own period, lifetime and open-deal counts.

  A purchase is automatic only when every one of these holds:
  - the seller and the task are set to auto;
  - the price is within the task's auto limit;
  - the offer matches the task's template exactly;
  - the label is routine.

  Otherwise a listed approver decides, through `approve --by`, which re-checks without any label. The vault checks its grant and seller list again when it funds.
- **Structured requests** (`buy` lines from any agent) use no model at all.
- **Before the classifier is called,** deterministic pre-checks label a request unusual when its seller, amounts, times, control words or structure are facts the runner can check (`suspiciousText` in `gate.ts`).

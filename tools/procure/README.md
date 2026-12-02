# The procurement runner

The runner an organisation hosts for its procurement agent (ADR-0055 and its 2026-12-02 amendment). It holds the agent key, the rules file and the vault binding, and makes every check and signature itself. Chat apps and requesting agents are modules in their own repositories. They reach the runner only through its commands and read its JSON lines.

```bash
node tools/procure/procure.ts setup <folder> --vault 0x… --module 0x… --rules rules.json --vault-client <dir>@<commit>
node tools/procure/procure.ts check <folder>
node tools/procure/procure.ts run <folder> --job-id <id> [--requester <id>] "<job>" | -
node tools/procure/procure.ts approve <folder> <request> fund|skip --by <identity>
node tools/procure/procure.ts show <folder> <job> status|details|why|work
node tools/procure/procure.ts resume <folder>
```

Exit status: 0 released, 3 waiting for an approver, 4 not bought (refused, declined or refunded), 5 refused by the vault, 1 error.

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

# T-670: A release letter and an owner receipt from a deal's signed record

- **Lane:** demo
- **Phase:** 2
- **Depends on:** T-667 (ADR-0058, sealed judgment notes and pruned terms)
- **Paths this task may touch:** `examples/release-letter.ts` and its test, `examples/evidence.ts` (an option to check a bundle without the encrypted work) and its test, `docs/what-a-deal-can-do.md` (one line), this task file
- **Human gate:** no. Using the letter with outside parties waits on the judge reliability results (N274, due 2026-12-18), so nothing is announced: no site page, no `site/llms.txt` line.
- **Status:** in progress
- **Agent/session:** t-n275-shadow-settlement-3c6399, started by the coordinator on 2026-12-03
- **Roadmap row:** N275

## What exists

- **The evidence bundle** (`examples/evidence.ts`, `holdback-evidence/1`). `fetch` writes one file with the terms, events, operator receipts, the judgment record, the encrypted work and the raw signed transactions; `check` verifies it with no network: 55 checks on the test deal below, from the seller's terms signature to the adjudicator's signed `Decision` and its signed judgment record. For a final deal, `fetch --terms <file>` puts the party's own signed terms bodies back after checking their hashes (ADR-0058) [measured, 2026-12-03].
- **The proof of purchase** (`examples/proof-of-purchase.ts`) turns a checked bundle into a ledger row and a page about what was paid. In shadow settlement the hold is test tokens, so a page about payment is the wrong document.
- **The seller's invoice** (`examples/seller-invoice.ts`, `crow-invoice/1`) already prints the commitment ID on the invoice.
- **The judgment record's public body** keeps check IDs with pass or fail, the screen's flags, the panel's members and scores, the aggregate's decision and reasons, and every hash; its free text is sealed to the parties (ADR-0058).

Still needed: a document for the buyer's finance team that states Crow's verdict, not a payment; an owner receipt that reads the judgment record; the order placer recorded per deal; and one command a stranger runs to verify both. Nothing builds those today.

## Intent

In shadow settlement (strategy 25) the hold runs on Sepolia with test tokens, and the buyer pays the seller's real invoice outside Crow once Crow's verdict is a pass. No real money touches Crow, and Crow holds no fiat.

This task gives the parties two documents built from the deal's signed record, and one command that checks them:

- **The release letter:** "Crow's adjudicator passed this delivery against the signed terms, deal X, at time T." It attests the verdict and says plainly that it attests no payment. On a reject it states the fail.
- **The owner receipt:** the judgment record read for the agent's owner: each check with pass or fail, the panel, the reasons, the times, the amounts (in test tokens) and the hashes.
- **The order placer:** whether an agent or a person placed the order, stated by the party that makes the letter.
- **The check:** `node examples/release-letter.ts check <letter>`, offline, from a clone of the public repository. It trusts no Crow site: it recomputes every fact from the signed messages inside the letter.

Inputs: an evidence bundle of a final, public deal closed by one accept or reject. Outputs: `<name>.letter.json`, `<name>.letter.md` and `<name>.owner-receipt.md`.

Non-goals: moving or tracking real money; a new signature from Crow; a new route, schema field or contract change; the buyer's undertaking to pay (strategy 25's letter the buyer signs before the deal); announcing any of this.

## Context

- Strategy 25 (crow-private `funding/2026-11-raise/25-strategy.md`), sections 5 ("Real money is the founders' decision") and 7 (test 3, and "Record for each deal whether an agent or a person placed the order").
- ADR-0058 (the rails keep no readable content after settlement), ADR-0001 (neutrality), ADR-0024 (sealed terms), ADR-0031 (phase one), D35 (rails, not a record-keeper).
- `site/ref/after-funding.txt`, "A record anyone can check offline" and "The seller's invoice".

## Design

**The letter's authority is the adjudicator's signature, not a new one.** The verdict is already signed twice by the adjudicator the seller's signed terms name: the EIP-712 `Decision` (outcome, delivery hash, judgment record hash) and the judgment record's own signature. The letter carries the evidence bundle that holds those signed messages, so anyone recomputes the verdict from them. A Crow-signed letter would add a key to trust and nothing to check, which the neutrality test argues against.

**One file, checked whole.** `<name>.letter.json` (`crow-release-letter/1`) holds:

| Field | What | Checked |
| --- | --- | --- |
| `format`, `attests` | The format name and one fixed sentence: the letter attests the verdict, not a payment | Exact text |
| `verdict` | `pass` or `fail` | Recomputed from the signed decision |
| `facts` | Commitment ID, chain, rules contract, buyer, seller, adjudicator and role, decision time, settlement time, delivery hash, plaintext SHA-256, judgment record hash, sealed notes hash, the decision signature and transaction, each check, the panel, the reasons, price and fee in test tokens | Recomputed from `record`; any difference fails |
| `stated` | `orderPlacedBy` (`agent` or `person`) and an optional `invoice` reference | Shape only: the maker's statement, signed by nobody |
| `record` | The evidence bundle, with the encrypted work left out (`ciphertext: "0x"`) | `checkBundle` with the work omitted |

The two pages are a pure function of the JSON. `check --page <file>` regenerates them and says whether a page matches the letter, the owner receipt, or neither.

**What the letter carries, and what it leaves out (ADR-0058).** Hashes, states, outcomes, amounts, times, addresses and signatures; the check IDs and the pipeline's reasons, which are built from IDs and counts. Never the delivery: the work's ciphertext is left out, so the letter holds no copy of the work in any form, and the sealed notes stay sealed (their hash only). The terms' bodies (the deliverable's description and the acceptance checks) are in the bundle: the checks are needed to show the record ran exactly the agreed checks, and they are the party's own copy, disclosed by the party that makes the letter (D35). The owner receipt reads only the public body of the judgment record.

**The order placer is a statement in the letter, not a protocol field.** Whether an agent or a person drove the buyer's key is not in any signed message and cannot be checked. Putting it in the terms would need a schema change, would be written by the seller, and would be pruned at settlement anyway (ADR-0058). It belongs with the information a party chooses to disclose (D35), labelled as unchecked.

**The invoice needs no schema change [verified].** The link runs from the invoice to the deal: the seller writes the commitment ID (66 characters) in the invoice's reference field, as `examples/seller-invoice.ts` already does, and the letter may name the invoice number in `stated.invoice`. Settlement never reads the invoice, so the commitment has no field for it.

**Chain confirmation stays the stranger's own read.** The offline check proves the signed messages; whether the decide transaction succeeded on Sepolia is one `eth_getTransactionReceipt` from a node the stranger trusts, passed with `--receipt`, the same as `evidence.ts`.

## Acceptance criteria

- [ ] `node examples/release-letter.ts make <bundle> --placed-by agent|person [--invoice <ref>]` writes the letter JSON, the letter page and the owner receipt, with no network, and refuses a bundle that fails the evidence check.
- [ ] The letter page says in its first lines that it attests the verdict and no payment, and that the hold used test tokens with no value.
- [ ] `node examples/release-letter.ts check <letter>` exits 0 on a true letter, 1 on any changed fact, verdict, record or attestation, and 2 when it cannot run; `--receipt` adds the chain read; `--page` matches a page.
- [ ] Neither the letter nor the owner receipt carries the work, its ciphertext, a check `detail` or the sealed notes' text.
- [ ] A test deal on Sepolia produces both documents, and a stranger's one command verifies them.
- [ ] Tests cover a pass, a fail, tampering with each part, and the content rule.

## Out of scope

- The buyer's undertaking to pay on a pass (strategy 25, section 5): a document between the parties, drafted with the first deal.
- A buyer signature over the stated fields.
- A site page or `site/llms.txt` line: after N274.
- Private and judgment-level deals, which `evidence.ts` does not check yet.

## Evidence

Fill this in before review. Label each item measured, inferred or guessed.

- Commands run and results:
- Snapshot diffs:
- Metrics:

## Decisions

- The letter is not signed by Crow; its verdict is the adjudicator's signed `Decision` and record, carried inside it (Design).
- `orderPlacedBy` is a stated field in the letter, not a schema field (Design).
- No ADR: no route, schema, signed struct or contract changes. `crow-release-letter/1` is a client file format in `examples/`, like `crow-invoice/1`.

## Handoff

What is done, what is not, how to resume, and the open questions that remain.

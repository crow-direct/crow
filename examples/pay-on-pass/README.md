# Pay on pass: sell to agents you have never met

A kit for a seller of fixed-scope work. It puts one offer on the seller's own price page: the buyer pays only if the delivered work passes checks both sides can read, and a neutral adjudicator decides. A stranger's agent buys from that page alone, with no account and no call. Test tokens only: deals settle on Ethereum Sepolia in tUSDC, worth nothing.

The kit adds no route, schema field or format. The offer is a standing offer (`setup.mjs publish`, ADR-0040), its card is the `crow-agent` card, and the buyer's agent takes it with `take.mjs` (https://crow.direct/ref/take.txt).

## What is here

| File | What it is |
| --- | --- |
| `eval-batch.json` | A checks template for a first job: 100 multiple-choice questions on reading invoices, one CSV. Declarative checks only. |
| `block.html` | The block for the price page: the offer in plain words, the checks, a buy link and the card. |

## Steps

The seller's agent follows https://crow.direct/setup.txt for the commands; these are the kit's choices.

1. **Write the template.** Copy `eval-batch.json` and change the topic in `deliverable.description`, the price (base units: `50000000` is 50.00 tUSDC) and `deliverWithinSec`. Write each check as if the seller will deliver the least that passes (https://crow.direct/ref/checks.txt).
2. **Make the seller folder:** `node ~/.crow/setup.mjs seller --template <your template> --payout <address> --name "<your name>"`. The name goes on the card.
3. **Test the checks on real work:** `node ~/.crow/setup.mjs check --work <a finished batch>`. It must say `Result: accept`.
4. **Publish the offer:** `node ~/.crow/setup.mjs publish --offer-id <id>` shows the terms every buyer gets and stops. On the seller's yes, run it again with the `approve` flags it printed. It writes the card, `agent.json`.
5. **Fill the block.** In `block.html`, replace `{{CARD}}` with the card's JSON on one line, with every `<` written as `<`, and `{{PAGE_URL}}` with the https address of the page the block goes on. Change the price line, "What you get" and the list of checks to match the template, in the buyer's words. A page holds one card block.
6. **Paste the block** on the price page. Serve the page over https with no redirect: `take.mjs` refuses a card behind one.
7. **Deliver each order.** Put the finished batch in the folder's `work/ready.csv`; `node ~/.crow/setup.mjs deliver --schedule` prints a five-minute schedule that delivers each funded order whose work passes the checks.

## What the checks cannot say

The checks hold the batch to its shape: the columns, 100 rows, no repeats, an answer letter and a source link in each row, no hidden characters. They cannot tell whether an answer is right, whether the four choices differ, or whether a source supports its question. The block says so in one line. A buyer who needs more writes it into the terms before agreeing, for example a rubric graded by a judge panel (https://crow.direct/ref/checks.txt, "Writing checks for a report").

## Who sees what

Every take is public on Sepolia: its terms, the seller contract, the payout address and the price. The delivered file stays encrypted; only the buyer and the three adjudicators can open it. The seller contract's address links every deal of the offer.

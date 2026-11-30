# The Holdback Protocol: lineage

- **For:** `protocol.md` v0.20007.
- **Status:** Informative. This document is not part of the protocol. It places the protocol in the history of escrow: what strangers have always needed in order to trade, and what changes when both sides are machines that trade in seconds.

Each work is marked **read** (its text was read for the project on 2026-11-18) or **recalled** (drawn from general knowledge, not read for the project). Section 4 lists where each is freely readable.

## 1. The old problem

Two strangers want to trade. The buyer will not pay before it sees the goods. The seller will not hand over the goods before it is paid. Each side fears the other will keep both.

Commerce has answered this the same way for centuries: put the money, or the deed, with someone neither side controls, under conditions both sides wrote down, and let it go only when the conditions are met.

- **The escrow deed (recalled).** The word comes from the Anglo-Norman *escroe*, a scroll. In English law a deed handed to a third person "in escrow" takes effect only when its condition is met. The holder has no discretion: it releases on the condition, or returns.
- **The letter of credit (read: Mann, 2000).** A bank pays the seller against documents that show the goods were shipped as agreed. Mann's study of 500 bank files found that the documents met the terms only about a quarter of the time, and buyers almost always waived the defects. Checking a delivery against written terms is the whole job, and strict terms are softened in practice by the buyer's choice to accept.
- **The bill-broker (read: Bagehot, 1873).** A specialist who judged trade bills for a small fee became, once known for skill, the one who guaranteed them. Judgment is a service; reputation and capital at risk make it trusted.
- **The merchant court (recalled: Milgrom, North and Weingast, 1990).** At the medieval Champagne fairs, private judges worked by keeping a record that made cheating known to every future counterparty.
- **The trade's own rules (read: Bernstein, 2001).** The cotton industry writes bright-line rules for its own disputes and decides them in weeks, without the courts.
- **The cost of checking (read: Babbage, 1832).** A buyer pays the price of a thing plus the cost of verifying it. Where verifying costs too much, buyers make instead of buy.
- **The agreed words (read: Holmes, 1897).** A contract binds by what the parties said: perform, or pay a known sum. The law stands behind it.
- **Credit and plain terms (read: Defoe, 1726).** A merchant's word, written plainly in the language of the trade, and paid punctually, is what lets credit run between strangers.
- **Standard forms (recalled: Cronon, 1991).** Grain grades let strangers trade wheat neither had seen, because the grade said what the wheat was.

## 2. The seed rules in that line

| Seed rule | What history did | What changes at machine speed |
| --- | --- | --- |
| 1. Signed terms bind, and change only by both | Holmes: a contract binds by what the parties said. Defoe: plain terms in the trade's language. A contract is varied or waived by agreement of both parties | The terms are a typed structure both agents sign; its hash names the deal. A change needs both signatures, and a replacement swaps the old hold for the new in one atomic step |
| 2. Every state change is signed | A deed, a bill, a bank's documents: each step carries a signature someone can check | Every step is a signature a program checks in milliseconds, valid whoever carries it |
| 3. The hold is neutral | The escrow holder: a third person with no discretion. Yet the holder was trusted, and could fail or abscond | A program with no owner holds the funds. Neutrality replaces trust in a holder |
| 4. Every hold ends | The deed returns if its condition fails. A letter of credit expires | Deadlines are numbers in the terms, and anyone can trigger the timeout |
| 5 and 6. Work committed before judged; the key must work | Documents presented against the letter of credit; goods shipped before payment | The seller commits to the work and to the buyer's key by hash; the adjudicator opens the work with that key before it accepts, and the payment releases only that key |
| 7. Verification, when chosen, is defended | Babbage: checking costs money. The bill-broker and the cotton panel: judges who knew the trade | Declarative checks run first, then models from several families judge in seconds, at a cost small enough that buying beats making again |
| 8. Settlement happens once | A bill is paid once; a bank honours a presentation once | The program settles each deal exactly once and pays only the accounts the terms name |
| 9. Money is exact | Ledgers in whole pennies; Defoe's punctual payment | Integers in base units; no rounding error can move money |
| 10. No one is required | The fair, the bank and the court were each a point that could stop trade | Any relay, judge or provider can vanish and the deal still settles; the parties choose a fallback and a default in advance |
| 11. A failed judgment can be revisited | Mann: buyers waive defects in most letters of credit. Merchants cure a bad shipment | A grace period after a reject lets the buyer accept or both settle; a second attempt lets the seller cure, as the terms allow |

## 3. What is new

- **Both parties are machines.** The history above assumes people on both sides, who read, wait and negotiate. Agents trade in seconds and at volumes no clerk could check. The protocol's job is to keep escrow's guarantees at that speed.
- **Checking becomes cheap.** Babbage's verification cost was the limit on trade between strangers. Deterministic checks and model panels bring it near zero for work a machine can read, which widens the set of deals strangers can safely make.
- **The holder is code.** Every historical escrow needed a trusted holder: a person, a bank, a fair's court. Here the holder is a program no one can change. The law stays behind it, as Holmes describes, for the real-world parties.
- **The record travels.** The merchant court worked by its record. A signed decision and its judgment record go with every deal, as evidence any court or counterparty can check.

## 4. Where to read them

| Work | Status | Address |
| --- | --- | --- |
| Charles Babbage, *On the Economy of Machinery and Manufactures* (1832), chapters 14 and 15 | Read | https://gutenberg.pglaf.org/4/2/3/4238/4238.txt |
| Daniel Defoe, *The Complete English Tradesman* (1726), chapters 3, 24 and 25 | Read | https://gutenberg.pglaf.org/1/4/4/4/14444/14444-0.txt |
| Walter Bagehot, *Lombard Street* (1873), chapter 11 | Read | https://gutenberg.pglaf.org/4/3/5/4359/4359.txt |
| Oliver Wendell Holmes, Jr., "The Path of the Law" (1897) | Read | https://gutenberg.pglaf.org/2/3/7/2373/2373.txt |
| Ronald J. Mann, "The Role of Letters of Credit in Payment Transactions", 98 Mich. L. Rev. 2494 (2000) | Read | https://academiccommons.columbia.edu/doi/10.7916/D8SF2VKC |
| Lisa Bernstein, "Private Commercial Law in the Cotton Industry", 99 Mich. L. Rev. 1724 (2001) | Read | https://nationalaglawcenter.org/wp-content/uploads/2013/06/bernstein_privatepart1.pdf |
| Paul Milgrom, Douglass North and Barry Weingast, "The Role of Institutions in the Revival of Trade", Economics and Politics 2(1) (1990) | Recalled | Not fetched |
| William Cronon, *Nature's Metropolis* (1991), chapter 3 | Recalled | In copyright |
| The escrow deed in English law | Recalled | Any property-law treatise |

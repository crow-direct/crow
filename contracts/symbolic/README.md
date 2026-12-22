# Symbolic tests

Tests that Halmos runs on symbolic inputs: one run stands for every value of each argument. `docs/audit/formal.md` gives each check's result and what it assumes. This folder is outside `test/`, and it compiles under its own Foundry profile, so `forge test` never compiles it.

## What a check does

- **It starts one deal from any stored state.** `RulesHarness.setDeal` writes any stage, attempt, time `t1`, seed tag, reason, decider and posted delivery hash for the deal, reachable or not. The block time is any time.
- **It makes one call with any arguments** and states what must hold if the call lands. A call that reverts shows nothing and costs nothing.
- **The escrow is a recorder** (`EscrowRecorder`). It takes the five calls the rules contract makes, refuses nothing, moves no token, and counts what each call asked for. So a check sees every escrow call the rules contract would make, also one the real escrow would refuse.
- **Signatures are free.** The search may pick any signature that passes the check. That covers every call a signer could ever have authorized. It says nothing about who can forge a signature.
- **The beacon answers every round** (`BeaconAnswers`), so the fallback's and the appeal adjudicator's paths are open to the search.
- **The terms name the deployment's token.** The commitment ID hashes the token as a hex string, which Halmos cannot follow for an unknown address. Terms with another token never fund.
- **The key proof's index is fixed in each check:** the buyer's envelope is the first or the second entry of the delivery's key list (`check_earlyAccept_envelopeFirst`, `..._envelopeSecond`, and the same pair for a settlement). Halmos cannot follow an unknown index into calldata, and the lists it searches have at most two entries.
- **The later steps assume terms that could have funded** (`_funded`): the deadlines in order, `fallbackBy` at most the last RFC 3339 instant, each window within 32 bits. `check_agreeAndFund` shows that funding lands with no other terms, and a stored deal is always found by the ID of the terms that funded it.

## What the checks say together

- **`check_closed_*`:** a closed deal takes no call, whatever the arguments.
- **One check per function:** when the call lands, the stage before it, the block time against the deadline, the stage after it, and exactly what the escrow was asked to do. Every payment named has the terms' two money addresses, the rules contract as operator, the deployment's token, price + fee as the amount and the commitment ID as salt (`_paymentOfTerms`). A fee goes only to the adjudicator whose turn it is (`_feeOnlyTo`).
- **`check_paymentInfo_*`:** the payment's amount and expiry are the exact sums, or the call reverts.
- **`Digests.sym.t.sol`:** two messages with one struct hash have the same fields; two message types never share a struct hash; one struct hash gives different digests on two deployments and on two chains. Halmos treats keccak256 as a function without collisions. The two-chains check leaves out the chain of deployment: there the contract uses the separator it stored when it was built, and Halmos does not tie that stored number to the hash of an unknown chain ID, so it would report a false equality. `test/crosscheck/TokenAndDomain.t.sol` covers that case with real hashes.

## Run it

Halmos is not pinned in this repository. The recorded run used Halmos 0.3.3 (`pip install halmos==0.3.3`, Python 3.11 or later).

```bash
FOUNDRY_PROFILE=symbolic halmos --forge-build-out out-symbolic --solver-timeout-assertion 120000
```

One contract, or one check:

```bash
FOUNDRY_PROFILE=symbolic halmos --forge-build-out out-symbolic --contract RulesSymbolicTest --match-test '^check_reclaim'
```

Halmos builds with its own compiler output. If it prints "No tests", a plain `forge build` under this profile has replaced that output: delete `out-symbolic` and `cache-symbolic` and run it again.

A full run takes one to two hours on a laptop. The checks of `decide`, `earlyAccept` and `mutualSettle` take the longest.

The Solidity files carry no comments: the repository's comment guard keeps descriptions out of new Solidity files, so they are here.

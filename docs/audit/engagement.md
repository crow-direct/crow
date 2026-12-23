# The audit engagement

This page is the note an outside audit's terms point to: what the auditor reads, what is excluded, and what comes back. Start the reading itself at [`README.md`](README.md).

**State, 2026-12-23: no audit is under way, and no code is tagged for one.** The outside audit reads the next contract version once it is frozen, and not the deployed phase-one contracts. Rafa decided that on 2026-12-23 (D152 in crow-spec's [`decisions/decisions-today.md`](https://github.com/crow-direct/crow-spec/blob/main/decisions/decisions-today.md)). D152 amends D77 and D80, which had the audit read the phase-one contracts.

## What to audit

- **The code, once it is frozen:** the next contract version, on the branch `contracts-next`, whose signing domain has the version `0.9`. Three parts are read together:
  - `HoldbackRules.sol`, with `HoldbackTypes.sol` and their interfaces;
  - `HoldbackStandingSeller.sol` and its interface, the seller's standing-offer contract;
  - `DrandQuicknetBeacon.sol`, the drand verifier.
- **The freeze ends with a git tag, and this page will name it.** Until then the branch changes, and nothing on it is the engagement's code. No audit tag is made on `main`.
- **What the freeze still needs** [documented: D152]:
  - a decision on the design review crow#1414;
  - the merge of `main` into `contracts-next`;
  - the fuzz, invariant, mutation and formal runs on the merged result;
  - the tag.
- **The deployed phase-one contracts are not the target.** `contracts/src/` at the tag `contracts-phase-one-2` runs on Sepolia with test tokens. The pages of `docs/audit/` on `main` are the record of that version: what it does, how it was tested and what is known about it. An auditor may read them for background.
- **The docs:** `docs/audit/` at the tag, when it is made.
- **The code does not change during the audit.** Fixes land in the build after it, not in the code under review (D77; D152 keeps this).

## What is excluded

- **Every row of [`known-issues.md`](known-issues.md).** Crow found these itself: the accepted limits, the phase-one cuts and the review's RR-1 to RR-5 (section 10). Do not report a listed issue as a new finding. Say so where you rate a listed issue higher than the page does, or where its stated bound does not hold.
- **The dependencies,** relied on unchanged: Commerce Payments' `AuthCaptureEscrow` and `ERC3009PaymentCollector`, Solady, OpenZeppelin, Multicall3 ([`scope.md`](scope.md), "Third-party code"). How `HoldbackRules` uses them is in scope.
- **What a token issuer can do to its own token** (freeze, pause, blacklist).
- **Everything off chain:** the operator API, the adjudicator service, the judgment pipeline, the site and the test tokens.

## Where to look hardest

Each is a place where a defect would move held funds outside the signed terms:

1. **Signatures.** EIP-712 hashes against `packages/core` (`Vectors.t.sol`), ERC-1271 signers in every role, and replay across deals, deployments and chains.
2. **The escrow's operator.** Every `authorize`, `capture`, `void` and the buyer's own reclaim on the escrow, and the escrow's expiry against the deal's deadlines.
3. **Deadlines and stages.** Each timeout opens exactly at its deadline, and nothing settles twice.
4. **The drand verifier.** `DrandQuicknetBeacon.sol` and the rounds the rules contract asks it for.
5. **The phase-one cuts.** Party appeals, bonds, Permit2 and third-party payouts were removed (ADR-0031). Check that no removal left a path open.
6. **What the next version adds.** The seller's cancel, the return for cure, the grace period after a reject, the key a delivery commits to, and the seller's standing-offer contract.

## What comes back

- **One report,** with each finding's severity, the file and line at the tag, how to reproduce it (a Foundry test where possible) and the smallest fix.
- **In the template's shape where it fits:** the public worked example is [`spec/examples/commitment.audit-report.example.json`](../../spec/examples/commitment.audit-report.example.json). The deal's terms say which of its checks apply.
- **Delivered through the deal:** the audit is a Crow deal, paid through Crow's own escrow in test tokens on Sepolia. The terms set the price, the delivery deadline and the acceptance checks.

## Contact

- **Questions during the audit:** the maintainer, `rafaeldavid` on GitHub, or the channel the deal names.
- **A vulnerability outside this scope:** GitHub's private vulnerability reporting ([`SECURITY.md`](../../SECURITY.md)).

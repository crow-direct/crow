# The audit engagement

This page says what an outside audit of Crow Vault is asked to read, what it may leave out, where the maintainers most want a second opinion, and what they ask to get back. Nothing here is a promise of a date or a result. The Vault runs on a local chain and on Sepolia with test tokens only, and no outside audit has read it.

## What to audit

The ten files of `vault/src/` at the tree `b94ec9cb91722d8fc7867747aaaf828f7c35d18e` ([`scope.md`](scope.md)): 1,505 lines, 948 nSLOC. The properties to hold are the invariants V1 to V13 of [`invariants.md`](invariants.md). In one sentence each:

1. No payment passes any limit of any grant on its path in the vault that pays, nor the state, the per-payment limit or the merchant list of any grant above it in an ancestor vault. An ancestor vault's period, lifetime and open limits count the fill of a child vault, not the child's payments (K-5, K-19).
2. Money leaves a vault only by a principal's withdrawal, a fill of a child vault, a child's return to its parent, the one ERC-3009 approval per charge, and the fee to the fixed sweeper.
3. The vault approves exactly one digest per charge, for exactly the charged amount, to the payee the principal pinned.
4. The fee never lets a limit be passed, and no withdrawal, fill or return takes the fee owed.
5. Nothing the vault, its principal or its agents do moves or shrinks a hold; a hold returns only to the vault or pays the terms' payout address.
6. A stop by authority always lands, and no one widens, resumes or reopens its own grant.
7. The vault signs as a buyer only for a deal it paid or would pay, on the word of live authority over the paying grant.

## What is excluded

- Holdback's rules contract, Commerce Payments and Solady, except where the vault's use of them is wrong. Holdback has its own package, `docs/audit/` at the repository's root.
- `script/`, `client/` and `test/`, except as evidence.
- The features [`scope.md`](scope.md) lists as not built.
- The known issues of [`known-issues.md`](known-issues.md), unless a finding shows a worse consequence than the page records.

## Where to look hardest

In the maintainers' order of concern [inferred from the analysis of 2026-12-22]:

1. **The seam with Holdback.** `HoldbackModule.agreeAndFund` derives the amount, the deadline, the escrow's expiry and the collector's nonce as the rules contract does. A wrong derivation should fail closed. The module's counterparty key binds the payout address and three adjudicators, and nothing else in the terms.
2. **What the vault signs after funding.** `_signedAsBuyer`'s funded branch answers yes for any of the four buyer messages when live authority over the paying grant signs. That includes a settlement by agreement with any payouts Holdback allows (VA-8, crow#1167).
3. **The transient approval.** `charge` writes it and `isValidSignature` reads it for the token. With a fee, the pending-approval guard ties a withdrawal, a fill and a return to the token's `authorizationState`.
4. **Authority across vault boundaries.** `_above`, `signsAbove`, `pathLive`, `checkPath` and `checkDelegable` each continue into the parent vault. A child's root extends its parent grant.
5. **The period window** when authority changes a period's length (K-2).
6. **Gas.** The list call's cap and its floor, which VA-11 showed was too low for one kind of list, and path walks with no depth limit.

## What the symbolic work does not cover

[`formal.md`](formal.md) says which properties were proved from any state, which only inside a bound, and which were left to tests. In short: the results are for a fee of 0, one clock time and a period of one day; the per-grant step is proved for a path of any length, and a whole `charge` over three grants; grants on a charged path name no list; nothing finished at a fee above 0; nothing symbolic runs through the real Holdback contracts.

## What comes back

- Findings with a severity, the affected lines, a way to reproduce (a failing Foundry test is ideal) and a suggested fix.
- A statement of what was read and what was not.
- A second pass over the fixes.

## Contact

Report through GitHub's private advisory form for this repository: the **Security** tab, then **Report a vulnerability** (`vault/SECURITY.md`). Do not open a public issue for a vulnerability.

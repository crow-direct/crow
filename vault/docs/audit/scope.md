# Audit scope

## Summary

- **In scope:** the ten Solidity files in `vault/src/`, 1,505 lines, 948 nSLOC [measured: `wc -l`, Aderyn 0.6.8's file summary].
- **The code is frozen by its tree, not by a date.** The code to audit is `vault/src/` at the git tree ID `b94ec9cb91722d8fc7867747aaaf828f7c35d18e`: the build deployed on Sepolia on 2026-11-26 (`8decee3`, tree `468fc00c320b7f44a025dd114a27218f6ec12a99`) with one constant changed, the fix for finding VA-11 ([crow-direct/crow#1452](https://github.com/crow-direct/crow/pull/1452)) [measured: `git rev-parse` on both, 2026-12-22]. [`README.md`](README.md) names the commit to tag.
- **Relied on, out of scope:** Holdback's rules contract at its tag `contracts-phase-one-2`, Coinbase Commerce Payments, Solady, and the token.
- **No outside audit has read this code.** It has had AI reviews from two model families and this analysis. It runs on a local chain and on Sepolia with test tokens only.

Labels: **measured** (produced by the named command or test), **documented** (stated in the file cited), **inferred** (concluded from reading).

## In scope

| File | Lines | nSLOC | What it is |
| --- | --- | --- | --- |
| `src/CrestVault.sol` | 624 | 495 | The vault: grants, limits and counters, child vaults, payments, the fee, both ERC-1271 answers |
| `src/ICrestVault.sol` | 402 | 159 | Its interface: every function, event and error, with the descriptions. Also `ICrestList`, `ICrestEscrowModule` and `ICrestBuyerModule` |
| `src/modules/holdback/HoldbackModule.sol` | 176 | 143 | The Holdback venue: funds a hold from a vault and rebuilds the four buyer messages |
| `src/modules/holdback/IHoldbackModule.sol` | 105 | 38 | Its interface |
| `src/CrestFactory.sol` | 62 | 45 | Creates vaults and child vaults as minimal clones |
| `src/ICrestFactory.sol` | 40 | 17 | Its interface |
| `src/CrestFeeSweeper.sol` | 28 | 19 | Collects fees to a fixed destination |
| `src/ICrestFeeSweeper.sol` | 22 | 8 | Its interface |
| `src/CrestAllowList.sol` | 23 | 14 | The default merchant list |
| `src/ICrestAllowList.sol` | 23 | 10 | Its interface |
| **Total** | **1,505** | **948** | [measured: `wc -l src/*.sol src/modules/holdback/*.sol`; `aderyn .` at the deployed tree] |

The contract descriptions live in the interface files. Read `ICrestVault.sol` before `CrestVault.sol`.

**Build.** Solidity 0.8.28, the IR pipeline, optimizer at 200 runs, EVM `prague` (`foundry.toml`). Foundry 1.0.0 and a solc binary pinned by SHA-256, as CI installs them (`.github/workflows/ci.yml`, job `vault`).

## The frozen code and how to confirm it

```sh
git rev-parse <commit>:vault/src
```

The answer for the commit to audit is `b94ec9cb91722d8fc7867747aaaf828f7c35d18e`. The deployed build is `git rev-parse 8decee3:src`, `468fc00c320b7f44a025dd114a27218f6ec12a99`: the Vault was its own repository until 2026-12-04, with `src/` at its root, and its history came into this repository unchanged. `git diff 8decee3:src <commit>:vault/src` shows the one difference between them.

What changed in `src/` and when [measured: `git diff --stat <commit>:src origin/main:vault/src`]:

| From | To | Change |
| --- | --- | --- |
| `821f5f7` (2026-11-25), the build [`readiness.md`](readiness.md) scopes, equal to the tag `vault-stable-1` | `8decee3` (2026-11-25) | 38 lines added and 11 removed in `CrestVault.sol` and `ICrestVault.sol`: the fixes for RT-2 and SF-4. Each approval's transient slot is keyed under a tag. With a fee, a withdrawal, a fill and a return are refused while a payment of the transaction is unpulled |
| `8decee3` | `main` on 2026-12-22, before the fix | Nothing. Only tests, test vectors, documents and the thin client changed |
| `8decee3` | The tree to audit | 3 lines added and 2 removed in `CrestVault._listAllows`: the gas margin before a list is asked is 6,600 in place of 4,000, and its comment says why (VA-11) |

**Which build is deployed.** Sepolia runs a factory, an implementation, a Holdback module and a default list from `8decee3`, at the addresses in `deployments/11155111.json`. Its vaults have the old margin, which matters only for a merchant list that is an account with delegated code (VA-11). The fix implies a redeploy, which waits for the maintainer: `CrestVault`'s runtime and creation code change, and with them `CrestFactory`'s creation code and so its CREATE2 address. The Holdback module, the default list and the sweeper are byte for byte the same [documented: the independent review of crow-direct/crow#1452]. Vaults already created keep the old margin. Sourcify holds an exact match for the runtime and the creation code of all four [documented: `deployments/README.md`, measured there on 2026-11-26]. The fee rate is 0 and the sweeper is address 0. The module was deployed with `VAULT_IS_BUYER` true. An earlier factory from `36485df` stays on Sepolia for the vaults made from it and is retired for new ones; its module takes the agent's key as a deal's buyer (K-1).

## Third-party code: out of scope, relied on

| Code | Version | What the vault relies on |
| --- | --- | --- |
| Holdback's rules contract (`HoldbackRules`, `HoldbackTypes`, `IHoldbackRules`) | The submodule `vault/lib/holdback` at `978aa38d`, Holdback's tag `contracts-phase-one-2` | It funds a hold once per commitment ID, checks the seller's, the adjudicator's and the buyer's signatures, pays a hold only to the terms' payout address or back to the payment address, and has no owner. Its own package is `docs/audit/` at the repository's root |
| Coinbase Commerce Payments (`AuthCaptureEscrow`, `ERC3009PaymentCollector`) | `6b0a5ef3`, through Holdback's submodule | The escrow's `reclaim` pays only the payer, and only after the authorization's expiry. The collector pulls with `receiveWithAuthorization` to itself for exactly the amount |
| Solady (`LibClone`, `ECDSA`, `EIP712`, `SafeTransferLib`) | `5ea5d9f`, through Commerce Payments' submodule | Minimal clones at deterministic addresses; `tryRecover` returns 0 for a bad signature; a clone's EIP-712 domain names the clone, not the implementation |
| The token | Chosen by the principal at creation | A plain ERC-20 with ERC-3009: no fee on transfer, no rebasing, no hooks, an honest `balanceOf`, and a contract payer asked through ERC-1271 |

[`holdback-pin.md`](holdback-pin.md) says what moving the Holdback pin to the escrow contracts on `main` would take.

## In the repository, out of scope

- `script/Deploy.s.sol` and `script/sourcify-verify.mjs`: the deploy and its checks. They hold no funds. `test/Deploy.t.sol` and the fork suites test them.
- `script/mutate.mjs` and `script/mutants.json`: the mutation run of [`test-quality.md`](test-quality.md).
- `client/`: the off-chain thin client.
- `test/`: 688 tests and 23 symbolic properties. They are the evidence, not the subject.

## Not built, so not in scope

These are features on the issue tracker, not defects: a second chain (crow#1148), more than one asset per vault (crow#984), a backup owner (crow#986) and purchases without a yes (crow#987). [`known-issues.md`](known-issues.md), section 4, lists where the contracts differ from the Vault protocol spec.

## Trust assumptions and privileged roles

No contract has an owner, a pause of its own, an upgrade path, `selfdestruct` or `delegatecall` [measured: `test_defense_noSelfdestructCallcodeOrDelegatecall_inTheVaultFactoryOrModule`, and the selector allowlists in `test/Selectors.t.sol`]. [`threat-model.md`](threat-model.md), section 2, lists every role with what it can and cannot do. In short:

- **The top principal** owns its vault: it withdraws, enables modules and acts on every grant. It cannot reach money in a hold.
- **An enabled module** is trusted by the principal that enabled it. It names the key whose grant is charged, and the vault pays only the payee the principal pinned for it.
- **The token** is trusted to be what the table above says.
- **Whoever deploys, creates or relays** keeps no role.

## Prior reviews

| When | What | Where it is recorded |
| --- | --- | --- |
| 2026-11-19 to 2026-11-25 | AI reviews, re-reviews, cross-checks and red teams of each build, each leaving tests under `test/review/`, `test/crosscheck/` and `test/redteam/` | `docs/design.md`, sections 8, 12 and 17 to 20 |
| 2026-11-25 | The readiness pass at `821f5f7`: invariants V1 to V13, campaigns, 12 mutants, static analysis, a red team (RT-1, RT-2, four observations) | [`readiness.md`](readiness.md) |
| 2026-11-25 | A second review by a model from another family, two passes (SF-1 to SF-4) | [`readiness.md`](readiness.md), section 7 |
| 2026-12-22 | This analysis: four review passes, 23 symbolic properties, static analysis, the deep campaigns and a partial mutation run | [`known-issues.md`](known-issues.md), [`formal.md`](formal.md), [`test-quality.md`](test-quality.md) |

## Where to start reading

1. `src/ICrestVault.sol`, the contract description at its top.
2. `CrestVault.charge` and `_chargeOne`: every payment goes through them.
3. `CrestVault.isValidSignature` and `_signedAsBuyer`: the two ERC-1271 answers.
4. `HoldbackModule.agreeAndFund` and the four message views.
5. [`engagement.md`](engagement.md), "Where to look hardest".

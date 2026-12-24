# Audit package: start here

This page is where an outside auditor of Crow Vault's contracts starts. Crow Vault (contract names `Crest*`) is a spending-limits wallet for AI agents: a principal's vault holds one token, each agent's key gets a grant with limits, and every payment is checked and counted at every grant on its path in the vault that pays, in the transaction that commits the money. A payment from a child vault is also checked, in every vault above it, against each grant's state, per-payment limit and merchant list; it is not counted there, since the fill that put the money in the child was (K-5, K-19). Its first venue is Holdback, the escrow behind Crow: a vault funds a hold as the deal's buyer and payer. The Vault runs on a local chain and on Ethereum Sepolia with test tokens only, and no outside audit has read it.

The code to audit is the ten files of `vault/src/`, at the git tree `b94ec9cb91722d8fc7867747aaaf828f7c35d18e`. That tree is the build deployed on Sepolia since 2026-11-26 (`8decee3`) with one constant changed, the fix for finding VA-11. The commit to tag for the audit is the merge commit on `main` of the pull request that adds this package, once the fix ([crow-direct/crow#1452](https://github.com/crow-direct/crow/pull/1452)) and the tests ([crow-direct/crow#1458](https://github.com/crow-direct/crow/pull/1458)) are in. Check it with `git rev-parse <commit>:vault/src`. No tag has been made.

Labels: **measured** (produced by the named command or test), **documented** (stated in the file cited), **inferred** (concluded from reading).

## Reading order

1. This page: the system on one page, how to build and test, and the dated figures.
2. [`engagement.md`](engagement.md): what to audit, what is excluded, where to look hardest, what comes back.
3. [`scope.md`](scope.md): the files with their line counts, the frozen tree, the dependencies, the trust assumptions and the prior reviews.
4. [`threat-model.md`](threat-model.md): assets, actors, trust boundaries, assumptions and attack classes.
5. [`state-model.md`](state-model.md): what is stored, the life of each record, the combinations that must never occur, and every field a signature binds.
6. [`invariants.md`](invariants.md): thirteen properties, each mapped to its tests and symbolic properties, with the recorded runs.
7. [`formal.md`](formal.md): the symbolic properties: which are proved from any state, which only inside a bound, and what is left to tests.
8. [`known-issues.md`](known-issues.md): every finding with its severity and status, the known limits, and where the contracts differ from the protocol spec. Do not report these as new.
9. [`functions.md`](functions.md): each external function by caller, checks, events and calls; the no-admin rule; the static-analysis triage.
10. [`events.md`](events.md): every event and what a reader of the log should know.
11. [`test-quality.md`](test-quality.md): the mutation run and what the tests do not cover.
12. [`holdback-pin.md`](holdback-pin.md): what moving to a newer Holdback would take.
13. [`readiness.md`](readiness.md): the dated record of 2026-11-25, written for an automated scan of the build before this one. It is kept as it was, so it is out of date in places: it names one test by the name it had at the tag `vault-stable-1`, `test_finding_RT2_theTokenGetsAYesForTheFeesPendingFlag`, which is `test_attack_RT2_theFeesPendingFlags_getANoFromTheToken_refused` today, and its counts are those of its day.

`docs/design.md` is the design record, with the reason for each decision. `docs/spec-map.md` maps the protocol spec's rules to the code.

## The system on one page

Five contracts are in scope. `CrestVault` is the only one that holds money. `CrestFactory` creates vaults as minimal clones of one implementation. `HoldbackModule` is stateless: it has a vault charge a grant and forwards Holdback's own funding call. `CrestAllowList` is the default merchant list. `CrestFeeSweeper` forwards fees to a fixed destination.

```mermaid
flowchart LR
  subgraph scope["In scope: vault/src"]
    F["CrestFactory"]
    V["CrestVault<br/>(a clone per principal)"]
    C["CrestVault<br/>(a child vault)"]
    M["HoldbackModule"]
    L["CrestAllowList"]
    S["CrestFeeSweeper"]
  end
  subgraph deps["Relied on, out of scope"]
    R["HoldbackRules"]
    E["AuthCaptureEscrow"]
    PC["ERC3009PaymentCollector"]
    TK["Token (ERC-20 + ERC-3009)"]
  end
  P["Principal"] -->|"withdraw, setModule, grant, stops"| V
  A["Agent key"] -. "signs the agreement" .-> M
  Anyone -->|"agreeAndFund"| M
  F -->|"create, initialize"| V
  V -->|"createChild"| F
  V -->|"fundChild"| C
  C -->|"returnToParent"| V
  C -. "checkPath, isAbove, payeeOf" .-> V
  M -->|"charge"| V
  M -->|"agreeAndFund"| R
  R -->|"authorize"| E --> PC
  PC -->|"receiveWithAuthorization"| TK
  TK -. "isValidSignature: the approved digest" .-> V
  R -. "isValidSignature: the buyer's messages" .-> V
  V -. "allows" .-> L
  V -->|"collectFee"| S
  V -->|"reclaim"| E
```

**One payment** [documented: `ICrestVault.sol`, `IHoldbackModule.sol`]:

1. An agent's key signs Holdback's agreement for a deal that names the vault as buyer and payer.
2. Anyone sends Holdback's own `agreeAndFund` call to the module. The module recovers the key from the agreement and has the vault `charge` that key's grant with the hold.
3. The vault checks and counts the hold, with its fee, on the key's grant and every grant above it, asks every merchant list on the path, and in a child vault asks its parent. One refusal reverts everything.
4. The vault approves one ERC-3009 digest, for the rest of the transaction: from the vault, to the escrow's collector, for exactly the hold.
5. The module forwards the call. Holdback checks the seller's, the adjudicator's and the buyer's signatures, asking the vault for the buyer's. The collector pulls; the token asks the vault, which says yes for that digest only.
6. The hold ends by the deal's terms. The money goes to the terms' payout address or back to the vault. Anyone then tells the module, which ends the commitment in the vault.

**Money leaves a vault only five ways:** the principal's withdrawal, a fill of a child vault, a child's return to its parent, that one approval per charge, and the fee to the fixed sweeper.

**No admin.** No owner, no pause of the system, no upgrade. A vault is a minimal clone that delegates every call to one fixed implementation; no other `delegatecall` exists. Whoever deploys, creates or relays keeps no role.

## Build and test

Run these from `vault/`, after a recursive checkout of the submodule (the four `git submodule update` commands of the `vault` job in `.github/workflows/ci.yml`). Foundry 1.0.0, Solidity 0.8.28. A cold build takes about 6 minutes on a laptop: the IR pipeline compiles Holdback's contracts for the tests.

```sh
forge test
```

```sh
FOUNDRY_PROFILE=deep forge test --match-path 'test/{invariant,fuzz}/*'
```

```sh
uvx --from halmos==0.3.3 halmos --match-contract '^VaultSymbolic(NoFee|Fee|LargestFee)$' --storage-layout generic --loop 4 --solver-timeout-assertion 300000
```

```sh
node script/mutate.mjs
```

```sh
CREST_FORK_URL=<sepolia-rpc-url> CREST_FORK_BLOCK=<a block behind the head> forge test --match-path 'test/fork/*'
```

## The dated figures

All measured on 2026-12-22 and 2026-12-23 on a laptop that three sessions shared, unless a row says otherwise.

| What | Figure | Where |
| --- | --- | --- |
| Code in scope | 10 files, 1,505 lines, 948 nSLOC | [`scope.md`](scope.md) |
| Findings of this analysis | 13: 1 Medium, 7 Low and 5 Info. One is fixed in the source (VA-11); the rest are documented or wait for the maintainer | [`known-issues.md`](known-issues.md) |
| Review passes | 4 on this build, each with its own angle, 104 kept tests; 2 more on the 0.9 module | [`known-issues.md`](known-issues.md), [`holdback-pin.md`](holdback-pin.md) |
| The whole suite, at the tree to be tagged | 683 of 688 tests passed, 0 failed, 5 skipped (the fork suites, which need an RPC, and one test that needs `--isolate`) | [`invariants.md`](invariants.md) |
| The deep campaign | 38 of 38 passed in 3,015 s; 100,000 to 200,000 calls for each invariant | [`invariants.md`](invariants.md) |
| Symbolic properties | 23, all run at a fee of 0: 12 proved inside their bounds, 10 passed inside Halmos's loop bound, 1 shows less than its name. None finished at a rate above 0 | [`formal.md`](formal.md) |
| Mutation | 149 mutants defined; 23 ran against a light tier of tests: 21 killed, 2 survived | [`test-quality.md`](test-quality.md) |
| Static analysis | Slither 0.11.6: 51 results, none of High impact. Aderyn 0.6.8: 1 High and 7 Low detectors. None holds on reading | [`functions.md`](functions.md) |
| Fork suites on Sepolia | 6 of 6 passed at block 12,391,769; one test skipped | [`invariants.md`](invariants.md) |
| Deployed | Sepolia, since 2026-11-26, from `8decee3`; fee rate 0 | [`scope.md`](scope.md) |

## What this package does not claim

- It does not say the Vault is secure. It says what was checked, how, and what was not.
- The symbolic properties hold inside the bounds [`formal.md`](formal.md) states, for the vault alone. Nothing symbolic runs through Holdback's contracts.
- The campaigns use a plain mock token and the default list. Hostile tokens, lists, sweepers and modules are covered by unit tests only.
- Every review so far was by AI models, from two families, and by this analysis.

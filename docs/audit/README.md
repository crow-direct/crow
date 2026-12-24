# Audit package: start here

This page is where a reader of Crow's contracts starts. Crow (protocol name Holdback) is escrow for AI agents: a buyer's funds are held, the seller delivers, an adjudicator the parties chose decides, and the funds are released or refunded. It runs on Ethereum Sepolia with test tokens only.

**What the outside audit reads (D152, 2026-12-23).** The outside audit reads the next contract version (signing domain 0.9), which this branch, `contracts-next`, builds: the rules contract with its types, the seller's standing-offer contract and the drand verifier. It starts once that version is frozen and tagged; no tag exists yet, and the branch still changes. It does not read the deployed phase-one contracts. [`engagement.md`](engagement.md) says what the engagement covers and what the freeze still needs [documented: D152 in crow-spec's `decisions/decisions-today.md`, which amends D77 and D80]. Most of these pages still describe the deployed version and mark the next version's changes as "next contract version". They stay the record of the deployed pilot; a full description of the frozen version is not written yet.

The deployed code is `contracts/src/` at the git tag `contracts-phase-one-2`, the fixed version, deployed on Sepolia since 2026-11-19. Read these pages from `main`, which corrects them after the tag; on `main` the tag's five source files are unchanged, and `contracts/src/` and `contracts/test/` hold more: the seller's standing-offer contract and its tests (below). The first version, the tag `contracts-phase-one-1`, was deployed on 2026-11-13; an outside firm's automated scan read it, and the firm's fix review read the fixed version ([`outside-scan.md`](outside-scan.md)).

**The fixed build.** D80 (2026-11-18) had the outside audit read the fixed build, which carries an outside scan's contract fixes (T-527, T-528 and T-529) from the lane `contracts-audit-ready` and has the tag `contracts-phase-one-2`. D152 moved the audit to the next contract version. On the lane, [`state-model.md`](state-model.md), [`threat-model.md`](threat-model.md) TA-11 and the deployer's row, and [`functions.md`](functions.md), "The fixed build", describe it; the dated sections stay records of the tag.

**The build on `main` (2026-12-22).** `contracts/src` on `main` is the tag's five files, unchanged, plus two files the tag does not have: `HoldbackStandingSeller.sol` and its interface, a seller's address for standing offers (ADR-0040). No outside reviewer has read those two [measured: `git diff --stat contracts-phase-one-2 e562f1c4 -- contracts/src` lists only them]. A security review by Crow's own agents read all seven files on 2026-12-22 and found no way to move held funds outside a deal's signed terms; what it found is in [`known-issues.md`](known-issues.md), section 1a, and what it proved, bounded or could not settle is in [`formal.md`](formal.md). It is not an audit by human reviewers. The figures for `main` are in "Figures as of 2026-12-22", below. The next contracts (signing domain 0.9) are on the branch `contracts-next` and are not what these pages describe.

Labels: **measured** (produced by the named command), **documented** (stated in the doc cited), **inferred** (concluded from reading).

## Reading order

1. This page: the system on one page, how to build and test, and the dated figures. The engagement's terms (what the audit reads, what is excluded, what comes back) are in [`engagement.md`](engagement.md).
2. [`scope.md`](scope.md): what is in scope and out, the cuts phase one made, the dependencies, the trust assumptions and the prior reviews.
3. [`threat-model.md`](threat-model.md): actors, assets, trust boundaries and attack classes.
4. [`state-model.md`](state-model.md): every state a deal can be in on chain, and the signed-field register.
5. [`invariants.md`](invariants.md): each property, the test or model property that checks it, and the recorded runs.
   [`formal.md`](formal.md): on the next contracts, each property that a model checker or a symbolic test settled, bounded or left open, with its command.
6. [`known-issues.md`](known-issues.md): what is open, accepted or fixed. Do not report these as new.
   [`outside-scan.md`](outside-scan.md): Zero Cool's automated scan of the deployed version and its review of the fixes, with every finding and its status.
7. [`events.md`](events.md): every event, who reads it and what it reveals.
8. [`functions.md`](functions.md): each external and public function by caller, input checks, events and calls; the no-admin rule; the static-analysis triage.
9. [`test-quality.md`](test-quality.md): coverage and mutation testing.

## The system on one page

Seven files are in scope: the five of the tag and the two of the seller's standing-offer contract. `HoldbackRules` is the only contract that holds a deal's state. It is the operator of Coinbase's Commerce Payments `AuthCaptureEscrow`, which holds the funds. It moves funds only on a signature it checks (EIP-712, or ERC-1271 for a contract signer) or on a deadline that has passed. No function of the rules contract reads `msg.sender` for authority, so anyone may relay any call. `HoldbackStandingSeller` is a signer, not a holder: it is the `seller` address of a deal, it answers the rules contract's ERC-1271 question from one key and one signed template, and it holds no money. Its only state is which templates its key revoked and whether the key retired it; those two writes are the only place `contracts/src` reads `msg.sender` ([`functions.md`](functions.md)).

```mermaid
flowchart LR
  subgraph scope["In scope: contracts/src"]
    R["HoldbackRules<br/>(rules contract)"]
    T["HoldbackTypes<br/>(library: EIP-712 hashes)"]
    IR["IHoldbackRules<br/>(interface, NatSpec)"]
    B["DrandQuicknetBeacon<br/>(BLS12-381 verifier)"]
    IB["IHoldbackBeacon"]
    SS["HoldbackStandingSeller<br/>(a seller's address: ERC-1271)"]
    ISS["IHoldbackStandingSeller"]
  end
  subgraph deps["Relied on, out of scope"]
    E["AuthCaptureEscrow v1.1.0"]
    C["ERC3009PaymentCollector"]
    TS["TokenStore"]
    TK["Token (ERC-20 + ERC-3009)"]
    P["EIP-2537 precompiles"]
  end
  Relayer["Anyone<br/>(operator, party, stranger)"] -->|signed messages| R
  R --- T
  R -. implements .-> IR
  R -->|"authorize, capture, void, reclaim"| E
  R -->|"verify drand round"| B
  B -. implements .-> IB
  R -->|"isValidSignature (when the seller is one)"| SS
  SS -. implements .-> ISS
  SS --- T
  B --> P
  E --> C --> TK
  E --> TS
  TS --> TK
```

A deal on chain [documented: [`state-model.md`](state-model.md), section 2]:

```mermaid
stateDiagram-v2
  [*] --> Held: agreeAndFund (seller, primary, buyer, payment address sign)
  Held --> Delivered: deliver (seller signs, before deliverBy)
  Held --> Refunded: reclaim (anyone, from deliverBy)
  Held --> Released: earlyAccept (buyer signs)
  Delivered --> Released: earlyAccept
  Delivered --> Released: decide, primary accepts
  Delivered --> Refunded: decide, primary rejects
  Delivered --> Escalated: decide, primary escalates
  Delivered --> FallbackJudging: triggerFallback (anyone, from judgeBy)
  FallbackJudging --> Released: decide, fallback accepts
  FallbackJudging --> Refunded: decide, fallback rejects, or triggerDefault from fallbackBy
  FallbackJudging --> Escalated: decide, fallback escalates
  Escalated --> Released: decide, appeal adjudicator accepts
  Escalated --> Refunded: decide, appeal adjudicator rejects, or triggerDefault
  Held --> Settled: mutualSettle (both parties sign)
  Delivered --> Settled: mutualSettle
  FallbackJudging --> Settled: mutualSettle
  Escalated --> Settled: mutualSettle
  Released --> [*]
  Refunded --> [*]
  Settled --> [*]
```

The primary may also decide in Held when its call carries the delivery. [`invariants.md`](invariants.md), "Stage transitions", gives every guard.

## Trust assumptions

Each is stated in full in [`scope.md`](scope.md), "Trust assumptions and privileged roles", and [`threat-model.md`](threat-model.md).

- **No admin.** No owner, pause, freeze, blacklist, upgrade proxy, `selfdestruct`, `delegatecall`, `receive` or `fallback`. `contracts/test/fuzz/NoAdmin.fuzz.t.sol` enforces it.
- **The deployer** fixes six constructor arguments of the rules contract once, and on the fixed build one of the beacon's (its pairing gas), and has no authority afterwards.
- **Operators** relay signed messages and hold no role in any contract.
- **A seller's standing-offer contract** answers for one key, fixed at its deployment and checked by ECDSA only. Its deployer gets no power. What the key signs once (a template) serves every buyer until the key revokes it, retires the contract, or the template expires ([`threat-model.md`](threat-model.md)).
- **Adjudicators** are named by the parties in the terms they both sign. Their decisions are final in phase one, and no adjudicator posts a bond.
- **The token** must be a plain ERC-20 with ERC-3009: no fee on transfer, no rebasing, no hooks. What a token issuer can do to its own token (freeze, pause, blacklist) is out of scope as a finding ([`known-issues.md`](known-issues.md), R-1).
- **drand** supplies the panel seeds for the fallback and an escalation; biasing a round needs a colluding threshold of drand nodes.
- **Commerce Payments** is relied on unchanged. Its published audits are listed in [`docs/reviews/2026-11-03-public-audit-crosscheck.md`](../reviews/2026-11-03-public-audit-crosscheck.md).

## The next contracts

The next version (domain 0.9: the return for cure and the grace period after a reject) is not deployed. Another model reviewed it on 2026-12-11 and 2026-12-12: [`docs/reviews/2026-12-12-next-contracts-gemini-review.md`](../reviews/2026-12-12-next-contracts-gemini-review.md). Its accepted limits are in [`known-issues.md`](known-issues.md), section 2.2a. The other pages here describe the deployed version.

## Glossary

The full glossary is in [`docs/architecture.md`](../architecture.md), "Glossary". The words the contracts use:

| Word | Meaning on chain |
| --- | --- |
| Terms | The seller's signed offer: parties, money addresses, price, fee, token, deadlines, adjudicators. Its hash is the commitment ID |
| Hold | The buyer's funds in the escrow for one deal: price plus fee |
| Payment address, payout address | The addresses that fund and receive refunds (buyer side) and that receive payment (seller side); each may differ from the signing address |
| Primary, fallback, appeal adjudicator | The three adjudicators the terms name. The fallback decides when the primary is late; the appeal adjudicator decides after an escalation |
| Escalation | A first decider hands the case to the appeal adjudicator instead of accepting or rejecting |
| Delivery | The seller's signed hash of the work and its encrypted keys |
| Key release | The event that gives the buyer the key to the work, in the same call that pays the seller |
| Default | A refund to the payment address when the deciding adjudicator's window passes |
| Beacon round | The drand quicknet round that seeds a panel; `BEACON_MARGIN` sets how far after a deadline it falls |

## Build and test

Prerequisites: Foundry v1.0.0, the version CI installs (`.github/workflows/ci.yml`, job `contracts`). `foundry.toml` pins the compiler and its settings but not Foundry itself.

```bash
git clone https://github.com/crow-direct/crow
```

```bash
git -C holdback checkout contracts-phase-one-1
```

```bash
git -C holdback submodule update --init --recursive
```

```bash
(cd holdback/contracts && forge build && forge test)
```

- **Submodules.** `contracts/README.md` initialises a shallow subset, which builds and tests. `deploy-sepolia.sh --check` needs the full recursive set to reproduce the exact metadata; the recursive command above completed on 2026-11-17 in several minutes [measured].
- **The full `forge test`** takes 8 to 30 minutes, nearly all in `test/differential/SideBySide.t.sol`. Add `--no-match-path test/differential/SideBySide.t.sol` for a quick run.
- **Coverage.** Plain `forge coverage` fails with "stack too deep", and so does `--ir-minimum` alone. Run `node contracts/scripts/coverage.mjs`, which adds `--ir-minimum` and the exclusions [`test-quality.md`](test-quality.md) explains.
- **Mutation testing:** `node contracts/scripts/mutate.mjs` ([`test-quality.md`](test-quality.md)).
- **Formal model:** `formal/check.sh` fetches a pinned, checksummed TLC into `formal/.tools/` and runs every config; `formal/check.sh safety` runs the safety configs in seconds.
- **Confirm the deployment:** `contracts/script/deploy-sepolia.sh --check <rpc-url>`, from `main`. It only reads. The RPC must serve receipts of old transactions: publicnode does not; Tenderly's public Sepolia gateway does [measured, 2026-11-17].

## Test accounts

- **Local:** the tests derive every key with `vm.addr` in `contracts/test/unit/Base.sol` and run on Foundry's in-process chain (chain ID 31337). No key or RPC is needed.
- **Sepolia:** the deployment's token is tUSDC, which anyone can mint (`contracts/script/TestUSDC.sol`). An auditor who wants to run a deal on Sepolia needs test ETH from a public faucet and any key of their own; the deployer and the operators hold no role.

## Contact

- **The audit engagement:** the maintainer, `rafaeldavid` on GitHub.
- **A vulnerability:** GitHub's private vulnerability reporting, as [`SECURITY.md`](../../SECURITY.md) describes. Do not open a public issue.

## Figures as of 2026-12-22: `main`

This section is a dated record of the review of 2026-12-22. Every number is measured by the command its row names unless a label says otherwise.

- **Commit:** `main` at `e562f1c4d9bd7d820938a6ba9f4f131d9325d029`. Its `contracts/src` has the tree `bceabab1a2f07b096d9e2e606d4745a120525a5a` [measured: `git rev-parse e562f1c4:contracts/src`]. No audit tag is made for this build (D152). A later commit of `main` holds the same contracts for as long as its `contracts/src` has that tree.
- **Deployed:** the five files of the tag, as the record says. The seller contract is not in the record: each seller deploys its own through the deterministic deployment proxy ([`scope.md`](scope.md)).

| File | Lines | nSLOC | Since the tag `contracts-phase-one-2` |
| --- | --- | --- | --- |
| `contracts/src/HoldbackRules.sol` | 593 | 378 | unchanged |
| `contracts/src/HoldbackTypes.sol` | 481 | 358 | unchanged |
| `contracts/src/IHoldbackRules.sol` | 496 | 111 | unchanged |
| `contracts/src/DrandQuicknetBeacon.sol` | 209 | 126 | unchanged |
| `contracts/src/IHoldbackBeacon.sol` | 21 | 5 | unchanged |
| `contracts/src/HoldbackStandingSeller.sol` | 272 | 212 | new |
| `contracts/src/IHoldbackStandingSeller.sol` | 229 | 71 | new |
| **Total** | **2,301** | **1,261** | |

Lines are `wc -l`; nSLOC is Aderyn's count.

### What ran on 2026-12-22 [measured]

| Run | Result | Where it is recorded |
| --- | --- | --- |
| Five independent review passes, each with Foundry tests for its claims | no way found to move held funds outside a deal's signed terms; findings low or informational | [`known-issues.md`](known-issues.md), section 1a; `contracts/test/attack/Review*.t.sol` |
| `formal/check.sh`, every config of both models | 147 of 147 meet expectations: 9 safety configs pass, 46 witnesses are reached, 76 broken variants fail as written, 16 liveness configs pass (137 on 2026-12-22, and the seller model's 34 again on 2026-12-23 with ten more broken variants) | [`formal.md`](formal.md), section 2 |
| Halmos 0.3.3 on `contracts/symbolic/` | 26 of 28 checks pass: 16 of the 18 of the rules contract and the 10 of the signed digests. The two settlement checks timed out: the search of every path finished with no counterexample, and the solver did not settle every query within 120 s each | [`formal.md`](formal.md), section 3 |
| Slither 0.11.6, `slither contracts --filter-paths "lib/\|test/\|script/"` | 66 results: 0 High, 11 Medium, 23 Low, 32 Informational; none is a defect | [`functions.md`](functions.md) |
| Aderyn 0.6.8, `aderyn contracts --src src` | 1 High class (`abi.encodePacked` of compile-time type strings, a false positive) and 6 Low classes over 7 files and 1,261 nSLOC; none is a defect | [`functions.md`](functions.md) |
| `RulesInvariants`, four seeds | 11 of 11 invariants pass on each seed: 102,400 calls per invariant in all | [`invariants.md`](invariants.md) |
| The fuzz suites at 10,000 runs | 17 tests pass, 11 of them fuzz tests of 10,000 runs each | [`invariants.md`](invariants.md) |
| Mutation testing of `HoldbackStandingSeller.sol` | 48 mutants: 47 killed in the run, and the survivor by a test the run added. None timed out, none was stale | [`test-quality.md`](test-quality.md) |

Not run for this record: the full `forge test` on a clean clone (CI runs it on every pull request), coverage, `deploy-sepolia.sh --check`, and the mutation lists of the rules contract, whose source did not change since the run [`test-quality.md`](test-quality.md) records.

**`deploy-sepolia.sh --check` no longer passes from `main`** [measured: the comparison it makes, not the script]. It refuses to go on when `contracts/src` differs from the record's commit, and `main` has the two seller-contract files more ([`scope.md`](scope.md)). Run it from the tag `contracts-phase-one-2` until the script compares only the deployed contracts' inputs.

## Figures as of 2026-11-19 (T-563): the fixed version

This section is a dated record. The deployment record, [`contracts/deployments/sepolia.json`](../../contracts/deployments/sepolia.json), stays the source for every address and setting.

- **Commits [measured]:** the record's `commit`, which the deploy built, is `1adfa55b7b6dabe94325b7731cbd3760f518e01d`; its `contracts/src` has the tree `c4edcfb1185a34f5a205d9170e0ae690c758c157`, the same as `d621291e`, the commit the fix review read. The tag `contracts-phase-one-2` points at the merge of the record into `main`.
- **Files in scope [measured: `wc -l`]:** `HoldbackRules.sol` 593 lines, `HoldbackTypes.sol` 481, `IHoldbackRules.sol` 496, `DrandQuicknetBeacon.sol` 209, `IHoldbackBeacon.sol` 21; 1,800 in all.
- **Deployment [measured: `sepolia.json`, Sourcify's API v2]:** five contracts, created on 2026-11-19 from block 12,169,902 by the deployer the record names. `deploy-sepolia.sh --check` printed that the record "matches the chain and the build at 1adfa55b…", and all five are an exact match on Sourcify, runtime and creation. `HoldbackRules` runtime: 20,839 bytes in the build artifact, against the EIP-170 limit of 24,576; its runtime hash with the immutables zeroed and the metadata cut equals the build's. The beacon takes its pairing gas, 250,000, as its constructor argument.

## Figures as of 2026-11-17 (T-499): the first version

This section is a dated record of the first version, deployed on 2026-11-13. The deployment record, [`contracts/deployments/sepolia.json`](../../contracts/deployments/sepolia.json), stays the source for every address and setting.

### Commits [measured]

| Item | Value |
| --- | --- |
| Tag `contracts-phase-one-1` | `27ab44e8bf359783116a95eb45102c95ce5c3ed6` |
| The record's `commit`, which the deploy built | `938c3fc6b2797c61a3a53a7b00679fbee1cc2906`, an ancestor of the tag with the same build inputs ([`scope.md`](scope.md)) |

### Files in scope [measured: `wc -l`; nSLOC counts non-blank, non-comment lines, and its total equals Aderyn's]

| File | Lines | nSLOC |
| --- | --- | --- |
| `contracts/src/HoldbackRules.sol` | 577 | 370 |
| `contracts/src/HoldbackTypes.sol` | 479 | 358 |
| `contracts/src/IHoldbackRules.sol` | 489 | 110 |
| `contracts/src/DrandQuicknetBeacon.sol` | 181 | 118 |
| `contracts/src/IHoldbackBeacon.sol` | 21 | 5 |
| **Total** | **1,747** | **961** |

### Compiler and dependencies [measured: `foundry.toml`, `git submodule status --recursive`]

- solc 0.8.28, `via_ir`, optimizer on with 200 runs, EVM version prague (for the EIP-2537 precompiles); metadata settings at Foundry's defaults (IPFS hash, CBOR on).
- Commerce Payments v1.1.0 at `6b0a5ef`; Solady 0.1.1 at `5ea5d9f`; OpenZeppelin Contracts 5.0.2 at `1edc2ae` (through spend-permissions 1.0.1 at `8aae4da`); forge-std 1.9.6 at `8ba9031` (tests only); Permit2 at `cc56ad0` (tests only in phase one).

### Deployment on Sepolia (chain ID 11155111) [measured: `sepolia.json`; Sourcify's API v2]

The five contracts' addresses (HoldbackRules, DrandQuicknetBeacon, AuthCaptureEscrow, ERC3009PaymentCollector and TestUSDC, which is out of scope) are in `contracts/deployments/sepolia.json`, which `examples/deployments.ts` (`SEPOLIA`) carries. Each is an exact match on Sourcify at `https://repo.sourcify.dev/11155111/<address>`.

- Each address on Etherscan: `https://sepolia.etherscan.io/address/<address>#code`. Etherscan's verification state was not read: the site refuses scripted requests. Blockscout reports `HoldbackRules` verified [measured].
- Constructor arguments of `HoldbackRules`, in order: the escrow, the collector, an expiry margin of 86,400 s, the beacon, the token, and a beacon margin of 29 s (the record's `contracts.HoldbackRules.args`).
- `deploy-sepolia.sh --check https://sepolia.gateway.tenderly.co` from `main` printed that the record "matches the chain and the build at 938c3fc6…" and exited 0 after 5 min 23 s. It compares each creation transaction's input with this build's creation code plus the encoded constructor arguments.
- Runtime size of `HoldbackRules`: 20,502 bytes on chain and in the build artifact, against the EIP-170 limit of 24,576.

### Tests at the tag, from a clean clone [measured]

| Run | Result | Wall time |
| --- | --- | --- |
| `forge build` | success; 3 warnings, all in `test/` | 16 min on a loaded machine |
| `forge test` | 67 suites, 505 passed, 0 failed, 0 skipped | 29 min 33 s on a loaded machine; CI took 7 min |
| invariant suites (`test/invariant/*`) | 41 passed; 256 runs and 25,600 calls per invariant | see [`invariants.md`](invariants.md) |
| `formal/check.sh`, every config | passed in CI on the tag's commit | CI run `43382656927`, 25 min |

### Coverage at the tag [measured: `forge coverage --ir-minimum` with `coverage.mjs`'s exclusions; 482 tests]

| File | Lines | Statements | Branches | Functions |
| --- | --- | --- | --- | --- |
| `DrandQuicknetBeacon.sol` | 59/59 | 86/86 | 8/8 | 14/14 |
| `HoldbackRules.sol` | 236/237 | 335/336 | 69/70 | 30/30 |
| `HoldbackTypes.sol` | 52/52 | 65/65 | none | 17/17 |

The two interfaces hold no executable code. The one line (`HoldbackRules.sol:165`, a calldata alias) and the one branch (`:236`, the false side of `role == ROLE_PRIMARY`) that show as missed run in every funded deal and in every fallback or escalation decision; [`test-quality.md`](test-quality.md) traces both to `--ir-minimum` source maps [inferred].

### Static analysis at the tag [measured]

- **Slither 0.11.6:** 58 results on in-scope files (0 High, 11 Medium, 19 Low, 28 Informational). Each was triaged: none is a defect. They are enum comparisons, zero-initialised sums, the ignored `paymentState` return, events after escrow calls (state is written first in every path), timestamp comparisons (the design), the BLS precompile calls and constants, and naming. Since the 2026-11-11 run ([`docs/reviews/2026-11-11-static-analysis.md`](../reviews/2026-11-11-static-analysis.md)) the bond vault's and the appeal's results left with those features; the only new results are 8 naming results on the interface's getters.
- **Aderyn 0.6.8:** 1 High class (8 instances: `abi.encodePacked` of EIP-712 type strings, a false positive) and 7 Low classes (21 instances), each a false positive or accepted.
- **`forge lint`** does not exist in Foundry 1.0.0.
- Every result with its answer is in [`functions.md`](functions.md); what the review read by hand and would fix in a next version is in [`known-issues.md`](known-issues.md), section 1, rows RR-1 to RR-5.

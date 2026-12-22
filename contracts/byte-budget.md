# Where `HoldbackRules` can find bytes (crow#1348)

Measured on 2026-12-22 on a copy of `contracts/` at `667f3bab` (branch `contracts-next`; solc 0.8.28, `via_ir`, 200 optimizer runs, EVM prague), for the security review of that day. No variant here is applied: this page is the plan crow#1348 asks for, and `contracts/src` is unchanged.

## The state

- `HoldbackRules` has 23,719 bytes of runtime code (**measured**, twice: before the first variant and after the last). The EIP-170 limit is 24,576 bytes, so 857 bytes are free.
- One change frees 2,914 bytes and changes nothing a client, a signer or an indexer can see. The runtime code carries the EIP-712 type strings and hashes them on every call (**measured**: the strings `CommitmentTerms(...)`, `Decision(...)`, `Delivery(...)` and nine more are in the runtime code). The compiler folds a type hash written as `keccak256("one string literal")`. It does not fold the 12 type hashes that `HoldbackTypes` writes as `keccak256(abi.encodePacked(...))` or `keccak256(bytes(CONSTANT))`.
- Every other variant in the issue saves between 4 and 165 bytes alone. Together, the nine that save anything add up to about 1,240 bytes.
- Two ideas from the issue make the contract larger once the type hashes are folded: the linked library (+123 bytes) and the `_refundAll` restructuring (+53 bytes).

How to read the labels: a number is **measured** when a build of that variant, or a count over the source, produced it. A statement is **inferred** when I reasoned it from the code and ran nothing to prove it. I ran no existing test. I ran one new check: each rewritten type hash equals the hash of its composed type string (passed).

## The table

Each variant stands alone against the 23,719-byte baseline unless the row says otherwise. Both size columns are **measured**. "Clients" means the TypeScript packages, the deploy script, the tests and the Vault's `HoldbackModule`. What the table says about the clients and the Vault is **inferred** from reading them at the same commit. Test counts are **measured** by grep.

| # | Variant | Runtime after (bytes) | Saved (bytes) | What changes for clients and the ABI | Signed field / EIP-712 type / external function / event | Audit cost |
|---|---|---|---|---|---|---|
| A | **Fold the type hashes** (found while measuring): write each of the 12 composed type hashes as `keccak256` of one string literal | 20,859 | 2,860 | Nothing. Same hash values (**measured** by the new check), same ABI, same events. `HoldbackStandingSeller` falls from 11,966 to 10,525 bytes. Gas per call falls (**inferred**) | None. The type strings and their hashes are the same; only how the source spells them changes | Low: one test that pins each literal to its composed string; `Vectors.t.sol` already pins the struct hashes to `packages/core` |
| A2 | A, plus the struct hash of "no unlock" as a constant in `sealedKeyHash` | 20,805 | 2,914 (35 alone) | Nothing | None | Low: one more pinned constant |
| A3 | A, with 0x literals instead of string literals | 20,859 | 2,860 | Nothing | None | Low, but 17 opaque numbers in the source; prefer A |
| 1 | Remove `typedDataHash(bytes32)` | 23,658 | 61 | Breaks the Vault: `HoldbackModule` calls it at 6 sites and must build the digest itself, as `HoldbackStandingSeller` already does. 44 lines in 12 test files; `SideBySide.t.sol` uses it to catch a changed domain | External function removed (selector `0xe4ed0770`) | Low here, medium in the Vault (a second copy of the domain rule) |
| 2 | `KEY_DECISION`, `KEY_EARLY_ACCEPT`, `KEY_MUTUAL`, `KEY_AFTER_REJECT`, `MUTUAL_FEE_SHARE_BPS` become internal | 23,554 | 165 | Five getters leave the ABI. I found no TypeScript reader. 25 lines in 8 test files read them; `NoAdmin.fuzz.t.sol` lists them; mutant M097 names the `public constant` line | Five external functions removed | Trivial |
| 3a | `returnedOf` and `curesOf` become internal | 23,590 | 129 (70 and 59 alone) | Two getters leave the ABI. `deploy-sepolia.sh` line 546 reads `curesOf`; the settlement client reads `curesOf` and uses its presence to detect cure support; the test ramp reads `returnedOf`. `CureHandler.sol` reads `returnedOf` | Two external functions removed | Low; the invariant handler needs a test-only getter |
| 3b | Drop `curesOf` and the count in `ReturnedForCure` | 23,587 | 132 | As 3a for `curesOf`, and the event loses `cures`, so its topic changes. Clients count `ReturnedForCure` events instead. One storage write per cure goes away | One external function removed; **one event changed**; one storage mapping removed | Low to medium: the state model and the adjudicator's cap on returns cite the count |
| 4 | `dealOf` as the mapping's own getter | 23,582 | 137 | Same selector and the same six words on the wire (**inferred** from the ABI rules). The ABI JSON returns six values, not one struct: TypeScript readers of `d.stage` and the Vault's `RULES.dealOf(id).stage` must change. 105 lines in 39 test files | External function's return type changed | Low, but the widest churn |
| 5a | `optimizer_runs` 200 → 1 | 23,715 | 4 | None in the ABI. After A2: 20,567 bytes, 238 saved. Gas per call rises (**inferred**); by how much: nothing, I ran no gas test | None; the compiler settings and so the runtime hash change | None on logic; rerun `GasPerDeal` |
| 5b | `optimizer_runs` 200 → 50 | 23,568 | 151 | As 5a. After A2: 20,670 bytes, 135 saved | As 5a | As 5a |
| 6 | `commitmentId` and `decisionHash` in a linked library | 22,073, plus a 4,618-byte library | 1,646 | No ABI change. **After A2 it costs bytes**: 20,928 against 20,805, plus a 2,565-byte library. The saving was the type strings moving out. `commitmentId` alone: 22,233 and a 2,794-byte library. `decisionHash` alone: 23,538 and a 2,009-byte library | None | High for nothing: a sixth contract to deploy first, link, record, verify and hash; the first DELEGATECALL in the system; one more call on every transaction |
| 7 | `WrongStage(Stage)` → `WrongStage()` | 23,642 | 77 | The error's selector changes and the stage leaves the revert data. The client matches the error by name, so it needs the new ABI only. 81 lines in 25 test files | Error selector changed | Low |
| 8a | Remove `Redelivered` | 23,554 | 165 | An indexer loses the marker "this delivery replaced X" and the hash X. Both follow from the earlier `JobSubmitted` and `ReturnedForCure` of the same deal. The settlement client already filters the event out. 2 lines in 1 test file | **Event removed** | Low |
| 8b | Remove `JobRejected` | 23,598 | 121 | An indexer loses the ERC-8183 draft name for a reject. `Decided` with outcome reject comes first in the same transaction and carries the same three values. I found no TypeScript reader. 9 lines in 5 test files | **Event removed** | Low; it ends ERC-8183 naming for rejects |
| 9 | `_refundAll` reads the amount from the `PaymentInfo` it builds | 23,772 | −53 (larger) | None. No path builds the struct twice: `_paymentInfo` has five call sites and each transaction reaches one (**measured** by reading). So there is nothing to remove; the nearest identical-behaviour edit grows the code, in both forms I tried | None | Not worth doing |
| 10 | Split (not built; see below) | — | at most 1,576 to 1,816 before stubs | Depends on the form | Depends on the form | High |
| B | One `abi.encode` in `commitmentId` and in `decisionHash`, no head/tail concat | 23,607 | 112 (113 after A2: 20,692) | None | None; the two central hashes are rewritten, same values (**inferred**; pinned by `Vectors.t.sol`) | Low to medium |
| C | Metadata tail off (`bytecode_hash = "none"`, `cbor_metadata = false`) | 23,666 | 53 | None in the ABI. Sourcify can no longer prove the exact source files (**inferred**) | None | None on logic; the verification step changes |
| D | Hoist the `appealGroundHash` check into `decide`'s first test | 23,666 | 53 | Same error, earlier: `InvalidMessage` now wins over `DeadlinePassed`, `BadSeed`, `BadSignature` | None | Low; revert order changes |
| E | Token ID hash as an immutable | 23,612 | 107 | Terms that name another token revert `InvalidMessage` before the stage check, in every function | None, but it edits the commitment-ID path | Medium; not worth 107 bytes |
| F | Six deployment parameters lose their getters | 23,244 | 475 | Breaks the Vault (`ESCROW()`, `TOKEN()`), the deploy check and the clients that read `EXPIRY_MARGIN` | Six external functions removed | Low on logic, high for operations |

Measured bundles:

- A2 + B: 20,692 bytes (**measured**), 3,027 saved, 3,884 free. No visible change.
- A2 + B + 2 + 3a: 20,398 bytes (**measured**), 3,321 saved, 4,178 free. Seven getters leave the ABI.
- A2 + B + 1 + 2 + 3b (with `returnedOf` internal) + 4 + 7 + 8a + 8b + D + E: 19,581 bytes (**measured**), 4,138 saved, 4,995 free. The savings add up: the sum of the single rows is within 30 bytes of this.

## The split (variant 10)

What each group weighs, measured by deleting it from the rules contract (first number against the baseline, second after A2; all **measured**):

| Group deleted | Bytes that leave | After A2 |
|---|---|---|
| `cancel`, `reclaim`, `triggerDefault`, `triggerRefund` and `_refundAll` | 1,582 | 1,576 |
| The same plus `triggerFallback` | 1,822 | 1,816 |
| `mutualSettle` and `_payOut` | 1,959 | 1,788 |
| `earlyAccept` | 943 | 937 |
| `decide` and its eight helpers | 6,909 | 6,376 |
| `deliver` | 436 | not measured |

- A second contract gains less than these numbers. Each moved function needs a forwarding stub in the rules contract, and the second contract needs its own copies of `commitmentId` and `_paymentInfo`. Row 6 shows the cost of compiler-made forwarding: moving two functions behind library calls grew the rules contract by 123 bytes (**measured**). A hand-written DELEGATECALL forwarder would cost about 60 bytes once and about 15 bytes per function (**inferred**, not built), so the four refund paths would net about 1,450 bytes.
- **A split by plain call changes the trust model** (**inferred**). The escrow lets only a payment's operator void and capture (`AuthCaptureEscrow.sol`, `onlySender(paymentInfo.operator)`), and the operator is the rules contract. The deal's word is in the rules contract's storage. A separate contract would need a new entry point that only it may call. That is the first privileged caller, and it ends "every entry point is permissionless".
- **A split by DELEGATECALL does not change the trust model** (**inferred**): code at an address fixed at deploy runs on the rules contract's storage and as the rules contract toward the escrow. It adds audit work: the first DELEGATECALL, a second set of immutables that must equal the first, and one more contract in every deploy, verify and runtime-hash step.
- The timeouts without `cancel` are the cleanest group: they check no signature, so the second contract needs no EIP-712 domain.

## Order of choice

1. Do A2 first: 23,719 → 20,805 bytes (**measured**), 857 → 3,771 bytes free, nothing visible changes, one pinning test.
2. If a feature needs more, add B (20,692 bytes **measured**), still with nothing visible. Keep 5b (135 bytes) and C (53 bytes) in reserve; 5b needs a gas run first.
3. Then trim the ABI in one release, cheapest first: 2 (165), 8a (165), 3a (129) or 3b (132), 4 (137), 8b (121), 7 (77). Take 1 last: 61 bytes, and it breaks the Vault.
4. Do not do 6, 9, E or F. After step 1, variant 6 costs 123 bytes and variant 9 costs 53 bytes.
5. Split only when a feature needs more than about 4,100 bytes. Then move the timeouts by DELEGATECALL, not by plain call.

## How it was measured

- **The build:** a Foundry profile that compiles `contracts/src` only, with the settings of `foundry.toml` (solc 0.8.28, `via_ir`, 200 optimizer runs, EVM prague), and `forge build --sizes`. One variant per build, each the unchanged source plus one exact edit, 48 builds in all. The baseline printed 23,719 bytes before the first variant and after the last.
- **The one check that ran:** for variants A, A2 and A3, a test that each rewritten type hash equals the hash of its composed type string. It passed.
- **What did not run:** the test suites. A variant that is taken needs the full `forge test`, the gas tests and the side-by-side harness before it lands.

```
[profile.sizes]
test = "src"
script = "src"
out = "out-sizes"
cache_path = "cache-sizes"
```

```bash
FOUNDRY_PROFILE=sizes forge build --sizes
```

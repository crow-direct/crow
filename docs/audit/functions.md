# Functions: the basics by name

For each external and public function of the phase-one contracts: who may call it, what it checks of its inputs, what it emits, what state it touches and what it calls. Then the access-control, reentrancy, replay and integer-bound reading, the code left from removed features, the no-admin rule, and the triage of every static-analysis result.

This page holds three dated records, one per build. A line number belongs to the build of the part it stands in.

| Part of this page | Build it describes | Read on |
| --- | --- | --- |
| "Every external and public function" to "Static analysis: every result on in-scope files" | The tag `contracts-phase-one-1`, the first version: `HoldbackRules`, `DrandQuicknetBeacon` and the three files beside them | 2026-11-17, by the audit-readiness review (T-499), with Slither 0.11.6 and Aderyn 0.6.8 |
| "The fixed build" | The tag `contracts-phase-one-2`, the fixed version: only the rows that differ from the first version | 2026-11-18, on the lane `contracts-audit-ready`; read again on 2026-12-22 |
| "`main` at `e562f1c4`", the last part | `main` at `e562f1c4`: the seller contract for standing offers, `HoldbackStandingSeller`, which neither tag has, and the static analysis of all seven files | 2026-12-22 |

On `main` at `e562f1c4` the five files of the tags are byte-identical to the tag `contracts-phase-one-2` [measured: `git diff --stat contracts-phase-one-2 e562f1c4 -- contracts/src` lists only `HoldbackStandingSeller.sol` and `IHoldbackStandingSeller.sol`]. A reader of `main` takes the first part with the differences of "The fixed build", and the last part for the seller contract and for today's line numbers. One statement of the first part holds for the tags only; a note marks it where it stands ("Authorization and access control").

Labels: **measured** (read in the file or produced by the command), **documented** (stated in the doc cited), **inferred** (concluded from reading). What the T-499 review found that a next version could fix is in [`known-issues.md`](known-issues.md), rows RR-1 to RR-5.

## The fixed build

On the lane `contracts-audit-ready` the contracts carry an outside scan's fixes (T-527, T-528 and T-529). That build is the tag `contracts-phase-one-2` [documented: [`README.md`](README.md), "Figures as of 2026-11-19"]. On 2026-12-22 each row below that describes contract code was read again at `e562f1c4`, whose five files equal that tag's, and holds [measured]. The tables below stay the record of the tag; on the fixed build these rows differ [measured: `git diff contracts-phase-one-1 contracts-audit-ready -- contracts/src`]:

- **`HoldbackRules` constructor:** it also refuses a beacon that does not answer `roundAt` (no code, or the call reverts or returns no round) with `BadBeacon` (T-527). On the next contract version the probe also refuses an address with no code that answers anyway (the precompiles 0x02 to 0x04), an answer that is not exactly one word, and a round above the largest `uint64` less 1 (known issue OS-6, D152).
- **`agreeAndFund`:** it also refuses terms whose `disputeBy`, `disputeJudgeSec` or `disputeFallbackSec` is not 0 (`InvalidMessage`; T-529).
- **`decide`:** it also refuses a primary's decision with any beacon field set (`beaconSourceHash` not `keccak256("")`, a round, a value or a signature), and the appeal adjudicator's decision on an escalation with an appeal ground (`InvalidMessage`; T-529).
- **`DrandQuicknetBeacon` constructor:** it takes `pairingGas`, the gas forwarded to the pairing precompile, and refuses a value below `MIN_PAIRING_GAS` = 102,900 with `PairingGasBelowFloor`. It sets two immutables, `PAIRING_GAS` and `P_LO` (T-528). The deploy script passes 250,000, reads it back and records it (`contracts.DrandQuicknetBeacon.args`).
- **`beaconValue`:** the pairing gets `PAIRING_GAS`, read with the public getters `PAIRING_GAS()` and `MIN_PAIRING_GAS()`. A call that runs short of gas before the proof is judged reverts with `NotEnoughGas`, not `InvalidSignature` (T-528).

Line numbers on the lane differ from the tag's. The last part of this page gives the lines at `e562f1c4` for every static-analysis result.

## Every external and public function

Authority never comes from `msg.sender`: every row is "anyone", and the signature column says whose EIP-712 signature (domain "Holdback", "0.8", chain ID, this contract) the call needs. `t` is the settlement view; the commitment ID `id = H.commitmentId(t)` is recomputed in every call, so altered terms name another deal. All signature checks use Solady `SignatureCheckerLib.isValidSignatureNowCalldata` (`HoldbackRules.sol:567-571`): ECDSA for an address without code, ERC-1271 for one with code, and always false for `address(0)` (`solady/src/utils/SignatureCheckerLib.sol:85`) [measured].

**HoldbackRules**

| Function | Who may call (authorization) | Input checks | Emits | State touched; external calls | Notes |
| --- | --- | --- | --- | --- | --- |
| `constructor` (`:82-101`) | the deployer, once | escrow, collector, beacon, token not zero (`ZeroAddress`); beacon margin not 0 off chain ID 31337 (`NoBeaconMargin`) | none | sets six immutables (`ESCROW`, `ERC3009_COLLECTOR`, `EXPIRY_MARGIN`, `BEACON`, `TOKEN`, `BEACON_MARGIN`); Solady EIP712 caches the domain | No code-size check on the addresses; any `expiryMargin` (a huge one makes every deal `Unrepresentable`, a deploy-time error) |
| `agreeAndFund` (`:146-192`) | anyone; needs the seller's signature over `id`, the primary adjudicator's `AdjudicatorAcceptance`, the buyer's `Agree`, and the payment address's ERC-3009 authorization (checked by the token through CPP) | stage None (`WrongStage`); `now < offerExpiresAt` and `now < fundBy` (`DeadlinePassed`); `now <` both messages' `expiresAt` (`MessageExpired`); `bondReserved == 0`, `t.token == TOKEN`; five deadlines strictly increasing; `maxSubmissions == 1`; `appealDecideSec >= 1`; `appealWindowSec == 0` (`InvalidMessage`); `fallbackBy <= LAST_TIMESTAMP`, `appealDecideSec <= 2^32-1`, `price + fee <= 2^120-1`, expiry `<= 2^48-1` (`Unrepresentable`); price + fee overflow panics; CPP refuses price + fee = 0 (`ZeroAmount`) | `JobCreated`, `JobFunded`, `SettlementAddresses` | writes `_deals[id]` (stage Held, `seedTag`) **before** `ESCROW.authorize` (`:186-191`); CPP calls the collector, which calls the token's `receiveWithAuthorization` | No zero check on `buyer`, `seller`, the two money addresses or the three adjudicators. A zero buyer, seller or primary cannot sign, so the deal cannot fund; a zero fallback or appeal adjudicator can never decide, so that path defaults to a refund; a zero payout address is the parties' own signed choice (D32) [inferred] |
| `deliver` (`:198-204`) | anyone; needs the seller's `Delivery` signature | stage Held; `now < deliverBy` (`DeadlinePassed`); `attempt == 1` (`InvalidMessage`); seller signature | `JobSubmitted` | writes `deliveryHashOf[id]`, then stage Delivered, attempt 1; no external call | Optional on the happy path |
| `decide` (`:212-255`) | anyone; needs the signature of the adjudicator whose turn it is (primary in Delivered, fallback in FallbackJudging, appeal adjudicator in Escalated); in Held also the seller's `Delivery` | `now < m.expiresAt`; in Held, the `deliver` checks; stage has a turn (`WrongStage`); `m.role` is the turn's role, `m.attempt` and `m.deliveryHash` are the posted ones, outcome valid for the role (appeal cannot escalate), key only with accept (`InvalidMessage`); `now <` role deadline (`DeadlinePassed`); primary: `seedTag(keccak(seed), id) == d.seedTag`; fallback / appeal: `beaconRound` is the state's round, `beaconValue` proven by `BEACON`, seed = `panelSeed` (`BadSeed`); adjudicator signature; first instance: `appealGroundHash == keccak("")`; accept: key present (`InvalidMessage`) | `JobSubmitted` (Held), `Decided`; accept: `JobCompleted`, `PaymentReleased`, `KeyReleased`; reject: `JobRejected`, `Refunded`; `FeePaid` when fee > 0 | reads `_deals[id]` once into memory, writes it once in `_firstInstance` or `_escalationDecision` **before** `capture` / `void`; staticcalls `BEACON.beaconValue` and ERC-1271 signers before the write | Escalation moves no money and sets `t1`. The key on an accept is not checked against the delivery's envelope list (threat T19, accepted) |
| `earlyAccept` (`:327-354`) | anyone; needs the buyer's `EarlyAccept`; in Held also the seller's `Delivery` | stage Held or Delivered; `now < m.expiresAt`; buyer signature; in Held the `deliver` checks; `m.attempt == dv.attempt`, `m.deliveryHash == dh == deliveryHashOf[id]` (`InvalidMessage`); key proof: index in range, envelope addressed to the buyer, list hashes to `dv.encryptedKeysHash` (`BadKeyProof`) | `JobSubmitted` (Held), `JobCompleted` (evaluator = buyer), `PaymentReleased`, `Refunded` (fee > 0), `KeyReleased` | storage stage Released, reason AcceptedEarly **before** `capture(price, fee 0)` and `void` (fee) | No deadline of its own; CPP refuses a capture from the escrow's expiry |
| `mutualSettle` (`:360-388`) | anyone; needs the buyer's and the seller's `MutualSettlement` signatures over one struct hash | stage Held, Delivered, FallbackJudging or Escalated; `now < m.expiresAt`; without a delivery: no key, zero hash, stage Held; after a delivery: hash is the posted one (`InvalidMessage`); both signatures; with `releaseKey`: `deliveryHash(id, dv) == m.deliveryHash` and the key proof (`BadKeyProof`); in `_payOut`: each payout nonzero and to one of the two money addresses, sum == price (`InvalidMessage`; sum overflow panics) | `PaymentReleased` (seller share > 0), `Refunded` (rest > 0), `MutuallySettled`, `KeyReleased` (with `releaseKey`) | storage stage Settled **before** at most one `capture` and one `void` | In Held with `hasDelivery` the hash is not checked against storage: the late-work settlement, by design (SC-5b) |
| `reclaim` (`:424-431`) | anyone | stage Held; `now >= deliverBy` (`TooEarly`) | `Refunded` (unless the hold was already reclaimed on CPP), `JobExpired` | storage stage Refunded, reason Reclaimed, **then** `paymentState` (view, after expiry only) and `void` | |
| `triggerFallback` (`:434-442`) | anyone | stage Delivered; `now >= judgeBy` (`TooEarly`) | `FallbackTriggered(round)` | stage FallbackJudging, `t1`; staticcall `BEACON.roundAt` | May be called after `fallbackBy`; then the fallback has no window and `triggerDefault` applies at once |
| `triggerDefault` (`:446-459`) | anyone | stage FallbackJudging and `now >= fallbackBy`, or Escalated and `now >= t1 + appealDecideSec` (`TooEarly`); else `WrongStage` | `Defaulted`, then `Refunded` (unless reclaimed on CPP) | storage stage Refunded, reason Defaulted, **then** `void` | |
| `dealOf(bytes32)` (`:106`) | anyone (view) | none | none | reads `_deals` | |
| `typedDataHash(bytes32)` (`:111`) | anyone (view) | none | none | none | The digest a party signs |
| `deliveryHashOf(bytes32)` (`:69`, public mapping) | anyone (view) | none | none | reads | |
| `KEY_DECISION`, `KEY_EARLY_ACCEPT`, `KEY_MUTUAL`, `MUTUAL_FEE_SHARE_BPS` (constants, `:28-37`) | anyone (pure getters) | none | none | none | `MUTUAL_FEE_SHARE_BPS` is read by no code (Dead and left-over code, below) |
| `ESCROW`, `ERC3009_COLLECTOR`, `EXPIRY_MARGIN`, `BEACON`, `TOKEN`, `BEACON_MARGIN` (immutables, `:50-62`) | anyone (getters) | none | none | none | |
| `eip712Domain()` (Solady, ERC-5267) | anyone (view) | none | none | none | |

**DrandQuicknetBeacon**

| Function | Who may call | Input checks | Emits | State; external calls | Notes |
| --- | --- | --- | --- | --- | --- |
| `constructor` (`:71-73`) | deployer | none | none | sets immutable `P_LO` | No parameters: key, genesis, period are constants |
| `roundAt(uint256)` (`:76`, public pure) | anyone | none; returns 0 before genesis | none | none | `uint64` cast cannot truncate for any `t` the rules contract passes: at most about 2^64 + 2^38 s, giving a round near 6.1·10^18 < 2^64 [inferred] |
| `beaconValue(uint64, bytes)` (`:83-91`, external view) | anyone | length 48; compressed flag set, infinity flag clear; `x < p`; `x^3 + 4` is a square; sign bit picks `y`; one pairing check with capped gas `PAIRING_GAS` = 250,000, a constant at the tag and a constructor argument on the fixed build (above); every precompile output length checked (`InvalidSignature`) | none | staticcalls to 0x02, 0x05, 0x0b, 0x0f, 0x10 only | The encoding is unique (flags fixed, `x < p`, sign bit fixed by `y`), so `sha256(signature)` is unique per round [inferred]. Subgroup membership is left to the pairing precompile, which fails for a point outside G1 |
| `hashToG1(bytes32)` (`:98-103`, public view) | anyone | none | none | staticcalls 0x02, 0x05, 0x10, 0x0b | |
| `GENESIS`, `PERIOD` (constants) | anyone | none | none | none | |

## Authorization and access control

Every state-changing function is open to any caller, and each one's authority is the signature set in 5.1 or a deadline that has passed [measured: no read of `msg.sender` or `tx.origin` in `src/` (grep finds none)]. No function has a role, an allowlist or a modifier. The contract's only privileged power is as CPP's operator for its own payments (`operator: address(this)`, `:127`), and each `capture` and `void` is reached only through the checks above [inferred].

**On `main` this grep no longer finds none.** At `e562f1c4` it finds two reads of `msg.sender`, both in the seller contract's `revoke` and `retire`, and none in the five files this part describes [measured, 2026-12-22]. The last part of this page, "Authorization", says what the two reads mean.

## Reentrancy ordering around the escrow calls

Every path writes the deal's word before the first state-changing external call [measured by reading]:

| Path | Storage write | External calls after it |
| --- | --- | --- |
| `agreeAndFund` | `:186-187` | `ESCROW.authorize` `:191` |
| `decide` → `_firstInstance` / `_escalationDecision` | `:286` / `:292` / `:300` | `capture`, `void` in `_settleDecision` |
| `earlyAccept` | `:341`, `:346` | `capture` `:348`, `void` `:349` |
| `mutualSettle` | `:384` | `_payOut`: `capture` `:406`, `void` `:413` |
| `reclaim`, `triggerDefault` → `_refundAll` | `:508` | `paymentState` (view) `:513`, `void` `:516` |

The only calls before a write are staticcalls (`BEACON.beaconValue`, `BEACON.roundAt`, ERC-1271 `isValidSignature`), which cannot change state. CPP's `capture`, `void`, `authorize` are `nonReentrant`. A re-entry from the token (only if a deployment chose a hook token, which scope forbids) finds the deal closed and reverts `WrongStage` [inferred].

## Signature replay

- **Domain.** Solady EIP712, name "Holdback", version "0.8", `chainid()` and `address()` (`solady/src/utils/EIP712.sol:52-60`); the separator is rebuilt when the chain ID differs from the cached one, so a fork cannot replay [measured by reading]. Two deployments, or the same terms on two chains, have different domains.
- **Per message.** Each struct hash binds the commitment ID; the decision also binds the adjudicator, role, attempt, delivery hash and expiry; the acceptance binds the primary and its seed commitment; the mutual settlement binds the payouts and the token. Nonces are "signed only": the contract needs no nonce registry because every message applies at most once per deal: funding needs stage None, and every closing path leaves a final stage [inferred].
- **Equivocation.** An adjudicator or a party that signs two conflicting messages for the same turn gets whichever lands first; the other reverts. That is the signer's own act and stays on the signed record (D26).
- **Malleability.** Solady's ECDSA path accepts high-`s` and 64-byte (EIP-2098) forms (`SignatureCheckerLib.sol:91-104`), so two byte strings can verify one message. No state is keyed by a signature's bytes, so this gives no replay [inferred]. Recorded as RR-4 in [`known-issues.md`](known-issues.md).

## Integer bounds

- `price + fee` in 256 bits (checked; panics on overflow), then refused above 2^120 − 1 (`:122-125`). CPP stores `uint120`.
- Deadlines are `uint64`; every sum is in 256 bits (`:472`, `:480`, `:487`), so none overflows. `fallbackBy <= 253,402,387,139` and `appealDecideSec <= 2^32 − 1` keep `t1` and every decision time within `uint40`, and the expiry is checked against `uint48` (`:125`).
- `uint48(t.timing.fundBy)` at `:132` cannot truncate: `fundBy < fallbackBy <= LAST_TIMESTAMP < 2^48`.
- `uint40(block.timestamp)` at `:285`, `:290`, `:440` wraps only from 2^40 s (about year 36,812).
- `_fallbackRound` subtracts 1 from `judgeBy`, which is at least 3 for a funded deal.
- `_payOut`: `total` and `toSeller` are checked sums; `rest = maxAmount − toSeller` cannot underflow because `toSeller <= total == price <= maxAmount`.
- `seedTag` truncates to 144 bits on purpose (L-4, known).
- `DrandQuicknetBeacon._decompress` and `_sub` use `unchecked` two-word arithmetic: `+4` carries correctly, and `_sub` is called only with `a >= b` (after the `_lt` test at `:140`, and for `p − y` with `y < p`) [inferred].

## Dead and left-over code

Every error (11) and every event (15) declared in `IHoldbackRules.sol` is used [measured: grep of `revert` and `emit` in `HoldbackRules.sol`]. Every internal function, constant and library function in `src/` is read [measured by reading]. No import is unused. No `HoldbackBonds`, Permit2, `fileAppeal`, `expireAppeal`, `expireOffer` or `Expired` stage remains [measured: grep]. What remains of removed features is listed here; none is a defect.

| Item | Where | Kind | Why it stays |
| --- | --- | --- | --- |
| `MUTUAL_FEE_SHARE_BPS = 0` | `HoldbackRules.sol:37`; `IHoldbackRules.sol:297` | constant read by no code (I-2 remnant) | Kept as a public getter so the ABI stays (I-2, T-334); `Postings.fuzz.t.sol` fails if it leaves 0 |
| `Acceptance.bondReserved` | `HoldbackTypes.sol:77`; `ACCEPTANCE_TYPEHASH` `:229`; check `HoldbackRules.sol:160` | bond remnant | Part of the signed `AdjudicatorAcceptance` that `eip712.ts` signs; required to be 0 |
| `Timing.appealWindowSec` | `HoldbackTypes.sol:28`; check `HoldbackRules.sol:169` | party-appeal remnant | Signed format; required to be 0 |
| `Timing.disputeBy`, `disputeJudgeSec`, `disputeFallbackSec` | `HoldbackTypes.sol:31-33` | signed only, read by no check at the tag; the fixed build requires 0 (T-529) | Signed format shared with core |
| `Decision.appealGroundHash` | `HoldbackTypes.sol:124`; check `HoldbackRules.sol:282` | party-appeal remnant | Must be `keccak256("")` for the primary and the fallback; signed only for the appeal adjudicator at the tag, and `keccak256("")` at every role on the fixed build (T-529) |
| `Decision.encryptedKeysHash`, `beaconSourceHash`, `nonce`; the primary's beacon fields | `HoldbackTypes.sol:125-130` | signed only; on the fixed build the primary's beacon fields must be empty (T-529) | Signed format |
| `Money` library, one constant `ALL_BPS` | `HoldbackTypes.sol:477-479` | used once (`HoldbackRules.sol:136`) | A library for one constant; the bond and split helpers left with SC-7 |
| `Deal.t1` written on a first-instance accept or reject | `HoldbackRules.sol:290` | write that no later code reads (the deal is closed) | Read only by `dealOf`; documented in `IHoldbackRules.sol:108-110` |
| Single-line wrappers `_capture`, `_void`, `_releaseKey`, `_escalationRound` | `HoldbackRules.sol:500-563` | not dead; each is called | Names the money and key moves in one place |
| `Decider.Appeal`, `ROLE_APPEAL` | `IHoldbackRules.sol:101`; `HoldbackTypes.sol:185` | not dead | The appeal adjudicator still hears escalations |

## Hard rule: no admin keys

Confirmed by reading [measured]:

- No `owner`, role, `onlyX` modifier, `msg.sender` check, pause flag, freeze, blacklist or setter in `HoldbackRules.sol` or `DrandQuicknetBeacon.sol`. Every parameter is an `immutable` or a `constant`.
- No proxy and no upgrade path: neither contract inherits a proxy; no `delegatecall`, `selfdestruct`, `callcode` or inline `assembly` appears in `src/` [measured: grep finds only the comment at `DrandQuicknetBeacon.sol:13`].
- No `receive`, no `fallback`, no `payable` function: the contracts refuse ether.
- The contract holds no funds: CPP's TokenStore holds them, with this contract as operator.

The test that enforces it: `contracts/test/fuzz/NoAdmin.fuzz.t.sol` [measured: read; it passed in the clean-clone `forge test` at the tag, 2026-11-17]. It pins each ABI to a reviewed allowlist (`test_everyAbi_isItsReviewedAllowlist`, 22 entries for `HoldbackRules`, 5 for `DrandQuicknetBeacon`, `:70-131`), asserts no `"type":"fallback"` or `"type":"receive"` in the artifacts (`:189-190`), checks 24 forbidden admin selectors are absent and their calls fail (`:196-235`), fuzzes unknown selectors and plain ether transfers to revert (`:238-253`), and walks the runtime bytecode for `SELFDESTRUCT`, `CALLCODE` and `DELEGATECALL`, allowing `DELEGATECALL` only in CPP's fixed minimal-proxy TokenStore clone (`:263-296`). One gap in what it covers: the opcode walk skips trailing data only for the shapes it knows, so it depends on the compiler keeping constants as PUSH immediates; `DrandQuicknetBeacon` makes `P_LO` an immutable for that reason (`DrandQuicknetBeacon.sol:51-53`) [inferred].

## Static analysis: every result on in-scope files

"False positive" means the pattern the tool flags cannot occur or cannot do harm here. "Accepted" means the pattern is real but intended.

### Slither

| # | Detector (impact) | Where | Answer | Reason |
| --- | --- | --- | --- | --- |
| S-1 | `incorrect-equality` (M) | `HoldbackRules.sol:218` `d.stage == Stage.Held` | false positive | Enum comparison. The detector targets equality on balances an attacker can nudge; an enum has no such input |
| S-2 | `incorrect-equality` (M) | `:236` `role == H.ROLE_PRIMARY` | false positive | Constant role code set by `_turn` from state |
| S-3 | `incorrect-equality` (M) | `:247` (two results) `role == ROLE_PRIMARY`, `role == ROLE_FALLBACK` | false positive | Same |
| S-4 | `incorrect-equality` (M) | `:253` `s == Stage.Escalated` | false positive | Enum |
| S-5 | `incorrect-equality` (M) | `_turn` `:266`, `:268`, `:270` | false positive | Enum stages |
| S-6 | `uninitialized-local` (M) | `_payOut` `:396` `total`, `:397` `toSeller` | false positive | Sums that start at 0 by the language's zero-initialisation |
| S-7 | `unused-return` (M) | `_refundAll` `:513` `(, uint120 held,) = ESCROW.paymentState(...)` | accepted, as S-18 at `1430f77` | Only `capturableAmount` matters: CPP's `void` reverts when it is 0 (`AuthCaptureEscrow.sol:307-308`). The two other fields say nothing about what `void` returns |
| S-8 | `reentrancy-events` ×9 (L) | `_refundAll` `:516-517`; `_settleDecision` (3 results) `:311-321`; `reclaim` `:429-430`; `earlyAccept` `:348-353`; `_payOut` (2) `:406-414`; `mutualSettle` `:385-387` | accepted | Events after a call to CPP's `capture` or `void`. In every path the deal's stage is written before the call ("Reentrancy ordering around the escrow calls", above); CPP is `nonReentrant`; `TOKEN` is fixed at deploy. A re-entry would find the deal closed and revert `WrongStage`. Event order inside one transaction changes no state. Indexers see the events of one transaction together |
| S-9 | `timestamp` ×10 (L) | `agreeAndFund` `:156-157`; `decide` `:217`, `:235`; `_turn`; `earlyAccept` `:338`; `mutualSettle` `:369`; `reclaim` `:428`; `triggerFallback` `:438`; `triggerDefault` `:451`, `:453`; `_acceptDelivery` `:528`; `_refundAll` `:512` | accepted | Deadlines are the design (ADR-0002). Each opposing pair splits time at one instant (`now < X` vs `now >= X`; `docs/audit/state-model.md` §6). A proposer's few seconds of drift sit inside the windows the parties choose |
| S-10 | `cyclomatic-complexity` (I) | `decide` `:212`, score 12 (18 at `1430f77`) | accepted | One entry point for three roles; lower than before |
| S-11 | `low-level-calls` ×2 (I) | `DrandQuicknetBeacon.sol:87-88`, `:163` | accepted | EIP-2537, MODEXP precompiles have no Solidity interface. Every result's length is checked, so a missing precompile refuses (`:89`, `:164`) |
| S-12 | `naming-convention` ×17 (I) | immutables and getters in `UPPER_CASE`: `HoldbackRules.sol:50-62`, `IHoldbackRules.sol:287-322`, `DrandQuicknetBeacon.sol:53` (`P_LO`) | accepted | Style. The names are the ABI, pinned by `NoAdmin.fuzz.t.sol`'s allowlist |
| S-13 | `too-many-digits` ×8 (I) | `DrandQuicknetBeacon.sol:30-46` (the `PK_*` and `NG_*` words) | accepted | BLS12-381 curve constants; they must equal the published values |

### Aderyn

| # | Detector | Where | Answer | Reason |
| --- | --- | --- | --- | --- |
| A-1 | H-1 `abi.encodePacked()` hash collision ×8 | `HoldbackTypes.sol:212, 213, 217, 228, 243, 252, 260, 262` | false positive | Each packs compile-time type strings into an EIP-712 type hash; no caller chooses an input |
| A-2 | L-1 internal function used once ×4 | `HoldbackTypes.sol:285` `timingHash`, `:291` `adjudicationHash`, `:395` `roleHash`, `:402` `outcomeHash` | accepted | One function per EIP-712 struct, mirroring `eip712.ts`; style |
| A-3 | L-2 large numeric literal ×2 | `DrandQuicknetBeacon.sol:65` `250_000`; `HoldbackTypes.sol:478` `10_000` | accepted | Named constants already |
| A-4 | L-3 literal instead of constant ×13 | `DrandQuicknetBeacon.sol:84, 100-102, 112, 116, 130-131, 136, 158` | accepted | Byte lengths and offsets of EIP-2537 and RFC 9380 encodings (48, 64, 128), and the curve's `b = 4`; each line says what it is |
| A-5 | L-4 loop contains `revert` ×1 | `HoldbackRules.sol:398-403` `_payOut` | accepted | Both parties sign the payout list; a bad entry reverts only that settlement. The loop has no external call |
| A-6 | L-5 unchecked return ×2 | `HoldbackRules.sol:202` (`deliver`), `:219` (`decide`) ignore `_acceptDelivery`'s hash | false positive | `_acceptDelivery` stores the hash itself (`:532`); `decide` reads `deliveryHashOf[id]` at `:228`. Only `earlyAccept` (`:340`) needs the returned value |
| A-7 | L-6 public function not used internally ×1 | `DrandQuicknetBeacon.sol:76` `roundAt` | accepted | Called by `HoldbackRules` through the interface and by off-chain verifiers |
| A-8 | L-7 unused state variable ×1 | `DrandQuicknetBeacon.sol:65` `PAIRING_GAS` | false positive | Used at `:88` |

No tool result is a defect.

## `main` at `e562f1c4` (2026-12-22): the seller contract and the static analysis

This part is a dated record. A review on 2026-12-22 read `contracts/src` on `main` at `e562f1c4` and took Slither's and Aderyn's results on it. Line numbers in this part are at `e562f1c4`. The review's findings carry its IDs (STD-3, STD-4, STD-5, SIG-1, SIG-2); [`known-issues.md`](known-issues.md), "The review of 2026-12-22", lists each one.

**What `main` adds.** `HoldbackStandingSeller.sol` (272 lines) and its interface `IHoldbackStandingSeller.sol` (229 lines) [measured: `wc -l`]. They are a seller's address for standing offers (ADR-0040, task T-548). A standing offer is one template that the seller's key signs once and that any buyer may take. Words used below:

- **Template:** the `StandingOffer` struct, the terms without the buyer's fields, with the deadlines as offsets in seconds.
- **Fill:** the buyer's five fields (`buyer`, `buyerPaymentAddress`, `buyerKeyHash`, `nonceSeed`, `createdAt`). The key does not sign it.
- **Take:** a template with a fill, which gives one deal's terms. The seller contract is the `seller` address of those terms.
- **Standing delivery:** a delivery the template carries, approved once for every take.

The rules contract asks the seller contract through ERC-1271 whether the seller signed (`HoldbackRules._requireSigned`, `HoldbackRules.sol:583-587`). The rules contract's code did not change.

### Every external and public function of `HoldbackStandingSeller`

The contract has one immutable, `KEY` (the seller's key), one mapping, `revoked`, and one flag, `retired`. It checks the key by ECDSA alone, never through ERC-1271. Solady's `ECDSA.tryRecover` and `tryRecoverCalldata` return the zero address for a signature that is not 64 or 65 bytes long or that does not recover (`solady/src/utils/ECDSA.sol:170-229`). `KEY` is never zero, so such a signature never matches [measured by reading].

| Function | Who may call (authorization) | Input checks | Emits | State touched; external calls | Notes |
| --- | --- | --- | --- | --- | --- |
| `constructor(address key)` (`:69-72`) | whoever deploys, once | `key` not zero (`ZeroAddress`) | none | sets the immutable `KEY`; Solady EIP712 caches the domain | No check that the key's address has no code. Not payable. No later function reads who deployed, so the deployer keeps no power [measured by reading; `test_attack_deployerKeepsABackDoor`, `contracts/test/attack/StandingSeller.t.sol:484`] |
| `isValidSignature(bytes32 hash, bytes signature)` (`:77-95`, external view) | anyone; the rules contract calls it by static call | the three cases below | none | reads `retired`, `revoked[th]`, `block.timestamp` and `block.chainid`; static calls to the ecrecover precompile (0x01) and to itself (`this.commitmentId` `:92`, `this.deliveryHash` `:93`); no call to `offer.rules` | Returns `0x1626ba7e` for yes and `0xffffffff` for no (`:28-29`). Some inputs revert instead of answering no (below) |
| `revoke(bytes32 th, bytes keySignature)` (`:100-106`) | `KEY` as the sender, and then the signature is not read; or anyone who carries `KEY`'s ECDSA signature of `Revoke(bytes32 templateHash)` under this contract's domain | none on `th`: any 32-byte value, also one that is no template's hash; from another sender a missing or wrong signature reverts `BadSignature` (`:265`) | `Revoked(th)`, the first time only | sets `revoked[th]` to true; one static call to ecrecover when the sender is not `KEY` | One-way: no code sets the entry back. Ends new takes of that template only. A second call changes nothing and emits nothing |
| `retire(bytes keySignature)` (`:109-115`) | `KEY` as the sender; or anyone who carries `KEY`'s ECDSA signature of `Retire()` under this contract's domain | from another sender a missing or wrong signature reverts `BadSignature` | `Retired()`, the first time only | sets `retired` to true; one static call to ecrecover when the sender is not `KEY` | One-way, for good. Ends new takes of every template. Not a pause: the key path and every standing delivery keep answering |
| `templateHash(StandingOffer)` (`:120-173`, public pure) | anyone | more than one delivery reverts `TooManyDeliveries` (`:121`) | none | none | The EIP-712 struct hash of the template: what the key signs and what `revoked` is keyed by. Every field of `StandingOffer` reaches the hash (`:122-171`) [measured by reading] |
| `termsOf(StandingOffer, Fill)` (`:176-178`, public view) | anyone | `TooManyDeliveries`; a payout address equal to this contract reverts `PaysThisContract` (`:194`); a deadline above 64 bits reverts `Unrepresentable` (`:240`) | none | reads `address(this)` only | The take's terms. It reads neither `retired`, `revoked` nor the time, so it also returns terms for a template no one can take any more. `seller` is this contract; `nonce` is `keccak256(abi.encode(templateHash, fill.nonceSeed))` (`:232`); the disclosure is "public" (`:230`); the five deadlines are `createdAt` plus the offsets (`:217-221`) |
| `commitmentId(Terms)` (`:181-183`, external pure) | anyone | none | none | none | `HoldbackTypes.commitmentId`, exposed because the library takes calldata. The contract calls it on itself |
| `deliveryHash(bytes32, Delivery)` (`:186-188`, external pure) | anyone | none | none | none | `HoldbackTypes.deliveryHash`, exposed for the same reason |
| `KEY` (immutable, `:18`) | anyone (getter) | none | none | none | |
| `revoked(bytes32)` (public mapping, `:20`) | anyone (view) | none | none | reads | |
| `retired` (public flag, `:22`) | anyone (view) | none | none | reads | |
| `eip712Domain()` (Solady, ERC-5267) | anyone (view) | none | none | none | Name "HoldbackStandingSeller", version "1" (`:269-271`), the chain ID and this contract |

Every error (5) and every event (2) that `IHoldbackStandingSeller.sol` declares is used, and every constant in the contract is read [measured by reading].

**The three cases of `isValidSignature`, in the order the code decides them** [measured by reading `:77-95`]:

1. **The key path (`:78-80`).** A `signature` of 64 or 65 bytes answers yes when it recovers to `KEY` over `hash`, and no otherwise. The function returns here, so it never reads an input of that length as a blob. This path reads no state: revocation, retirement and time do not change its answer. It approves any digest the key signs, whichever application the digest belongs to.
2. **A take (kind 1).** Any other length is decoded as `abi.encode(uint8 kind, StandingOffer offer, bytes keySignature, Fill fill)` (`:81-82`), and the template hash `th` is computed (`:83`). A take answers no when the contract is retired, the template is revoked, `block.timestamp >= offer.expiresAt` or `fill.createdAt > block.timestamp` (`:84-87`).
3. **A standing delivery (kind 2).** It answers no when the template carries no delivery (`:88-90`). It reads neither `retired`, `revoked`, the template's expiry nor `createdAt`. Any kind other than 1 or 2 answers no on the same line.

A take or a standing delivery that passed those checks then answers no unless `keySignature` recovers to `KEY` over `th` under this contract's own domain (`:91`). The contract builds the take's terms and their commitment ID (`:92`) and, for a standing delivery, the delivery hash of attempt 1 for that ID (`:93`). It answers yes only when `hash` equals the digest of that struct hash under the rules contract's domain, rebuilt for `offer.rules` (`:94`).

**What reverts instead of answering no,** in code order:

- **A blob that does not decode** (`:81-82`), an empty signature included. A `kind` word above 255, or an address or `uint64` word with high bits set, fails the decode [inferred: Solidity's ABI decoder checks each value's range].
- **Any decodable blob whose template carries more than one delivery:** `TooManyDeliveries` (`:121`, reached from `:83`). This comes before the kind and the key's signature are read, so anyone can cause it with any bytes.
- **A take or standing delivery whose template the key signed,** when the template pays this contract (`PaysThisContract`, `:194`) or when `createdAt` plus an offset is above 64 bits (`Unrepresentable`, `:240`). A take that is retired, revoked, expired or dated ahead answers no before it gets here.

The rules contract reads a revert as no: Solady's checker needs the static call to succeed and to return the magic value (`solady/src/utils/SignatureCheckerLib.sol:118-119`), and `_requireSigned` then reverts `BadSignature` [measured by reading]. Any other caller must treat a revert as no as well. `testFuzz_attack_standingBlobMalformed` (`contracts/test/attack/StandingSeller.t.sol:508`) asserts that a fuzzed blob never answers yes [measured: read, not run on 2026-12-22].

### Authorization

- **`msg.sender` has exactly one use in `contracts/src`.** `grep -rn "msg.sender\|tx.origin" contracts/src` finds `HoldbackStandingSeller.sol:101` (`revoke`), `:110` (`retire`) and one comment, `IHoldbackRules.sol:15`. It finds no `tx.origin` [measured].
- **The use is a shortcut.** When the sender is `KEY`, `revoke` and `retire` skip the signature check. Any other sender needs the key's signature, so anyone may relay either call.
- **What the key can do with it.** The two writes end new takes: one template's, or every template's. Neither moves money, changes a funded take or can be undone. No other address has any authority in this contract; the deployer has none.
- **Info · STD-4, the sender shortcut and a key address with code.** The key's address may one day carry code, for example an EIP-7702 delegation to a generic executor. Whoever that code obeys can then call `revoke` and `retire` as the key. A retirement is for good. Funded takes are not affected: the standing-delivery case and the key path read neither flag (`:78-80`, `:88-90`). `isValidSignature` never asks code at the key's address (`test_keyWithCode_stillAnswersByEcdsa`, `contracts/test/unit/StandingSeller.t.sol:105`) [measured by reading]. The seller's answer to a retirement it did not want is a new contract.
- **The rules contract and the beacon are unchanged.** Neither reads `msg.sender`, so anyone may still relay any call to the rules contract [measured: the same grep].

### Reentrancy

The seller contract cannot hand control to code that changes state [measured]:

- **Its runtime code has no CALL opcode.** A walk of the build artifact's runtime code finds 4 STATICCALL and no CALL, CALLCODE, DELEGATECALL, CREATE, CREATE2 or SELFDESTRUCT. The artifact is the one the Slither run built: 11,503 bytes, solc 0.8.28, `via_ir`, optimizer on with 200 runs, EVM version prague. The walk skips PUSH data and the metadata trailer.
- **It makes static calls only to the ecrecover precompile and to itself.** The two calls to itself are `this.commitmentId` (`:92`) and `this.deliveryHash` (`:93`), both `pure`. It calls no code at `offer.rules`, at a token or at the key's address.
- **Each write follows at most one ecrecover call.** `revoke` and `retire` write one storage slot each (`:103`, `:112`) and call nothing afterwards.

In the rules contract the seller contract is reached only through the static ERC-1271 call inside `_requireSigned`. In every path that call comes before the write: `agreeAndFund` `:190` before `:195`, `_acceptDelivery` `:547` before `:548`, `mutualSettle` `:394` before `:400`. A static call cannot change state, so the first part's reentrancy reading holds with a contract as the seller [inferred].

### Signature replay

- **The template.** The key signs the template hash under the seller contract's own domain: name "HoldbackStandingSeller", version "1", the chain ID and this contract (`:91`, `:269-271`). Solady rebuilds the separator when the chain ID differs from the cached one (`solady/src/utils/EIP712.sol:124-131`). A second contract of the same key refuses a template signed for the first (`test_attack_templateReplayedToAnotherContract`, `contracts/test/attack/StandingSeller.t.sol:148`) [measured by reading].
- **One template serves many takes; that is the design.** Any buyer may take a template any number of times with different fills. Each take is another deal: its nonce binds the template hash and the buyer's `nonceSeed` (`:232`), so its commitment ID does too. The rules contract funds one commitment ID once (`HoldbackRules.sol:162`), so the same take sent again reverts `WrongStage` (`test_attack_takeReplayed`, `contracts/test/attack/StandingSeller.t.sol:168`).
- **The rules digest.** The contract rebuilds the digest itself (`:257-261`): the four-field domain type hash, `keccak256("Holdback")`, `keccak256("0.8")`, `block.chainid` and `offer.rules`, then `"\x19\x01"`, the domain and the struct hash. That is the rules contract's own domain (`HoldbackRules.sol:590-592`; `test_rulesDigest_isTheRulesContractsOwn`, `contracts/test/unit/StandingSeller.t.sol:118`). It makes no call to `offer.rules` [measured: the opcode walk and the reading above]. A template that names another address approves only digests under that address's domain, which no real rules deployment asks about [inferred]. A rules deployment under another name or version needs a new version of this contract [documented: `IHoldbackStandingSeller.sol:66`].
- **What a blob can approve.** Two struct hashes only: the commitment ID of its own take, or the hash of that take's standing delivery at attempt 1. A settlement by agreement and a delivery made for one buyer have other type hashes, so they need the key path [inferred].
- **Revoke and retire signatures.** The key signs `Revoke(bytes32 templateHash)` or `Retire()` (`:54-55`) under the seller contract's domain, with no nonce and no expiry. A replay sets the same one-way flag again and emits nothing (`:102`, `:111`; `test_revoke_relayedWithKeySignature_onceOnly`, `contracts/test/unit/StandingSeller.t.sol:247`). The domain binds the contract and the chain, so a retirement signed for one seller contract does not retire another contract of the same key [inferred]. A signature never expires: whoever holds one can land it at any later time, which is the key's own signed act.
- **Info · SIG-2, a change of chain ID.** Both domains follow `block.chainid`. After a change of chain ID under a deployed seller contract, the contract refuses the template signature made before it (`:91`). A funded take's standing delivery is then refused until the key signs the template again [inferred from `:91` and `EIP712.sol:124-131`].
- **The key path.** It has no domain of its own: it approves any digest the key signs. A digest of the rules contract binds this contract's address through `terms.seller` in the commitment ID, so a message signed for a deal of one seller contract is not valid for another's [inferred]. A digest of another application that the key signs is approved by every seller contract of that key [documented: `IHoldbackStandingSeller.sol:61-63`].
- **Info · STD-3, tokens sent to the seller contract.** The interface says an approval on the key path "reaches nothing here" (`IHoldbackStandingSeller.sol:62-63`). The review found that wrong for a token that checks a contract holder's transfer authorization through ERC-1271. Such tokens, once sent to the seller contract, leave with one signature of the key, also after `retire()` [documented: the review of 2026-12-22]. Only the key gains. Ether forced into the contract cannot leave, since the runtime code has no CALL [measured].
- **Malleability.** The ECDSA path accepts the 64-byte and high-`s` forms, and `abi.decode` accepts more than one byte string for one take (the review's finding STD-5 lists trailing bytes and gaps). The contract keys no state by a signature's or a blob's bytes: its only state is `revoked[th]` and `retired` [measured]. So no second encoding gives a replay [inferred]; this is the seller contract's side of RR-4.

### Integer bounds

- **`_after` (`:238-242`)** adds `createdAt` and an offset, two `uint64` values, in 256 bits, so the sum cannot overflow. It refuses a sum above 2^64 − 1 with `Unrepresentable`, so the cast to `uint64` cannot truncate. It computes each of the five deadlines (`:217-221`), and `disputeBy` when its offset is not 0 (`:225`). `test_attack_takeOffsetsOverflow` (`contracts/test/attack/StandingSeller.t.sol:208`) pins the largest value and the first refused one.
- **No `unchecked` block and no inline assembly** in the two files [measured: grep].
- **`offer.delivery[0]` (`:93`, `:137`)** is read only when the list holds exactly one delivery: `templateHash` refuses more than one (`:121`), and a standing delivery answers no for none (`:88`).
- **The windows, the price and the fee are copied, not bounded here.** `agreeAndFund` bounds them (`HoldbackRules.sol:174-189`; `:132` for the hold). A template whose dispute fields are not 0 never funds on this rules version (`HoldbackRules.sol:177`) [inferred].
- **`:85`** compares `uint64` values with `block.timestamp` in 256 bits.

### Hard rule: no admin keys

Confirmed by reading [measured]:

- **No owner, role, modifier, pause, freeze, blacklist or setter.** `KEY` is an immutable. The only writes set `revoked[th]` and `retired` to true (`:103`, `:112`); no code sets either back.
- **No proxy and no upgrade path.** `delegatecall`, `selfdestruct`, `callcode` and `assembly` do not appear in the two files [measured: grep]. The runtime code has none of the three opcodes [measured: the opcode walk above].
- **No `receive`, no `fallback`, no `payable` function.** The artifact's ABI has 11 functions, 2 events, 5 errors and the constructor, and nothing else [measured].
- **No function sends tokens or ether.** STD-3, above, says how tokens sent to this contract can still leave it on some tokens.
- **The key's power is to stop new takes,** by signature or as the sender (STD-4, above). It is not a pause: the key path and every standing delivery keep answering, so funded deals settle as their terms say.

The test that enforces it is `contracts/test/fuzz/StandingSellerNoAdmin.fuzz.t.sol` [measured: read; not run on 2026-12-22]. It checks:

- **The ABI is a reviewed allowlist of 11 entries** (`test_abi_isTheReviewedAllowlist`, `:61-70`): the ABI has exactly 11 functions, each matches an entry, and the artifact has no `"type":"fallback"` and no `"type":"receive"`. The artifact's 11 function names equal the allowlist's today [measured].
- **18 forbidden admin selectors are absent and their calls fail** (`:72-103`): `owner()`, `pause()`, `upgradeTo(address)`, `setKey(address)`, `unretire()`, `unrevoke(bytes32)`, `sweep(address,uint256)`, `execute(address,uint256,bytes)` and ten more.
- **Fuzzed: any selector outside the ABI reverts,** with any calldata and any caller (`:105-110`).
- **Fuzzed: ether is refused,** as a plain transfer and with `retire`'s selector (`:112-120`).
- **The runtime code has no SELFDESTRUCT, CALLCODE or DELEGATECALL** (`:123-135`), by a walk that skips PUSH data and the metadata trailer.

What it does not check [inferred]:

- **CALL, CREATE and CREATE2.** The walk does not forbid them. Today's runtime code has none (above), but no test fails if a later change adds one.
- **The parameter lists of four entries.** `commitmentId(`, `deliveryHash(`, `templateHash(` and `termsOf(` match by prefix (`:25-51`). The count of 11 catches an added overload; nothing in this test catches a changed parameter list.
- **Behaviour.** It reads the ABI and the opcodes. That the two flags are one-way, and that only the key sets them, rests on the reading above and on the unit and attack tests (`contracts/test/unit/StandingSeller.t.sol:237-335`, `contracts/test/attack/StandingSeller.t.sol:484`).
- **The sender shortcut and the key path** (STD-4, STD-3). Neither is an admin function, so the test does not look at them.
- **Data inside the code.** Like `NoAdmin.fuzz.t.sol`, the walk depends on the compiler keeping constants as PUSH immediates. A constant stored as trailing code data could make it fail where nothing is wrong.

### Static analysis of 2026-12-22

**State:** neither tool reports a defect on `main` at `e562f1c4`. Every result was read against the code at the line it names [measured: the counts; inferred: the triage].

| Item | Value |
| --- | --- |
| Commit | `e562f1c4`, `origin/main` on 2026-12-22. The tools ran in a worktree whose `contracts/src` equals that commit's [measured: `git diff --quiet` between the two exits 0, and each reported line holds the reported code at `e562f1c4`] |
| Slither | 0.11.6: `slither contracts --filter-paths "lib/\|test/\|script/"`. 24 contracts, 102 detectors, 66 results [measured: the run's log and JSON]. Every result is in `contracts/src` |
| Aderyn | 0.6.8: `aderyn contracts --src src --skip-update-check`. 7 files, 1,261 nSLOC, of which `HoldbackStandingSeller.sol` 212 and `IHoldbackStandingSeller.sol` 71 [measured: the report] |
| Compiler | solc 0.8.28, `via_ir`, optimizer on with 200 runs, EVM version prague [measured: the build artifact's metadata] |
| Raw output | Not committed. The versions are the run's record [documented]; the commands and the filter are those of the earlier runs |

Both filters leave out `lib/`, so no count includes Solady's `ECDSA` and `EIP712`, which the seller contract uses.

**Slither's counts** [measured: recomputed from the JSON with python3; they equal the run's record]. By impact: 0 High, 11 Medium, 23 Low, 32 Informational. The tag's column is the first part's record, 58 results at `contracts-phase-one-1`.

| Detector (impact) | `main`, 2026-12-22 | Tag `contracts-phase-one-1` | Difference |
| --- | --- | --- | --- |
| `incorrect-equality` (Medium) | 8 | 8 | none |
| `uninitialized-local` (Medium) | 2 | 2 | none |
| `unused-return` (Medium) | 1 | 1 | none |
| `reentrancy-events` (Low) | 9 | 9 | none |
| `shadowing-local` (Low) | 2 | 0 | 2 in the seller contract's interface |
| `timestamp` (Low) | 12 | 10 | 1 from the fixed build, 1 in the seller contract |
| `cyclomatic-complexity` (Informational) | 1 | 1 | the score of `decide` is 13, was 12 |
| `low-level-calls` (Informational) | 3 | 2 | 1 from the fixed build |
| `naming-convention` (Informational) | 20 | 17 | 1 from the fixed build, 2 in the seller contract |
| `too-many-digits` (Informational) | 8 | 8 | none |
| **Total** | **66** | **58** | **3 from the fixed build, 5 in the seller contract** |

**Aderyn's counts** [measured: the report]. 1 High class and 6 Low classes; the tag had 1 High class and 7 Low classes.

| Issue class | `main`, 2026-12-22 | Tag `contracts-phase-one-1` | Difference |
| --- | --- | --- | --- |
| H-1 `abi.encodePacked()` hash collision | 10 | 8 | 2 in the seller contract |
| L-1 internal function used only once | 4 | 4 | none |
| L-2 large numeric literal | 1 | 2 | 1 left with the fixed build |
| L-3 literal instead of constant | 15 in the heading, 12 lines printed | 13, with 10 lines listed | 2 lines from the fixed build |
| L-4 loop contains `require`/`revert` | 1 | 1 | none |
| L-5 unchecked return | 2 | 2 | none |
| L-6 public function not used internally | 2 | 1 | 1 in the seller contract |
| unused state variable (the tag's L-7) | 0 | 1 | the class left with the fixed build |

#### The five unchanged files

The set of results in the five files equals the first part's triage, plus what the fixed build changed [measured]:

- **The method.** For each result the first part lists, the code at the tag's line was compared with the code at today's line. Each pair is the same statement, or the same function where the first part names a function; only the line numbers moved.
- **Slither: 61 results today against 58 at the tag.** The 3 more are all in code the fixed build added (T-527, T-528). The constructor's beacon probe gives one `timestamp` and one `low-level-calls` result (`HoldbackRules.sol:99-101`). `PAIRING_GAS`, a constant at the tag and an immutable since, gives one `naming-convention` result (`DrandQuicknetBeacon.sol:70`). The Slither version and the filter are the same as at the tag. No doc records a Slither run at the tag `contracts-phase-one-2`, so these 3 get their first triage here.
- **Aderyn: 3 changes, all from T-528.** The literal `250_000` and the "unused state variable" result left when the pairing gas became a constructor argument. Two lines joined L-3 (`DrandQuicknetBeacon.sol:110`, `:191`).
- **Aderyn's L-3 count.** The report's heading says 15 instances and prints 12 lines; the tag's row says 13 and lists 10 lines. The heading counts literals, and one line can hold more than one [inferred].

#### Slither: one row per detector

"In the earlier runs" names the row of the first part (S-1 to S-13). Line numbers without a file are in `HoldbackRules.sol`.

| # | Detector (impact) | Instances | Where | In the earlier runs | Verdict | Reason, checked at `e562f1c4` |
| --- | --- | --- | --- | --- | --- | --- |
| SL-1 | `incorrect-equality` (Medium) | 8 | `:227`, `:245`, `:261-263` (two), `:267`, `:280`, `:282`, `:284` | yes: S-1 to S-5, the same 8 | false positive | Each compares an enum stage or a constant role code that `_turn` sets from state. The detector targets equality on a balance a stranger can nudge; none of these has such an input |
| SL-2 | `uninitialized-local` (Medium) | 2 | `_payOut` `:412` `total`, `:413` `toSeller` | yes: S-6 | false positive | Both are sums that start at 0 by the language's rule and grow in the loop at `:414-419` |
| SL-3 | `unused-return` (Medium) | 1 | `_refundAll` `:529` | yes: S-7 | accepted | The call reads `capturableAmount` only. CPP's `void` reverts when that amount is 0 (`AuthCaptureEscrow.sol:307-308`), so it is the one field that decides whether to call `void` |
| SL-4 | `reentrancy-events` (Low) | 9 | `_settleDecision` (3) `:327-337`; `_payOut` (2) `:422-430`; `earlyAccept` `:364-369`; `mutualSettle` `:401-403`; `reclaim` `:445-446`; `_refundAll` `:532-533` | yes: S-8, the same 9 | accepted | Events follow a call to CPP's `capture` or `void`. Each path writes the deal's final stage first (`:306`, `:316`, `:362`, `:400`, `:524`), and CPP's functions are `nonReentrant`. A re-entry finds the deal closed and reverts `WrongStage`. A contract seller adds no path: the rules contract reaches it by static call only |
| SL-5 | `shadowing-local` (Low) | 2 | `IHoldbackStandingSeller.sol:193`, `:206` | no: new with the file | false positive | Rows SS-2 and SS-3, below |
| SL-6 | `timestamp` (Low) | 12 | 10 functions of the rules contract: `agreeAndFund` `:163-164`, `decide` `:226`, `:244`, `_turn`, `earlyAccept` `:354`, `mutualSettle` `:385`, `reclaim` `:444`, `triggerFallback` `:454`, `triggerDefault` `:467`, `:469`, `_acceptDelivery` `:544`, `_refundAll` `:528`; the constructor `:101`; `HoldbackStandingSeller.sol:85` | 10 yes: S-9. The constructor's is from the fixed build. The seller contract's is new | accepted (10); false positive (the constructor); accepted (the seller contract, row SS-1) | Deadlines are the design (ADR-0002), and each opposing pair splits time at one instant. The constructor's result is no time comparison: it passes `block.timestamp` to the beacon's `roundAt` to learn whether the beacon answers, and the flagged line reads the call's success and the answer's length (`!answered \|\| round.length < 32`). It runs once, at deployment |
| SL-7 | `cyclomatic-complexity` (Informational) | 1 | `decide` `:221-269`, score 13 | yes: S-10, score 12 | accepted | One entry point for three roles. The fixed build added the check of the primary's beacon fields (`:247-250`, T-529) |
| SL-8 | `low-level-calls` (Informational) | 3 | `DrandQuicknetBeacon.sol:105-106`, `:190`; the rules contract's constructor `:99-100` | 2 yes: S-11. The constructor's is from the fixed build (T-527) | accepted | The precompiles have no Solidity interface, and every result's length is checked (`:111`, `:192` of the beacon). The constructor uses a low-level static call so that a beacon without code, or one that reverts, gets `BadBeacon`; it checks the success flag and at least 32 bytes of answer (`:101`) |
| SL-9 | `naming-convention` (Informational) | 20 | `HoldbackRules.sol:50-62` (6); `IHoldbackRules.sol:292-327` (10); `DrandQuicknetBeacon.sol:53`, `:70`; `HoldbackStandingSeller.sol:18`; `IHoldbackStandingSeller.sol:190` | 17 yes: S-12. `PAIRING_GAS` `:70` is from the fixed build. 2 are new | accepted | Style: immutables and their getters in `UPPER_CASE`. The names are the ABI, which the two no-admin tests pin. Rows SS-4 and SS-5 |
| SL-10 | `too-many-digits` (Informational) | 8 | `DrandQuicknetBeacon.sol:30-46` | yes: S-13 | accepted | BLS12-381 constants that must equal the published values |

#### Aderyn: one row per issue class

"In the earlier runs" names the row of the first part (A-1 to A-8).

| # | Issue class | Instances | Where | In the earlier runs | Verdict | Reason, checked at `e562f1c4` |
| --- | --- | --- | --- | --- | --- | --- |
| AD-1 | H-1 `abi.encodePacked()` hash collision | 10 | `HoldbackTypes.sol:214`, `:215`, `:219`, `:230`, `:245`, `:254`, `:262`, `:264`; `HoldbackStandingSeller.sol:40`, `:42` | 8 yes: A-1. 2 are new | false positive | Each packs compile-time type strings into an EIP-712 type hash. No caller chooses an input. Rows SS-6 and SS-7 |
| AD-2 | L-1 internal function used only once | 4 | `HoldbackTypes.sol:287` `timingHash`, `:293` `adjudicationHash`, `:397` `roleHash`, `:404` `outcomeHash` | yes: A-2 | accepted | One function per EIP-712 struct; style. The seller contract hashes its adjudication inline (`HoldbackStandingSeller.sol:123-134`), so the count stays 4. The review's finding SIG-1 is about what `roleHash` and `outcomeHash` return for an unknown value, which this class does not look at |
| AD-3 | L-2 large numeric literal | 1 | `HoldbackTypes.sol:480` `ALL_BPS = 10_000` | yes: A-3, which had 2 | accepted | A named constant already |
| AD-4 | L-3 literal instead of constant | 15 in the heading, 12 lines | `DrandQuicknetBeacon.sol:102`, `:110`, `:122-124`, `:134`, `:138`, `:152-153`, `:158`, `:180`, `:191` | 10 lines yes: A-4. `:110` and `:191` are from the fixed build | accepted | Byte lengths and offsets of the EIP-2537 and RFC 9380 encodings, and the curve's `b = 4`. The 63 at `:110` and `:191` is EIP-150's rule that a call forwards at most 63/64 of the gas; the comments at `:107-109` and `:183-186` say so |
| AD-5 | L-4 loop contains `require`/`revert` | 1 | `HoldbackRules.sol:414` `_payOut` | yes: A-5 | accepted | Both parties sign the payout list, and a bad entry reverts only that settlement. The loop (`:414-419`) makes no external call |
| AD-6 | L-5 unchecked return | 2 | `HoldbackRules.sol:211` (`deliver`), `:228` (`decide`) | yes: A-6 | false positive | `_acceptDelivery` stores the hash itself (`:548`), and `decide` reads it from storage (`:237`). Only `earlyAccept` needs the returned value (`:356`) |
| AD-7 | L-6 public function not used internally | 2 | `DrandQuicknetBeacon.sol:93` `roundAt`; `HoldbackStandingSeller.sol:176` `termsOf` | 1 yes: A-7. 1 is new | accepted | The rules contract calls `roundAt` through the interface (`HoldbackRules.sol:100`, `:503`). Row SS-8 |

#### Every instance in the seller contract's two files

These 8 instances are new to both tools.

| # | Tool, class | Where | Verdict | Reason |
| --- | --- | --- | --- | --- |
| SS-1 | Slither `timestamp` (Low) | `HoldbackStandingSeller.sol:85`, `isValidSignature` | accepted | The line refuses a take from the template's expiry on, and a take dated ahead of the block. Both are the design (ADR-0040). A block time a few seconds off moves the expiry instant, or admits a take dated those seconds ahead. Every deadline of a take is `createdAt` plus an offset, so both parties get the same shift. A take dated back is bounded by the rules contract, which refuses funding from `createdAt` plus the offer window (`HoldbackRules.sol:163`). The line guards no money: it decides only whether a new take may fund |
| SS-2 | Slither `shadowing-local` (Low) | `IHoldbackStandingSeller.sol:193`, the parameter `templateHash` of `revoked(bytes32)` | false positive | The parameter shares its name with the function `templateHash` (`:216`). The declaration is in an interface and has no body, so no code can read the wrong one. The contract's own getter comes from the mapping at `HoldbackStandingSeller.sol:20` |
| SS-3 | Slither `shadowing-local` (Low) | `IHoldbackStandingSeller.sol:206`, the parameter `templateHash` of `revoke(bytes32,bytes)` | false positive | The same. The implementation names its parameter `th` (`HoldbackStandingSeller.sol:100`), so its body, which never calls `templateHash`, has no clash either |
| SS-4 | Slither `naming-convention` (Informational) | `HoldbackStandingSeller.sol:18`, the immutable `KEY` | accepted | Style, as for the rules contract's immutables. `KEY()` is in the ABI allowlist of `StandingSellerNoAdmin.fuzz.t.sol` (`:29`) |
| SS-5 | Slither `naming-convention` (Informational) | `IHoldbackStandingSeller.sol:190`, the getter `KEY()` | accepted | The interface's declaration of the same getter |
| SS-6 | Aderyn H-1 `abi.encodePacked()` hash collision | `HoldbackStandingSeller.sol:40`, `STANDING_DELIVERY_TYPEHASH` | false positive | It packs four `string constant` values: the type's own string, then `Ciphertext`, `EncryptedKey` and `KeyUnlock` in the alphabetical order EIP-712 asks for. No caller chooses an input |
| SS-7 | Aderyn H-1 `abi.encodePacked()` hash collision | `HoldbackStandingSeller.sol:42` (the call spans `:42-52`), `STANDING_OFFER_TYPEHASH` | false positive | It packs a literal and eight constant or literal type strings, the referenced types in alphabetical order (`:44-51`). No caller chooses an input |
| SS-8 | Aderyn L-6 public function not used internally | `HoldbackStandingSeller.sol:176`, `termsOf` | accepted | A read-only view for a buyer's or an operator's tool. Inside, the contract calls `_termsOf` with the template hash it already has (`:92`) |

The contract's two other `abi.encodePacked` calls take fixed-length words only, and Aderyn does not report them: `:139` packs one `bytes32`, and `:260` packs the 2-byte prefix and two `bytes32` words [measured by reading].

No result of either tool on `main` at `e562f1c4` is a defect [inferred: from reading the code at each reported line]. The review's own findings on the seller contract (STD-3, STD-4, STD-5, SIG-2) came from reading, and no detector of either tool reports them.

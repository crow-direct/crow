// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AuthCaptureEscrow} from "commerce-payments/AuthCaptureEscrow.sol";

import {IHoldbackBeacon} from "./IHoldbackBeacon.sol";
import {HoldbackTypes as H} from "./HoldbackTypes.sol";

/// @title IHoldbackRules
/// @notice The phase-one Holdback rules contract: an escrow with a neutral decider (ADR-0031). This file declares and
///         describes the contract's external surface: its types, events, errors, external functions and getters, with
///         no logic. `HoldbackRules.sol` holds the logic; `eip712Domain` (ERC-5267) comes from Solady's EIP712.
///
///         **Who may call.** Every function is open to any caller. Authority comes from the EIP-712 signatures a call
///         carries, never from `msg.sender`, so anyone may relay a signed message or trigger a timeout. There is no
///         owner, role, pause, upgrade, fallback or receive function.
///
///         **What is stored.** Nothing before funding. From `agreeAndFund` on, one word per commitment (`Deal`) and
///         the posted delivery's hash. Every call carries the deal's settlement view (`H.Terms`) in calldata; the
///         contract recomputes the commitment ID from it, so a call with altered terms names another commitment.
///
///         **The stages.** None → Held (funded) → Delivered (the delivery landed). From Delivered to
///         FallbackJudging when the primary misses `judgeBy`, and from Delivered or FallbackJudging to Escalated when
///         the primary or the fallback escalates. Before `deliverBy`, the primary in Delivered may return the
///         delivery for cure (ADR-0062): the deal goes back to Held with the same attempt, and the seller may deliver
///         again until `deliverBy`. Only the primary may cure, and only in Delivered: an escalation publishes the
///         primary's seed and fixes the appeal adjudicator's beacon round, so a delivery returned from Escalated
///         would be redelivered against a panel the seller can already compute (crow#982 red team). And only on a
///         deal whose terms release on the decision and the key (`on_decision_and_key`): where they release on the
///         decision alone (`on_decision`) a cure is refused for every seller, because a standing delivery has that
///         rule and one hash per take, so once returned it could never land again. Every open stage closes into
///         Released,
///         Refunded or Settled. Held closes directly by an early accept, a mutual settlement, a reclaim or,
///         before any delivery was posted, the seller's cancel (ADR-0073), and an
///         accept or a cure that carries the delivery moves a Held deal through Delivered in the same call. A reject or
///         an escalation may not carry it: its seed is public once sent, so the delivery lands first. The closed stages
///         are final: no call changes a deal after it reaches one of them.
///
///         **The deciders.** The primary adjudicator decides in Delivered; the fallback adjudicator in FallbackJudging;
///         the appeal adjudicator, which in phase one hears escalations only, in Escalated. The first decision that
///         accepts or rejects is final. A cure is not a decision on the work: no judge was called, no seed is
///         revealed and no fee is paid. Where a cure is refused (`on_decision`), a defect found before `deliverBy`
///         ends in a reject, which pays the primary its fee. The cap on returns lives in the acceptance body, which
///         the terms bind by
///         `acceptanceHash` and settlement cannot read, so the deciding adjudicator applies it (ADR-0062 §6); the
///         contract counts the returns (`curesOf`). There is no party appeal and no bond.
///
///         **The deadlines.** Each is a Unix time in seconds. A step needs `now < deadline`; the matching timeout,
///         where there is one, needs `now >= deadline`. The terms' five deadlines are strictly increasing, which
///         `agreeAndFund` requires:
///         - `offerExpiresAt` and `fundBy`: funding needs `now` before both (`agreeAndFund`).
///         - `deliverBy`: a delivery, a redelivery after a cure included, must land before it, and so must a cure;
///           from it, `reclaim` refunds a deal in Held, one whose delivery was returned included. A cure never moves
///           a deadline: every delivery lands before `deliverBy`, so its windows count from `deliverBy` (ADR-0062 §9).
///           The seller's cancel must land before it too, so no second allows both a cancel and a reclaim (ADR-0073).
///         - `judgeBy`: the primary's deadline; from it, `triggerFallback`.
///         - `fallbackBy`: the fallback's deadline; from it, `triggerDefault`.
///         Two more follow from them:
///         - The escalation's deadline, `t1 + appealDecideSec`, where `t1` is the escalation's block time; from it,
///           `triggerDefault`. An escalation can come at any time before `judgeBy` or `fallbackBy`, so this deadline
///           is ordered only against the bound `fallbackBy + appealDecideSec`, before which every decision lands.
///         - A reject's grace period ends at `t1 + rejectGraceSec`, where `t1` is the reject's block time. The buyer's
///           accept and a settlement need `now` before it; from it, `triggerRefund` (ADR-0048).
///         - The escrow's expiry, `fallbackBy + appealDecideSec + rejectGraceSec + EXPIRY_MARGIN`. From it, the escrow refuses every
///           capture, so no call that pays the seller or an adjudicator can land; the escrow's voids still work, and
///           the buyer's payment address may also reclaim the hold on the escrow directly.
///
///         **Where the money moves.** The funds sit in Commerce Payments' AuthCaptureEscrow (CPP), with this contract
///         as the payment's operator. Each payment's payer is the buyer's payment address and its receiver the
///         seller's payout address (ADR-0033); the buyer and the seller sign, those two addresses hold the money.
///         - Funding: price + fee from the payment address into the escrow (ERC-3009 authorization).
///         - Accept (a decision): the price to the payout address, the fee to the deciding adjudicator.
///         - Reject (a decision): the fee to the deciding adjudicator, the price back to the payment address: at once
///           when `rejectGraceSec` is 0, else when the grace period ends (`triggerRefund`), unless the buyer accepted
///           (the price to the payout address) or both parties settled (the price split; the fee stays paid).
///         - Early accept: the price to the payout address, the fee back to the payment address.
///         - Mutual settlement: the seller's share to the payout address, the rest back to the payment address, and
///           the whole fee too unless a reject already paid it.
///         - Reclaim, default and the seller's cancel: price + fee back to the payment address.
///         No address other than these two and the deciding adjudicator receives funds. The buyer's sealed content key
///         is emitted (`KeyReleased`) only with an accept or an early accept, which pay the seller, or in a mutual
///         settlement both parties signed with `releaseKey`.
interface IHoldbackRules {
    // Types

    /// @notice Where a deal stands. Stages move forward, in this order, with one exception: a cure returns Delivered
    ///         to Held before `deliverBy`. A closed stage never changes.
    /// @dev `None`: not funded (nothing stored). `Held`: funded, with no delivery to judge. `Delivered`: the
    ///      delivery landed; the primary's turn. `FallbackJudging`: the primary missed `judgeBy` and someone
    ///      triggered the fallback; the fallback's turn. `Escalated`: the primary or the fallback escalated; the appeal
    ///      adjudicator's turn. `Released`: closed, the seller paid. `Refunded`: closed, the price back to the
    ///      buyer's payment address, and the fee too on a reclaim, a default or a cancel.
    ///      `Settled`: closed by a mutual settlement. `Rejected`: an adjudicator rejected, its fee is paid, and the price
    ///      stays held until the grace period ends (ADR-0048). It is open: the buyer may accept or both parties may
    ///      settle before the end, and from the end anyone triggers the refund. It comes last so that the other stages
    ///      keep their numbers; a deal whose `rejectGraceSec` is 0 never stands in it.
    enum Stage {
        None,
        Held,
        Delivered,
        FallbackJudging,
        Escalated,
        Released,
        Refunded,
        Settled,
        Rejected
    }

    /// @notice Why a deal closed (`docs/audit/state-model.md` section 9.2). `Open` exactly while the stage is None,
    ///         Held, Delivered, FallbackJudging, Escalated or Rejected; written in the storage write that closes the deal, and
    ///         never changed after. `Decided` gives Released or Refunded, `AcceptedEarly` Released, `Settled` Settled,
    ///         `Reclaimed`, `Defaulted` and `Cancelled` Refunded, `AcceptedAfterReject` Released. A reject whose grace period ended closes
    ///         as `Decided`, like a reject without one.
    enum Reason {
        Open,
        Decided,
        AcceptedEarly,
        Settled,
        Reclaimed,
        Defaulted,
        AcceptedAfterReject,
        Cancelled
    }

    /// @notice Which adjudicator accepted or rejected and received the fee: not `None` exactly when the reason is
    ///         `Decided` or `AcceptedAfterReject`, while the stage is `Rejected`, and on a settlement made in `Rejected`. `Appeal` is the appeal adjudicator, which in phase one hears escalations only.
    enum Decider {
        None,
        Primary,
        Fallback,
        Appeal
    }

    /// @notice A deal's stored state, one storage word per commitment. Phase one has no party appeal and no bond
    ///         (ADR-0031 §8): an accept or a reject is final when written, whether the primary, the fallback or, after
    ///         an escalation, the appeal adjudicator decides it.
    /// @dev `stage`: where the deal stands. `attempt`: the delivery attempt that landed, 0 before one did, then 1.
    ///      `t1`: the block time of the last of these to happen: `triggerFallback`, an escalation, or a primary's or
    ///      fallback's accept or reject, or any reject with a grace period (the period runs from it); 0 before any of them. An appeal adjudicator's decision, an early accept, a
    ///      settlement, a reclaim and a default leave it as it was. `seedTag`: `H.seedTag` of the primary's seed
    ///      commitment and the commitment ID, written at funding (known issue L-4). `reason` and `decider`: why the
    ///      deal closed and whose decision closed it, written with the closing stage. A cure leaves `attempt` and
    ///      `t1` as they were, so a Held deal whose delivery was returned has `attempt` 1 and `curesOf` above 0.
    struct Deal {
        Stage stage;
        uint8 attempt;
        uint40 t1;
        uint144 seedTag;
        Reason reason;
        Decider decider;
    }

    // Events. The `Job*`, `PaymentReleased` and `Refunded` events take ERC-8183's draft names; the job ID is the
    // commitment ID. Where an event names the buyer or the seller, it names the signing address; the money went to
    // the payment address or the payout address that `SettlementAddresses` names.

    /// @notice A deal was funded.
    /// @param jobId The commitment ID.
    /// @param client The buyer.
    /// @param provider The seller.
    /// @param evaluator The primary adjudicator.
    /// @param expiredAt The escrow's expiry (`authorizationExpiry`): `fallbackBy + appealDecideSec + rejectGraceSec + EXPIRY_MARGIN`.
    event JobCreated(
        bytes32 indexed jobId, address indexed client, address indexed provider, address evaluator, uint256 expiredAt
    );

    /// @notice The hold was funded, in the same transaction as `JobCreated`.
    /// @param jobId The commitment ID.
    /// @param client The buyer.
    /// @param amount price + fee, in the token's base units.
    event JobFunded(bytes32 indexed jobId, address indexed client, uint256 amount);

    /// @notice The seller-signed delivery landed, by `deliver` or carried by a decision or an early accept.
    /// @param jobId The commitment ID.
    /// @param provider The seller.
    /// @param deliverable The delivery's EIP-712 struct hash, as `deliveryHashOf` stores it.
    event JobSubmitted(bytes32 indexed jobId, address indexed provider, bytes32 deliverable);

    /// @notice The work was accepted: by an adjudicator's decision, or by the buyer's early accept.
    /// @param jobId The commitment ID.
    /// @param evaluator The deciding adjudicator, or the buyer on an early accept.
    /// @param reason The decision's judgment record hash; zero on an early accept.
    event JobCompleted(bytes32 indexed jobId, address indexed evaluator, bytes32 reason);

    /// @notice The work was rejected by an adjudicator's decision.
    /// @param jobId The commitment ID.
    /// @param rejector The deciding adjudicator.
    /// @param reason The decision's judgment record hash.
    event JobRejected(bytes32 indexed jobId, address indexed rejector, bytes32 reason);

    /// @notice `reclaim` closed a deal with no delivery, or whose last one was returned for cure.
    /// @param jobId The commitment ID.
    event JobExpired(bytes32 indexed jobId);

    /// @notice A reject holds the price for the terms' grace period (ADR-0048). `JobRejected` comes first; no `Refunded`
    ///         is emitted until the period ends.
    /// @param id The commitment ID.
    /// @param until The block time from which the buyer's accept and a settlement are refused and `triggerRefund` is due.
    event RejectHeld(bytes32 indexed id, uint256 until);

    /// @notice A reject's grace period ended with no accept and no settlement (ADR-0048). `Refunded` follows, unless the
    ///         payment address had already reclaimed the price on the escrow after its expiry.
    /// @param id The commitment ID.
    event RejectGraceEnded(bytes32 indexed id);

    /// @notice An amount was paid to the seller's payout address (0 when the price is 0).
    /// @param jobId The commitment ID.
    /// @param provider The seller (its signing address; the money went to its payout address).
    /// @param amount The amount paid, in the token's base units: the price on an accept or an early accept, the
    ///        seller's share in a mutual settlement.
    event PaymentReleased(bytes32 indexed jobId, address indexed provider, uint256 amount);

    /// @notice An amount went back to the buyer's payment address (0 on a reject when the price is 0).
    /// @param jobId The commitment ID.
    /// @param client The buyer (its signing address; the money went to its payment address).
    /// @param amount The amount returned, in the token's base units: the price on a reject, the fee on an early
    ///        accept, the rest of the hold in a mutual settlement, price + fee on a reclaim, a default or a cancel.
    event Refunded(bytes32 indexed jobId, address indexed client, uint256 amount);

    /// @notice The deciding adjudicator received the fee. Emitted only when the fee is above zero.
    /// @param id The commitment ID.
    /// @param adjudicator The deciding adjudicator.
    /// @param amount The fee, in the token's base units.
    event FeePaid(bytes32 indexed id, address indexed adjudicator, uint256 amount);

    /// @notice An adjudicator's signed decision was applied, before any money moves. Emitted for an escalation too.
    /// @param id The commitment ID.
    /// @param adjudicator The adjudicator whose turn it was and who signed.
    /// @param role `H.ROLE_PRIMARY`, `H.ROLE_FALLBACK` or `H.ROLE_APPEAL`.
    /// @param outcome `H.OUTCOME_ACCEPT`, `H.OUTCOME_REJECT`, `H.OUTCOME_ESCALATE` or `H.OUTCOME_CURE`.
    /// @param judgmentRecordHash The hash of the adjudicator's judgment record, kept off chain.
    /// @param seed The panel seed: the preimage of the primary's seed commitment, or the beacon-derived seed of the
    ///        fallback or the appeal adjudicator; zero on a cure.
    event Decided(
        bytes32 indexed id,
        address indexed adjudicator,
        uint8 role,
        uint8 outcome,
        bytes32 judgmentRecordHash,
        bytes32 seed
    );

    /// @notice The primary returned the posted delivery for cure, before `deliverBy` (ADR-0062). The deal is back in
    ///         Held; no money moved and no seed was revealed. `Decided` comes first.
    /// @param id The commitment ID.
    /// @param adjudicator The primary adjudicator.
    /// @param role `H.ROLE_PRIMARY`.
    /// @param deliverable The returned delivery's struct hash. It can never land again on this deal.
    /// @param judgmentRecordHash The hash of the judgment record that names the defect's class.
    /// @param cures The deal's returns so far, this one included.
    event ReturnedForCure(
        bytes32 indexed id,
        address indexed adjudicator,
        uint8 role,
        bytes32 deliverable,
        bytes32 judgmentRecordHash,
        uint32 cures
    );

    /// @notice The seller delivered again after a return for cure, with the same attempt. `JobSubmitted` comes first.
    /// @param jobId The commitment ID.
    /// @param provider The seller.
    /// @param deliverable The new delivery's struct hash, now the posted one.
    /// @param replaced The returned delivery's struct hash.
    event Redelivered(bytes32 indexed jobId, address indexed provider, bytes32 deliverable, bytes32 replaced);

    /// @notice The buyer's sealed content key, emitted in the same transaction as the payment it goes with
    ///         (ADR-0012).
    /// @param id The commitment ID.
    /// @param recipient The buyer.
    /// @param path `KEY_DECISION`, `KEY_EARLY_ACCEPT`, `KEY_MUTUAL` or `KEY_AFTER_REJECT`: which call released it.
    /// @param scheme The key's sealing scheme.
    /// @param ciphertext The key, sealed to the buyer's encryption key.
    event KeyReleased(bytes32 indexed id, address indexed recipient, uint8 path, string scheme, string ciphertext);

    /// @notice The fallback adjudicator took over after the primary missed `judgeBy`.
    /// @param id The commitment ID.
    /// @param beaconRound The beacon round that fixes the fallback's panel seed.
    event FallbackTriggered(bytes32 indexed id, uint64 beaconRound);

    /// @notice The deciding adjudicator missed its deadline and the deal defaulted to a refund. `Refunded` follows,
    ///         unless the buyer's payment address had already reclaimed the hold on the escrow.
    /// @param id The commitment ID.
    /// @param from The stage the deal defaulted from: FallbackJudging or Escalated.
    event Defaulted(bytes32 indexed id, Stage from);

    /// @notice A settlement both parties signed closed the deal.
    /// @param id The commitment ID.
    /// @param keyReleased Whether the settlement released the buyer's key (`KeyReleased` follows when true).
    event MutuallySettled(bytes32 indexed id, bool keyReleased);

    /// @notice The seller cancelled the deal before any delivery (ADR-0073). `Refunded` follows, with price + fee.
    /// @param commitmentId The commitment ID.
    /// @param cancelHash The EIP-712 struct hash of the seller's signed Cancel.
    event Cancelled(bytes32 indexed commitmentId, bytes32 cancelHash);

    /// @notice Where this deal's money comes from and goes (ADR-0033): the escrow's payer and receiver. Where
    ///         another event names the buyer or the seller, it names the signing address; these two addresses hold
    ///         the money. Emitted once, at funding.
    /// @param id The commitment ID.
    /// @param buyerPaymentAddress Funds the hold and receives every refund.
    /// @param sellerPayoutAddress Receives every payment to the seller.
    event SettlementAddresses(
        bytes32 indexed id, address indexed buyerPaymentAddress, address indexed sellerPayoutAddress
    );

    // Errors. The escrow's, the token's and the beacon's own errors also pass through unchanged.

    /// @notice The call does not apply to a deal in this stage.
    /// @param current The deal's stage.
    error WrongStage(Stage current);

    /// @notice A signature does not verify for its signer under this contract's EIP-712 domain: ECDSA for an address
    ///         without code, ERC-1271 for an address with code (Solady's SignatureCheckerLib).
    error BadSignature();

    /// @notice The step's deadline has passed: funding at or after `offerExpiresAt` or `fundBy`, a delivery, a cancel or a
    ///         cure at or after `deliverBy`, a decision at or after its role's deadline, or an accept or a settlement
    ///         at or after the end of the grace period.
    error DeadlinePassed();

    /// @notice A timeout was called before its deadline.
    error TooEarly();

    /// @notice A signed message's own `expiresAt` has been reached.
    error MessageExpired();

    /// @notice The terms hold a value that settlement cannot represent: a `fallbackBy` after
    ///         9999-12-31T23:59:59-23:59 (the last instant an RFC 3339 timestamp can state; the deadlines are in order,
    ///         so it bounds them all), an `appealDecideSec` or a `rejectGraceSec` above 32 bits, price + fee above 120 bits, or an escrow
    ///         expiry above 48 bits. A price + fee that does not fit 256 bits reverts with the compiler's overflow
    ///         panic instead.
    error Unrepresentable();

    /// @notice A message is malformed, contradicts the terms, or names something other than the deal's state
    ///         (another delivery, attempt, role, outcome or payout address). Each function lists its cases.
    error InvalidMessage();

    /// @notice The key is empty, or not the one the delivery commits to the buyer (`buyerSealedKeyHash`), or the delivery in the
    ///         call is not the one the message names.
    error BadKeyProof();

    /// @notice A decision's seed is wrong: the primary's does not open its seed commitment, or the fallback's or
    ///         the appeal adjudicator's names another round, another beacon value, or a seed the beacon value does
    ///         not give.
    error BadSeed();

    /// @notice The delivery was returned for cure on this deal before, so it cannot land again. A redelivery must
    ///         differ from every returned one; a fresh `submittedAt` is enough. This also stops a cure from being
    ///         applied twice.
    error DeliveryReturned();

    /// @notice The seller's cancel came after a delivery was posted and returned for cure: the buyer may still accept
    ///         that delivery, so the seller alone cannot end the deal (ADR-0073).
    error DeliveryPosted();

    /// @notice A beacon margin of 0 on a chain other than the local one (chain ID 31337) (ADR-0032 §3.4): a
    ///         deploy-time check on the deployer.
    error NoBeaconMargin();

    /// @notice The beacon does not answer `roundAt` with a round: the address has no code, the call reverts, the
    ///         answer is not exactly one word, or the word is above the largest `uint64` less 1 (the contract adds 1
    ///         to a round). A deploy-time check on the deployer: `triggerFallback`, the only timeout exit from
    ///         Delivered, asks it. A contract that answers one such word and is no beacon still passes.
    error BadBeacon();

    /// @notice A constructor address of zero: the escrow, the collector, the beacon or the token. A deploy-time
    ///         check on the deployer.
    error ZeroAddress();

    // Constants and deployment parameters

    /// @notice `KeyReleased.path` for a key released with an adjudicator's accept: 0.
    function KEY_DECISION() external view returns (uint8);

    /// @notice `KeyReleased.path` for a key released with the buyer's early accept: 1.
    function KEY_EARLY_ACCEPT() external view returns (uint8);

    /// @notice `KeyReleased.path` for a key released with a mutual settlement: 2.
    function KEY_MUTUAL() external view returns (uint8);

    /// @notice `KeyReleased.path` for a key released with the buyer's accept after a reject (ADR-0048): 3.
    function KEY_AFTER_REJECT() external view returns (uint8);

    /// @notice The fee share, in basis points, a mutual settlement pays the sitting adjudicator: 0. A settlement
    ///         returns the whole fee to the buyer's payment address, unless a reject already paid it.
    function MUTUAL_FEE_SHARE_BPS() external view returns (uint256);

    /// @notice The Commerce Payments AuthCaptureEscrow that holds every deal's funds, with this contract as
    ///         operator. Fixed at deploy.
    function ESCROW() external view returns (AuthCaptureEscrow);

    /// @notice CPP's ERC-3009 payment collector, the one way a phase-one deal funds (ADR-0031 §3). Fixed at deploy.
    function ERC3009_COLLECTOR() external view returns (address);

    /// @notice Seconds added to the bound on every decision's time (`fallbackBy + appealDecideSec`) and `rejectGraceSec` to give the
    ///         escrow's expiry, from which the escrow refuses captures and the buyer's payment address may reclaim the
    ///         hold on the escrow directly (ADR-0003). Fixed at deploy; the constructor takes any value.
    function EXPIRY_MARGIN() external view returns (uint64);

    /// @notice The beacon that proves the fallback's and the appeal adjudicator's panel rounds (ADR-0018): the drand
    ///         quicknet verifier on shared chains, a sim beacon on the local chain. Fixed at deploy.
    function BEACON() external view returns (IHoldbackBeacon);

    /// @notice The one settlement token this deployment serves (ADR-0031 §2). `agreeAndFund` refuses terms that name
    ///         another token. Fixed at deploy.
    function TOKEN() external view returns (address);

    /// @notice Seconds after the last moment a party can still make a choice, from which the fallback's and the
    ///         appeal adjudicator's panel rounds are taken (ADR-0032). Above 0 on every chain but the local one; 29 s
    ///         on Ethereum mainnet and Sepolia (ADR-0032 §4). Fixed at deploy.
    function BEACON_MARGIN() external view returns (uint64);

    // Views

    /// @notice The posted delivery's EIP-712 struct hash, or zero before a delivery landed. Every later decision, early
    ///         accept and mutual settlement must name it (ADR-0029), except a settlement for late work after a return.
    ///         After a cure it still names the returned delivery, which the buyer may accept in Held, until a
    ///         redelivery replaces it.
    /// @param commitmentId The commitment ID.
    function deliveryHashOf(bytes32 commitmentId) external view returns (bytes32);

    /// @notice How many times the deal's deliveries were returned for cure (ADR-0062). Only a cure writes it, adding
    ///         1. The cap on returns is the adjudicator's to apply, from the acceptance body; this is the count.
    /// @param commitmentId The commitment ID.
    function curesOf(bytes32 commitmentId) external view returns (uint32);

    /// @notice Whether delivery `deliveryHash` was returned for cure on commitment `commitmentId`. A returned
    ///         delivery never lands again (`DeliveryReturned`).
    /// @param commitmentId The commitment ID.
    /// @param deliveryHash A delivery's EIP-712 struct hash.
    function returnedOf(bytes32 commitmentId, bytes32 deliveryHash) external view returns (bool);

    /// @notice A deal's stored state; all fields zero (stage None) for a commitment that was never funded.
    /// @param id The commitment ID.
    function dealOf(bytes32 id) external view returns (Deal memory);

    /// @notice The EIP-712 digest a party signs for `structHash` under this contract's domain: name "Holdback",
    ///         version "0.9", the chain ID and this contract's address.
    /// @param structHash An EIP-712 struct hash.
    function typedDataHash(bytes32 structHash) external view returns (bytes32);

    // Transactions

    /// @notice Funds a commitment: checks the seller's offer, the primary adjudicator's acceptance and the buyer's
    ///         agreement, then moves price + fee from the buyer's payment address into the escrow. Stage None → Held.
    /// @dev Refuses with
    ///      - `WrongStage` when the commitment is already funded;
    ///      - `DeadlinePassed` at or after `offerExpiresAt` or `fundBy`;
    ///      - `MessageExpired` at or after the acceptance's or the agreement's `expiresAt`;
    ///      - `InvalidMessage` when the acceptance reserves a bond (`bondReserved` not 0), the terms name another
    ///        token than `TOKEN`, the five deadlines are not strictly increasing, `maxSubmissions` is not 1,
    ///        `appealDecideSec` is 0, `appealWindowSec` is not 0, or a dispute field (`disputeBy`, `disputeJudgeSec`,
    ///        `disputeFallbackSec`) is not 0, or `releaseHash` is neither release rule;
    ///      - `BadSignature` when the seller's, the primary's or the buyer's signature fails;
    ///      - `Unrepresentable` when a value is unrepresentable (see the error);
    ///      - the escrow's `ZeroAmount` when price + fee is 0, and the escrow's and the collector's own errors when
    ///        the ERC-3009 authorization fails;
    ///      - the compiler's overflow panic when price + fee does not fit 256 bits.
    ///      Emits `JobCreated`, `JobFunded` and `SettlementAddresses`.
    /// @param t The deal's settlement view.
    /// @param sellerSignature The seller's signature over the commitment ID (the terms' struct hash).
    /// @param acc The primary adjudicator's signed acceptance, with its seed commitment.
    /// @param ag The buyer's signed agreement.
    /// @param f The payment address's ERC-3009 authorization for the collector, for price + fee.
    /// @return id The commitment ID.
    function agreeAndFund(
        H.Terms calldata t,
        bytes calldata sellerSignature,
        H.Acceptance calldata acc,
        H.Agree calldata ag,
        H.Funding calldata f
    ) external returns (bytes32 id);

    /// @notice Posts the seller-signed delivery, which stops a reclaim. Stage Held → Delivered. Optional: a decision or
    ///         an early accept may carry the delivery instead. After a return for cure it posts the cure: the same
    ///         attempt, a new delivery. A signed delivery has no expiry, so anyone who holds a seller-signed draft may
    ///         post it while the deal is in Held: a seller signs only the body it will post.
    /// @dev Refuses with `WrongStage` outside Held, `DeadlinePassed` at or after `deliverBy`, `InvalidMessage` when
    ///      the attempt is not 1, `DeliveryReturned` when the delivery was returned for cure before, and
    ///      `BadSignature` when the seller's signature fails. Emits `JobSubmitted`, then `Redelivered` when it
    ///      replaces a returned delivery.
    /// @param t The deal's settlement view.
    /// @param dv The delivery's field encodings.
    /// @param sellerSignature The seller's signature over the delivery's struct hash.
    function deliver(H.Terms calldata t, H.Delivery calldata dv, bytes calldata sellerSignature) external;

    /// @notice Applies the seller's signed cancel (ADR-0073): the seller gives up its whole claim, and price + fee go
    ///         back to the buyer's payment address. No adjudicator earns the fee and no key is released. It needs no
    ///         signature from the buyer and no decision. Stage Held → Refunded, reason `Cancelled`.
    /// @dev Allowed exactly while the seller could still make its first delivery. Anyone who holds a signed cancel may
    ///      submit it until it expires, so a seller signs one only to submit it at once. Refuses with
    ///      - `WrongStage` outside Held, so a cancel applies at most once and never after a delivery is under judgment,
    ///        a reject or a close;
    ///      - `MessageExpired` at or after the cancel's `expiresAt`;
    ///      - `DeadlinePassed` at or after `deliverBy`, from which anyone may `reclaim`;
    ///      - `DeliveryPosted` after a return for cure, where the buyer may still accept the returned delivery;
    ///      - `BadSignature` when the signature is not the terms' seller's over this commitment.
    ///      Emits `Cancelled`, then `Refunded`.
    /// @param t The deal's settlement view.
    /// @param m The seller's signed Cancel. The signed message also names the commitment and the seller, which the
    ///        contract takes from `t`. `reasonCode`: why, at most 32 bytes, zero for none; settlement never reads it, and
    ///        a reader treats it as untrusted data. `nonce`: signed only.
    function cancel(H.Terms calldata t, H.Cancel calldata m) external;

    /// @notice Applies the signed decision of the adjudicator whose turn it is: the primary in Delivered before
    ///         `judgeBy`, the fallback in FallbackJudging before `fallbackBy`, the appeal adjudicator in Escalated
    ///         before the escalation's deadline. An accept pays the price to the seller's payout address and the fee
    ///         to the decider, and releases the buyer's key; a reject pays the fee to the decider and returns the
    ///         price to the buyer's payment address; both are final. With `rejectGraceSec` above 0 a reject pays the fee
    ///         and holds the price instead: stage → Rejected, `t1` the block time (ADR-0048). An escalation (primary or fallback only) moves no
    ///         money and gives the case to the appeal adjudicator: stage → Escalated, `t1` the block time. A cure (the
    ///         primary in Delivered, before `deliverBy`) returns the delivery for a defect found before any judge:
    ///         stage → Held, `curesOf` plus 1, no money moved, no fee, no seed (ADR-0062). The fallback and the appeal
    ///         adjudicator cannot cure: in Escalated a defect rejects. The seller may deliver again with the same attempt
    ///         until `deliverBy`; the same panel, still secret, judges whichever delivery reaches it.
    /// @dev In Held the call must be an accept or a cure and carry the delivery it is about, seller-signed, before
    ///      `deliverBy`; the deal moves to Delivered first. A reject or an escalation needs the delivery posted by
    ///      `deliver`. Outside Held `sellerSignature` is ignored, and `dv` is read only for an accept, which must carry
    ///      the posted delivery: the accept pays only with the key that delivery commits to the buyer, and with any
    ///      key only where the terms say `on_decision` and it commits none (ADR-0046). The fallback's seed
    ///      comes from the first beacon round published after `judgeBy − 1 + BEACON_MARGIN`; the appeal
    ///      adjudicator's from the first published after `t1 + BEACON_MARGIN`.
    ///      Refuses with
    ///      - `MessageExpired` at or after the decision's `expiresAt`;
    ///      - in Held, the checks `deliver` makes on the delivery (`DeadlinePassed`, `InvalidMessage`,
    ///        `DeliveryReturned`, `BadSignature`), then `InvalidMessage` for an outcome other than accept or cure;
    ///      - `WrongStage` in None or a closed stage, where no adjudicator has a turn;
    ///      - `InvalidMessage` when the role is not the one whose turn it is, the attempt or the delivery hash is not
    ///        the posted one's, the outcome is not one the role may decide (the appeal adjudicator cannot escalate; only
    ///        the primary may cure), a
    ///        key travels with an outcome other than accept, an accept carries no key, any decision names an appeal
    ///        ground, or a primary's decision carries a beacon field (source, round, value or proof); or a cure carries
    ///        a seed, a beacon field, escalation keys, a key scheme, or an `expiresAt` after `deliverBy`; or a cure
    ///        comes on a deal whose terms release on the decision alone (`on_decision`): a standing delivery has that
    ///        rule and one hash per take, so once returned it could never land again;
    ///      - `DeadlinePassed` at or after the role's deadline, and for a cure at or after `deliverBy`;
    ///      - `BadSeed` when the seed is wrong (see the error), and the beacon's own error when its proof fails;
    ///      - `BadSignature` when the adjudicator's signature fails;
    ///      - `BadKeyProof`, on an accept, when `dv` is not the delivery the decision names or the decision's key is
    ///        not the one it commits.
    ///      Emits `JobSubmitted` (in Held, and `Redelivered` after a return) and `Decided`; then, on an accept,
    ///      `JobCompleted`, `PaymentReleased` and `KeyReleased`; on a reject, `JobRejected` and `Refunded`, or
    ///      `RejectHeld` in place of `Refunded` when the terms set a grace period; on either,
    ///      `FeePaid` when the fee is above zero; on a cure, `ReturnedForCure`.
    /// @param t The deal's settlement view.
    /// @param m The signed decision.
    /// @param dv The delivery judged, when the deal is in Held or the decision accepts; ignored otherwise.
    /// @param sellerSignature The seller's signature over `dv`, when the deal is in Held; ignored otherwise.
    function decide(H.Terms calldata t, H.Decision calldata m, H.Delivery calldata dv, bytes calldata sellerSignature)
        external;

    /// @notice Applies the buyer's signed early accept: the price to the seller's payout address, the fee back to the
    ///         buyer's payment address (no adjudicator judged), and the buyer's envelope from the delivery the buyer
    ///         named, in one transaction (ADR-0012, ADR-0029). Stage Held, Delivered or Rejected → Released.
    ///         In Rejected, before the grace period ends, it pays the price alone: the decider keeps the fee it earned, and
    ///         the deal closes as `AcceptedAfterReject` (ADR-0048). The message's `afterReject` says which of the two
    ///         it is for, so a reject ends every early accept signed before it (D140).
    /// @dev In Held the call carries the delivery, seller-signed, before `deliverBy`; in Delivered it carries the
    ///      posted one, whose signature was checked when it landed. In Held after a return for cure, it may carry
    ///      the returned delivery, which is still the posted one, also before `deliverBy`: from then on anyone may
    ///      reclaim, and an accept that loses to a reclaim has shown the buyer the key (ADR-0062 §7, D142); any
    ///      other delivery it carries lands as a cure first. Refuses with
    ///      - `WrongStage` outside Held, Delivered and Rejected;
    ///      - `DeadlinePassed` in Held from `deliverBy`, and in Rejected from the grace period's end;
    ///      - `MessageExpired` at or after the message's `expiresAt`;
    ///      - `BadSignature` when the buyer's signature fails;
    ///      - in Held, the checks `deliver` makes on the delivery (`InvalidMessage`,
    ///        `DeliveryReturned`, `BadSignature`);
    ///      - `InvalidMessage` when `afterReject` is true outside Rejected or false in it, when the message's attempt or
    ///        delivery hash is not the carried delivery's, or when the carried delivery is not the posted one;
    ///      - `BadKeyProof` when `k` is not the key the delivery commits;
    ///      - the escrow's `AfterAuthorizationExpiry` from the escrow's expiry when the price is above 0: in
    ///        Delivered the call has no deadline of its own, but the escrow refuses the capture;
    ///      - the escrow's `ZeroAuthorization` when the price is 0, the fee is above 0 and the payment address has
    ///        already reclaimed the hold after the escrow's expiry: the escrow refuses the void of the fee.
    ///      Emits `JobSubmitted` (in Held, and `Redelivered` after a return), `JobCompleted`, `PaymentReleased`,
    ///      `Refunded` (when the fee is above zero, outside Rejected)
    ///      and `KeyReleased`.
    /// @param t The deal's settlement view.
    /// @param m The buyer's signed early accept.
    /// @param dv The delivery the buyer opened.
    /// @param sellerSignature The seller's signature over `dv`, in Held when `dv` is not yet posted; ignored otherwise.
    /// @param k The content key sealed to the buyer, as the delivery commits it.
    function earlyAccept(
        H.Terms calldata t,
        H.EarlyAccept calldata m,
        H.Delivery calldata dv,
        bytes calldata sellerSignature,
        H.SealedKey calldata k
    ) external;

    /// @notice Applies a settlement both parties signed to a funded deal that has not closed (ADR-0019): the payouts
    ///         split the price between the seller's payout address and the buyer's payment address, and the whole fee
    ///         goes back to the payment address. With `releaseKey`, the buyer's envelope from the named delivery is
    ///         released in the same transaction. Stage Held, Delivered, FallbackJudging, Escalated or
    ///         Rejected → Settled. In Rejected, before the grace period ends, the fee stays with the decider. The
    ///         settlement's `afterReject` says which it is for, so a reject ends every one signed before it (D140).
    /// @dev A payout names the payout address or the payment address only. When the two are the same address, every
    ///      payout counts as the seller's share. Refuses with
    ///      - `WrongStage` in None or a closed stage;
    ///      - `DeadlinePassed` in Rejected from the grace period's end;
    ///      - `MessageExpired` at or after the settlement's `expiresAt`;
    ///      - `InvalidMessage` when `afterReject` is true outside Rejected or false in it;
    ///      - `InvalidMessage` when a settlement without a delivery releases the key, names a delivery hash or comes
    ///        after a delivery; when, after a delivery, it names another delivery than the posted one, in Held after a
    ///        return for cure too, so a return never revives a settlement a delivery had ended, with one exception:
    ///        in Held from `deliverBy`, a settlement with `releaseKey` may name late work, a delivery that was never
    ///        returned; when a payout is zero or names another address; or when the payouts do not add up to the price;
    ///      - `BadSignature` when the buyer's or the seller's signature fails;
    ///      - `BadKeyProof`, with `releaseKey`, when `dv` is not the named delivery or `k` is not the key it commits;
    ///      - the escrow's `AfterAuthorizationExpiry` from the escrow's expiry when the seller's share is above 0, and
    ///        its `ZeroAuthorization` when the payment address has already reclaimed the hold: outside
    ///        Rejected the call has no deadline of its own.
    ///      Emits `PaymentReleased` (when the seller's share is above zero), `Refunded` (when anything is returned),
    ///      `MutuallySettled`, and `KeyReleased` with `releaseKey`.
    /// @param t The deal's settlement view.
    /// @param m The settlement, signed by the buyer and the seller.
    /// @param dv The named delivery, read only with `releaseKey`.
    /// @param k The content key sealed to the buyer, as the delivery commits it. Read only with `releaseKey`.
    function mutualSettle(H.Terms calldata t, H.Mutual calldata m, H.Delivery calldata dv, H.SealedKey calldata k)
        external;

    /// @notice Timeout: nothing was delivered on chain by `deliverBy`, or the last delivery was returned for cure and
    ///         not replaced; price + fee go back to the buyer's payment address. Stage Held → Refunded.
    /// @dev Refuses with `WrongStage` outside Held and `TooEarly` before `deliverBy`. Emits `Refunded` (unless the
    ///      payment address had already reclaimed the hold on the escrow after its expiry), then `JobExpired`.
    /// @param t The deal's settlement view.
    function reclaim(H.Terms calldata t) external;

    /// @notice Timeout: the primary missed `judgeBy`; the fallback adjudicator takes over. Stage Delivered →
    ///         FallbackJudging, `t1` the block time. Moves no money.
    /// @dev Refuses with `WrongStage` outside Delivered and `TooEarly` before `judgeBy`. Emits `FallbackTriggered`
    ///      with the round that fixes the fallback's seed: the first round published after
    ///      `judgeBy − 1 + BEACON_MARGIN`. It has no upper bound in time: sent at or after `fallbackBy`, it opens a
    ///      fallback turn with no time left, and `triggerDefault` is due at once.
    /// @param t The deal's settlement view.
    function triggerFallback(H.Terms calldata t) external;

    /// @notice Timeout: the fallback missed `fallbackBy`, or the appeal adjudicator missed the escalation's deadline;
    ///         price + fee go back to the buyer's payment address. Stage FallbackJudging or Escalated → Refunded.
    ///         Phase one has no bond, so nothing compensates the seller.
    /// @dev Refuses with `WrongStage` outside FallbackJudging and Escalated, and `TooEarly` before the deadline.
    ///      Emits `Defaulted`, then `Refunded` unless the payment address had already reclaimed the hold on the
    ///      escrow after its expiry.
    /// @param t The deal's settlement view.
    function triggerDefault(H.Terms calldata t) external;

    /// @notice Timeout: a reject's grace period ended with no accept and no settlement; the price goes back to the
    ///         buyer's payment address. The decider keeps its fee. Stage Rejected → Refunded (ADR-0048).
    /// @dev Refuses with `WrongStage` outside Rejected and `TooEarly` before the period's end, `t1 + rejectGraceSec`.
    ///      Emits `RejectGraceEnded`, then `Refunded` unless the payment address had already reclaimed the hold on the
    ///      escrow after its expiry.
    /// @param t The deal's settlement view.
    function triggerRefund(H.Terms calldata t) external;
}

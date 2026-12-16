// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {ICrestBuyerModule} from "../../ICrestVault.sol";

/// @title IHoldbackModule
/// @notice Pays a hold in Holdback, the escrow behind Crow, from a Crest vault. One module serves one Holdback rules
///         deployment and every vault that enables it. It holds no tokens; its only state is the approvals a vault's
///         principal stores (`approvalOf`), one for each deal.
///
///         A deal paid this way names the vault as `buyerPaymentAddress`, and the agent's key or the vault itself as
///         `buyer`. Anyone sends
///         the rules contract's own `agreeAndFund` call to this module instead, with the same arguments. The module has
///         the vault charge the agent's grant with the hold (price plus the adjudication fee), for the deal's payout
///         address and its three adjudicators, then forwards the call unchanged. The rules contract checks the
///         seller's, the adjudicator's and the agent's signatures as it always does; the token asks the vault, which
///         approves exactly that hold.
///
///         The vault as the buyer. A deal may name the vault as `buyer` too. The agent then signs the agreement for
///         the vault: its signature is the vault's buyer signature, `abi.encode(module, message, ecdsa)`, where
///         `message` is this module's `agreeMessage` call for the deal and `ecdsa` the agent's signature of the
///         agreement's digest. The module charges the grant of the key that `ecdsa` recovers, and the rules contract
///         then asks the vault through ERC-1271. The message views below rebuild the digests of the buyer messages:
///         the terms, the agreement, an early accept, and the buyer's half of a settlement. The terms and the agreement
///         views refuse terms that name one party as both buyer and seller, since the terms digest is also the one
///         Holdback asks its seller to sign.
///
///         What only the principal may sign. After funding, two messages can pay the seller although no adjudicator
///         accepted the work and no delivery was accepted early: an accept after a reject, and a settlement that pays
///         the seller. `earlyAcceptMessage` refuses the first and `mutualMessage` the second, whoever signs, so an agent's
///         settlement only ever returns the whole price to the vault. `principalAcceptMessage` and
///         `principalMutualMessage` rebuild the same two digests, and answer only when the principal at the
///         top of the vault's tree approved that exact message: by a signature the message carries, or, for a principal
///         that is a contract (a passkey wallet, a multisig), by a transaction (`approveAccept`, `approveMutual`). The
///         vault still needs a key's signature beside it, so a contract principal's approval travels with the agent's. A grant above the agent's is not enough: an
///         agent that may delegate can pay through a second key of its own, and would then sign from above. An early
///         accept before any reject stays the agent's to sign, as before.
///
///         Why an approved merchant holds through the escrow: Holdback pays a hold out only to the terms' payout
///         address or back to the payment address. So a vault that lists a payout address knows the money can reach
///         only that merchant or come back.
/// @dev The principal enables this module on its vault with the escrow's ERC-3009 collector as the payee (`payee()`). The
///      module derives the escrow's expiry, the payment record and the collector's nonce exactly as the rules contract
///      does (`HoldbackRules._escrowExpiry`, `_paymentInfo`); a wrong derivation fails closed, as the token then refuses
///      the funding.
interface IHoldbackModule {
    error FundingSignatureNot65Bytes();
    error NotEnded();
    error NotABuyerMessage();
    error BadBuyerSignature();
    error BuyerNotTheVault();
    error OnlyThePrincipal();

    /// @notice `principal` approved one message for `vault` on commitment `id`; `digest` is the message's EIP-712 digest.
    event Approved(address indexed vault, bytes32 indexed id, address indexed principal, bytes32 digest);

    /// @notice `principal` withdrew the approval stored for `vault` on commitment `id`; `digest` is 0 when there was none.
    event ApprovalWithdrawn(address indexed vault, bytes32 indexed id, address indexed principal, bytes32 digest);

    /// @notice The one message a principal has approved for a deal, by its EIP-712 digest, and which principal did.
    struct Approval {
        bytes32 digest;
        address principal;
    }

    /// @notice Holdback's `ReadToken`: `viewer` asks an operator for a private deal's terms and judgment record. With
    ///         `hasAudience` false, `audience` is 0.
    struct ReadToken {
        address viewer;
        bytes32 commitmentId;
        bool hasAudience;
        address audience;
        bytes32 nonce;
        uint64 expiresAt;
    }

    /// @notice Fixed when the module is deployed. True: the module pays only deals that name the paying vault as the
    ///         buyer too, so a stop on an agent always reaches its signature on deals already funded, and an agent
    ///         cannot choose to be the buyer itself. False: a deal may also name the agent's key as the buyer, which
    ///         keeps that key's early accept and settlement signature on funded deals after any stop. A principal
    ///         chooses by the module it enables; the deploy script deploys only a true one.
    function VAULT_IS_BUYER() external view returns (bool);

    /// @notice The rules contract's own funding call, forwarded after the vault has charged the agent's grant. When
    ///         the terms name the payment address as the buyer too, the agent is the key that signed the agreement
    ///         inside the vault's buyer signature; otherwise it is `buyer`. Refuses with `BadBuyerSignature` when that
    ///         signature is 65 bytes or fewer, or holds no 65-byte ECDSA signature a key recovers from; one that does not
    ///         decode reverts. With `VAULT_IS_BUYER`, refuses terms whose buyer is not the payment address with
    ///         `BuyerNotTheVault`.
    /// @param f Its signature is passed on untouched and must be exactly 65 bytes; the vault's approval does not read
    ///        it. Any 65 bytes work, which keeps the call in the API's shape and keeps ERC-6492 hooks out.
    /// @return id The commitment ID.
    function agreeAndFund(
        H.Terms calldata t,
        bytes calldata sellerSignature,
        H.Acceptance calldata acc,
        H.Agree calldata ag,
        H.Funding calldata f
    ) external returns (bytes32 id);

    /// @notice Anyone tells the paying vault that a deal has ended, so its open counts fall: the rules contract's stage
    ///         is Released, Refunded or Settled, or the escrow's expiry has passed, after which no capture can follow.
    function close(H.Terms calldata t) external;

    /// @notice The counterparty key a vault lists to approve a Holdback merchant: its payout address together with the
    ///         three adjudicators the principal accepts for it.
    function counterpartyOf(address payout, address adjudicator, address fallbackAdjudicator, address appealAdjudicator)
        external
        pure
        returns (bytes32);

    /// @notice The address the vault pays: the escrow's ERC-3009 collector.
    function payee() external view returns (address);

    /// @notice The Commerce Payments escrow behind the rules contract, for a vault's `reclaim`.
    function escrow() external view returns (address);

    /// @notice The buyer's signature on the terms, which Holdback's operators check: the digest of the commitment ID.
    function termsMessage(H.Terms calldata t) external view returns (ICrestBuyerModule.BuyerMessage memory);

    /// @notice The buyer's agreement, which the rules contract checks at funding.
    function agreeMessage(H.Terms calldata t, H.Agree calldata ag)
        external
        view
        returns (ICrestBuyerModule.BuyerMessage memory);

    /// @notice The buyer's early accept on commitment `id`, for `buyer`, before any reject. Refuses one for after a
    ///         reject (`afterReject`) with `OnlyThePrincipal`.
    function earlyAcceptMessage(bytes32 id, address buyer, H.EarlyAccept calldata m)
        external
        view
        returns (ICrestBuyerModule.BuyerMessage memory);

    /// @notice The buyer's half of a settlement on commitment `id` whose every payout goes to `buyer`; any other
    ///         settlement is refused with `OnlyThePrincipal`. Holdback's settlement digest does not name the buyer;
    ///         `buyer` says which vault is asked.
    function mutualMessage(bytes32 id, address buyer, H.Mutual calldata m)
        external
        view
        returns (ICrestBuyerModule.BuyerMessage memory);

    /// @notice Any accept by the buyer on commitment `id`, for `buyer`, one after a reject included. `m.signature` is the
    ///         65-byte ECDSA signature of the message's digest by the principal at the top of `buyer`'s tree. Without
    ///         one, that principal must have approved the same message with `approveAccept`, and not withdrawn it. Anything else is refused
    ///         with `OnlyThePrincipal`.
    function principalAcceptMessage(bytes32 id, address buyer, H.EarlyAccept calldata m)
        external
        view
        returns (ICrestBuyerModule.BuyerMessage memory);

    /// @notice The buyer's half of any settlement on commitment `id`, one that pays the seller included.
    ///         `m.buyerSignature` is the principal's signature, or the approval is `approveMutual`'s, as in
    ///         `principalAcceptMessage`.
    function principalMutualMessage(bytes32 id, address buyer, H.Mutual calldata m)
        external
        view
        returns (ICrestBuyerModule.BuyerMessage memory);

    /// @notice The principal at the top of `buyer`'s tree approves one accept, by transaction. The approval covers the
    ///         deal, the delivery and the end time, all in the message's digest; whoever changes one holds no approval. It
    ///         moves no money: anyone may then send the accept, with the agent's signature beside it, and the rules
    ///         contract pays the deal's price and closes the deal, so it counts once. A deal has one approval at a time:
    ///         a new one replaces it. `m.signature` is not read. Refuses any other caller with `OnlyThePrincipal`. It
    ///         counts only while the principal that gave it is the vault's principal.
    function approveAccept(bytes32 id, address buyer, H.EarlyAccept calldata m) external;

    /// @notice The same for the buyer's half of one settlement, in any stage the rules contract takes one in. Its
    ///         payouts, and whether it releases the content key, are in the digest, and the rules contract takes it only
    ///         when the payouts add up to the deal's price. Neither signature in `m` is read.
    function approveMutual(bytes32 id, address buyer, H.Mutual calldata m) external;

    /// @notice The principal withdraws the approval stored for a deal, until its payment lands; no one can use it after.
    ///         It does not reach a message the principal signed with a key, which ends at the message's own end time.
    function withdrawApproval(bytes32 id, address buyer) external;

    /// @notice The approval stored for `vault` on `commitment`; both fields 0 when there is none.
    function approvalOf(address vault, bytes32 commitment) external view returns (bytes32 digest, address principal);

    /// @notice The vault's own request to read its private deal at an operator. The vault answers for it as for any buyer
    ///         message: only while it has the deal open, and only beside the signature of a key that signs for the grant
    ///         that paid. It moves no money and approves nothing. Anyone may `close` a deal that has ended, and no request
    ///         is answered after that, so read the record before.
    function readMessage(ReadToken calldata t) external view returns (ICrestBuyerModule.BuyerMessage memory);
}

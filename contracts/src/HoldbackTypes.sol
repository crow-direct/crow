// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {LibString} from "solady/utils/LibString.sol";

/// @title HoldbackTypes
/// @notice The settlement view (ADR-0024 §8) and the EIP-712 struct hashes `packages/core/src/eip712.ts` signs.
///         Strings and nested bodies the contract does not enforce arrive as their EIP-712 encodings (keccak256 of
///         the string, or the nested struct hash), so the contract recomputes the same struct hashes from 32-byte
///         words. The commitment ID is the domain-free struct hash of CommitmentTerms (ADR-0016).
/// @dev Token identifiers on EVM settlement are the token's lowercase 0x-hex address (ADR-0025): the
///      contract hashes `LibString.toHexString(token)` wherever the struct has a TokenAmount or settlement token.
library HoldbackTypes {
    // Calldata shapes. Every field is signed by the party or parties whose message it is in; a field this file calls
    // "signed only" is hashed into its signature and read by no check of the rules contract.

    /// @notice The terms' deadlines and windows, in Unix seconds or seconds.
    /// @dev Enforced: `offerExpiresAt`, `fundBy`, `deliverBy`, `judgeBy` and `fallbackBy`, which `agreeAndFund`
    ///      requires strictly increasing; `appealDecideSec`, the appeal adjudicator's window after an escalation, at
    ///      least 1; `rejectGraceSec`, how long a reject holds the price (ADR-0048); `appealWindowSec`, which must be 0
    ///      (no party appeal); `maxSubmissions`, which must be 1; and `disputeBy`, `disputeJudgeSec` and `disputeFallbackSec`, which must be 0.
    struct Timing {
        uint64 offerExpiresAt;
        uint64 fundBy;
        uint64 deliverBy;
        uint64 judgeBy;
        uint64 fallbackBy;
        uint64 appealWindowSec;
        uint64 appealDecideSec;
        uint64 rejectGraceSec;
        uint8 maxSubmissions;
        uint64 disputeBy;
        uint64 disputeJudgeSec;
        uint64 disputeFallbackSec;
    }

    /// @notice The settlement view: enforced fields in the clear, 32-byte encodings for the rest. Its struct hash is
    ///         the commitment ID, and the seller's signature over that ID is the offer.
    /// @dev Enforced: the parties (`buyer`, `seller`), the money addresses (`buyerPaymentAddress`,
    ///      `sellerPayoutAddress`), `token` (must be the deployment's `TOKEN`), `price`, `fee`, the three
    ///      adjudicators, `timing` and `releaseHash` (one of the two release rules). `policyHash` and `registryHash` are
    ///      also hashed into the primary's acceptance and into every decision, so each adjudicator signs them. Signed only:
    ///      `schemaVersionHash`, `clubIdHash`, `rulebookHash`, `deliverableHash`, `acceptanceHash`, `policyIdHash`,
    ///      `remedyHash`, `disclosureHash`, `buyerKeyHash`, `nonce` and `createdAt`. `appealAdjudicator` is the appeal
    ///      adjudicator, which in phase one hears escalations only.
    struct Terms {
        bytes32 schemaVersionHash; // keccak256(schemaVersion)
        bytes32 clubIdHash; // keccak256(clubId)
        bytes32 rulebookHash;
        address buyer; // signs: Agree, EarlyAccept, MutualSettlement; receives the content key
        address seller; // signs: the terms, the Delivery, MutualSettlement, Cancel
        address buyerPaymentAddress; // the escrow's payer: funds the hold, receives every refund (ADR-0033)
        address sellerPayoutAddress; // the escrow's receiver: receives every payment to the seller (ADR-0033)
        bytes32 deliverableHash;
        bytes32 acceptanceHash;
        address token; // price, fee and settlement token (one token, as core requires)
        uint256 price;
        address adjudicator;
        address fallbackAdjudicator;
        address appealAdjudicator;
        bytes32 policyIdHash; // keccak256(policyId)
        uint256 fee;
        bytes32 registryHash;
        bytes32 policyHash;
        Timing timing;
        bytes32 releaseHash; // keccak256(settlement.release)
        bytes32 remedyHash; // struct hash of Remedy
        bytes32 disclosureHash; // struct hash of Disclosure
        bytes32 buyerKeyHash; // keccak256(buyerEncryptionPublicKey)
        bytes32 nonce;
        uint64 createdAt;
    }

    /// @notice The primary adjudicator's AdjudicatorAcceptance; fee, policy and registry come from the terms.
    /// @dev `seedCommitment`: keccak256 of the primary's panel seed, which its decision reveals. `bondReserved`: must
    ///      be 0 (phase one has no bond). `expiresAt`: the acceptance funds only before it. `nonce`: signed only.
    struct Acceptance {
        bytes32 seedCommitment;
        uint256 bondReserved;
        bytes32 nonce;
        uint64 expiresAt;
        bytes signature;
    }

    /// @notice The buyer's Agree to the terms. `expiresAt`: it funds only before it. `nonce`: signed only.
    struct Agree {
        bytes32 nonce;
        uint64 expiresAt;
        bytes signature;
    }

    /// @notice The buyer's funding: its ERC-3009 ReceiveWithAuthorization signature for CPP's ERC-3009 collector
    ///         (ADR-0025). Phase one funds by ERC-3009 only (ADR-0031 §3, SC-2).
    struct Funding {
        bytes signature;
    }

    /// @notice The seller-signed Delivery as its field encodings (no ciphertext or envelopes on chain).
    /// @dev Enforced: `attempt` (must be 1; a cure keeps it) and `buyerSealedKeyHash`, the only key of the buyer's a
    ///      payment may release (ADR-0046); zero commits to none. Signed only: `ciphertextHash`, `plaintextSha256Hash`,
    ///      `plaintextMimeHash`, `encryptedKeysHash`, `proofsHash` and `submittedAt`.
    struct Delivery {
        uint8 attempt;
        bytes32 ciphertextHash; // struct hash of Ciphertext
        bytes32 plaintextSha256Hash; // keccak256(plaintextSha256)
        bytes32 plaintextMimeHash; // keccak256(plaintextMime)
        bytes32 encryptedKeysHash; // keccak256(concat(struct hash of each EncryptedKey))
        bytes32 buyerSealedKeyHash; // struct hash of the buyer's EncryptedKey
        bytes32 proofsHash; // keccak256(concat(keccak256(each proof)))
        uint64 submittedAt;
    }

    /// @notice A Decision. The adjudicator field is the one whose turn it is, so it is not carried.
    /// @dev Enforced: `attempt` and `deliveryHash` (the posted delivery's), `role` (the one whose turn it is),
    ///      `outcome`, `seed` (zero on a cure), `keyCiphertext` (present exactly on an accept; emitted with `keyScheme`),
    ///      `appealGroundHash` (must be keccak256("") for every role: phase one has no party appeal), `beaconRound`,
    ///      `beaconValue` and `beaconSignature` (proven for the fallback and the appeal adjudicator), the primary's four
    ///      beacon fields (must be empty: source keccak256(""), round 0, value 0, no proof; so must a cure's), and `expiresAt`. Signed
    ///      only: `judgmentRecordHash` (emitted), `encryptedKeysHash`, `nonce`, and the fallback's and the appeal
    ///      adjudicator's `beaconSourceHash`.
    struct Decision {
        uint8 attempt;
        bytes32 deliveryHash; // the delivery judged: deliveryHash(id, dv) of the posted delivery (ADR-0029)
        uint8 role; // ROLE_*
        uint8 outcome; // OUTCOME_*
        bytes32 seed;
        bytes32 judgmentRecordHash;
        string keyScheme; // keyForBuyer.scheme ("" when absent)
        string keyCiphertext; // keyForBuyer.ciphertext ("" when absent); emitted on release
        bytes32 appealGroundHash; // keccak256(appealGround), keccak256("") when absent
        bytes32 beaconSourceHash; // keccak256(beacon.source), keccak256("") when absent
        uint64 beaconRound;
        bytes32 beaconValue;
        bytes beaconSignature; // beacon.signature (48 bytes on drand quicknet, empty when absent); hashed below
        bytes32 encryptedKeysHash;
        bytes32 nonce;
        uint64 expiresAt;
        bytes signature;
    }

    /// @notice The buyer's EarlyAccept of the delivery it opened. `expiresAt`: it applies only before it. `nonce`:
    ///         signed only.
    struct EarlyAccept {
        uint8 attempt;
        bytes32 deliveryHash; // the delivery the buyer opened (ADR-0029)
        bool afterReject;
        bytes32 nonce;
        uint64 expiresAt;
        bytes signature;
    }

    /// @notice The content key sealed to the buyer, emitted in `KeyReleased`. Its EncryptedKey, addressed to the buyer
    ///         and with no unlock, must hash to the delivery's `buyerSealedKeyHash`.
    struct SealedKey {
        string scheme;
        string ciphertext;
    }

    /// @notice One payout of a mutual settlement: to the seller's payout address or the buyer's payment address, a
    ///         nonzero amount in the token's base units.
    struct Payout {
        address to;
        uint256 amount;
    }

    /// @notice A MutualSettlement the buyer and the seller both sign.
    /// @dev `hasDelivery`, `deliveryHash`: the delivery it settles, which after a delivery must be the posted one, or
    ///      late work after a return; one without a delivery applies only in Held. `payouts`: add up to the price. `releaseKey`:
    ///      releases the buyer's envelope from the named delivery. `expiresAt`: it applies only before it. `nonce`:
    ///      signed only.
    struct Mutual {
        bool hasDelivery;
        bytes32 deliveryHash;
        Payout[] payouts;
        bool releaseKey;
        bool afterReject;
        bytes32 nonce;
        uint64 expiresAt;
        bytes buyerSignature;
        bytes sellerSignature;
    }

    /// @notice The seller's Cancel (ADR-0073): it gives up its claim before any delivery. The message also names the
    ///         commitment and the seller, which the contract takes from the terms, so a signature over another
    ///         commitment or another seller fails.
    /// @dev `reasonCode`: why, at most 32 bytes, zero for none; signed only, public and the seller's own words, so a
    ///      reader treats it as untrusted data. `expiresAt`: it applies only before it. `nonce`: signed only.
    struct Cancel {
        bytes32 reasonCode;
        bytes32 nonce;
        uint64 expiresAt;
        bytes signature;
    }

    /// @dev Decision roles and outcomes as calldata and `Decided` carry them; `roleHash` and `outcomeHash` map them to
    ///      the strings the adjudicator signs ("primary", "fallback", "appeal"; "accept", "reject", "escalate", "cure").
    ///      `ROLE_APPEAL` is the appeal adjudicator, which in phase one hears escalations only.
    uint8 internal constant ROLE_PRIMARY = 0;
    uint8 internal constant ROLE_FALLBACK = 1;
    uint8 internal constant ROLE_APPEAL = 2;
    uint8 internal constant OUTCOME_ACCEPT = 0;
    uint8 internal constant OUTCOME_REJECT = 1;
    uint8 internal constant OUTCOME_ESCALATE = 2;
    uint8 internal constant OUTCOME_CURE = 3;

    /// @notice Whether `role` may decide `outcome`: accept or reject for every role, escalate for every role but
    ///         `ROLE_APPEAL`, and cure for `ROLE_PRIMARY` only, whose seed is still secret (ADR-0062, crow#982).
    ///         The test is by value, so it does not depend on the constants' numeric order (RF-5, T-384).
    function isValidOutcome(uint8 role, uint8 outcome) internal pure returns (bool) {
        return outcome == OUTCOME_ACCEPT || outcome == OUTCOME_REJECT
            || (outcome == OUTCOME_ESCALATE && role != ROLE_APPEAL) || (outcome == OUTCOME_CURE && role == ROLE_PRIMARY);
    }

    // Type hashes (eip712.ts)

    string internal constant TOKEN_AMOUNT_T = "TokenAmount(string token,uint256 amount)";
    string internal constant KEY_UNLOCK_T = "KeyUnlock(string kind,uint64 round)";
    string internal constant ENCRYPTED_KEY_T =
        "EncryptedKey(address recipient,string scheme,string ciphertext,KeyUnlock unlock)";
    string internal constant ADJUDICATION_T =
        "Adjudication(address adjudicator,address fallbackAdjudicator,address appealAdjudicator,string policyId,TokenAmount fee,bytes32 registryHash,bytes32 policyHash)";
    string internal constant TIMING_T =
        "Timing(uint64 offerExpiresAt,uint64 fundBy,uint64 deliverBy,uint64 judgeBy,uint64 fallbackBy,uint64 appealWindowSec,uint64 appealDecideSec,uint64 rejectGraceSec,uint8 maxSubmissions,uint64 disputeBy,uint64 disputeJudgeSec,uint64 disputeFallbackSec)";
    string internal constant SETTLEMENT_T = "Settlement(string mode,string token,string release)";

    bytes32 internal constant TOKEN_AMOUNT_TYPEHASH = keccak256(bytes(TOKEN_AMOUNT_T));
    bytes32 internal constant KEY_UNLOCK_TYPEHASH = keccak256(bytes(KEY_UNLOCK_T));
    bytes32 internal constant ENCRYPTED_KEY_TYPEHASH = keccak256(abi.encodePacked(ENCRYPTED_KEY_T, KEY_UNLOCK_T));
    bytes32 internal constant ADJUDICATION_TYPEHASH = keccak256(abi.encodePacked(ADJUDICATION_T, TOKEN_AMOUNT_T));
    bytes32 internal constant TIMING_TYPEHASH = keccak256(bytes(TIMING_T));
    bytes32 internal constant SETTLEMENT_TYPEHASH = keccak256(bytes(SETTLEMENT_T));
    bytes32 internal constant TERMS_TYPEHASH = keccak256(
        abi.encodePacked(
            "CommitmentTerms(string schemaVersion,string clubId,bytes32 rulebookHash,address buyer,address seller,address buyerPaymentAddress,address sellerPayoutAddress,bytes32 deliverableHash,bytes32 acceptanceHash,TokenAmount price,Adjudication adjudication,Timing timing,Settlement settlement,Remedy remedy,Disclosure disclosure,string buyerEncryptionPublicKey,bytes32 nonce,uint64 createdAt)",
            ADJUDICATION_T,
            "Disclosure(string level)",
            "Remedy(string onReject)",
            SETTLEMENT_T,
            TIMING_T,
            TOKEN_AMOUNT_T
        )
    );
    bytes32 internal constant ACCEPTANCE_TYPEHASH = keccak256(
        abi.encodePacked(
            "AdjudicatorAcceptance(bytes32 commitmentId,address adjudicator,bytes32 seedCommitment,bytes32 policyHash,bytes32 registryHash,TokenAmount fee,TokenAmount bondReserved,bytes32 nonce,uint64 expiresAt)",
            TOKEN_AMOUNT_T
        )
    );
    bytes32 internal constant AGREE_TYPEHASH =
        keccak256("Agree(bytes32 commitmentId,address buyer,bytes32 nonce,uint64 expiresAt)");
    bytes32 internal constant EARLY_ACCEPT_TYPEHASH =
        keccak256(
            "EarlyAccept(bytes32 commitmentId,address buyer,uint8 attempt,bytes32 deliveryHash,bool afterReject,bytes32 nonce,uint64 expiresAt)"
        );
    bytes32 internal constant CANCEL_TYPEHASH =
        keccak256("Cancel(bytes32 commitmentId,address seller,bytes32 reasonCode,bytes32 nonce,uint64 expiresAt)");
    bytes32 internal constant SEALED_KEY_TYPEHASH = keccak256("SealedKey(string scheme,string ciphertext)");
    bytes32 internal constant BEACON_TYPEHASH =
        keccak256("Beacon(string source,uint64 round,bytes32 value,bytes signature)");
    bytes32 internal constant DECISION_TYPEHASH = keccak256(
        abi.encodePacked(
            "Decision(bytes32 commitmentId,uint8 attempt,bytes32 deliveryHash,address adjudicator,string role,string outcome,bytes32 seed,bytes32 policyHash,bytes32 registryHash,bytes32 judgmentRecordHash,SealedKey keyForBuyer,string appealGround,Beacon beacon,EncryptedKey[] encryptedKeys,bytes32 nonce,uint64 expiresAt)",
            "Beacon(string source,uint64 round,bytes32 value,bytes signature)",
            ENCRYPTED_KEY_T,
            KEY_UNLOCK_T,
            "SealedKey(string scheme,string ciphertext)"
        )
    );
    bytes32 internal constant DELIVERY_TYPEHASH = keccak256(
        abi.encodePacked(
            "Delivery(bytes32 commitmentId,uint8 attempt,Ciphertext ciphertext,string plaintextSha256,string plaintextMime,EncryptedKey[] encryptedKeys,bytes32 buyerSealedKeyHash,bytes[] proofs,uint64 submittedAt)",
            "Ciphertext(string uri,string sha256,uint64 bytes,string cipher)",
            ENCRYPTED_KEY_T,
            KEY_UNLOCK_T
        )
    );
    bytes32 internal constant PAYOUT_TYPEHASH =
        keccak256(abi.encodePacked("Payout(address to,TokenAmount amount)", TOKEN_AMOUNT_T));
    bytes32 internal constant MUTUAL_TYPEHASH = keccak256(
        abi.encodePacked(
            "MutualSettlement(bytes32 commitmentId,bool hasDelivery,bytes32 deliveryHash,Payout[] payouts,bool releaseKey,bool afterReject,bytes32 nonce,uint64 expiresAt)",
            "Payout(address to,TokenAmount amount)",
            TOKEN_AMOUNT_T
        )
    );

    bytes32 internal constant GUARANTEED_HASH = keccak256("guaranteed_on_decision");
    bytes32 internal constant RELEASE_ON_DECISION = keccak256("on_decision");
    bytes32 internal constant RELEASE_ON_DECISION_AND_KEY = keccak256("on_decision_and_key");
    bytes32 internal constant EMPTY_HASH = keccak256("");

    // Struct hashes

    /// @notice keccak256 of the token identifier string: the lowercase 0x-hex address (ADR-0025).
    function tokenIdHash(address token) internal pure returns (bytes32) {
        return keccak256(bytes(LibString.toHexString(token)));
    }

    /// @notice The EIP-712 struct hash of TokenAmount(token, amount), the token given as its `tokenIdHash`.
    function tokenAmountHash(bytes32 tokenHash, uint256 amount) internal pure returns (bytes32) {
        return keccak256(abi.encode(TOKEN_AMOUNT_TYPEHASH, tokenHash, amount));
    }

    /// @notice The EIP-712 struct hash of the terms' Timing.
    function timingHash(Timing calldata t) internal pure returns (bytes32) {
        return keccak256(abi.encode(TIMING_TYPEHASH, t));
    }

    /// @notice The EIP-712 struct hash of the terms' Adjudication: the three adjudicators, the policy ID, the fee, the
    ///         registry hash and the policy hash.
    function adjudicationHash(Terms calldata t, bytes32 tokenHash) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                ADJUDICATION_TYPEHASH,
                t.adjudicator,
                t.fallbackAdjudicator,
                t.appealAdjudicator,
                t.policyIdHash,
                tokenAmountHash(tokenHash, t.fee),
                t.registryHash,
                t.policyHash
            )
        );
    }

    /// @notice The commitment ID: the struct hash of CommitmentTerms, rebuilt from the settlement view.
    function commitmentId(Terms calldata t) internal pure returns (bytes32) {
        bytes32 tokenHash = tokenIdHash(t.token);
        bytes memory head = abi.encode(
            TERMS_TYPEHASH,
            t.schemaVersionHash,
            t.clubIdHash,
            t.rulebookHash,
            t.buyer,
            t.seller,
            t.buyerPaymentAddress,
            t.sellerPayoutAddress,
            t.deliverableHash,
            t.acceptanceHash,
            tokenAmountHash(tokenHash, t.price)
        );
        bytes memory tail = abi.encode(
            adjudicationHash(t, tokenHash),
            timingHash(t.timing),
            keccak256(abi.encode(SETTLEMENT_TYPEHASH, GUARANTEED_HASH, tokenHash, t.releaseHash)),
            t.remedyHash,
            t.disclosureHash,
            t.buyerKeyHash,
            t.nonce,
            t.createdAt
        );
        return keccak256(bytes.concat(head, tail));
    }

    /// @notice The struct hash of the primary adjudicator's AdjudicatorAcceptance of commitment `id`.
    function acceptanceHash(bytes32 id, Terms calldata t, Acceptance calldata a) internal pure returns (bytes32) {
        bytes32 tokenHash = tokenIdHash(t.token);
        return keccak256(
            abi.encode(
                ACCEPTANCE_TYPEHASH,
                id,
                t.adjudicator,
                a.seedCommitment,
                t.policyHash,
                t.registryHash,
                tokenAmountHash(tokenHash, t.fee),
                tokenAmountHash(tokenHash, a.bondReserved),
                a.nonce,
                a.expiresAt
            )
        );
    }

    /// @notice The struct hash of the buyer's Agree to commitment `id`.
    function agreeHash(bytes32 id, address buyer, Agree calldata a) internal pure returns (bytes32) {
        return keccak256(abi.encode(AGREE_TYPEHASH, id, buyer, a.nonce, a.expiresAt));
    }

    /// @notice The struct hash of the buyer's EarlyAccept on commitment `id`.
    function earlyAcceptHash(bytes32 id, address buyer, EarlyAccept calldata m) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(EARLY_ACCEPT_TYPEHASH, id, buyer, m.attempt, m.deliveryHash, m.afterReject, m.nonce, m.expiresAt)
        );
    }

    /// @notice The struct hash of the seller's Cancel of commitment `id`: the `cancelHash` that `Cancelled` carries.
    function cancelHash(bytes32 id, address seller, Cancel calldata m) internal pure returns (bytes32) {
        return keccak256(abi.encode(CANCEL_TYPEHASH, id, seller, m.reasonCode, m.nonce, m.expiresAt));
    }

    /// @notice The struct hash of the seller's Delivery on commitment `id`: the value `deliveryHashOf` stores and
    ///         every later message names.
    function deliveryHash(bytes32 id, Delivery calldata d) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                DELIVERY_TYPEHASH,
                id,
                d.attempt,
                d.ciphertextHash,
                d.plaintextSha256Hash,
                d.plaintextMimeHash,
                d.encryptedKeysHash,
                d.buyerSealedKeyHash,
                d.proofsHash,
                d.submittedAt
            )
        );
    }

    /// @notice The struct hash of the EncryptedKey that seals `ciphertext` under `scheme` to `recipient`, with no unlock:
    ///         the form of a delivery's `buyerSealedKeyHash`.
    function sealedKeyHash(address recipient, string calldata scheme, string calldata ciphertext)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(
            abi.encode(
                ENCRYPTED_KEY_TYPEHASH,
                recipient,
                keccak256(bytes(scheme)),
                keccak256(bytes(ciphertext)),
                keccak256(abi.encode(KEY_UNLOCK_TYPEHASH, EMPTY_HASH, uint256(0)))
            )
        );
    }

    /// @notice keccak256 of a role's signed string: "primary", "fallback", or "appeal" for any other value.
    function roleHash(uint8 role) internal pure returns (bytes32) {
        if (role == ROLE_PRIMARY) return keccak256("primary");
        if (role == ROLE_FALLBACK) return keccak256("fallback");
        return keccak256("appeal");
    }

    /// @notice keccak256 of an outcome's signed string: "accept", "reject", "cure", or "escalate" for any other value.
    function outcomeHash(uint8 outcome) internal pure returns (bytes32) {
        if (outcome == OUTCOME_ACCEPT) return keccak256("accept");
        if (outcome == OUTCOME_REJECT) return keccak256("reject");
        if (outcome == OUTCOME_CURE) return keccak256("cure");
        return keccak256("escalate");
    }

    /// @notice The struct hash of a Decision on commitment `id` by `adjudicator`, with the terms' policy and registry
    ///         hashes.
    function decisionHash(bytes32 id, address adjudicator, Terms calldata t, Decision calldata m)
        internal
        pure
        returns (bytes32)
    {
        bytes32 sealedKey =
            keccak256(abi.encode(SEALED_KEY_TYPEHASH, keccak256(bytes(m.keyScheme)), keccak256(bytes(m.keyCiphertext))));
        bytes32 beacon = keccak256(
            abi.encode(BEACON_TYPEHASH, m.beaconSourceHash, m.beaconRound, m.beaconValue, keccak256(m.beaconSignature))
        );
        bytes memory head = abi.encode(
            DECISION_TYPEHASH,
            id,
            m.attempt,
            m.deliveryHash,
            adjudicator,
            roleHash(m.role),
            outcomeHash(m.outcome),
            m.seed,
            t.policyHash,
            t.registryHash
        );
        bytes memory tail = abi.encode(
            m.judgmentRecordHash, sealedKey, m.appealGroundHash, beacon, m.encryptedKeysHash, m.nonce, m.expiresAt
        );
        return keccak256(bytes.concat(head, tail));
    }

    /// @notice The struct hash of a MutualSettlement on commitment `id`, each payout's amount in the token `tokenHash`.
    function mutualHash(bytes32 id, bytes32 tokenHash, Mutual calldata m) internal pure returns (bytes32) {
        uint256 n = m.payouts.length;
        bytes32[] memory items = new bytes32[](n);
        for (uint256 i; i < n; ++i) {
            items[i] =
                keccak256(abi.encode(PAYOUT_TYPEHASH, m.payouts[i].to, tokenAmountHash(tokenHash, m.payouts[i].amount)));
        }
        return keccak256(
            abi.encode(
                MUTUAL_TYPEHASH,
                id,
                m.hasDelivery,
                m.deliveryHash,
                keccak256(abi.encodePacked(items)),
                m.releaseKey,
                m.afterReject,
                m.nonce,
                m.expiresAt
            )
        );
    }

    /// @notice The tag a funded deal stores for the primary's seed (known issue L-4, T-380): the low 144 bits of
    ///         keccak256(seedCommitment ‖ commitment ID). Every bit of the commitment enters it, and two seeds whose
    ///         tags collide on one deal give no choice on another.
    function seedTag(bytes32 seedCommitment, bytes32 id) internal pure returns (uint144) {
        return uint144(uint256(keccak256(abi.encode(seedCommitment, id))));
    }

    /// @notice panelSeed(role) = keccak256(commitmentId ‖ role ‖ attempt ‖ beaconValue) (ADR-0018, core panelSeed).
    function panelSeed(bytes32 id, uint8 role, uint8 attempt, bytes32 beaconValue) internal pure returns (bytes32) {
        string memory r = role == ROLE_FALLBACK ? "fallback" : "appeal";
        return keccak256(abi.encodePacked(id, r, attempt, beaconValue));
    }
}

/// @title Money
/// @notice The basis-point scale of every rate (ADR-0022). Phase one has no rate arithmetic on chain: the bond
///         requirement, payout and split helpers left with SC-7's bonds, and the mutual fee share is 0 (ADR-0031 §8).
library Money {
    uint256 internal constant ALL_BPS = 10_000;
}

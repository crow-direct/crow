// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {HoldbackRules} from "../../src/HoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {TypesHarness} from "./Base.sol";
import {SimBeacon} from "../../script/SimBeacon.sol";

/// Cross-language vectors: the values `packages/core` (eip712.ts, viem) computes for spec/examples, with every
/// token identifier set to the address 0x…beef (ADR-0025). The contract must rebuild the same commitment ID,
/// delivery hash and message digests from the settlement view. The generator is
/// `packages/core/src/eip712.vectors.test.ts`, which pins the same values (domain 0.9, ADR-0048). The example's four party addresses all differ, so a mix-up of
/// `buyer` and `buyerPaymentAddress`, or of `seller` and `sellerPayoutAddress`, moves every vector.
contract VectorsTest is Test {
    TypesHarness internal hx = new TypesHarness();
    address internal constant TOKEN = 0x000000000000000000000000000000000000bEEF;
    address internal constant VERIFYING = 0x00000000000000000000000000000000000000A1;

    function _terms() internal pure returns (H.Terms memory t) {
        t = H.Terms({
            schemaVersionHash: 0x244cb653b9722282a2238aa282e2dfe99032bfd1e9e0c158d0dcc8045ad18587,
            clubIdHash: 0x7b600434c72773d2aacdfc4846c576db4f5f847cab94ead38a22a3c4e01c7003,
            rulebookHash: 0xb70959b8b5a5a9d365df7471120396553ed1bc0bff83059e4862e6d11b36a556,
            buyer: 0x04D6c65223896Ba94e731bc9eB765C19Bd289b0d,
            seller: 0x9Ff412388F11e58327E71F841705dbC739c8CC46,
            buyerPaymentAddress: 0x2B4D6f8a0c1E3A5C7e9b1D3F5A7c9E1b3D5f7a90,
            sellerPayoutAddress: 0x7a1c3e5b9d2F4A6c8e0B1d3f5A7c9E1b3D5f7A9c,
            deliverableHash: 0x303342f144fa951dc84612d5d026d641ee77f3ae3b044d39b3e6d5661894d942,
            acceptanceHash: 0x731647db76ade2a3774a204fc9a7d13eb74798faf5e4d19891aa9d3f1642378b,
            token: TOKEN,
            price: 2_000_000_000,
            adjudicator: 0x5d10FecaB9242E66cb134b77309a3566eD75e3dd,
            fallbackAdjudicator: 0xf9E6283D068Ff7016653Ab6d36A7fab0294F4B8A,
            appealAdjudicator: 0xc372Bd536a0f63fe9fde6bCa1Db179Ce93612520,
            policyIdHash: 0xa7fcda573d388c38e9e41562983452a3ede149b3178f64a80b4943442b6bd0df,
            fee: 50_000_000,
            registryHash: 0x54bdcd5545af7f0a1d42fa9adad89dc6f5d20ea8c0e16b270d2160b78b16007a,
            policyHash: 0x04221c401f162ef3a3c07c9d97024f3a13eb30f262b0c088ee6f63fa2c893dbb,
            timing: H.Timing({
                offerExpiresAt: 1_793_355_300,
                fundBy: 1_793_356_200,
                deliverBy: 1_793_527_200,
                judgeBy: 1_793_527_320,
                fallbackBy: 1_793_527_440,
                appealWindowSec: 0,
                appealDecideSec: 300,
                rejectGraceSec: 0,
                maxSubmissions: 1,
                disputeBy: 0,
                disputeJudgeSec: 0,
                disputeFallbackSec: 0
            }),
            releaseHash: H.RELEASE_ON_DECISION_AND_KEY,
            remedyHash: 0xb3099e0ca3d62f5d64e5cdc2fefbfb1b1bacb5df470701ef7a01712767aec0fc,
            disclosureHash: 0x1f713daff8965bac6742f665b7e755122adde9106c49510690e558c219af8fb9,
            buyerKeyHash: 0xb08985bc1a36214c9bbdf466c2c71f95c8faa37b97430a0e19f820121cbe6f29,
            nonce: 0x9e3f156324d42f0ea4b6f4fce81d56fbd64a2143a3fdd60a130d9c90e5b4d688,
            createdAt: 1_793_354_400
        });
    }

    bytes32 internal constant ID = 0x72f95bf16a42c78adc8061718cb9b46106a0ab65c0956cd2a490071656b4def5;
    /// The delivery example's struct hash under ID: what a Decision and an EarlyAccept name (ADR-0029).
    bytes32 internal constant DELIVERY = 0x5abade65e38b7022a9322735941130c7c5f612a5cc5ffb21dbe5e5c7e2533c70;

    function _digest(bytes32 structHash) internal pure returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Holdback"),
                keccak256("0.9"),
                uint256(31337),
                VERIFYING
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    function test_commitmentId_matchesCore() public view {
        assertEq(hx.id(_terms()), ID);
    }

    /// The rules contract, deployed at the vectors' verifying address, signs under core's domain: its digest of the
    /// commitment ID is core's terms digest, and `_digest` (used by the vectors below) builds the same domain.
    function test_termsDigest_matchesCore() public {
        vm.chainId(31337);
        // The constructor: escrow, collector, expiry margin, beacon, token, beacon margin (ADR-0032). The digest
        // depends on the domain alone, so the addresses are placeholders, non-zero as the constructor requires (T-380).
        // The beacon placeholder holds a sim beacon's code, because the constructor asks it for a round (T-527).
        vm.etch(address(0xBE), address(new SimBeacon(bytes32(0))).code);
        bytes memory args = abi.encode(address(0xE5), address(0xC0), uint64(0), address(0xBE), TOKEN, uint64(0));
        deployCodeTo("HoldbackRules.sol:HoldbackRules", args, VERIFYING);
        bytes32 core = 0x34cd71e191d72b70b19647d0d69b26d05ca65ca21e0d9e37bf50383fcad53862;
        assertEq(HoldbackRules(VERIFYING).typedDataHash(ID), core);
        assertEq(_digest(ID), core);
    }

    function test_delivery_matchesCore() public view {
        H.Delivery memory d = H.Delivery({
            attempt: 1,
            ciphertextHash: 0x7e13908b9c3b8587f3cba826428532a23df07b2d0252d76727164d4eb2778b26,
            plaintextSha256Hash: 0x312256d554bbcaa14751ae42fbbc5cce2fd828ca4fb6a68b946d04ef527f7357,
            plaintextMimeHash: 0xd9fcb5a1963a15496f693a54c6815451aa808319f51b7fa94462ba55a869a52a,
            encryptedKeysHash: keccak256(
                abi.encodePacked(
                    bytes32(0xf33423a18f410bdbcfdb49aef9eba54b303e50136ab9fbb1bea530921a5c902a),
                    bytes32(0xe00649bdb073ee0d5c607ff0a8d900755537a66257925b58b9c6799e1f0e6e1f),
                    bytes32(0x91c107b44c911caeebe8a80b37bd583866389fa9d1d499d4da8cf3301c03cb14),
                    bytes32(0x76dd9d41279bbdb53401370f5299ab4b76c8444f5f636ce5aa627fcf5cc817dc)
                )
            ),
            buyerSealedKeyHash: 0x76dd9d41279bbdb53401370f5299ab4b76c8444f5f636ce5aa627fcf5cc817dc,
            proofsHash: keccak256(""),
            submittedAt: 1_793_463_600
        });
        assertEq(hx.delivery(ID, d), DELIVERY);
    }

    function test_encryptedKey_matchesCore() public view {
        H.SealedKey memory k;
        k.scheme = "x25519-xsalsa20poly1305";
        k.ciphertext = "eb14aaA72f1a3daA2a6e2b4247775812a6a3a3e4f4d";
        assertEq(
            hx.key(0xf9E6283D068Ff7016653Ab6d36A7fab0294F4B8A, k),
            0xe00649bdb073ee0d5c607ff0a8d900755537a66257925b58b9c6799e1f0e6e1f
        );
    }

    function test_decision_matchesCore() public view {
        H.Decision memory m;
        m.attempt = 1;
        m.deliveryHash = DELIVERY;
        m.role = H.ROLE_PRIMARY;
        m.outcome = H.OUTCOME_ACCEPT;
        m.seed = 0x40a7da5565ae8c475972696a25d415b73a73e9451aa19d897e227ec6e7ff827a;
        m.judgmentRecordHash = 0xd0b0155458b2777710df84a106cdeea499f8fdae428b73f2476fdb0a3fadefe8;
        m.keyScheme = "x25519-xsalsa20poly1305";
        m.keyCiphertext = "c2VhbGVkLWtleS1mb3ItYnV5ZXI";
        m.appealGroundHash = keccak256("");
        m.beaconSourceHash = keccak256("");
        m.encryptedKeysHash = keccak256("");
        m.nonce = 0x8c23bc960ccf68b0e04c82f1ed509ea8f25e46b2698e01a8d437da4979a6e96d;
        m.expiresAt = 1_793_527_320;
        H.Terms memory t = _terms();
        assertEq(
            _digest(hx.decision(ID, t.adjudicator, t, m)),
            0xae8d793a32384ceddceb916c3fb3e84aecf6603c1b4ed817e123d13e34b5f893
        );
    }

    function test_acceptance_matchesCore() public view {
        H.Acceptance memory a = H.Acceptance({
            seedCommitment: 0x9b7729175e6efa947ff5980e87390813228dc2eef1c4b2f1d72a9c3d2eb02d3e,
            bondReserved: 2_000_000_000,
            nonce: 0x8d635dd7a4aa046df7d485f7ae93b9db2d906874bf8df5a3efc046a42add2c51,
            expiresAt: 1_793_355_300,
            signature: ""
        });
        assertEq(
            _digest(hx.acceptance(ID, _terms(), a)), 0x4ac6dda420614634bddac017b2ac6843897d39098131c87ae879cb5556f3329f
        );
    }

    function test_agree_and_earlyAccept_matchCore() public view {
        address b = _terms().buyer;
        H.Agree memory g = H.Agree({
            nonce: bytes32(uint256(0x11) * (type(uint256).max / 0xff)),
            expiresAt: 1_793_355_300,
            signature: ""
        });
        assertEq(_digest(hx.agree(ID, b, g)), 0xdc29159efe8a183cf7ed8400c6bee88e421d1a471cafe5b16d6c2c29956908dc);
        H.EarlyAccept memory e = H.EarlyAccept({
            attempt: 1,
            deliveryHash: DELIVERY,
afterReject: false,
            nonce: bytes32(uint256(0x22) * (type(uint256).max / 0xff)),
            expiresAt: 1_793_527_200,
            signature: ""
        });
        assertEq(_digest(hx.early(ID, b, e)), 0x9ee704570be4ac63225c20bdb695b99619393966b7db747ccf8c8de21c12a9ec);
    }

    /// The seller's Cancel (ADR-0073), with the reason code "cannot-deliver" padded on the right. viem computed the type
    /// hash and the digest from the published type string.
    function test_cancel_matchesItsPublishedType() public view {
        assertEq(H.CANCEL_TYPEHASH, 0x696ad39bcc3ffded08a8c1f2f7b2ba41bed454e3d24f360541cfadf3900bd718);
        H.Cancel memory m = H.Cancel({
            reasonCode: "cannot-deliver",
            nonce: bytes32(uint256(0x66) * (type(uint256).max / 0xff)),
            expiresAt: 1_793_430_000,
            signature: ""
        });
        assertEq(
            _digest(hx.cancel(ID, _terms().seller, m)),
            0xd3ad7b13d0952fd5cd57d2475a5afd5b17c48edc552d5c989c38e2af5a38c99c
        );
    }

    function test_mutual_matchesCore() public view {
        H.Mutual memory m;
        m.hasDelivery = true;
        m.deliveryHash = 0x4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b;
        m.payouts = new H.Payout[](2);
        m.payouts[0] = H.Payout(0x9Ff412388F11e58327E71F841705dbC739c8CC46, 1_200_000_000);
        m.payouts[1] = H.Payout(0x9999999999999999999999999999999999999999, 800_000_000);
        m.releaseKey = true;
        m.nonce = 0x5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d;
        m.expiresAt = 1_793_527_320;
        assertEq(_digest(hx.mutual(ID, TOKEN, m)), 0xa7dfd6f617476f2805cfd912310edcf308318ed1d900a87a4292b26a25f035a8);
    }

    // The Appeal vector left with the contract's appealHash (T-346, ADR-0031 §8): phase one hashes no Appeal.
    // packages/core and spec/ keep theirs, digest 0xd7a93d36d13d8b1bb2bcbbab056e534558ebc43d92325d6edf6b3aa6d9a67ea6.

    function test_panelSeed_matchesCore() public view {
        assertEq(
            hx.panelSeed(ID, H.ROLE_FALLBACK, 1, bytes32(uint256(0x33) * (type(uint256).max / 0xff))),
            0xe04c4e0fd2d24e325a89b0d6729af57c42e14f491ef6a14ed1b6cb326c19bdaf
        );
    }
}

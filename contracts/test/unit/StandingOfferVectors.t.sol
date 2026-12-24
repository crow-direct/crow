// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {HoldbackRules} from "../../src/HoldbackRules.sol";
import {HoldbackStandingSeller} from "../../src/HoldbackStandingSeller.sol";
import {IHoldbackStandingSeller as IS} from "../../src/IHoldbackStandingSeller.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {SimBeacon} from "../../script/SimBeacon.sol";

/// T-548: cross-language vectors for the seller contract (ADR-0040 §1). The generator is
/// `packages/core/src/eip712.vectors.test.ts`, which computes each value with viem from spec/examples, the way a wallet
/// signs the typed data. The template is the commitment example without its seller, disclosure and five take fields,
/// with the deadlines as offsets from createdAt and the delivery example as its standing delivery; the take fills the
/// example's own buyer fields back in. Field encodings are the ones `Vectors.t.sol` pins for the same examples.
contract StandingOfferVectorsTest is Test {
    address internal constant TOKEN = 0x000000000000000000000000000000000000bEEF;
    address internal constant RULES = 0x00000000000000000000000000000000000000A1;
    address internal constant SELLER = 0x00000000000000000000000000000000000000A2;
    uint256 internal constant KEY_PK = 0x5E1F;
    uint64 internal constant CREATED_AT = 1_793_354_400;
    bytes4 internal constant YES = 0x1626ba7e;

    bytes32 internal constant TEMPLATE_HASH = 0xcdac633cf795f8c201e7226263467d3cb2c2a1941152688775622d22b3835c1d;
    bytes32 internal constant TEMPLATE_DIGEST = 0x046ee5c45d6c9f510070d05f6a1814982172fbf20786d029592b6a9ac5ec003f;
    bytes32 internal constant REVOKE_DIGEST = 0x54665552885cc418315cea2889361bb1ba9c258f103b57cb71c8a9b658dd9dc6;
    bytes32 internal constant RETIRE_DIGEST = 0x1ff100a7dc122be06ffd4044bfba7a3c4eb154996b5f7550ea4bb7d7a6d8c10f;
    bytes32 internal constant TAKE_NONCE = 0x1ba82909d8cf26f69d49eea5f5442d1ccfa352b47b46d62921b9c10572daf1b5;
    bytes32 internal constant TAKE_ID = 0x085cd6d0c1974416e189ba6fb5511e9b27bceac0f75589ec26b52f365aea2848;
    bytes32 internal constant TAKE_TERMS_DIGEST = 0x516b986f964522cc2cdf237e43804eaa6edf4d1c71235cf20539042635362341;
    bytes32 internal constant TAKE_DELIVERY_HASH = 0x661a574dd6cbc90c88064b187c0bf7c7e19fef760bd51b9d02cd4cb88e6dd914;
    bytes32 internal constant WORK_TEMPLATE_HASH = 0x228d010789d615a2e728b51e3515ce8491ef16ea27c125dc10940ecf5d6e7363;
    bytes32 internal constant WORK_TEMPLATE_DIGEST = 0xd37765de451db8f1049756afb8a6a39c453cc7bee18ef576b5ead6f9489de405;

    HoldbackStandingSeller internal ss;

    function setUp() public {
        vm.chainId(31337);
        // As in Vectors.t.sol: the rules contract's digest depends on its domain alone, so its constructor's addresses
        // are placeholders. The beacon placeholder holds a sim beacon's code, because the constructor asks it for a
        // round (T-527).
        vm.etch(address(0xBE), address(new SimBeacon(bytes32(0))).code);
        bytes memory args = abi.encode(address(0xE5), address(0xC0), uint64(0), address(0xBE), TOKEN, uint64(0));
        deployCodeTo("HoldbackRules.sol:HoldbackRules", args, RULES);
        deployCodeTo("HoldbackStandingSeller.sol:HoldbackStandingSeller", abi.encode(vm.addr(KEY_PK)), SELLER);
        ss = HoldbackStandingSeller(SELLER);
    }

    function _offer() internal pure returns (IS.StandingOffer memory o) {
        o.rules = RULES;
        o.expiresAt = 1_795_000_000;
        o.offerIdHash = keccak256("standing-offer-vectors");
        o.schemaVersionHash = 0x244cb653b9722282a2238aa282e2dfe99032bfd1e9e0c158d0dcc8045ad18587;
        o.clubIdHash = 0x7b600434c72773d2aacdfc4846c576db4f5f847cab94ead38a22a3c4e01c7003;
        o.rulebookHash = 0xb70959b8b5a5a9d365df7471120396553ed1bc0bff83059e4862e6d11b36a556;
        o.sellerPayoutAddress = 0x7a1c3e5b9d2F4A6c8e0B1d3f5A7c9E1b3D5f7A9c;
        o.deliverableHash = 0x303342f144fa951dc84612d5d026d641ee77f3ae3b044d39b3e6d5661894d942;
        o.acceptanceHash = 0x731647db76ade2a3774a204fc9a7d13eb74798faf5e4d19891aa9d3f1642378b;
        o.token = TOKEN;
        o.price = 2_000_000_000;
        o.adjudicator = 0x5d10FecaB9242E66cb134b77309a3566eD75e3dd;
        o.fallbackAdjudicator = 0xf9E6283D068Ff7016653Ab6d36A7fab0294F4B8A;
        o.appealAdjudicator = 0xc372Bd536a0f63fe9fde6bCa1Db179Ce93612520;
        o.policyIdHash = 0xa7fcda573d388c38e9e41562983452a3ede149b3178f64a80b4943442b6bd0df;
        o.fee = 50_000_000;
        o.registryHash = 0x54bdcd5545af7f0a1d42fa9adad89dc6f5d20ea8c0e16b270d2160b78b16007a;
        o.policyHash = 0x04221c401f162ef3a3c07c9d97024f3a13eb30f262b0c088ee6f63fa2c893dbb;
        o.timing = IS.TimingOffsets({
            offerExpiresAt: 900,
            fundBy: 1800,
            deliverBy: 172_800,
            judgeBy: 172_920,
            fallbackBy: 173_040,
            appealWindowSec: 0,
            appealDecideSec: 300,
            rejectGraceSec: 0,
            maxSubmissions: 1,
            disputeBy: 0,
            disputeJudgeSec: 0,
            disputeFallbackSec: 0
        });
        o.remedyHash = 0xb3099e0ca3d62f5d64e5cdc2fefbfb1b1bacb5df470701ef7a01712767aec0fc;
        o.delivery = new IS.StandingDelivery[](1);
        o.delivery[0] = IS.StandingDelivery({
            ciphertextHash: 0x7e13908b9c3b8587f3cba826428532a23df07b2d0252d76727164d4eb2778b26,
            plaintextSha256Hash: 0x312256d554bbcaa14751ae42fbbc5cce2fd828ca4fb6a68b946d04ef527f7357,
            plaintextMimeHash: 0xd9fcb5a1963a15496f693a54c6815451aa808319f51b7fa94462ba55a869a52a,
            encryptedKeysHash: keccak256(
                abi.encodePacked(
                    bytes32(0xf33423a18f410bdbcfdb49aef9eba54b303e50136ab9fbb1bea530921a5c902a),
                    bytes32(0xe00649bdb073ee0d5c607ff0a8d900755537a66257925b58b9c6799e1f0e6e1f),
                    bytes32(0x91c107b44c911caeebe8a80b37bd583866389fa9d1d499d4da8cf3301c03cb14)
                )
            ),
            submittedAt: 1_793_463_600
        });
    }

    function _fill() internal pure returns (IS.Fill memory) {
        return IS.Fill({
            buyer: 0x04D6c65223896Ba94e731bc9eB765C19Bd289b0d,
            buyerPaymentAddress: 0x2B4D6f8a0c1E3A5C7e9b1D3F5A7c9E1b3D5f7a90,
            buyerKeyHash: 0xb08985bc1a36214c9bbdf466c2c71f95c8faa37b97430a0e19f820121cbe6f29,
            nonceSeed: bytes32(uint256(0x44) * (type(uint256).max / 0xff)),
            createdAt: CREATED_AT
        });
    }

    function _sellerDigest(bytes32 structHash) internal pure returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("HoldbackStandingSeller"),
                keccak256("1"),
                uint256(31337),
                SELLER
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    function _signRaw(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function test_templateHash_and_digest_matchCore() public view {
        assertEq(ss.templateHash(_offer()), TEMPLATE_HASH);
        assertEq(_sellerDigest(TEMPLATE_HASH), TEMPLATE_DIGEST);
        (, string memory name, string memory version, uint256 chainId, address verifying,,) = ss.eip712Domain();
        assertEq(name, "HoldbackStandingSeller");
        assertEq(version, "1");
        assertEq(chainId, 31337);
        assertEq(verifying, SELLER);
    }

    function test_revoke_and_retire_digests_matchCore() public pure {
        assertEq(
            _sellerDigest(keccak256(abi.encode(keccak256("Revoke(bytes32 templateHash)"), TEMPLATE_HASH))),
            REVOKE_DIGEST
        );
        assertEq(_sellerDigest(keccak256(abi.encode(keccak256("Retire()")))), RETIRE_DIGEST);
    }

    /// The take's terms are the commitment example's with the seller contract as seller and the derived nonce, so
    /// core's commitment ID of those terms is the contract's.
    function test_takeTerms_matchCore() public view {
        H.Terms memory t = ss.termsOf(_offer(), _fill());
        assertEq(t.nonce, TAKE_NONCE);
        assertEq(t.nonce, keccak256(abi.encode(TEMPLATE_HASH, _fill().nonceSeed)));
        assertEq(ss.commitmentId(t), TAKE_ID);
        assertEq(HoldbackRules(RULES).typedDataHash(TAKE_ID), TAKE_TERMS_DIGEST);
    }

    /// A key that signs core's digests gets yes from the contract: for the template, the take, its standing delivery,
    /// the revoke and the retire.
    function test_contractAnswers_forCoreDigests() public {
        vm.warp(CREATED_AT + 60);
        bytes memory keySig = _signRaw(KEY_PK, TEMPLATE_DIGEST);
        assertEq(ss.isValidSignature(TAKE_TERMS_DIGEST, abi.encode(uint8(1), _offer(), keySig, _fill())), YES);
        bytes32 deliveryDigest = HoldbackRules(RULES).typedDataHash(TAKE_DELIVERY_HASH);
        assertEq(ss.isValidSignature(deliveryDigest, abi.encode(uint8(2), _offer(), keySig, _fill())), YES);
        H.Delivery memory d = H.Delivery({
            attempt: 1,
            ciphertextHash: _offer().delivery[0].ciphertextHash,
            plaintextSha256Hash: _offer().delivery[0].plaintextSha256Hash,
            plaintextMimeHash: _offer().delivery[0].plaintextMimeHash,
            encryptedKeysHash: _offer().delivery[0].encryptedKeysHash,
            buyerSealedKeyHash: bytes32(0),
            proofsHash: keccak256(""),
            submittedAt: _offer().delivery[0].submittedAt
        });
        assertEq(ss.deliveryHash(TAKE_ID, d), TAKE_DELIVERY_HASH);
        vm.prank(address(0xCAFE));
        ss.revoke(TEMPLATE_HASH, _signRaw(KEY_PK, REVOKE_DIGEST));
        assertTrue(ss.revoked(TEMPLATE_HASH));
        vm.prank(address(0xCAFE));
        ss.retire(_signRaw(KEY_PK, RETIRE_DIGEST));
        assertTrue(ss.retired());
    }

    function _eip712TemplateHash(IS.StandingOffer memory o) internal pure returns (bytes32) {
        bytes memory timingT =
            "TimingOffsets(uint64 offerExpiresAt,uint64 fundBy,uint64 deliverBy,uint64 judgeBy,uint64 fallbackBy,uint64 appealWindowSec,uint64 appealDecideSec,uint64 rejectGraceSec,uint8 maxSubmissions,uint64 disputeBy,uint64 disputeJudgeSec,uint64 disputeFallbackSec)";
        bytes memory tokenAmountT = "TokenAmount(string token,uint256 amount)";
        bytes memory keyTypes =
            "EncryptedKey(address recipient,string scheme,string ciphertext,KeyUnlock unlock)KeyUnlock(string kind,uint64 round)";
        bytes memory adjudicationT =
            "Adjudication(address adjudicator,address fallbackAdjudicator,address appealAdjudicator,string policyId,TokenAmount fee,bytes32 registryHash,bytes32 policyHash)";
        bytes memory ciphertextT = "Ciphertext(string uri,string sha256,uint64 bytes,string cipher)";
        bytes memory deliveryT =
            "StandingDelivery(Ciphertext ciphertext,string plaintextSha256,string plaintextMime,EncryptedKey[] encryptedKeys,uint64 submittedAt)";
        bytes memory offerT =
            "StandingOffer(address rules,uint64 expiresAt,string offerId,string schemaVersion,string clubId,bytes32 rulebookHash,address sellerPayoutAddress,bytes32 deliverableHash,bytes32 acceptanceHash,TokenAmount price,Adjudication adjudication,TimingOffsets timing,Remedy remedy,StandingDelivery[] delivery)";
        bytes32 tokenHash = keccak256(bytes(vm.toLowercase(vm.toString(o.token))));
        bytes32 deliveryTypeHash = keccak256(bytes.concat(deliveryT, ciphertextT, keyTypes));
        bytes32[] memory deliveries = new bytes32[](o.delivery.length);
        for (uint256 i; i < deliveries.length; ++i) {
            IS.StandingDelivery memory d = o.delivery[i];
            deliveries[i] = keccak256(
                abi.encode(
                    deliveryTypeHash,
                    d.ciphertextHash,
                    d.plaintextSha256Hash,
                    d.plaintextMimeHash,
                    d.encryptedKeysHash,
                    d.submittedAt
                )
            );
        }
        bytes32 adjudication = keccak256(
            abi.encode(
                keccak256(bytes.concat(adjudicationT, tokenAmountT)),
                o.adjudicator,
                o.fallbackAdjudicator,
                o.appealAdjudicator,
                o.policyIdHash,
                keccak256(abi.encode(keccak256(tokenAmountT), tokenHash, o.fee)),
                o.registryHash,
                o.policyHash
            )
        );
        bytes memory head = abi.encode(
            keccak256(
                bytes.concat(
                    offerT,
                    adjudicationT,
                    ciphertextT,
                    keyTypes,
                    "Remedy(string onReject)",
                    deliveryT,
                    timingT,
                    tokenAmountT
                )
            ),
            o.rules,
            o.expiresAt,
            o.offerIdHash,
            o.schemaVersionHash,
            o.clubIdHash,
            o.rulebookHash,
            o.sellerPayoutAddress
        );
        bytes memory tail = abi.encode(
            o.deliverableHash,
            o.acceptanceHash,
            keccak256(abi.encode(keccak256(tokenAmountT), tokenHash, o.price)),
            adjudication,
            keccak256(abi.encode(keccak256(timingT), o.timing)),
            o.remedyHash,
            keccak256(abi.encodePacked(deliveries))
        );
        return keccak256(bytes.concat(head, tail));
    }

    function test_templateHash_withNoStandingDelivery_isTheEip712HashOfAnEmptyList() public view {
        IS.StandingOffer memory o = _offer();
        assertEq(_eip712TemplateHash(o), TEMPLATE_HASH, "the test's own EIP-712 hash is core's for the pinned template");
        o.delivery = new IS.StandingDelivery[](0);
        assertEq(_eip712TemplateHash(o), WORK_TEMPLATE_HASH, "and viem's for the same template with no delivery");
        assertEq(ss.templateHash(o), WORK_TEMPLATE_HASH, "the contract hashes an empty delivery list as EIP-712 does");
        assertEq(_sellerDigest(WORK_TEMPLATE_HASH), WORK_TEMPLATE_DIGEST, "the digest the key signs for it");
    }
}

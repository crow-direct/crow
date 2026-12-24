// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";

import {HoldbackRules} from "../../src/HoldbackRules.sol";
import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackStandingSeller} from "../../src/HoldbackStandingSeller.sol";
import {IHoldbackStandingSeller as IS} from "../../src/IHoldbackStandingSeller.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {StandingSellerBase} from "../unit/StandingSellerBase.sol";

contract ReviewRevertsWithMagic {
    fallback() external {
        assembly {
            mstore(0, shl(224, 0x1626ba7e))
            revert(0, 0x20)
        }
    }
}

contract ReviewReturnsNothing {
    fallback() external {}
}

contract ReviewReturnsFourBytes {
    fallback() external {
        assembly {
            mstore(0, shl(224, 0x1626ba7e))
            return(0, 4)
        }
    }
}

contract ReviewReturnsDirtyMagic {
    fallback() external {
        assembly {
            mstore(0, or(shl(224, 0x1626ba7e), 1))
            return(0, 0x20)
        }
    }
}

contract ReviewReturnsCleanMagic {
    fallback() external {
        assembly {
            mstore(0, shl(224, 0x1626ba7e))
            return(0, 0x20)
        }
    }
}

contract ReviewStandingSellerBlobsTest is StandingSellerBase {
    uint256 internal constant SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    bytes32 internal constant REVOKED_TOPIC = keccak256("Revoked(bytes32)");
    bytes32 internal constant RETIRED_TOPIC = keccak256("Retired()");

    function _refund(H.Terms memory t, bytes32 id, bytes memory sellerSig) internal view returns (H.Mutual memory m) {
        m.payouts = new H.Payout[](1);
        m.payouts[0] = H.Payout(t.buyerPaymentAddress, t.price);
        m.expiresAt = t.timing.fallbackBy;
        m.buyerSignature = _sign(BUYER_PK, hx.mutual(id, t.token, m));
        m.sellerSignature = sellerSig;
    }

    function _compactForm(bytes memory sig) internal pure returns (bytes memory) {
        (bytes32 r, bytes32 s) = abi.decode(sig, (bytes32, bytes32));
        return abi.encodePacked(r, bytes32(uint256(s) | (uint256(uint8(sig[64]) - 27) << 255)));
    }

    function _highSForm(bytes memory sig) internal pure returns (bytes memory) {
        (bytes32 r, bytes32 s) = abi.decode(sig, (bytes32, bytes32));
        uint8 v = uint8(sig[64]) == 27 ? 28 : 27;
        return abi.encodePacked(r, bytes32(SECP256K1_N - uint256(s)), v);
    }

    function _eventsOf(bytes32 topic) internal returns (uint256 n) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(ss) && logs[i].topics[0] == topic) ++n;
        }
    }

    function _variantOf(H.Delivery memory d, uint256 i) internal pure returns (H.Delivery memory) {
        if (i == 0) d.attempt = 2;
        else if (i == 1) d.attempt = 0;
        else if (i == 2) d.ciphertextHash = keccak256("another file");
        else if (i == 3) d.plaintextSha256Hash = keccak256("sha256:another");
        else if (i == 4) d.plaintextMimeHash = keccak256("text/html");
        else if (i == 5) d.encryptedKeysHash = keccak256("envelopes to someone else");
        else d.submittedAt += 1;
        return d;
    }

    function test_review_blobs_approveNoOtherMessageOfTheTake() public {
        IS.StandingOffer memory o = _offer();
        bytes memory sig = _offerSig(o, KEY_PK);
        IS.Fill memory f = _fill(1);
        (H.Terms memory t, bytes32 id) = _take(o, sig, f);
        bytes memory take = _blob(TAKE, o, sig, f);
        bytes memory standing = _blob(STANDING_DELIVERY, o, sig, f);

        bytes32[] memory other = new bytes32[](12);
        H.Mutual memory m;
        m.payouts = new H.Payout[](1);
        m.payouts[0] = H.Payout({to: t.buyerPaymentAddress, amount: t.price});
        m.expiresAt = type(uint64).max;
        other[0] = hx.mutual(id, t.token, m);
        H.Agree memory a = H.Agree({nonce: bytes32(0), expiresAt: type(uint64).max, signature: ""});
        other[1] = hx.agree(id, address(ss), a);
        H.EarlyAccept memory e;
        e.attempt = 1;
        e.deliveryHash = hx.delivery(id, _standingDelivery(o));
        other[2] = hx.early(id, address(ss), e);
        other[3] = hx.acceptance(id, t, _acceptance(t, ADJ_PK));
        other[4] = hx.decision(id, address(ss), t, _decision(H.ROLE_PRIMARY, H.OUTCOME_ACCEPT));
        for (uint256 i; i < 7; ++i) {
            other[5 + i] = hx.delivery(id, _variantOf(_standingDelivery(o), i));
        }
        for (uint256 i; i < other.length; ++i) {
            bytes32 digest = rules.typedDataHash(other[i]);
            assertEq(ss.isValidSignature(digest, take), NO, "the take blob approved another message of the take");
            assertEq(ss.isValidSignature(digest, standing), NO, "the standing blob approved another message");
            assertEq(ss.isValidSignature(other[i], take), NO, "the take blob approved a bare struct hash");
            assertEq(ss.isValidSignature(other[i], standing), NO, "the standing blob approved a bare struct hash");
        }
        bytes32 deliveryDigest = rules.typedDataHash(hx.delivery(id, _standingDelivery(o)));
        assertEq(ss.isValidSignature(rules.typedDataHash(id), take), YES, "the take blob approves the take's terms");
        assertEq(ss.isValidSignature(rules.typedDataHash(id), standing), NO, "the standing blob approved the terms");
        assertEq(ss.isValidSignature(deliveryDigest, take), NO, "the take blob approved the standing delivery");
        assertEq(ss.isValidSignature(deliveryDigest, standing), YES, "the standing blob approves its one delivery");
    }

    function test_review_blobs_signNoSettlementAndNoOtherDelivery_atTheRulesContract() public {
        IS.StandingOffer memory o = _offer();
        bytes memory ks = _offerSig(o, KEY_PK);
        IS.Fill memory f = _fill(1);
        (H.Terms memory t, bytes32 id) = _take(o, ks, f);
        bytes[3] memory blobs =
            [_blob(TAKE, o, ks, f), _blob(STANDING_DELIVERY, o, ks, f), _blob(STANDING_DELIVERY, o, ks, _fill(2))];
        H.SealedKey memory noKey;
        (H.Delivery memory keyed,) = _delivery();
        H.Delivery memory otherFile = _standingDelivery(o);
        otherFile.ciphertextHash = keccak256("another file");

        for (uint256 i; i < blobs.length; ++i) {
            H.Mutual memory m = _refund(t, id, blobs[i]);
            vm.expectRevert(IHoldbackRules.BadSignature.selector);
            rules.mutualSettle(t, m, _noDelivery(), noKey);
            vm.expectRevert(IHoldbackRules.BadSignature.selector);
            rules.deliver(t, keyed, blobs[i]);
            vm.expectRevert(IHoldbackRules.BadSignature.selector);
            rules.deliver(t, otherFile, blobs[i]);
        }
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.deliver(t, _standingDelivery(o), blobs[0]);
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.deliver(t, _standingDelivery(o), blobs[2]);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "a refused blob moved the take");

        H.Mutual memory signedByTheKey = _refund(t, id, "");
        signedByTheKey.sellerSignature = _sign(KEY_PK, hx.mutual(id, t.token, signedByTheKey));
        uint256 snap = vm.snapshotState();
        rules.mutualSettle(t, signedByTheKey, _noDelivery(), noKey);
        assertEq(
            uint8(_stage(id)), uint8(IHoldbackRules.Stage.Settled), "the key's own signature settles the same refund"
        );
        vm.revertToState(snap);

        rules.deliver(t, _standingDelivery(o), blobs[1]);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "the take's own standing blob delivers");
    }

    function test_review_blobs_approveNothingForAnotherTemplateTakeSellerOrDeployment() public {
        HoldbackRules otherRules = new HoldbackRules(escrow, address(collector3009), MARGIN, sim, address(usdc), 0);
        HoldbackStandingSeller ss2 = HoldbackStandingSeller(_deployVia(makeAddr("payer"), KEY_PK, bytes32(uint256(1))));
        IS.StandingOffer memory o = _offer();
        bytes memory sig = _offerSig(o, KEY_PK);
        IS.Fill memory f = _fill(1);
        bytes memory take = _blob(TAKE, o, sig, f);
        bytes memory standing = _blob(STANDING_DELIVERY, o, sig, f);
        bytes32 id = hx.id(ss.termsOf(o, f));
        H.Delivery memory d = _standingDelivery(o);
        assertEq(ss.isValidSignature(rules.typedDataHash(id), take), YES, "the take's own digest");
        assertEq(ss.isValidSignature(rules.typedDataHash(hx.delivery(id, d)), standing), YES, "its delivery's digest");

        bytes32[] memory ids = new bytes32[](5);
        IS.StandingOffer memory cheaper = _offer();
        cheaper.price -= 1;
        ids[0] = hx.id(ss.termsOf(cheaper, f));
        IS.StandingOffer memory renamed = _offer();
        renamed.offerIdHash = keccak256("another offer id");
        ids[1] = hx.id(ss.termsOf(renamed, f));
        ids[2] = hx.id(ss.termsOf(o, _fill(2)));
        IS.Fill memory otherBuyer = _fill(1);
        otherBuyer.buyer = makeAddr("another buyer");
        ids[3] = hx.id(ss.termsOf(o, otherBuyer));
        ids[4] = hx.id(ss2.termsOf(o, f));
        for (uint256 i; i < ids.length; ++i) {
            assertTrue(ids[i] != id, "another template, take or seller contract is another commitment");
            assertEq(ss.isValidSignature(rules.typedDataHash(ids[i]), take), NO, "the take blob approved another take");
            assertEq(
                ss.isValidSignature(rules.typedDataHash(hx.delivery(ids[i], d)), standing),
                NO,
                "the standing blob approved a delivery on another take"
            );
        }
        assertEq(ss.isValidSignature(otherRules.typedDataHash(id), take), NO, "a take under another rules deployment");
        assertEq(
            ss.isValidSignature(otherRules.typedDataHash(hx.delivery(id, d)), standing),
            NO,
            "a delivery under another rules deployment"
        );
        assertEq(ss2.isValidSignature(rules.typedDataHash(id), take), NO, "another seller contract of the key approved");
        assertEq(
            ss2.isValidSignature(rules.typedDataHash(ids[4]), take), NO, "a template signed for the first contract"
        );

        IS.StandingOffer memory elsewhere = _offer();
        elsewhere.rules = address(otherRules);
        bytes memory sigElsewhere = _offerSig(elsewhere, KEY_PK);
        bytes32 idElsewhere = hx.id(ss.termsOf(elsewhere, f));
        assertEq(
            ss.isValidSignature(otherRules.typedDataHash(idElsewhere), _blob(TAKE, elsewhere, sigElsewhere, f)),
            YES,
            "a template naming the other deployment approves that deployment's digest"
        );
        assertEq(
            ss.isValidSignature(rules.typedDataHash(idElsewhere), _blob(TAKE, elsewhere, sigElsewhere, f)),
            NO,
            "a template naming the other deployment approved this deployment's digest"
        );
    }

    function test_review_decode_dirtyHighBits_revert() public {
        IS.StandingOffer memory o = _offer();
        bytes memory sig = _offerSig(o, KEY_PK);
        IS.Fill memory f = _fill(1);
        H.Terms memory t = ss.termsOf(o, f);
        bytes32 digest = rules.typedDataHash(hx.id(t));
        bytes memory blob = _blob(TAKE, o, sig, f);
        assertEq(ss.isValidSignature(digest, blob), YES, "the clean blob is the take");

        uint256 offerAt;
        assembly ("memory-safe") {
            offerAt := mload(add(blob, 0x40))
        }
        uint256[7] memory at = [uint256(0), 30, 3 * 32 + 11, 4 * 32 + 11, 7 * 32 + 23, offerAt + 11, offerAt + 32 + 23];
        for (uint256 i; i < at.length; i++) {
            bytes memory dirty = bytes.concat(blob);
            dirty[at[i]] = bytes1(uint8(dirty[at[i]]) | 0x01);
            (bool ok, bytes memory ret) =
                address(ss).staticcall(abi.encodeCall(HoldbackStandingSeller.isValidSignature, (digest, dirty)));
            assertFalse(ok, "a blob with a dirty high bit decoded");
            assertEq(ret.length, 0, "the decoder's revert carries no data");
        }
        H.Acceptance memory acc = _acceptance(t, ADJ_PK);
        H.Agree memory ag = _agree(t, BUYER_PK);
        H.Funding memory fu = _erc3009(t, BUYER_PK);
        bytes memory dirtyKind = bytes.concat(blob);
        dirtyKind[0] = 0x01;
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.agreeAndFund(t, dirtyKind, acc, ag, fu);
    }

    function test_review_decode_declaredLengthOfTwoToTheForty_revertsCheaply_andTrailingBytesAreNotRead() public {
        IS.StandingOffer memory o = _offer();
        bytes memory sig = _offerSig(o, KEY_PK);
        IS.Fill memory f = _fill(1);
        bytes32 digest = rules.typedDataHash(hx.id(ss.termsOf(o, f)));
        bytes memory blob = _blob(TAKE, o, sig, f);

        uint256 offerAt;
        uint256 sigAt;
        uint256 deliveryRel;
        assembly ("memory-safe") {
            offerAt := mload(add(blob, 0x40))
            sigAt := mload(add(blob, 0x60))
        }
        assembly ("memory-safe") {
            deliveryRel := mload(add(add(blob, 0x20), add(offerAt, mul(31, 32))))
        }
        uint256[2] memory lengthWordAt = [offerAt + deliveryRel, sigAt];
        for (uint256 i; i < 2; i++) {
            bytes memory huge = bytes.concat(blob);
            uint256 at = lengthWordAt[i];
            uint256 declared;
            assembly ("memory-safe") {
                declared := mload(add(add(huge, 0x20), at))
                mstore(add(add(huge, 0x20), at), shl(40, 1))
            }
            assertEq(declared, i == 0 ? 1 : 65, "the word is the delivery count or the signature length");
            bytes memory call_ = abi.encodeCall(HoldbackStandingSeller.isValidSignature, (digest, huge));
            uint256 g = gasleft();
            (bool ok,) = address(ss).staticcall{gas: 5_000_000}(call_);
            g -= gasleft();
            assertFalse(ok, i == 0 ? "a huge delivery length decoded" : "a huge signature length decoded");
            assertLt(g, 100_000, "the declared length cost memory");
        }

        bytes memory padded = bytes.concat(blob, new bytes(40_000));
        assertEq(ss.isValidSignature(digest, padded), YES, "bytes after the encoding are not read");
        bytes memory paddedWithOnes = bytes.concat(blob, abi.encode(type(uint256).max, digest));
        assertEq(ss.isValidSignature(digest, paddedWithOnes), YES, "whatever those bytes are");
        assertEq(ss.isValidSignature(keccak256("another digest"), padded), NO, "padding approved another digest");
    }

    function test_review_checker_onlyACleanSuccessfulWordIsYes() public {
        address[4] memory signers = [
            address(new ReviewRevertsWithMagic()),
            address(new ReviewReturnsNothing()),
            address(new ReviewReturnsFourBytes()),
            address(new ReviewReturnsDirtyMagic())
        ];
        for (uint256 i; i < signers.length; i++) {
            H.Terms memory t = _terms();
            t.seller = signers[i];
            H.Acceptance memory acc = _acceptance(t, ADJ_PK);
            H.Agree memory ag = _agree(t, BUYER_PK);
            H.Funding memory fu = _erc3009(t, BUYER_PK);
            vm.expectRevert(IHoldbackRules.BadSignature.selector);
            rules.agreeAndFund(t, hex"00112233445566778899", acc, ag, fu);
        }
        H.Terms memory clean = _terms();
        clean.seller = address(new ReviewReturnsCleanMagic());
        bytes32 id = rules.agreeAndFund(
            clean,
            hex"00112233445566778899",
            _acceptance(clean, ADJ_PK),
            _agree(clean, BUYER_PK),
            _erc3009(clean, BUYER_PK)
        );
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "a clean successful magic word is the one yes");
    }

    function test_review_keySignature_compactAndHighSForms_areTheKeysAndTheSameTake() public {
        bytes32 digest = keccak256("anything the key signs");
        bytes memory full = _signRaw(KEY_PK, digest);
        assertEq(ss.isValidSignature(digest, full), YES, "65 bytes");
        assertEq(ss.isValidSignature(digest, _compactForm(full)), YES, "64 bytes");
        assertEq(ss.isValidSignature(digest, _highSForm(full)), YES, "65 bytes with the high s");
        assertEq(ss.isValidSignature(keccak256("another digest"), _compactForm(full)), NO, "64 bytes, another digest");
        assertEq(ss.isValidSignature(keccak256("another digest"), _highSForm(full)), NO, "high s, another digest");
        bytes memory others = _signRaw(OTHER_PK, digest);
        assertEq(ss.isValidSignature(digest, others), NO, "another key, 65 bytes");
        assertEq(ss.isValidSignature(digest, _compactForm(others)), NO, "another key, 64 bytes");
        assertEq(ss.isValidSignature(digest, _highSForm(others)), NO, "another key, high s");
        assertEq(ss.isValidSignature(digest, new bytes(64)), NO, "64 zero bytes");
        assertEq(ss.isValidSignature(digest, new bytes(65)), NO, "65 zero bytes");

        IS.StandingOffer memory o = _offer();
        IS.Fill memory f = _fill(1);
        bytes memory sig = _offerSig(o, KEY_PK);
        bytes memory otherSig = _offerSig(o, OTHER_PK);
        bytes32 takeDigest = rules.typedDataHash(hx.id(ss.termsOf(o, f)));
        assertEq(ss.isValidSignature(takeDigest, _blob(TAKE, o, _compactForm(sig), f)), YES, "blob, 64 bytes");
        assertEq(ss.isValidSignature(takeDigest, _blob(TAKE, o, _highSForm(sig), f)), YES, "blob, high s");
        assertEq(ss.isValidSignature(takeDigest, _blob(TAKE, o, _compactForm(otherSig), f)), NO, "blob, another key");
        assertEq(ss.isValidSignature(takeDigest, _blob(TAKE, o, _highSForm(otherSig), f)), NO, "blob, another key");
        assertEq(ss.isValidSignature(takeDigest, _blob(TAKE, o, new bytes(65), f)), NO, "blob, 65 zero bytes");
        assertEq(ss.isValidSignature(takeDigest, _blob(TAKE, o, "", f)), NO, "blob, no key signature");

        (H.Terms memory t, bytes32 id) = _take(o, _highSForm(sig), f);
        bytes memory held = abi.encodeWithSelector(IHoldbackRules.WrongStage.selector, IHoldbackRules.Stage.Held);
        _expectTakeRefused(t, _blob(TAKE, o, sig, f), held);
        _expectTakeRefused(t, _blob(TAKE, o, _compactForm(sig), f), held);
        rules.deliver(t, _standingDelivery(o), _blob(STANDING_DELIVERY, o, _compactForm(sig), f));
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "one take, whichever form signed it");

        bytes32 th = ss.templateHash(o);
        vm.prank(makeAddr("anyone"));
        ss.revoke(th, _highSForm(_revokeSig(th, KEY_PK)));
        assertTrue(ss.revoked(th), "the key's revoke in its high-s form");
        vm.prank(makeAddr("anyone"));
        ss.retire(_compactForm(_retireSig(KEY_PK)));
        assertTrue(ss.retired(), "the key's retire in its 64-byte form");
    }

    function test_review_backdating_theSellerContractSetsNoLowerBound_theOfferWindowDoes() public {
        IS.StandingOffer memory o = _offer();
        bytes memory sig = _offerSig(o, KEY_PK);
        uint64 nowAt = uint64(block.timestamp);

        IS.Fill memory f = _fill(1);
        f.createdAt = nowAt + 1;
        bytes32 digest = rules.typedDataHash(hx.id(ss.termsOf(o, f)));
        assertEq(ss.isValidSignature(digest, _blob(TAKE, o, sig, f)), NO, "dated one second ahead");
        f.createdAt = nowAt;
        digest = rules.typedDataHash(hx.id(ss.termsOf(o, f)));
        assertEq(ss.isValidSignature(digest, _blob(TAKE, o, sig, f)), YES, "dated at the block's time");
        f.createdAt = 1;
        digest = rules.typedDataHash(hx.id(ss.termsOf(o, f)));
        assertEq(ss.isValidSignature(digest, _blob(TAKE, o, sig, f)), YES, "the seller contract takes any earlier date");
        _expectTakeRefused(
            ss.termsOf(o, f), _blob(TAKE, o, sig, f), abi.encodePacked(IHoldbackRules.DeadlinePassed.selector)
        );

        f.createdAt = nowAt - o.timing.offerExpiresAt;
        _expectTakeRefused(
            ss.termsOf(o, f), _blob(TAKE, o, sig, f), abi.encodePacked(IHoldbackRules.DeadlinePassed.selector)
        );
        f.createdAt = nowAt - o.timing.offerExpiresAt + 1;
        uint256 snap = vm.snapshotState();
        (H.Terms memory t, bytes32 id) = _take(o, sig, f);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "one second inside the offer window funds");
        assertEq(
            t.timing.deliverBy - nowAt, o.timing.deliverBy - o.timing.offerExpiresAt + 1, "the time left to deliver"
        );
        vm.revertToState(snap);

        IS.Fill memory old = _fill(2);
        vm.warp(o.expiresAt - 1);
        digest = rules.typedDataHash(hx.id(ss.termsOf(o, old)));
        assertEq(ss.isValidSignature(digest, _blob(TAKE, o, sig, old)), YES, "one second before the template expires");
        vm.warp(o.expiresAt);
        assertEq(
            ss.isValidSignature(digest, _blob(TAKE, o, sig, old)), NO, "a take dated before the expiry, sent at it"
        );
        old.createdAt = 1;
        digest = rules.typedDataHash(hx.id(ss.termsOf(o, old)));
        assertEq(ss.isValidSignature(digest, _blob(TAKE, o, sig, old)), NO, "no earlier date gets around the expiry");
    }

    function test_review_twoSellerContractsOfOneKey_shareNothing() public {
        HoldbackStandingSeller b = HoldbackStandingSeller(_deployVia(makeAddr("payer"), KEY_PK, bytes32(uint256(1))));
        assertTrue(address(b) != address(ss), "another salt is another address");
        assertEq(b.KEY(), ss.KEY(), "one key");
        IS.StandingOffer memory o = _workOffer();
        IS.Fill memory f = _fill(1);

        H.Terms memory ta = ss.termsOf(o, f);
        bytes memory keySig = _sign(KEY_PK, hx.id(ta));
        H.Terms memory tb = b.termsOf(o, f);
        assertEq(tb.seller, address(b), "the second contract's terms name it as seller");
        _expectTakeRefused(tb, keySig, abi.encodeWithSelector(IHoldbackRules.BadSignature.selector));

        bytes32 th = ss.templateHash(o);
        assertEq(b.templateHash(o), th, "the template hash names no seller contract; the domain does");
        bytes memory rv = _revokeSig(th, KEY_PK);
        bytes memory rt = _retireSig(KEY_PK);
        vm.expectRevert(IS.BadSignature.selector);
        b.revoke(th, rv);
        vm.expectRevert(IS.BadSignature.selector);
        b.retire(rt);
        vm.expectRevert(IS.BadSignature.selector);
        ss.retire(rv);
        vm.expectRevert(IS.BadSignature.selector);
        ss.revoke(th, rt);
        bytes memory tmpl = _offerSig(o, KEY_PK);
        vm.expectRevert(IS.BadSignature.selector);
        ss.revoke(th, tmpl);
        vm.expectRevert(IS.BadSignature.selector);
        ss.retire(tmpl);

        ss.revoke(th, rv);
        ss.retire(rt);
        assertTrue(ss.retired() && ss.revoked(th), "the first contract is revoked and retired");
        assertFalse(b.retired() || b.revoked(th), "the second contract is neither");
        bytes memory forB = _offerSigFor(address(b), o, KEY_PK);
        bytes memory blob = _blob(TAKE, o, forB, f);
        H.Acceptance memory acc = _acceptance(tb, ADJ_PK);
        H.Agree memory ag = _agree(tb, BUYER_PK);
        H.Funding memory fu = _erc3009(tb, BUYER_PK);
        bytes32 id = rules.agreeAndFund(tb, blob, acc, ag, fu);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "the second contract still takes the template");
    }

    function _replayRevoke(bytes32 th, bytes memory rv) internal {
        bytes[4] memory replays = [rv, _compactForm(rv), _highSForm(rv), bytes("")];
        for (uint256 i; i < replays.length; ++i) {
            vm.prank(i == 3 ? key : makeAddr("someone replaying it"));
            ss.revoke(th, replays[i]);
        }
    }

    function _replayRetire(bytes memory rt) internal {
        bytes[4] memory replays = [rt, _compactForm(rt), _highSForm(rt), bytes("")];
        for (uint256 i; i < replays.length; ++i) {
            vm.prank(i == 3 ? key : makeAddr("someone replaying it"));
            ss.retire(replays[i]);
        }
    }

    function test_review_revoke_replayedSignaturesChangeNothing() public {
        IS.StandingOffer memory o = _offer();
        IS.StandingOffer memory second = _workOffer();
        bytes memory sig = _offerSig(o, KEY_PK);
        bytes32 th = ss.templateHash(o);
        bytes32 thSecond = ss.templateHash(second);
        bytes memory rv = _revokeSig(th, KEY_PK);

        vm.recordLogs();
        vm.prank(makeAddr("relayer of the revoke"));
        ss.revoke(th, rv);
        _replayRevoke(th, rv);
        assertEq(_eventsOf(REVOKED_TOPIC), 1, "Revoked is emitted once per template");
        assertTrue(ss.revoked(th), "the template stays revoked");
        assertFalse(ss.revoked(thSecond), "a revoke names one template");
        assertFalse(ss.retired(), "a revoke is not a retire");
        vm.expectRevert(IS.BadSignature.selector);
        ss.revoke(thSecond, rv);

        IS.Fill memory f2 = _fill(2);
        bytes32 secondDigest = rules.typedDataHash(hx.id(ss.termsOf(second, f2)));
        assertEq(
            ss.isValidSignature(secondDigest, _blob(TAKE, second, _offerSig(second, KEY_PK), f2)),
            YES,
            "the other template still takes"
        );
        _expectTakeRefused(
            ss.termsOf(o, f2), _blob(TAKE, o, sig, f2), abi.encodeWithSelector(IHoldbackRules.BadSignature.selector)
        );
    }

    function test_review_retire_replayedSignaturesChangeNothing_andAFundedTakeStillDelivers() public {
        IS.StandingOffer memory o = _offer();
        bytes memory sig = _offerSig(o, KEY_PK);
        IS.Fill memory f = _fill(1);
        (H.Terms memory funded, bytes32 id) = _take(o, sig, f);
        bytes32 th = ss.templateHash(o);
        bytes memory rt = _retireSig(KEY_PK);
        IS.Fill memory f2 = _fill(2);
        bytes32 nextDigest = rules.typedDataHash(hx.id(ss.termsOf(o, f2)));
        assertEq(ss.isValidSignature(nextDigest, _blob(TAKE, o, sig, f2)), YES, "the template takes before the retire");

        vm.recordLogs();
        vm.prank(makeAddr("relayer of the retire"));
        ss.retire(rt);
        _replayRetire(rt);
        assertEq(_eventsOf(RETIRED_TOPIC), 1, "Retired is emitted once");
        assertTrue(ss.retired(), "the contract stays retired");
        assertFalse(ss.revoked(th), "a retire revokes no template by name");
        assertEq(ss.isValidSignature(nextDigest, _blob(TAKE, o, sig, f2)), NO, "no take after the retire");

        vm.recordLogs();
        vm.prank(makeAddr("relayer of a late revoke"));
        ss.revoke(th, _revokeSig(th, KEY_PK));
        assertEq(_eventsOf(REVOKED_TOPIC), 1, "a retired contract still records a revoke");
        assertTrue(ss.revoked(th), "the template is revoked after the retire");

        rules.deliver(funded, _standingDelivery(o), _blob(STANDING_DELIVERY, o, sig, f));
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "the funded take still gets its delivery");
    }

    function test_review_bytecode_noCall_noCreate_atMostTwoStorageWrites() public {
        bytes memory code = address(ss).code;
        uint256 end = code.length;
        uint256 metaLen = (uint256(uint8(code[end - 2])) << 8) | uint8(code[end - 1]);
        if (metaLen + 2 <= end && metaLen > 0) end -= metaLen + 2;
        uint256 calls;
        uint256 creates;
        uint256 sstores;
        uint256 staticcalls;
        for (uint256 i; i < end; i++) {
            uint8 op = uint8(code[i]);
            if (op == 0xf1) calls++;
            if (op == 0xf0 || op == 0xf5) creates++;
            if (op == 0x55) sstores++;
            if (op == 0xfa) staticcalls++;
            if (op >= 0x60 && op <= 0x7f) i += op - 0x5f;
        }
        emit log_named_uint("runtime bytes", code.length);
        emit log_named_uint("CALL", calls);
        emit log_named_uint("CREATE/CREATE2", creates);
        emit log_named_uint("SSTORE", sstores);
        emit log_named_uint("STATICCALL", staticcalls);
        assertEq(calls, 0, "the runtime code has a CALL");
        assertEq(creates, 0, "the runtime code has a CREATE or CREATE2");
        assertLe(sstores, 2, "the runtime code writes more than the two flags");
        assertGe(sstores, 1, "the walk found no storage write at all");
    }
}

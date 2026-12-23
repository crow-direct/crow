// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {SignatureCheckerLib} from "solady/utils/SignatureCheckerLib.sol";

import {HoldbackStandingSeller} from "../../src/HoldbackStandingSeller.sol";
import {IHoldbackStandingSeller as IS} from "../../src/IHoldbackStandingSeller.sol";
import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {Base} from "../unit/Base.sol";
import {StandingSellerBase} from "../unit/StandingSellerBase.sol";

contract ReviewSignatureChecker {
    function check(address signer, bytes32 hash, bytes calldata sig) external view returns (bool) {
        return SignatureCheckerLib.isValidSignatureNowCalldata(signer, hash, sig);
    }
}

contract ReviewSignaturesRulesTest is Base {
    function _copy(H.Decision memory m) internal pure returns (H.Decision memory) {
        return abi.decode(abi.encode(m), (H.Decision));
    }

    function test_theZeroAddressAndEveryPrecompile_signNothing() public {
        ReviewSignatureChecker c = new ReviewSignatureChecker();
        bytes32 digest = keccak256("any digest");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(OTHER_PK, digest);
        bytes[5] memory sigs = [
            bytes(""),
            abi.encodePacked(r, s, v),
            abi.encodePacked(r, bytes32(uint256(s) | (uint256(v - 27) << 255))),
            new bytes(65),
            abi.encode(uint8(1), digest, digest, digest)
        ];
        for (uint160 a = 0; a <= 0x11; ++a) {
            for (uint256 i; i < sigs.length; ++i) {
                assertFalse(c.check(address(a), digest, sigs[i]), "a zero or precompile signer passed");
            }
        }
        assertTrue(c.check(vm.addr(OTHER_PK), digest, sigs[1]), "65 bytes");
        assertTrue(c.check(vm.addr(OTHER_PK), digest, sigs[2]), "64 bytes (EIP-2098), known RR-4");

        H.Terms memory t = _terms();
        t.buyer = address(0);
        H.Acceptance memory acc = _acceptance(t, ADJ_PK);
        H.Agree memory ag = _agree(t, OTHER_PK);
        H.Funding memory fu = _erc3009(t, BUYER_PK);
        bytes memory ss = _sellerSig(t, SELLER_PK);
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.agreeAndFund(t, ss, acc, ag, fu);

        t = _terms();
        t.fallbackAdjudicator = address(4);
        bytes32 id = _fund(t);
        _deliver(t, id);
        vm.warp(t.timing.judgeBy);
        rules.triggerFallback(t);
        H.Decision memory m = _beaconDecision(id, H.ROLE_FALLBACK, H.OUTCOME_ACCEPT, uint64(t.timing.judgeBy));
        m = _signDecision(t, id, m, address(4), OTHER_PK);
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.decide(t, m, _posted(), "");
        m.signature = "";
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.decide(t, m, _posted(), "");
    }

    function test_issue_sig1_unknownRolesAndOutcomesShareASignedDigest_andNoneLands() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);

        H.Decision memory esc = _primary(t, id, H.OUTCOME_ESCALATE);
        bytes32 escDigest = hx.decision(id, adjudicator, t, esc);
        for (uint256 o = 4; o < 256; o += 21) {
            H.Decision memory a = _copy(esc);
            a.outcome = uint8(o);
            assertEq(hx.decision(id, adjudicator, t, a), escDigest, "outcome alias: same digest");
            vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
            rules.decide(t, a, _noDelivery(), "");
        }
        rules.decide(t, esc, _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Escalated));

        uint64 round = rules.BEACON().roundAt(rules.dealOf(id).t1) + 1;
        vm.warp(round);
        H.Decision memory rej = _beaconDecision(id, H.ROLE_APPEAL, H.OUTCOME_REJECT, round);
        rej = _signDecision(t, id, rej, appealAdj, AP_PK);
        bytes32 rejDigest = hx.decision(id, appealAdj, t, rej);
        for (uint256 r = 3; r < 256; r += 21) {
            H.Decision memory a = _copy(rej);
            a.role = uint8(r);
            assertEq(hx.decision(id, appealAdj, t, a), rejDigest, "role alias: same digest");
            vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
            rules.decide(t, a, _noDelivery(), "");
        }
        H.Decision memory bad = _beaconDecision(id, H.ROLE_APPEAL, H.OUTCOME_ESCALATE, round);
        bad = _signDecision(t, id, bad, appealAdj, AP_PK);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, bad, _noDelivery(), "");

        rules.decide(t, rej, _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded));
    }

    function test_oneKeyInAllThreeAdjudicatorSlots_theRoleBindsEachDecision() public {
        H.Terms memory t = _terms();
        t.fallbackAdjudicator = adjudicator;
        t.appealAdjudicator = adjudicator;
        bytes32 id = _fund(t);
        _deliver(t, id);
        H.Decision memory asPrimary = _primary(t, id, H.OUTCOME_ACCEPT);

        vm.warp(t.timing.judgeBy);
        rules.triggerFallback(t);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, asPrimary, _posted(), "");

        H.Decision memory f = _beaconDecision(id, H.ROLE_FALLBACK, H.OUTCOME_ACCEPT, uint64(t.timing.judgeBy));
        f.deliveryHash = rules.deliveryHashOf(id);
        for (uint8 other = 0; other < 3; other += 2) {
            H.Decision memory signedAs = _copy(f);
            signedAs.role = other;
            f.signature = _sign(ADJ_PK, hx.decision(id, adjudicator, t, signedAs));
            vm.expectRevert(IHoldbackRules.BadSignature.selector);
            rules.decide(t, f, _posted(), "");
        }
        f.signature = _sign(ADJ_PK, hx.decision(id, adjudicator, t, f));
        rules.decide(t, f, _posted(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
    }

    function test_aSignatureOfOneSlotOrTypeNeverFillsAnother() public {
        H.Terms memory t = _terms();
        bytes32 id0 = hx.id(t);
        H.Acceptance memory acc = _acceptance(t, ADJ_PK);
        H.Agree memory ag = _agree(t, BUYER_PK);
        H.Funding memory fu = _erc3009(t, BUYER_PK);
        bytes memory buyerOverTerms = _sign(BUYER_PK, id0);
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.agreeAndFund(t, buyerOverTerms, acc, ag, fu);

        bytes32 id = _fund(t);
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        e.signature = ag.signature;
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.earlyAccept(t, e, d, "", k);
        e.signature = _sign(SELLER_PK, hx.early(id, t.buyer, e));
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.earlyAccept(t, e, d, "", k);

        H.Mutual memory m;
        m.hasDelivery = true;
        m.deliveryHash = rules.deliveryHashOf(id);
        m.payouts = new H.Payout[](1);
        m.payouts[0] = H.Payout(seller, PRICE);
        m.expiresAt = t.timing.fallbackBy;
        bytes32 h = hx.mutual(id, t.token, m);
        m.buyerSignature = _sign(SELLER_PK, h);
        m.sellerSignature = _sign(BUYER_PK, h);
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.mutualSettle(t, m, _noDelivery(), k);
        m.buyerSignature = _sign(SELLER_PK, h);
        m.sellerSignature = m.buyerSignature;
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.mutualSettle(t, m, _noDelivery(), k);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered));
    }
}

contract ReviewSignaturesStandingTest is StandingSellerBase {
    function _cancelWith(H.Terms memory t, bytes memory sig) internal view returns (H.Cancel memory m) {
        m = H.Cancel({reasonCode: bytes32(0), nonce: keccak256("c"), expiresAt: t.timing.deliverBy, signature: sig});
    }

    function _refund(H.Terms memory t, bytes32 id, bytes memory sellerSig) internal view returns (H.Mutual memory m) {
        m.payouts = new H.Payout[](1);
        m.payouts[0] = H.Payout(t.buyerPaymentAddress, t.price);
        m.expiresAt = t.timing.fallbackBy;
        m.buyerSignature = _sign(BUYER_PK, hx.mutual(id, t.token, m));
        m.sellerSignature = sellerSig;
    }

    function test_theBlobsSignNoCancel_noSettlement_andNoOtherDelivery() public {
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
            H.Cancel memory c = _cancelWith(t, blobs[i]);
            vm.expectRevert(IHoldbackRules.BadSignature.selector);
            rules.cancel(t, c);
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
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held));

        rules.deliver(t, _standingDelivery(o), blobs[1]);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered));
    }

    function test_twoSellerContractsOfOneKey_shareNoSignature() public {
        HoldbackStandingSeller b = HoldbackStandingSeller(_deployVia(makeAddr("payer"), KEY_PK, bytes32(uint256(1))));
        assertTrue(address(b) != address(ss));
        IS.StandingOffer memory o = _workOffer();
        IS.Fill memory f = _fill(1);

        H.Terms memory ta = ss.termsOf(o, f);
        bytes memory keySig = _sign(KEY_PK, hx.id(ta));
        H.Terms memory tb = b.termsOf(o, f);
        assertEq(tb.seller, address(b));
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
        assertTrue(ss.retired() && ss.revoked(th));
        assertFalse(b.retired() || b.revoked(th));
        bytes memory forB = _offerSigFor(address(b), o, KEY_PK);
        bytes memory blob = _blob(TAKE, o, forB, f);
        H.Acceptance memory acc = _acceptance(tb, ADJ_PK);
        H.Agree memory ag = _agree(tb, BUYER_PK);
        H.Funding memory fu = _erc3009(tb, BUYER_PK);
        bytes32 id = rules.agreeAndFund(tb, blob, acc, ag, fu);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held));
    }

    function test_issue_sig2_aChainIdChange_rebuildsBothDomains_andEndsOldTemplateSignatures() public {
        IS.StandingOffer memory o = _offer();
        bytes memory ks = _offerSig(o, KEY_PK);
        IS.Fill memory f = _fill(1);
        (H.Terms memory t, bytes32 id) = _take(o, ks, f);
        bytes memory sd = _blob(STANDING_DELIVERY, o, ks, f);
        bytes32 before = rules.typedDataHash(id);
        bytes32 digestOld = rules.typedDataHash(hx.delivery(id, _standingDelivery(o)));
        assertEq(ss.isValidSignature(digestOld, sd), YES);

        vm.chainId(11155111);
        assertTrue(rules.typedDataHash(id) != before, "the rules contract rebuilt its separator");
        bytes32 digestNew = rules.typedDataHash(hx.delivery(id, _standingDelivery(o)));
        assertEq(ss.isValidSignature(digestOld, sd), NO, "the old digest is no longer approved");
        assertEq(ss.isValidSignature(digestNew, sd), NO, "nor the new one, under the old template signature");
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.deliver(t, _standingDelivery(o), sd);

        bytes memory ks2 = _offerSig(o, KEY_PK);
        bytes memory sd2 = _blob(STANDING_DELIVERY, o, ks2, f);
        assertEq(ss.isValidSignature(digestNew, sd2), YES);
        assertEq(ss.isValidSignature(digestOld, sd2), NO);
        rules.deliver(t, _standingDelivery(o), sd2);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered));
    }
}

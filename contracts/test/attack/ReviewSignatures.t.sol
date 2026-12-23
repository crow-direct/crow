// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {SignatureCheckerLib} from "solady/utils/SignatureCheckerLib.sol";

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {Base} from "../unit/Base.sol";

contract ReviewSignatureChecker {
    function check(address signer, bytes32 hash, bytes calldata sig) external view returns (bool) {
        return SignatureCheckerLib.isValidSignatureNowCalldata(signer, hash, sig);
    }
}

contract ReviewSignaturesTest is Base {
    function _copy(H.Decision memory m) internal pure returns (H.Decision memory) {
        return abi.decode(abi.encode(m), (H.Decision));
    }

    function test_sig_zeroAndPrecompileSigners_neverPass() public {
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
        assertTrue(c.check(vm.addr(OTHER_PK), digest, sigs[1]), "the key's own 65 bytes");
        assertTrue(c.check(vm.addr(OTHER_PK), digest, sigs[2]), "the key's own 64 bytes (EIP-2098)");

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
        rules.decide(t, m, _noDelivery(), "");
        m.signature = "";
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.decide(t, m, _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.FallbackJudging), "a precompile decided as fallback");
    }

    function test_sig_outOfRangeRoleOrOutcome_shareADigest_andNeverLand() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);

        H.Decision memory esc = _primary(t, id, H.OUTCOME_ESCALATE);
        bytes32 escDigest = hx.decision(id, adjudicator, t, esc);
        for (uint256 o = 3; o < 256; o += 21) {
            H.Decision memory a = _copy(esc);
            a.outcome = uint8(o);
            assertEq(hx.decision(id, adjudicator, t, a), escDigest, "outcome alias: same digest");
            vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
            rules.decide(t, a, _noDelivery(), "");
        }
        rules.decide(t, esc, _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Escalated), "the canonical escalate lands");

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
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded), "the canonical reject lands");
    }

    function test_sig_oneKeyInAllThreeAdjudicatorSlots_theRoleBindsEachDecision() public {
        H.Terms memory t = _terms();
        t.fallbackAdjudicator = adjudicator;
        t.appealAdjudicator = adjudicator;
        bytes32 id = _fund(t);
        _deliver(t, id);
        H.Decision memory asPrimary = _primary(t, id, H.OUTCOME_ACCEPT);

        vm.warp(t.timing.judgeBy);
        rules.triggerFallback(t);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, asPrimary, _noDelivery(), "");

        H.Decision memory f = _beaconDecision(id, H.ROLE_FALLBACK, H.OUTCOME_ACCEPT, uint64(t.timing.judgeBy));
        f.deliveryHash = rules.deliveryHashOf(id);
        for (uint8 other = 0; other < 3; other += 2) {
            H.Decision memory signedAs = _copy(f);
            signedAs.role = other;
            f.signature = _sign(ADJ_PK, hx.decision(id, adjudicator, t, signedAs));
            vm.expectRevert(IHoldbackRules.BadSignature.selector);
            rules.decide(t, f, _noDelivery(), "");
        }
        f.signature = _sign(ADJ_PK, hx.decision(id, adjudicator, t, f));
        rules.decide(t, f, _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released), "signed as fallback, it decides as fallback");
    }

    function test_sig_slotsAndTypesDoNotCross() public {
        H.Terms memory t = _terms();
        bytes32 id0 = hx.id(t);
        H.Acceptance memory acc = _acceptance(t, ADJ_PK);
        H.Agree memory ag = _agree(t, BUYER_PK);
        H.Funding memory fu = _erc3009(t, BUYER_PK);
        bytes memory buyerOverTerms = _sign(BUYER_PK, id0);
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.agreeAndFund(t, buyerOverTerms, acc, ag, fu);

        bytes32 id = _fund(t);
        (H.Delivery memory d, H.KeyProof memory k) = _deliver(t, id);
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
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "a crossed signature moved the deal");
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {CureBase} from "./Cure.t.sol";

contract CureGraceGuardsTest is CureBase {
    function _deal(uint64 grace) internal returns (H.Terms memory t, bytes32 id) {
        t = _terms();
        t.timing.rejectGraceSec = grace;
        id = _fund(t);
    }

    function _accept(bytes32 id, bytes32 dh, bool ar, uint64 exp) internal view returns (H.EarlyAccept memory e) {
        e = H.EarlyAccept(1, dh, ar, bytes32(0), exp, "");
        e.signature = _sign(BUYER_PK, hx.early(id, buyer, e));
    }

    function _settle(H.Terms memory t, bytes32 id, bytes32 dh, bool rk, bool ar, uint64 exp)
        internal
        view
        returns (H.Mutual memory m)
    {
        (m.hasDelivery, m.deliveryHash, m.releaseKey, m.afterReject, m.expiresAt) = (true, dh, rk, ar, exp);
        m.payouts = new H.Payout[](1);
        m.payouts[0] = H.Payout(seller, t.price);
        bytes32 h = hx.mutual(id, t.token, m);
        (m.buyerSignature, m.sellerSignature) = (_sign(BUYER_PK, h), _sign(SELLER_PK, h));
    }

    function test_theBuyersAccept_isRefusedAfterATakeoverAndAfterAnEscalation() public {
        for (uint256 i; i < 2; i++) {
            (H.Terms memory t, bytes32 id) = _deal(0);
            (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
            H.EarlyAccept memory e = _accept(id, hx.delivery(id, d), false, type(uint64).max);
            if (i == 0) {
                _escalate(t, id);
            } else {
                vm.warp(t.timing.judgeBy);
                rules.triggerFallback(t);
            }
            IHoldbackRules.Stage now_ = i == 0 ? IHoldbackRules.Stage.Escalated : IHoldbackRules.Stage.FallbackJudging;
            assertEq(uint8(_stage(id)), uint8(now_));
            vm.expectRevert(abi.encodeWithSelector(IHoldbackRules.WrongStage.selector, now_));
            rules.earlyAccept(t, e, d, "", k);
        }
    }

    function test_aGraceOfOneSecondHoldsThePrice() public {
        (H.Terms memory t, bytes32 id) = _deal(1);
        _deliver(t, id);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Rejected));
        assertEq(_held(t), PRICE);
        vm.warp(block.timestamp + 1);
        rules.triggerRefund(t);
    }

    function test_attack_inRejected_anAcceptOfTheReturnedDelivery() public {
        (H.Terms memory t, bytes32 id) = _deal(1 hours);
        (H.Delivery memory first, H.SealedKey memory k) = _deliver(t, id);
        _applyPrimaryCure(t, id);
        _redeliver(t, id, 1);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        H.EarlyAccept memory e = _accept(id, hx.delivery(id, first), true, type(uint64).max);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.earlyAccept(t, e, first, "", k);
    }

    function test_attack_inRejected_aSettlementForLateWork() public {
        (H.Terms memory t, bytes32 id) = _deal(2 days);
        _deliver(t, id);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        vm.warp(t.timing.deliverBy);
        (H.Delivery memory late, H.SealedKey memory k) = _redelivery(1);
        H.Mutual memory m = _settle(t, id, hx.delivery(id, late), true, true, type(uint64).max);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.mutualSettle(t, m, late, k);
    }

    function test_attack_aRedeliveryNeedsTheSellersSignature_onEveryPath() public {
        (H.Terms memory t, bytes32 id) = _deal(0);
        _deliver(t, id);
        _applyPrimaryCure(t, id);
        (H.Delivery memory d, H.SealedKey memory k) = _redelivery(1);
        bytes memory forged = _deliverySig(id, d, OTHER_PK);
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.deliver(t, d, forged);
        H.Decision memory a = _decision(H.ROLE_PRIMARY, H.OUTCOME_ACCEPT);
        a.deliveryHash = hx.delivery(id, d);
        a = _signDecision(t, id, a, adjudicator, ADJ_PK);
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.decide(t, a, d, forged);
        H.EarlyAccept memory e = _accept(id, hx.delivery(id, d), false, type(uint64).max);
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.earlyAccept(t, e, d, forged, k);
    }

    function test_inRejected_anExpiredAcceptIsRefused() public {
        (H.Terms memory t, bytes32 id) = _deal(1 hours);
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        bytes32 dh = hx.delivery(id, d);
        H.EarlyAccept memory e = _accept(id, dh, true, uint64(block.timestamp));
        vm.expectRevert(IHoldbackRules.MessageExpired.selector);
        rules.earlyAccept(t, e, d, "", k);
    }

    function test_inRejected_anExpiredSettlementIsRefused() public {
        (H.Terms memory t, bytes32 id) = _deal(1 hours);
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        H.Mutual memory m = _settle(t, id, hx.delivery(id, d), true, true, uint64(block.timestamp));
        vm.expectRevert(IHoldbackRules.MessageExpired.selector);
        rules.mutualSettle(t, m, d, k);
    }

    function test_attack_anOlderReturnedDeliveryNeverLandsAgain() public {
        (H.Terms memory t, bytes32 id) = _deal(0);
        (H.Delivery memory first,) = _deliver(t, id);
        _applyPrimaryCure(t, id);
        _redeliver(t, id, 1);
        _applyPrimaryCure(t, id);
        bytes memory sig = _deliverySig(id, first, SELLER_PK);
        vm.expectRevert(IHoldbackRules.DeliveryReturned.selector);
        rules.deliver(t, first, sig);
    }
}

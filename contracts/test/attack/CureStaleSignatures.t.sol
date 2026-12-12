// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AuthCaptureEscrow} from "commerce-payments/AuthCaptureEscrow.sol";

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {CureBase} from "../unit/Cure.t.sol";

contract CureStaleSignaturesAttack is CureBase {
    function _settlement(H.Terms memory t, bytes32 id, bytes32 dh, address to)
        internal
        view
        returns (H.Mutual memory m)
    {
        m.hasDelivery = dh != bytes32(0);
        m.deliveryHash = dh;
        m.payouts = new H.Payout[](1);
        m.payouts[0] = H.Payout(to, PRICE);
        m.expiresAt = t.timing.fallbackBy;
        bytes32 h = hx.mutual(id, t.token, m);
        m.buyerSignature = _sign(BUYER_PK, h);
        m.sellerSignature = _sign(SELLER_PK, h);
    }

    function _noKey() internal pure returns (H.SealedKey memory k) {}

    function test_aReturnDoesNotReviveAPreDeliverySettlement_soTheBuyerAloneCannotEndTheCure() public {
        (H.Terms memory t, bytes32 id) = _funded();
        H.Mutual memory cancel = _settlement(t, id, bytes32(0), buyer);
        _deliver(t, id);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.mutualSettle(t, cancel, _noDelivery(), _noKey());

        _applyPrimaryCure(t, id);
        vm.prank(buyer);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.mutualSettle(t, cancel, _noDelivery(), _noKey());
        _redeliver(t, id, 1);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered));
    }

    function test_aReturnDoesNotReviveASettlementOnAnEarlierDelivery_soTheSellerAloneIsNotPaid() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d1,) = _deliver(t, id);
        H.Mutual memory onD1 = _settlement(t, id, hx.delivery(id, d1), seller);
        _applyPrimaryCure(t, id);
        _redeliver(t, id, 1);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.mutualSettle(t, onD1, d1, _noKey());

        _applyPrimaryCure(t, id);
        vm.prank(seller);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.mutualSettle(t, onD1, d1, _noKey());
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held));
    }

    function test_aSellerSignedDraftMayLandInPlaceOfTheCure_asBeforeAFirstDelivery() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory draft,) = _redelivery(9);
        bytes memory draftSig = _deliverySig(id, draft, SELLER_PK);
        _deliver(t, id);
        _applyPrimaryCure(t, id);

        vm.prank(buyer);
        rules.deliver(t, draft, draftSig);

        (H.Delivery memory cured,) = _redelivery(1);
        bytes memory sig = _deliverySig(id, cured, SELLER_PK);
        vm.expectRevert(abi.encodeWithSelector(IHoldbackRules.WrongStage.selector, IHoldbackRules.Stage.Delivered));
        rules.deliver(t, cured, sig);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded));
    }

    function test_held_returnedDelivery_afterEscrowExpiry_endsByTheReclaim() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        _applyPrimaryCure(t, id);
        AuthCaptureEscrow.PaymentInfo memory pi = _pi(t);
        vm.warp(pi.authorizationExpiry);
        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        vm.expectRevert();
        rules.earlyAccept(t, e, d, "", k);
        vm.prank(buyer);
        escrow.reclaim(pi);
        rules.reclaim(t);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded));
    }
}

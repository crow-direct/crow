// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {ReviewStageBase} from "./ReviewStageBase.sol";

contract ReviewStagePairsTest is ReviewStageBase {
    function test_issue_stg1_inHeld_aSecondSignedDeliveryPostedFirst_voidsEveryKeyBearingCallForTheFirst() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d1, H.SealedKey memory k) = _delivery();
        (H.Delivery memory d2,) = _redelivery(7);
        bytes memory s1 = _deliverySig(id, d1, SELLER_PK);
        bytes memory s2 = _deliverySig(id, d2, SELLER_PK);
        H.Decision memory accept = _primary(t, id, H.OUTCOME_ACCEPT);
        H.EarlyAccept memory ea = _early(t, id, BUYER_PK);
        H.Mutual memory ms = _mutual(t, id, hx.delivery(id, d1), true, true, false, PRICE);
        uint256 b0 = usdc.balanceOf(buyer);
        uint256 s0 = usdc.balanceOf(seller);
        uint256 a0 = usdc.balanceOf(adjudicator);

        uint256 snap = vm.snapshotState();
        rules.decide(t, accept, d1, s1);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released), "the primary's carried accept of D1 lands");
        assertEq(usdc.balanceOf(seller), s0 + PRICE, "the carried accept pays the seller");
        assertEq(usdc.balanceOf(adjudicator), a0 + FEE, "the carried accept pays the primary");
        vm.revertToState(snap);
        rules.earlyAccept(t, ea, d1, s1, k);
        assertEq(usdc.balanceOf(seller), s0 + PRICE, "the buyer's carried accept of D1 pays the seller");
        assertEq(usdc.balanceOf(buyer), b0 + FEE, "the buyer's carried accept returns the fee");
        vm.revertToState(snap);
        rules.mutualSettle(t, ms, d1, k);
        assertEq(usdc.balanceOf(seller), s0 + PRICE, "the settlement that names D1 pays the seller");
        vm.revertToState(snap);

        vm.prank(buyer);
        rules.deliver(t, d2, s2);
        assertEq(
            uint8(_stage(id)),
            uint8(IHoldbackRules.Stage.Delivered),
            "the buyer posts D2, the seller's signed draft, first"
        );
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, accept, d1, s1);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.earlyAccept(t, ea, d1, s1, k);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.mutualSettle(t, ms, d1, k);
        vm.expectRevert(_wrong(IHoldbackRules.Stage.Delivered));
        rules.deliver(t, d1, s1);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded), "the primary judges the draft");
        assertEq(usdc.balanceOf(buyer), b0 + PRICE, "the buyer has the price back and read D1's key in calldata");
        assertEq(usdc.balanceOf(seller), s0, "the seller is unpaid");
    }

    function test_issue_stg2_inHeld_aPostedDeliveryVoidsASettlementWithoutDelivery() public {
        (H.Terms memory t, bytes32 id) = _funded();
        H.Mutual memory refundAll = _mutual(t, id, bytes32(0), false, false, false, 0);
        uint256 b0 = usdc.balanceOf(buyer);

        uint256 snap = vm.snapshotState();
        rules.mutualSettle(t, refundAll, _noDelivery(), _noProof());
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Settled), "the settlement without a delivery lands");
        assertEq(usdc.balanceOf(buyer), b0 + PRICE + FEE, "the settlement returns the whole hold");
        vm.revertToState(snap);

        (H.Delivery memory d,) = _delivery();
        bytes memory sig = _deliverySig(id, d, SELLER_PK);
        vm.prank(seller);
        rules.deliver(t, d, sig);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.mutualSettle(t, refundAll, _noDelivery(), _noProof());
        assertEq(
            uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "one signer ended the settlement both signed"
        );
        assertEq(usdc.balanceOf(buyer), b0, "nothing came back");
    }

    function test_issue_stg3_inHeld_aSignedCancelLandsAheadOfAKeyBearingSettlement_andTheKeyIsPublic() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d1, H.SealedKey memory k) = _delivery();
        H.Mutual memory ms = _mutual(t, id, hx.delivery(id, d1), true, true, false, PRICE);
        H.Cancel memory c = _sellerCancel(t, id);
        uint256 b0 = usdc.balanceOf(buyer);
        uint256 s0 = usdc.balanceOf(seller);

        uint256 snap = vm.snapshotState();
        rules.mutualSettle(t, ms, d1, k);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Settled), "the key-bearing settlement lands");
        assertEq(usdc.balanceOf(seller), s0 + PRICE, "the settlement pays the seller");
        vm.revertToState(snap);

        vm.prank(buyer);
        rules.cancel(t, c);
        vm.expectRevert(_wrong(IHoldbackRules.Stage.Refunded));
        rules.mutualSettle(t, ms, d1, k);
        assertEq(usdc.balanceOf(buyer), b0 + PRICE + FEE, "the cancel returns the whole hold");
        assertEq(usdc.balanceOf(seller), s0, "the seller is unpaid and the key is in the settlement's calldata");
    }

    function test_issue_stg4_inHeld_ofACancelAndACarriedCure_theFirstToLandEndsTheOther() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d1,) = _delivery();
        bytes memory s1 = _deliverySig(id, d1, SELLER_PK);
        H.Decision memory cure = _primaryCure(t, id);
        H.Cancel memory c = _sellerCancel(t, id);

        uint256 snap = vm.snapshotState();
        rules.decide(t, cure, d1, s1);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "the carried cure lands and the deal stays Held");
        vm.expectRevert(IHoldbackRules.DeliveryPosted.selector);
        rules.cancel(t, c);
        vm.revertToState(snap);

        rules.cancel(t, c);
        vm.expectRevert(_wrong(IHoldbackRules.Stage.Refunded));
        rules.decide(t, cure, d1, s1);
    }

    function test_issue_stg5_inRejected_ofAnAcceptAndASettlementAfterTheReject_theFirstToLandEndsTheOther() public {
        (H.Terms memory t, bytes32 id, H.Delivery memory d, H.SealedKey memory k) = _rejected(GRACE);
        H.EarlyAccept memory ea = _early(t, id, BUYER_PK);
        H.Mutual memory half = _mutual(t, id, rules.deliveryHashOf(id), true, false, true, PRICE / 2);
        uint256 s0 = usdc.balanceOf(seller);

        uint256 snap = vm.snapshotState();
        rules.earlyAccept(t, ea, d, "", k);
        assertEq(usdc.balanceOf(seller), s0 + PRICE, "the accept after the reject pays the price");
        vm.expectRevert(_wrong(IHoldbackRules.Stage.Released));
        rules.mutualSettle(t, half, d, _noProof());
        vm.revertToState(snap);

        rules.mutualSettle(t, half, d, _noProof());
        assertEq(usdc.balanceOf(seller), s0 + PRICE / 2, "the settlement after the reject pays half");
        vm.expectRevert(_wrong(IHoldbackRules.Stage.Settled));
        rules.earlyAccept(t, ea, d, "", k);
    }
}

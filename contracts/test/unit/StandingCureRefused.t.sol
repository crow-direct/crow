// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {IHoldbackStandingSeller as IS} from "../../src/IHoldbackStandingSeller.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {StandingSellerBase} from "./StandingSellerBase.sol";

contract StandingCureRefusedTest is StandingSellerBase {
    function _cure(H.Terms memory t, bytes32 id, bytes32 dh) internal view returns (H.Decision memory m) {
        m = _decision(H.ROLE_PRIMARY, H.OUTCOME_CURE);
        m.seed = bytes32(0);
        m.judgmentRecordHash = keccak256("defect");
        m.expiresAt = t.timing.deliverBy;
        m.deliveryHash = dh;
        m = _signDecision(t, id, m, adjudicator, ADJ_PK);
    }

    function _take1() internal returns (H.Terms memory t, bytes32 id, H.Delivery memory d, bytes memory standingBlob) {
        IS.StandingOffer memory o = _offer();
        bytes memory sig = _offerSig(o, KEY_PK);
        IS.Fill memory f = _fill(1);
        (t, id) = _take(o, sig, f);
        d = _standingDelivery(o);
        standingBlob = _blob(STANDING_DELIVERY, o, sig, f);
        assertEq(t.releaseHash, H.RELEASE_ON_DECISION, "a template with a standing delivery releases on the decision");
        assertEq(d.buyerSealedKeyHash, bytes32(0), "a standing delivery commits no buyer key");
    }

    function test_thePrimaryCannotReturnAPostedStandingDeliveryForCure() public {
        (H.Terms memory t, bytes32 id, H.Delivery memory d, bytes memory blob) = _take1();
        rules.deliver(t, d, blob);
        bytes32 dh = hx.delivery(id, d);
        H.Decision memory cure = _cure(t, id, dh);

        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, cure, _noDelivery(), "");

        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "the take stays Delivered");
        assertFalse(rules.returnedOf(id, dh), "the standing delivery is not marked returned");
        assertEq(rules.curesOf(id), 0, "no cure is counted");
    }

    function test_thePrimaryCannotCarryAStandingDeliveryWithACure() public {
        (H.Terms memory t, bytes32 id, H.Delivery memory d, bytes memory blob) = _take1();
        H.Decision memory cure = _cure(t, id, hx.delivery(id, d));

        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, cure, d, blob);

        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "the take stays Held");
        assertEq(rules.deliveryHashOf(id), bytes32(0), "no delivery is posted");
        rules.deliver(t, d, blob);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "the standing delivery still lands");
    }

    function test_afterTheRefusedCure_anAcceptPaysTheSellerAndARejectRefundsTheBuyer() public {
        (H.Terms memory t, bytes32 id, H.Delivery memory d, bytes memory blob) = _take1();
        rules.deliver(t, d, blob);
        H.Decision memory cure = _cure(t, id, hx.delivery(id, d));
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, cure, _noDelivery(), "");
        uint256 buyerBefore = usdc.balanceOf(buyer);

        uint256 delivered = vm.snapshotState();
        rules.decide(t, _primary(t, id, H.OUTCOME_ACCEPT), d, "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released), "the accept lands");
        assertEq(usdc.balanceOf(payout), PRICE, "the accept pays the payout address the price");
        assertEq(usdc.balanceOf(adjudicator), FEE, "the accept pays the primary its fee");
        vm.revertToState(delivered);

        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded), "the reject lands");
        assertEq(usdc.balanceOf(buyer), buyerBefore + PRICE, "the reject returns the price");
        assertEq(usdc.balanceOf(payout), 0, "the reject pays the seller nothing");
        assertEq(usdc.balanceOf(adjudicator), FEE, "the reject pays the primary its fee");
    }

    function test_aCureStillReturnsADeliveryOnADealThatReleasesOnDecisionAndKey() public {
        (H.Terms memory t, bytes32 id) = _funded();
        assertEq(t.releaseHash, H.RELEASE_ON_DECISION_AND_KEY);
        (H.Delivery memory d,) = _deliver(t, id);
        bytes32 dh = hx.delivery(id, d);

        rules.decide(t, _cure(t, id, dh), _noDelivery(), "");

        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "the deal returns to Held");
        assertTrue(rules.returnedOf(id, dh), "the delivery is marked returned");
        assertEq(rules.curesOf(id), 1, "one cure is counted");
        d.submittedAt += 1;
        rules.deliver(t, d, _deliverySig(id, d, SELLER_PK));
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "the seller delivers again");
    }

    function _ordinaryOnDecision(bool commits)
        internal
        returns (H.Terms memory t, bytes32 id, H.Delivery memory d, bytes memory sig)
    {
        t = _terms();
        t.releaseHash = H.RELEASE_ON_DECISION;
        id = _fund(t);
        (d,) = _delivery();
        if (!commits) d.buyerSealedKeyHash = bytes32(0);
        sig = _deliverySig(id, d, SELLER_PK);
        assertEq(t.seller, seller, "the seller is an ordinary key, not a seller contract");
    }

    function test_anOrdinarySellersPostedDelivery_isNotReturnedForCure_whereTheTermsReleaseOnTheDecision() public {
        uint256 start = vm.snapshotState();
        for (uint256 i; i < 2; ++i) {
            (H.Terms memory t, bytes32 id, H.Delivery memory d, bytes memory sig) = _ordinaryOnDecision(i == 0);
            rules.deliver(t, d, sig);
            bytes32 dh = hx.delivery(id, d);
            H.Decision memory cure = _cure(t, id, dh);

            vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
            rules.decide(t, cure, _noDelivery(), "");

            assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "the deal stays Delivered");
            assertFalse(rules.returnedOf(id, dh), "the delivery is not marked returned");
            assertEq(rules.curesOf(id), 0, "no cure is counted");
            vm.revertToState(start);
        }
    }

    function test_anOrdinarySellersDelivery_isNotCarriedWithACure_whereTheTermsReleaseOnTheDecision() public {
        uint256 start = vm.snapshotState();
        for (uint256 i; i < 2; ++i) {
            (H.Terms memory t, bytes32 id, H.Delivery memory d, bytes memory sig) = _ordinaryOnDecision(i == 0);
            H.Decision memory cure = _cure(t, id, hx.delivery(id, d));

            vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
            rules.decide(t, cure, d, sig);

            assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "the deal stays Held");
            assertEq(rules.deliveryHashOf(id), bytes32(0), "no delivery is posted");
            rules.deliver(t, d, sig);
            assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "the seller's delivery still lands");
            vm.revertToState(start);
        }
    }

    function test_whereACureIsRefused_theDefectEndsInAReject_whichPaysThePrimaryItsFee_andACurePaysNobody() public {
        uint256 start = vm.snapshotState();
        uint256 buyerFunded;
        uint256 sellerBefore = usdc.balanceOf(seller);
        uint256 primaryBefore = usdc.balanceOf(adjudicator);

        {
            (H.Terms memory t, bytes32 id, H.Delivery memory d, bytes memory sig) = _ordinaryOnDecision(true);
            buyerFunded = usdc.balanceOf(buyer);
            rules.deliver(t, d, sig);
            H.Decision memory cure = _cure(t, id, hx.delivery(id, d));
            vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
            rules.decide(t, cure, _noDelivery(), "");
            rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
            assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded), "the reject closes the deal");
            assertEq(usdc.balanceOf(adjudicator), primaryBefore + FEE, "the reject pays the primary its fee");
            assertEq(usdc.balanceOf(buyer), buyerFunded + PRICE, "the buyer has the price back and not the fee");
            assertEq(usdc.balanceOf(seller), sellerBefore, "the seller is paid nothing");
        }
        vm.revertToState(start);

        {
            (H.Terms memory t, bytes32 id) = _funded();
            assertEq(t.releaseHash, H.RELEASE_ON_DECISION_AND_KEY);
            buyerFunded = usdc.balanceOf(buyer);
            (H.Delivery memory d,) = _deliver(t, id);
            rules.decide(t, _cure(t, id, hx.delivery(id, d)), _noDelivery(), "");
            assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "the cure returns the deal to Held");
            assertEq(usdc.balanceOf(adjudicator), primaryBefore, "the cure pays the primary nothing");
            assertEq(usdc.balanceOf(buyer), buyerFunded, "the cure moves nothing to the buyer");
            assertEq(usdc.balanceOf(seller), sellerBefore, "the cure pays the seller nothing");
        }
    }
}

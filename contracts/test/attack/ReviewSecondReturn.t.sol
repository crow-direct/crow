// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {CureBase} from "../unit/Cure.t.sol";

contract ReviewSecondReturnTest is CureBase {
    function _returned() internal returns (H.Terms memory t, bytes32 id, bytes memory accept) {
        (t, id) = _funded();
        (H.Delivery memory d1, H.SealedKey memory k) = _deliver(t, id);
        bytes32 dh1 = hx.delivery(id, d1);
        _applyPrimaryCure(t, id);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "the return for cure leaves the deal Held");
        assertEq(rules.deliveryHashOf(id), dh1, "the returned delivery D1 stays posted");
        assertTrue(rules.returnedOf(id, dh1), "D1 is marked returned");
        accept = abi.encodeCall(rules.earlyAccept, (t, _early(t, id, BUYER_PK), d1, "", k));
    }

    function _second(bytes32 id) internal view returns (H.Delivery memory d2, bytes memory sig, bytes32 dh2) {
        (d2,) = _redelivery(1);
        sig = _deliverySig(id, d2, SELLER_PK);
        dh2 = hx.delivery(id, d2);
    }

    function _land(bytes memory data) internal returns (bool ok, bytes memory why) {
        (ok, why) = address(rules).call(data);
    }

    function _acceptPaysTheSeller(H.Terms memory t, bytes32 id, bytes memory accept) internal {
        uint256[4] memory before = _balances(t);
        (bool ok,) = _land(accept);
        assertTrue(ok, "the buyer's accept of D1 lands before deliverBy");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released), "the accept releases the deal");
        uint256[4] memory paid = _balances(t);
        assertEq(paid[1], before[1] + PRICE, "the accept pays the seller the price");
        assertEq(paid[0], before[0] + FEE, "the accept returns the fee to the buyer");
        assertEq(paid[2], before[2], "the accept pays the primary nothing");
        assertEq(paid[3], 0, "nothing stays held");
    }

    function _acceptLandsNothing(H.Terms memory t, bytes32 id, bytes memory accept, bytes4 err, IHoldbackRules.Stage s)
        internal
    {
        uint256[4] memory before = _balances(t);
        (bool ok, bytes memory why) = _land(accept);
        assertFalse(ok, "the accept of D1 is refused once another delivery replaced D1");
        assertEq(why, abi.encodePacked(err), "the error of the refused accept");
        assertEq(uint8(_stage(id)), uint8(s), "the refused accept leaves the stage");
        uint256[4] memory later = _balances(t);
        for (uint256 i; i < 4; i++) {
            assertEq(later[i], before[i], "the refused accept moves no money");
        }
        assertEq(later[3], PRICE + FEE, "the whole hold stays held");
    }

    function test_afterAReturnForCure_theAcceptOfTheReturnedDeliveryPaysTheSeller() public {
        (H.Terms memory t, bytes32 id, bytes memory accept) = _returned();
        _acceptPaysTheSeller(t, id, accept);
    }

    function test_issue_cx2_aSecondReturnThatCarriesAnotherDeliveryLandsFirst_andTheAcceptRevertsWithNothingPaid()
        public
    {
        (H.Terms memory t, bytes32 id, bytes memory accept) = _returned();
        (H.Delivery memory d2, bytes memory sig, bytes32 dh2) = _second(id);
        H.Decision memory secondReturn = _cure(t, H.ROLE_PRIMARY);
        secondReturn.deliveryHash = dh2;
        secondReturn = _signDecision(t, id, secondReturn, adjudicator, ADJ_PK);

        uint256 returned = vm.snapshotState();
        _acceptPaysTheSeller(t, id, accept);
        vm.revertToState(returned);

        rules.decide(t, secondReturn, d2, sig);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "the second return leaves the deal Held");
        assertEq(rules.deliveryHashOf(id), dh2, "the second return posts D2 in place of D1");
        assertTrue(rules.returnedOf(id, dh2), "D2 is marked returned");
        assertEq(rules.curesOf(id), 2, "two cures are counted");
        _acceptLandsNothing(t, id, accept, IHoldbackRules.DeliveryReturned.selector, IHoldbackRules.Stage.Held);
    }

    function test_issue_cx2_aSecondDeliveryLandsFirst_andTheAcceptRevertsWithNothingPaid() public {
        (H.Terms memory t, bytes32 id, bytes memory accept) = _returned();
        (H.Delivery memory d2, bytes memory sig, bytes32 dh2) = _second(id);

        uint256 returned = vm.snapshotState();
        _acceptPaysTheSeller(t, id, accept);
        vm.revertToState(returned);

        vm.prank(seller);
        rules.deliver(t, d2, sig);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "the redelivery lands");
        assertEq(rules.deliveryHashOf(id), dh2, "the redelivery posts D2 in place of D1");
        _acceptLandsNothing(t, id, accept, IHoldbackRules.InvalidMessage.selector, IHoldbackRules.Stage.Delivered);
    }
}

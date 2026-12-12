// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {CureBase} from "../unit/Cure.t.sol";

contract ReturnedAcceptRaceTest is CureBase {
    function _returned() internal returns (H.Terms memory t, bytes32 id, bytes memory accept) {
        (t, id) = _funded();
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        _applyPrimaryCure(t, id);
        accept = abi.encodeCall(rules.earlyAccept, (t, _early(t, id, BUYER_PK), d, "", k));
    }

    function _land(bytes memory data) internal returns (bool ok, bytes memory why) {
        (ok, why) = address(rules).call(data);
    }

    function test_attack_theBuyerReadsTheKeyInItsAccept_andReclaimsFirst() public {
        (H.Terms memory t,, bytes memory accept) = _returned();
        vm.warp(t.timing.deliverBy);
        uint256 atDeadline = vm.snapshotState();
        (bool ok, bytes memory why) = _land(accept);
        assertFalse(ok, "the accept shows the key in a block where the hold can be reclaimed");
        assertEq(why, abi.encodePacked(IHoldbackRules.DeadlinePassed.selector));
        vm.revertToState(atDeadline);
        uint256 before = usdc.balanceOf(t.buyerPaymentAddress);
        rules.reclaim(t);
        assertEq(usdc.balanceOf(t.buyerPaymentAddress), before + PRICE + FEE);
    }

    function test_theLastSecondBeforeDeliverBy_takesTheAcceptAndNoReclaim() public {
        (H.Terms memory t, bytes32 id, bytes memory accept) = _returned();
        vm.warp(t.timing.deliverBy - 1);
        vm.expectRevert(IHoldbackRules.TooEarly.selector);
        rules.reclaim(t);
        uint256 before = usdc.balanceOf(seller);
        (bool ok,) = _land(accept);
        assertTrue(ok);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
        assertEq(usdc.balanceOf(seller), before + PRICE);
    }

    function testFuzz_noBlockTakesBothTheAcceptAndTheReclaim(uint256 at) public {
        (H.Terms memory t,, bytes memory accept) = _returned();
        vm.warp(bound(at, block.timestamp, uint256(t.timing.deliverBy) + 365 days));
        uint256 here = vm.snapshotState();
        (bool accepted,) = _land(accept);
        vm.revertToState(here);
        (bool reclaimed,) = _land(abi.encodeCall(rules.reclaim, (t)));
        assertTrue(accepted != reclaimed, "exactly one is open");
    }
}

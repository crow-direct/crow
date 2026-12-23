// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {CureBase} from "../unit/Cure.t.sol";

contract ReviewHeldBackCureTest is CureBase {
    bytes32 internal constant OTHER_SEED = keccak256("another seed");

    function _seedsShown() internal returns (uint256 n, bytes32 seed) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter == address(rules) && logs[i].topics[0] == IHoldbackRules.Decided.selector) {
                n++;
                (,,, seed) = abi.decode(logs[i].data, (uint8, uint8, bytes32, bytes32));
            }
        }
    }

    function _withSeed(H.Terms memory t, bytes32 id, uint8 outcome, bytes32 seed)
        internal
        view
        returns (H.Decision memory m)
    {
        m = _decision(H.ROLE_PRIMARY, outcome);
        m.seed = seed;
        m = _signDecision(t, id, m, adjudicator, ADJ_PK);
    }

    function _inTheOtherOrder(
        H.Terms memory t,
        bytes32 id,
        H.Decision memory heldBack,
        H.Decision memory revealing,
        IHoldbackRules.Stage lands,
        bytes memory cureReverts
    ) internal {
        uint256 sent = vm.snapshotState();
        vm.recordLogs();
        rules.decide(t, revealing, _noDelivery(), "");
        (uint256 n, bytes32 shown) = _seedsShown();
        assertEq(n, 1, "in the other order the seed-revealing decision lands");
        assertEq(shown, SEED, "and its event shows the seed");
        assertEq(uint8(_stage(id)), uint8(lands), "the stage the seed-revealing decision leaves");
        vm.expectRevert(cureReverts);
        rules.decide(t, heldBack, _noDelivery(), "");
        vm.revertToState(sent);
    }

    function _theCureLandsFirst(H.Terms memory t, bytes32 id, H.Decision memory heldBack, bytes32 dh1) internal {
        uint256[4] memory before = _balances(t);
        vm.recordLogs();
        vm.prank(seller);
        rules.decide(t, heldBack, _noDelivery(), "");
        (uint256 n, bytes32 shown) = _seedsShown();
        assertEq(n, 1, "the held-back return for cure lands ahead of the seed-revealing decision");
        assertEq(shown, bytes32(0), "the return's own event shows no seed");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "the return leaves the deal Held");
        assertTrue(rules.returnedOf(id, dh1), "D1 is marked returned");
        assertEq(rules.curesOf(id), 1, "one return is counted");
        uint256[4] memory later = _balances(t);
        for (uint256 i; i < 4; i++) {
            assertEq(later[i], before[i], "the return moves no money");
        }
        assertEq(later[3], PRICE + FEE, "the whole hold stays held");
    }

    function _theRevealingDecisionReverts(
        H.Terms memory t,
        bytes32 id,
        H.Decision memory revealing,
        H.Delivery memory d1,
        bytes memory s1
    ) internal {
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, revealing, _noDelivery(), "");
        vm.expectRevert(IHoldbackRules.DeliveryReturned.selector);
        rules.decide(t, revealing, d1, s1);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "the reverted decision leaves the deal Held");
        assertEq(_held(t), PRICE + FEE, "the reverted decision pays nothing");
        assertEq(usdc.balanceOf(adjudicator), 0, "the primary has no fee");
        assertEq(revealing.seed, SEED, "yet the reverted decision's calldata holds the seed");
    }

    function _theNextDeliveryIsJudgedWithTheSameSeed(H.Terms memory t, bytes32 id, bytes32 known, uint144 tag)
        internal
    {
        (H.Delivery memory d2,) = _redelivery(1);
        bytes memory s2 = _deliverySig(id, d2, SELLER_PK);
        bytes32 dh2 = hx.delivery(id, d2);
        vm.prank(seller);
        rules.deliver(t, d2, s2);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "the seller posts D2 before deliverBy");
        assertEq(rules.deliveryHashOf(id), dh2, "D2 is the posted delivery");
        assertEq(rules.dealOf(id).seedTag, tag, "the deal's seed tag is the one fixed at funding");

        uint8[3] memory outcomes = [H.OUTCOME_ACCEPT, H.OUTCOME_REJECT, H.OUTCOME_ESCALATE];
        bytes32[2] memory seeds = [OTHER_SEED, bytes32(0)];
        for (uint256 i; i < 3; i++) {
            for (uint256 j; j < 2; j++) {
                H.Decision memory other = _withSeed(t, id, outcomes[i], seeds[j]);
                vm.expectRevert(IHoldbackRules.BadSeed.selector);
                rules.decide(t, other, d2, "");
            }
        }

        H.Decision memory same = _withSeed(t, id, H.OUTCOME_ACCEPT, known);
        uint256 sellerBefore = usdc.balanceOf(seller);
        vm.recordLogs();
        rules.decide(t, same, d2, "");
        (uint256 n, bytes32 shown) = _seedsShown();
        assertEq(n, 1, "the primary's decision on D2 lands with the seed that was already public");
        assertEq(shown, known, "D2 is judged with the seed the reverted decision's calldata held");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released), "the accept of D2 releases the deal");
        assertEq(usdc.balanceOf(seller), sellerBefore + PRICE, "the accept of D2 pays the seller the price");
        assertEq(usdc.balanceOf(adjudicator), FEE, "and the primary its fee");
    }

    function _aHeldBackCureLandsAheadOf(uint8 outcome, IHoldbackRules.Stage lands, bytes memory cureReverts) internal {
        (H.Terms memory t, bytes32 id) = _funded();
        uint144 tag = rules.dealOf(id).seedTag;
        (H.Delivery memory d1,) = _deliver(t, id);
        bytes32 dh1 = hx.delivery(id, d1);
        bytes memory s1 = _deliverySig(id, d1, SELLER_PK);
        H.Decision memory heldBack = _primaryCure(t, id);
        assertEq(heldBack.seed, bytes32(0), "the return for cure the primary signs holds no seed");
        assertEq(heldBack.deliveryHash, dh1, "the return names D1");

        vm.warp(t.timing.deliverBy - 1 hours);
        H.Decision memory revealing = _primary(t, id, outcome);
        assertEq(revealing.deliveryHash, dh1, "the later decision names D1 too");
        assertEq(
            H.seedTag(keccak256(abi.encodePacked(revealing.seed)), id),
            tag,
            "the later decision's calldata holds the preimage of the primary's seed commitment"
        );

        _inTheOtherOrder(t, id, heldBack, revealing, lands, cureReverts);
        _theCureLandsFirst(t, id, heldBack, dh1);
        _theRevealingDecisionReverts(t, id, revealing, d1, s1);
        _theNextDeliveryIsJudgedWithTheSameSeed(t, id, revealing.seed, tag);
    }

    function test_issue_aHeldBackCureLandsAheadOfASeedRevealingDecision_andTheNextDeliveryIsJudgedWithAKnownSeed()
        public
    {
        _aHeldBackCureLandsAheadOf(
            H.OUTCOME_REJECT,
            IHoldbackRules.Stage.Refunded,
            abi.encodeWithSelector(IHoldbackRules.WrongStage.selector, IHoldbackRules.Stage.Refunded)
        );
    }

    function test_issue_aHeldBackCureLandsAheadOfASeedRevealingEscalation_andTheNextDeliveryIsJudgedWithAKnownSeed()
        public
    {
        _aHeldBackCureLandsAheadOf(
            H.OUTCOME_ESCALATE, IHoldbackRules.Stage.Escalated, abi.encodePacked(IHoldbackRules.InvalidMessage.selector)
        );
    }
}

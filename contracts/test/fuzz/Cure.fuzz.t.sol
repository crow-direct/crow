// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {CureBase} from "../unit/Cure.t.sol";

/// crow#982, ADR-0062: fuzzed cure counts and times. A cure lands exactly while `now < deliverBy`, never moves money
/// or a deadline, and never shares an instant with the reclaim: one splits time at `deliverBy` as the other does.
contract CureFuzzTest is CureBase {
    function testFuzz_cures_countEachReturn_andMoveNoMoneyOrDeadline(uint8 rawN, uint256 timeSeed) public {
        uint256 n = bound(rawN, 1, 24);
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        uint256[4] memory before = _balances(t);
        uint256 span = t.timing.deliverBy - block.timestamp - 1;
        for (uint256 i = 1; i <= n; i++) {
            uint256 at = block.timestamp + bound(uint256(keccak256(abi.encode(timeSeed, i))), 0, span / (2 * n));
            vm.warp(at);
            _applyPrimaryCure(t, id);
            _redeliver(t, id, i);
        }
        assertEq(rules.curesOf(id), n, "every return counted");
        uint256[4] memory afterCures = _balances(t);
        for (uint256 k; k < 4; k++) {
            assertEq(afterCures[k], before[k], "a cure moved money");
        }
        vm.warp(t.timing.judgeBy - 1);
        rules.decide(t, _primary(t, id, H.OUTCOME_ACCEPT), _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released), "judgeBy did not move");
        assertEq(usdc.balanceOf(adjudicator), FEE, "the fee is paid once");
    }

    function testFuzz_cure_landsExactlyBeforeDeliverBy(uint64 rawOffset, bool late) public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        uint256 maxEarly = t.timing.deliverBy - block.timestamp;
        uint256 offset = bound(rawOffset, late ? 0 : 1, late ? t.timing.judgeBy - t.timing.deliverBy - 1 : maxEarly);
        uint256 at = late ? t.timing.deliverBy + offset : t.timing.deliverBy - offset;
        H.Decision memory m = _cure(t, H.ROLE_PRIMARY);
        m = _signDecision(t, id, m, adjudicator, ADJ_PK);
        vm.warp(at);
        if (late) {
            vm.expectRevert(at >= m.expiresAt ? IHoldbackRules.MessageExpired.selector : IHoldbackRules.DeadlinePassed.selector);
        }
        rules.decide(t, m, _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(late ? IHoldbackRules.Stage.Delivered : IHoldbackRules.Stage.Held));
    }

    /// The race with the reclaim: at any instant, a deal returned for cure is either still curable (the seller may
    /// redeliver) or reclaimable, never both and never neither.
    function testFuzz_redeliveryAndReclaim_splitTimeAtDeliverBy(uint64 rawAt) public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        _applyPrimaryCure(t, id);
        uint256 at = bound(rawAt, block.timestamp, t.timing.fallbackBy);
        vm.warp(at);
        (H.Delivery memory d2,) = _redelivery(1);
        bytes memory sig = _deliverySig(id, d2, SELLER_PK);
        uint256 snap = vm.snapshotState();
        (bool redelivered,) = address(rules).call(abi.encodeCall(rules.deliver, (t, d2, sig)));
        vm.revertToState(snap);
        (bool reclaimed,) = address(rules).call(abi.encodeCall(rules.reclaim, (t)));
        assertTrue(redelivered != reclaimed, "exactly one of redelivery and reclaim applies");
        assertEq(redelivered, at < t.timing.deliverBy);
    }

    /// The race with the decision: a cure and a reject from the same adjudicator split time at deliverBy too, so a
    /// defect found just before it is returned, and one found from it is rejected.
    function testFuzz_cureOrReject_neverBothAtOneInstant(uint64 rawAt) public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        uint256 at = bound(rawAt, block.timestamp, t.timing.judgeBy - 1);
        H.Decision memory c = _cure(t, H.ROLE_PRIMARY);
        c.expiresAt = type(uint64).max;
        c = _signDecision(t, id, c, adjudicator, ADJ_PK);
        vm.warp(at);
        (bool cured,) = address(rules).call(abi.encodeCall(rules.decide, (t, c, _noDelivery(), "")));
        assertEq(cured, false, "a cure expiring after deliverBy never lands");
        c = _cure(t, H.ROLE_PRIMARY);
        c = _signDecision(t, id, c, adjudicator, ADJ_PK);
        (cured,) = address(rules).call(abi.encodeCall(rules.decide, (t, c, _noDelivery(), "")));
        assertEq(cured, at < t.timing.deliverBy);
    }

    /// The buyer may take the returned delivery at any time while the deal stays in Held; once the reclaim lands,
    /// it cannot.
    function testFuzz_buyerAcceptOfTheReturnedDelivery_racesOnlyTheReclaim(uint64 rawAt, bool reclaimFirst) public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d, H.KeyProof memory k) = _deliver(t, id);
        _applyPrimaryCure(t, id);
        uint256 at = bound(rawAt, block.timestamp, t.timing.fallbackBy);
        vm.warp(at);
        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        bool reclaimed;
        if (reclaimFirst) (reclaimed,) = address(rules).call(abi.encodeCall(rules.reclaim, (t)));
        (bool accepted,) = address(rules).call(abi.encodeCall(rules.earlyAccept, (t, e, d, "", k)));
        assertTrue(accepted != reclaimed, "the deal closes once, by whichever lands first");
        assertEq(reclaimed, reclaimFirst && at >= t.timing.deliverBy);
    }
}

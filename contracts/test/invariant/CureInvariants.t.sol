// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";

import {HoldbackRules} from "../../src/HoldbackRules.sol";
import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {CureHandler} from "../handlers/CureHandler.sol";
import {StateOracle} from "./StateOracle.sol";

contract CureInvariants is Test {
    CureHandler internal h;
    HoldbackRules internal rules;

    function setUp() public {
        h = new CureHandler();
        rules = h.rulesAddress();
        bytes4[] memory s = new bytes4[](11);
        s[0] = CureHandler.open.selector;
        s[1] = CureHandler.deliver.selector;
        s[2] = CureHandler.cure.selector;
        s[3] = CureHandler.escalate.selector;
        s[4] = CureHandler.judge.selector;
        s[5] = CureHandler.acceptReturned.selector;
        s[6] = CureHandler.reclaim.selector;
        s[7] = CureHandler.triggerFallback.selector;
        s[8] = CureHandler.warp.selector;
        s[9] = CureHandler.settle.selector;
        s[10] = CureHandler.cancel.selector;
        targetContract(address(h));
        targetSelector(StdInvariant.FuzzSelector({addr: address(h), selectors: s}));
    }

    function invariant_cure() public view {
        _curesCountedAndBoundedByDeliveries();
        _curesOnlyBeforeDeliverByAndMoveNoMoney();
        _noStallAndNoDeadlineMoves();
        _returnedNeverLandsAndSettleOnce();
        _legalDealStates();
        _openDealsHoldTheirWholeHold();
        _cancelsExactlyInTheirWindow();
    }

    function _cancelsExactlyInTheirWindow() internal view {
        assertEq(h.cancelMismatch(), 0, h.lastViolation());
    }

    function _curesCountedAndBoundedByDeliveries() internal view {
        for (uint256 i; i < h.dealCount(); i++) {
            bytes32 id = h.ids(i);
            assertEq(rules.curesOf(id), h.cures(id), "curesOf != the cures that landed");
            assertLe(h.cures(id), h.landed(id), "more returns than deliveries");
            assertEq(h.returnedCount(id), h.cures(id), "a cure applied twice");
        }
    }

    function _curesOnlyBeforeDeliverByAndMoveNoMoney() internal view {
        assertEq(h.lateCure(), 0, h.lastViolation());
        assertEq(h.cureMovedMoney(), 0, h.lastViolation());
        assertEq(h.timelyCureRefused(), 0, h.lastViolation());
        assertEq(h.escalatedCureLanded(), 0, h.lastViolation());
    }

    function _noStallAndNoDeadlineMoves() internal view {
        assertEq(h.reclaimMismatch(), 0, h.lastViolation());
        assertEq(h.deadlineMoved(), 0, h.lastViolation());
    }

    function _returnedNeverLandsAndSettleOnce() internal view {
        assertEq(h.returnedLanded(), 0, h.lastViolation());
        assertEq(h.staleSettled(), 0, h.lastViolation());
        assertEq(h.currentSettleRefused(), 0, h.lastViolation());
        for (uint256 i; i < h.dealCount(); i++) {
            assertLe(h.closings(h.ids(i)), 1, "a deal closed twice");
        }
    }

    function _legalDealStates() internal view {
        for (uint256 i; i < h.dealCount(); i++) {
            bytes32 id = h.ids(i);
            StateOracle.State memory s;
            s.d = rules.dealOf(id);
            s.deliveryHash = rules.deliveryHashOf(id);
            s.reason = h.closedBy(id);
            s.decider = h.closedDecider(id);
            (s.capturable, s.refundable) = h.holdOf(i);
            s.seedTag = h.seedTagOf(id);
            assertEq(StateOracle.check(s, h.termsOf(i), StateOracle.rows()), "", "illegal deal state");
        }
    }

    function _openDealsHoldTheirWholeHold() internal view {
        for (uint256 i; i < h.dealCount(); i++) {
            H.Terms memory t = h.termsOf(i);
            IHoldbackRules.Stage s = rules.dealOf(h.ids(i)).stage;
            bool open = s == IHoldbackRules.Stage.Held || s == IHoldbackRules.Stage.Delivered
                || s == IHoldbackRules.Stage.FallbackJudging || s == IHoldbackRules.Stage.Escalated;
            assertEq(h.capturableOf(i), open ? t.price + t.fee : 0, "the hold does not match the stage");
        }
    }
}

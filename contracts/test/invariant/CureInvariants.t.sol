// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";

import {HoldbackRules} from "../../src/HoldbackRules.sol";
import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {CureHandler} from "../handlers/CureHandler.sol";
import {StateOracle} from "./StateOracle.sol";

/// @title CureInvariants
/// @notice crow#982, ADR-0062: stateful fuzzing of the right to cure. Cure loops cannot stall a deal, a cure never
///         lands from `deliverBy`, never moves money or a deadline, never applies twice, and a returned delivery never
///         lands again. Local EVM only (chain id 31337).
contract CureInvariants is Test {
    CureHandler internal h;
    HoldbackRules internal rules;

    function setUp() public {
        h = new CureHandler();
        rules = h.rulesAddress();
        bytes4[] memory s = new bytes4[](9);
        s[0] = CureHandler.open.selector;
        s[1] = CureHandler.deliver.selector;
        s[2] = CureHandler.cure.selector;
        s[3] = CureHandler.escalate.selector;
        s[4] = CureHandler.judge.selector;
        s[5] = CureHandler.acceptReturned.selector;
        s[6] = CureHandler.reclaim.selector;
        s[7] = CureHandler.triggerFallback.selector;
        s[8] = CureHandler.warp.selector;
        targetContract(address(h));
        targetSelector(StdInvariant.FuzzSelector({addr: address(h), selectors: s}));
    }

    /// The count on chain is exact, and each return consumed a distinct delivery the seller signed and landed: a
    /// cure loop is bounded by the seller's own transactions, so it limits itself (ADR-0062 §6).
    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 60
    function invariant_curesCountedAndBoundedByDeliveries() public view {
        for (uint256 i; i < h.dealCount(); i++) {
            bytes32 id = h.ids(i);
            assertEq(rules.curesOf(id), h.cures(id), "curesOf != the cures that landed");
            assertLe(h.cures(id), h.landed(id), "more returns than deliveries");
            assertEq(h.returnedCount(id), h.cures(id), "a cure applied twice");
        }
    }

    /// A cure lands only before deliverBy and only on the primary's turn, never moves money, and every well-formed one
    /// in time lands.
    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 60
    function invariant_curesOnlyBeforeDeliverByAndMoveNoMoney() public view {
        assertEq(h.lateCure(), 0, h.lastViolation());
        assertEq(h.cureMovedMoney(), 0, h.lastViolation());
        assertEq(h.timelyCureRefused(), 0, h.lastViolation());
        assertEq(h.escalatedCureLanded(), 0, h.lastViolation());
    }

    /// No stall: a Held deal, one whose delivery was returned included, is reclaimable exactly from deliverBy, and
    /// cures never move judgeBy (ADR-0062 §9).
    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 60
    function invariant_noStallAndNoDeadlineMoves() public view {
        assertEq(h.reclaimMismatch(), 0, h.lastViolation());
        assertEq(h.deadlineMoved(), 0, h.lastViolation());
    }

    /// A returned delivery never lands again, and each deal closes at most once.
    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 60
    function invariant_returnedNeverLandsAndSettleOnce() public view {
        assertEq(h.returnedLanded(), 0, h.lastViolation());
        for (uint256 i; i < h.dealCount(); i++) {
            assertLe(h.closings(h.ids(i)), 1, "a deal closed twice");
        }
    }

    /// Every deal is in a legal state of the state model, section 9.3, the cure rows P18 and P19 included.
    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 60
    function invariant_legalDealStates() public view {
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

    /// Escrow matches state: an open deal still holds price + fee; a closed one holds nothing.
    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 60
    function invariant_openDealsHoldTheirWholeHold() public view {
        for (uint256 i; i < h.dealCount(); i++) {
            H.Terms memory t = h.termsOf(i);
            IHoldbackRules.Stage s = rules.dealOf(h.ids(i)).stage;
            bool open = s == IHoldbackRules.Stage.Held || s == IHoldbackRules.Stage.Delivered
                || s == IHoldbackRules.Stage.FallbackJudging || s == IHoldbackRules.Stage.Escalated;
            assertEq(h.capturableOf(i), open ? t.price + t.fee : 0, "the hold does not match the stage");
        }
    }
}

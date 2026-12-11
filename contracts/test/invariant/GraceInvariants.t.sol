// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";

import {HoldbackRules} from "../../src/HoldbackRules.sol";
import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {GraceHandler} from "../handlers/GraceHandler.sol";
import {StateOracle} from "./StateOracle.sol";

contract GraceInvariants is Test {
    GraceHandler internal h;
    HoldbackRules internal rules;

    function setUp() public {
        h = new GraceHandler();
        rules = h.rulesAddress();
        bytes4[] memory s = new bytes4[](12);
        s[0] = GraceHandler.open.selector;
        s[1] = GraceHandler.deliver.selector;
        s[2] = GraceHandler.cure.selector;
        s[3] = GraceHandler.decide.selector;
        s[4] = GraceHandler.accept.selector;
        s[5] = GraceHandler.settle.selector;
        s[6] = GraceHandler.refund.selector;
        s[7] = GraceHandler.timeout.selector;
        s[8] = GraceHandler.buyerReclaim.selector;
        s[9] = GraceHandler.warp.selector;
        s[10] = GraceHandler.decide.selector;
        s[11] = GraceHandler.refund.selector;
        targetContract(address(h));
        targetSelector(StdInvariant.FuzzSelector({addr: address(h), selectors: s}));
    }

    function invariant_rejectGrace() public view {
        assertEq(h.wrong(), 0, h.lastViolation());
        _legalDealStates();
        _moneyIsConserved();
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
            s.buyerReclaimed = h.buyerReclaimed(id);
            s.seedTag = h.seedTagOf(id);
            assertEq(StateOracle.check(s, h.termsOf(i), StateOracle.rows()), "", "illegal deal state");
            assertLe(h.closings(id), 1, "a deal closed twice");
        }
    }

    function _moneyIsConserved() internal view {
        (uint256 toSeller, uint256 fees, uint256 store, uint256 buyerHas) = h.totals();
        assertEq(toSeller, h.toSellerExpected(), "the seller received something else");
        assertEq(fees, h.feesExpected(), "the adjudicators received something else");
        uint256 held;
        for (uint256 i; i < h.dealCount(); i++) {
            (uint120 capturable,) = h.holdOf(i);
            held += capturable;
        }
        assertEq(store, held, "the store does not hold what the deals hold");
        assertEq(buyerHas + toSeller + fees + store, h.BUYER_START(), "money appeared or vanished");
    }

    function test_theCampaignReachesEveryWayOutOfRejected() public {
        for (uint256 i; i < 3; i++) {
            h.open((uint256(1) << 128) | (uint256(1 days) << 130) | (uint256(1000) << 160));
            h.deliver(i);
            h.decide(i, 2);
            if (i == 0) h.accept(i, 7);
            if (i == 1) h.settle(i, 300);
        }
        vm.warp(block.timestamp + 3 days);
        h.refund(2, 7);
        assertEq(h.rejects(), 3);
        assertEq(h.acceptedAfter(), 1);
        assertEq(h.settledAfter(), 1);
        assertEq(h.refundedAfter(), 1);
        invariant_rejectGrace();
    }

    function test_theCampaignReachesABuyerReclaimInRejected() public {
        h.open((uint256(1) << 128) | (uint256(1 days) << 130) | (uint256(1000) << 160));
        h.deliver(0);
        h.decide(0, 2);
        h.buyerReclaim(8);
        assertTrue(h.buyerReclaimed(h.ids(0)));
        invariant_rejectGrace();
        h.refund(0, 7);
        invariant_rejectGrace();
    }
}

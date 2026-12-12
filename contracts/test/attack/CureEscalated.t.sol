// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {CureBase} from "../unit/Cure.t.sol";
import {StateOracle} from "../invariant/StateOracle.sol";

contract CureEscalatedAttack is CureBase {
    function test_escalateThenAppealCure_isRefused_soThePublishedPrimarySeedNeverJudgesARedelivery() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        _escalate(t, id);
        H.Decision memory m = _signDecision(t, id, _cure(t, H.ROLE_APPEAL), appealAdj, AP_PK);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, m, _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Escalated));
    }

    function test_escalateCureLoop_cannotStart_soNoFreshAppealSeedIsDrawnForOneAttempt() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        _applyPrimaryCure(t, id);
        _redeliver(t, id, 1);
        _escalate(t, id);
        H.Decision memory m = _signDecision(t, id, _cure(t, H.ROLE_APPEAL), appealAdj, AP_PK);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, m, _noDelivery(), "");
        assertEq(rules.curesOf(id), 1);
    }

    function test_curedDeals_matchTheirRowsOfTheStateTable() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        _applyPrimaryCure(t, id);
        StateOracle.State memory s;
        s.d = rules.dealOf(id);
        s.deliveryHash = rules.deliveryHashOf(id);
        assertEq(StateOracle.rowOf(s), "P18");
        vm.warp(t.timing.deliverBy);
        rules.reclaim(t);
        s.d = rules.dealOf(id);
        s.reason = StateOracle.RECLAIMED;
        assertEq(StateOracle.rowOf(s), "P19");

        (t, id) = _funded();
        (, H.SealedKey memory k) = _deliver(t, id);
        _applyPrimaryCure(t, id);
        (H.Delivery memory d,) = _delivery();
        rules.earlyAccept(t, _early(t, id, BUYER_PK), d, "", k);
        s.d = rules.dealOf(id);
        s.deliveryHash = rules.deliveryHashOf(id);
        s.reason = StateOracle.ACCEPTED_EARLY;
        assertEq(StateOracle.rowOf(s), "P13");
    }
}

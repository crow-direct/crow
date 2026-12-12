// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {Base} from "./Base.sol";

abstract contract CureBase is Base {
    function _redelivery(uint256 n) internal view returns (H.Delivery memory d, H.SealedKey memory k) {
        (d, k) = _delivery();
        d.submittedAt += uint64(n);
    }

    function _redeliver(H.Terms memory t, bytes32 id, uint256 n) internal returns (H.Delivery memory d) {
        (d,) = _redelivery(n);
        rules.deliver(t, d, _deliverySig(id, d, SELLER_PK));
    }

    function _cure(H.Terms memory t, uint8 role) internal pure returns (H.Decision memory m) {
        m = _decision(role, H.OUTCOME_CURE);
        m.seed = bytes32(0);
        m.judgmentRecordHash = keccak256("defect: plaintext hash");
        m.expiresAt = t.timing.deliverBy;
    }

    function _primaryCure(H.Terms memory t, bytes32 id) internal view returns (H.Decision memory) {
        return _signDecision(t, id, _cure(t, H.ROLE_PRIMARY), adjudicator, ADJ_PK);
    }

    function _applyPrimaryCure(H.Terms memory t, bytes32 id) internal {
        rules.decide(t, _primaryCure(t, id), _noDelivery(), "");
    }

    function _escalate(H.Terms memory t, bytes32 id) internal returns (uint64 round) {
        rules.decide(t, _primary(t, id, H.OUTCOME_ESCALATE), _noDelivery(), "");
        round = rules.BEACON().roundAt(rules.dealOf(id).t1) + 1;
        vm.warp(round);
    }

    function _balances(H.Terms memory t) internal view returns (uint256[4] memory b) {
        b = [usdc.balanceOf(buyer), usdc.balanceOf(seller), usdc.balanceOf(adjudicator), _held(t)];
    }
}

contract CureTest is CureBase {
    function test_primaryCure_returnsTheDealToHeld_movingNoMoneyAndRevealingNoSeed() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d,) = _deliver(t, id);
        bytes32 dh = hx.delivery(id, d);
        uint256[4] memory before = _balances(t);

        vm.recordLogs();
        _applyPrimaryCure(t, id);

        IHoldbackRules.Deal memory w = rules.dealOf(id);
        assertEq(uint8(w.stage), uint8(IHoldbackRules.Stage.Held), "stage");
        assertEq(w.attempt, 1, "a cure keeps the attempt");
        assertEq(rules.curesOf(id), 1, "cures");
        assertEq(uint8(w.reason), uint8(IHoldbackRules.Reason.Open), "still open");
        assertEq(rules.deliveryHashOf(id), dh, "the returned delivery stays posted");
        assertTrue(rules.returnedOf(id, dh), "marked returned");
        uint256[4] memory afterCure = _balances(t);
        for (uint256 i; i < 4; i++) {
            assertEq(afterCure[i], before[i], "a cure moved money");
        }

        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 2, "Decided and ReturnedForCure only");
        assertEq(logs[0].topics[0], IHoldbackRules.Decided.selector);
        (uint8 role, uint8 outcome,, bytes32 seed) = abi.decode(logs[0].data, (uint8, uint8, bytes32, bytes32));
        assertEq(role, H.ROLE_PRIMARY);
        assertEq(outcome, H.OUTCOME_CURE);
        assertEq(seed, bytes32(0), "a cure reveals no seed");
        assertEq(logs[1].topics[0], IHoldbackRules.ReturnedForCure.selector);
        (, bytes32 returned,, uint32 cures) = abi.decode(logs[1].data, (uint8, bytes32, bytes32, uint32));
        assertEq(returned, dh);
        assertEq(cures, 1);
    }

    function test_redelivery_landsWithTheSameAttempt_andEmitsRedelivered() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d,) = _deliver(t, id);
        _applyPrimaryCure(t, id);

        (H.Delivery memory d2,) = _redelivery(1);
        bytes32 dh2 = hx.delivery(id, d2);
        vm.expectEmit(address(rules));
        emit IHoldbackRules.JobSubmitted(id, seller, dh2);
        vm.expectEmit(address(rules));
        emit IHoldbackRules.Redelivered(id, seller, dh2, hx.delivery(id, d));
        rules.deliver(t, d2, _deliverySig(id, d2, SELLER_PK));

        IHoldbackRules.Deal memory w = rules.dealOf(id);
        assertEq(uint8(w.stage), uint8(IHoldbackRules.Stage.Delivered));
        assertEq(w.attempt, 1);
        assertEq(rules.deliveryHashOf(id), dh2);
    }

    function test_redelivery_withAnotherAttempt_isRefused() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        _applyPrimaryCure(t, id);
        (H.Delivery memory d2,) = _redelivery(1);
        d2.attempt = 2;
        bytes memory sig = _deliverySig(id, d2, SELLER_PK);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.deliver(t, d2, sig);
    }

    function test_returnedDelivery_neverLandsAgain() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d,) = _deliver(t, id);
        _applyPrimaryCure(t, id);
        bytes memory sig = _deliverySig(id, d, SELLER_PK);
        vm.expectRevert(IHoldbackRules.DeliveryReturned.selector);
        rules.deliver(t, d, sig);
    }

    function test_cure_cannotBeReplayedAfterARedelivery() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        H.Decision memory first = _primaryCure(t, id);
        rules.decide(t, first, _noDelivery(), "");
        _redeliver(t, id, 1);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, first, _noDelivery(), "");
        assertEq(rules.curesOf(id), 1);
    }

    function test_seedStaysSecret_thePrimaryStillJudgesTheCureWithItsCommittedSeed() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        _applyPrimaryCure(t, id);
        H.Delivery memory cured = _redeliver(t, id, 1);
        rules.decide(t, _primary(t, id, H.OUTCOME_ACCEPT), cured, "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
        assertEq(usdc.balanceOf(adjudicator), FEE, "the fee is paid once, at the accept");
    }

    function test_cure_atOrAfterDeliverBy_isRefused_andTheDefectRejects() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        H.Decision memory m = _cure(t, H.ROLE_PRIMARY);
        m.expiresAt = type(uint64).max;
        m = _signDecision(t, id, m, adjudicator, ADJ_PK);
        vm.warp(t.timing.deliverBy);
        vm.expectRevert(IHoldbackRules.DeadlinePassed.selector);
        rules.decide(t, m, _noDelivery(), "");
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded));
    }

    function test_cure_expiringAfterDeliverBy_isRefused() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        H.Decision memory m = _cure(t, H.ROLE_PRIMARY);
        m.expiresAt = t.timing.deliverBy + 1;
        m = _signDecision(t, id, m, adjudicator, ADJ_PK);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, m, _noDelivery(), "");
    }

    function test_cure_carryingASeed_isRefused() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        H.Decision memory m = _cure(t, H.ROLE_PRIMARY);
        m.seed = SEED;
        m = _signDecision(t, id, m, adjudicator, ADJ_PK);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, m, _noDelivery(), "");
    }

    function test_cure_carryingABeaconField_isRefused() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        for (uint256 i; i < 4; i++) {
            H.Decision memory m = _cure(t, H.ROLE_PRIMARY);
            if (i == 0) m.beaconRound = 1;
            else if (i == 1) m.beaconSourceHash = keccak256("drand-quicknet");
            else if (i == 2) m.beaconValue = bytes32(uint256(1));
            else m.beaconSignature = hex"01";
            m = _signDecision(t, id, m, adjudicator, ADJ_PK);
            vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
            rules.decide(t, m, _noDelivery(), "");
        }
    }

    function test_onlyAnAcceptCarriesTheBuyersKey_evenWithNoScheme() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        uint8[3] memory outcomes = [H.OUTCOME_REJECT, H.OUTCOME_ESCALATE, H.OUTCOME_CURE];
        for (uint256 i; i < 3; i++) {
            H.Decision memory m =
                outcomes[i] == H.OUTCOME_CURE ? _cure(t, H.ROLE_PRIMARY) : _primary(t, id, outcomes[i]);
            m.keyScheme = "";
            m.keyCiphertext = KEY_CT;
            m = _signDecision(t, id, m, adjudicator, ADJ_PK);
            vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
            rules.decide(t, m, _noDelivery(), "");
        }
    }

    function test_aMessageForAfterAReject_isRefusedWhileNoRejectHoldsThePrice() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        e.afterReject = true;
        e.signature = _sign(BUYER_PK, hx.early(id, buyer, e));
        H.Mutual memory m = _lateSettlement(t, id, hx.delivery(id, d), true);
        m.afterReject = true;
        bytes32 h = hx.mutual(id, t.token, m);
        m.buyerSignature = _sign(BUYER_PK, h);
        m.sellerSignature = _sign(SELLER_PK, h);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.earlyAccept(t, e, d, "", k);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.mutualSettle(t, m, d, k);
    }

    function test_earlyAccept_carryingThePostedDelivery_mustAlsoNameIt() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        _applyPrimaryCure(t, id);
        for (uint256 i; i < 2; i++) {
            H.EarlyAccept memory e = _early(t, id, BUYER_PK);
            if (i == 0) e.deliveryHash = keccak256("another delivery");
            else e.attempt = 2;
            e.signature = _sign(BUYER_PK, hx.early(id, buyer, e));
            vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
            rules.earlyAccept(t, e, d, "", k);
        }
    }

    function test_cure_carryingAKey_isRefused() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        H.Decision memory m = _cure(t, H.ROLE_PRIMARY);
        (m.keyScheme, m.keyCiphertext) = (KEY_SCHEME, KEY_CT);
        m = _signDecision(t, id, m, adjudicator, ADJ_PK);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, m, _noDelivery(), "");
    }

    function test_cure_carryingEscalationKeysOrAKeyScheme_isRefused() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        H.Decision memory m = _cure(t, H.ROLE_PRIMARY);
        m.encryptedKeysHash = keccak256("appeal envelope");
        m = _signDecision(t, id, m, adjudicator, ADJ_PK);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, m, _noDelivery(), "");
        H.Decision memory k = _cure(t, H.ROLE_PRIMARY);
        k.keyScheme = KEY_SCHEME;
        k = _signDecision(t, id, k, adjudicator, ADJ_PK);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, k, _noDelivery(), "");
    }

    function test_cure_namingAnAppealGround_isRefused() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        H.Decision memory m = _cure(t, H.ROLE_PRIMARY);
        m.appealGroundHash = keccak256("ground");
        m = _signDecision(t, id, m, adjudicator, ADJ_PK);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, m, _noDelivery(), "");
    }

    function test_cure_fromAnotherKey_isRefused() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        H.Decision memory m = _signDecision(t, id, _cure(t, H.ROLE_PRIMARY), adjudicator, OTHER_PK);
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.decide(t, m, _noDelivery(), "");
    }

    function test_onlyThePrimary_mayCure() public {
        assertFalse(H.isValidOutcome(H.ROLE_FALLBACK, H.OUTCOME_CURE));
        assertTrue(H.isValidOutcome(H.ROLE_PRIMARY, H.OUTCOME_CURE));
        assertFalse(H.isValidOutcome(H.ROLE_APPEAL, H.OUTCOME_CURE));
    }

    function test_appealAdjudicator_cannotCure_andRejectsTheDefectInstead() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        uint64 round = _escalate(t, id);
        H.Decision memory m = _signDecision(t, id, _cure(t, H.ROLE_APPEAL), appealAdj, AP_PK);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, m, _noDelivery(), "");
        H.Decision memory r = _beaconDecision(id, H.ROLE_APPEAL, H.OUTCOME_REJECT, round);
        rules.decide(t, _signDecision(t, id, r, appealAdj, AP_PK), _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded));
        assertEq(rules.curesOf(id), 0);
    }

    function test_staleCure_namingAnotherDelivery_isRefused() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        H.Decision memory m = _cure(t, H.ROLE_PRIMARY);
        m.deliveryHash = keccak256("another body");
        m = _signDecision(t, id, m, adjudicator, ADJ_PK);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, m, _noDelivery(), "");
    }

    function test_cureInHeld_carryingTheReturnedDelivery_isRefused() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        _applyPrimaryCure(t, id);
        H.Decision memory again = _primaryCure(t, id);
        (H.Delivery memory d,) = _delivery();
        bytes memory sig = _deliverySig(id, d, SELLER_PK);
        vm.expectRevert(IHoldbackRules.DeliveryReturned.selector);
        rules.decide(t, again, d, sig);
    }

    function test_decisionCarryingACure_landsItAndDecides() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        _applyPrimaryCure(t, id);
        (H.Delivery memory d2,) = _redelivery(1);
        H.Decision memory m = _decision(H.ROLE_PRIMARY, H.OUTCOME_ACCEPT);
        m.deliveryHash = hx.delivery(id, d2);
        m = _signDecision(t, id, m, adjudicator, ADJ_PK);
        rules.decide(t, m, d2, _deliverySig(id, d2, SELLER_PK));
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
        assertEq(rules.deliveryHashOf(id), hx.delivery(id, d2));
    }

    function test_noFeeOnReturn_reclaimAfterDeliverByRefundsPriceAndFee() public {
        (H.Terms memory t, bytes32 id) = _funded();
        uint256 b0 = usdc.balanceOf(buyer);
        _deliver(t, id);
        _applyPrimaryCure(t, id);
        vm.warp(t.timing.deliverBy - 1);
        vm.expectRevert(IHoldbackRules.TooEarly.selector);
        rules.reclaim(t);
        vm.warp(t.timing.deliverBy);
        rules.reclaim(t);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded));
        assertEq(usdc.balanceOf(buyer), b0 + PRICE + FEE, "price and every unearned fee back");
        assertEq(usdc.balanceOf(adjudicator), 0, "a return earns no fee");
    }

    function test_redelivery_atDeliverBy_isRefused() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        _applyPrimaryCure(t, id);
        (H.Delivery memory d2,) = _redelivery(1);
        bytes memory sig = _deliverySig(id, d2, SELLER_PK);
        vm.warp(t.timing.deliverBy);
        vm.expectRevert(IHoldbackRules.DeadlinePassed.selector);
        rules.deliver(t, d2, sig);
    }

    function test_buyerAcceptsTheReturnedDelivery_inHeld_untilDeliverBy() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        _applyPrimaryCure(t, id);
        vm.warp(t.timing.deliverBy);
        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        vm.expectRevert(IHoldbackRules.DeadlinePassed.selector);
        rules.earlyAccept(t, e, d, "", k);
        vm.warp(t.timing.deliverBy - 1);
        uint256 s0 = usdc.balanceOf(seller);
        uint8 path = rules.KEY_EARLY_ACCEPT();
        vm.expectEmit(address(rules));
        emit IHoldbackRules.KeyReleased(id, buyer, path, k.scheme, k.ciphertext);
        rules.earlyAccept(t, e, d, "", k);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
        assertEq(usdc.balanceOf(seller), s0 + PRICE);
    }

    function test_mutualSettle_inHeldAfterAReturn_mayNameTheReturnedDelivery() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        _applyPrimaryCure(t, id);
        H.Mutual memory m;
        m.hasDelivery = true;
        m.deliveryHash = hx.delivery(id, d);
        m.payouts = new H.Payout[](2);
        m.payouts[0] = H.Payout(seller, PRICE / 2);
        m.payouts[1] = H.Payout(buyer, PRICE - PRICE / 2);
        m.releaseKey = true;
        m.expiresAt = type(uint64).max;
        bytes32 h = hx.mutual(id, t.token, m);
        m.buyerSignature = _sign(BUYER_PK, h);
        m.sellerSignature = _sign(SELLER_PK, h);
        rules.mutualSettle(t, m, d, k);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Settled));
    }

    function _lateSettlement(H.Terms memory t, bytes32 id, bytes32 dh, bool releaseKey)
        internal
        view
        returns (H.Mutual memory m)
    {
        m.hasDelivery = true;
        m.deliveryHash = dh;
        m.payouts = new H.Payout[](1);
        m.payouts[0] = H.Payout(seller, PRICE);
        m.releaseKey = releaseKey;
        m.expiresAt = type(uint64).max;
        bytes32 h = hx.mutual(id, t.token, m);
        m.buyerSignature = _sign(BUYER_PK, h);
        m.sellerSignature = _sign(SELLER_PK, h);
    }

    function test_mutualSettle_afterAReturn_takesLateWorkWithItsKey_onlyFromDeliverBy() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        _applyPrimaryCure(t, id);
        (H.Delivery memory fixedWork, H.SealedKey memory k) = _redelivery(1);
        H.Mutual memory m = _lateSettlement(t, id, hx.delivery(id, fixedWork), true);

        vm.warp(t.timing.deliverBy - 1);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.mutualSettle(t, m, fixedWork, k);

        vm.warp(t.timing.deliverBy);
        bytes memory sig = _deliverySig(id, fixedWork, SELLER_PK);
        vm.expectRevert(IHoldbackRules.DeadlinePassed.selector);
        rules.deliver(t, fixedWork, sig);
        uint256 s0 = usdc.balanceOf(seller);
        rules.mutualSettle(t, m, fixedWork, k);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Settled));
        assertEq(usdc.balanceOf(seller), s0 + PRICE);
    }

    function test_mutualSettle_afterAReturn_refusesLateWorkWithoutItsKey_orAnEarlierReturnedDelivery() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory first, H.SealedKey memory k) = _deliver(t, id);
        _applyPrimaryCure(t, id);
        _redeliver(t, id, 1);
        _applyPrimaryCure(t, id);
        vm.warp(t.timing.deliverBy);

        (H.Delivery memory fixedWork,) = _redelivery(2);
        H.Mutual memory keyless = _lateSettlement(t, id, hx.delivery(id, fixedWork), false);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.mutualSettle(t, keyless, fixedWork, k);

        H.Mutual memory onFirst = _lateSettlement(t, id, hx.delivery(id, first), true);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.mutualSettle(t, onFirst, first, k);
    }

    function test_mutualSettle_afterARedelivery_takesNoLateWork() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        _applyPrimaryCure(t, id);
        _redeliver(t, id, 1);
        (H.Delivery memory other, H.SealedKey memory k) = _redelivery(2);
        H.Mutual memory m = _lateSettlement(t, id, hx.delivery(id, other), true);
        vm.warp(t.timing.deliverBy);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.mutualSettle(t, m, other, k);
    }

    function test_windows_aCureMovesNoDeadline() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        _applyPrimaryCure(t, id);
        vm.warp(t.timing.deliverBy - 1);
        _redeliver(t, id, 1);
        vm.warp(t.timing.judgeBy);
        H.Decision memory late = _primary(t, id, H.OUTCOME_ACCEPT);
        vm.expectRevert(IHoldbackRules.DeadlinePassed.selector);
        rules.decide(t, late, _posted(), "");
        rules.triggerFallback(t);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.FallbackJudging));
        (bool collected,,) = escrow.paymentState(escrow.getHash(_pi(t)));
        assertTrue(collected, "the escrow's expiry and payment are the terms' own");
    }

    function test_rejectAfterCures_paysTheFeeOnce() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        for (uint256 n = 1; n <= 3; n++) {
            _applyPrimaryCure(t, id);
            _redeliver(t, id, n);
        }
        assertEq(rules.curesOf(id), 3);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        assertEq(usdc.balanceOf(adjudicator), FEE);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded));
    }
}

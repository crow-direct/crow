// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {AuthCaptureEscrow} from "commerce-payments/AuthCaptureEscrow.sol";

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {CureBase} from "./Cure.t.sol";

abstract contract GraceBase is CureBase {
    uint64 internal constant GRACE = 1 days;

    function _fundedWithGrace(uint64 grace) internal returns (H.Terms memory t, bytes32 id) {
        t = _terms();
        t.timing.rejectGraceSec = grace;
        id = _fund(t);
    }

    function _reject(H.Terms memory t, bytes32 id) internal {
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
    }

    function _rejected(uint64 grace)
        internal
        returns (H.Terms memory t, bytes32 id, H.Delivery memory d, H.SealedKey memory k)
    {
        (t, id) = _fundedWithGrace(grace);
        (d, k) = _deliver(t, id);
        _reject(t, id);
    }

    function _settlement(H.Terms memory t, bytes32 id, uint256 toSeller) internal view returns (H.Mutual memory m) {
        m.deliveryHash = rules.deliveryHashOf(id);
        m.hasDelivery = m.deliveryHash != bytes32(0);
        m.afterReject = _stage(id) == IHoldbackRules.Stage.Rejected;
        bool split = toSeller > 0 && toSeller < t.price;
        m.payouts = new H.Payout[](split ? 2 : 1);
        m.payouts[0] =
            toSeller > 0 ? H.Payout(t.sellerPayoutAddress, toSeller) : H.Payout(t.buyerPaymentAddress, t.price);
        if (split) m.payouts[1] = H.Payout(t.buyerPaymentAddress, t.price - toSeller);
        m.expiresAt = type(uint64).max;
        bytes32 h = hx.mutual(id, t.token, m);
        m.buyerSignature = _sign(BUYER_PK, h);
        m.sellerSignature = _sign(SELLER_PK, h);
    }

    function _noProof() internal pure returns (H.SealedKey memory k) {}

    function _word(bytes32 id) internal view returns (IHoldbackRules.Deal memory) {
        return rules.dealOf(id);
    }

    function _assertWord(
        bytes32 id,
        IHoldbackRules.Stage s,
        IHoldbackRules.Reason r,
        IHoldbackRules.Decider dec,
        string memory why
    ) internal view {
        IHoldbackRules.Deal memory w = rules.dealOf(id);
        assertEq(uint8(w.stage), uint8(s), string.concat(why, ": stage"));
        assertEq(uint8(w.reason), uint8(r), string.concat(why, ": reason"));
        assertEq(uint8(w.decider), uint8(dec), string.concat(why, ": decider"));
    }

    function _toFallback(H.Terms memory t, bytes32 id) internal returns (uint64 round) {
        vm.warp(t.timing.judgeBy);
        rules.triggerFallback(t);
        round = rules.BEACON().roundAt(t.timing.judgeBy - 1) + 1;
        if (block.timestamp < round) vm.warp(round);
    }

    function _rejectAs(uint8 role, H.Terms memory t, bytes32 id) internal {
        if (role == H.ROLE_PRIMARY) {
            _reject(t, id);
        } else if (role == H.ROLE_FALLBACK) {
            uint64 round = _toFallback(t, id);
            rules.decide(
                t,
                _signDecision(t, id, _beaconDecision(id, role, H.OUTCOME_REJECT, round), fallbackAdj, FB_PK),
                _noDelivery(),
                ""
            );
        } else {
            uint64 round = _escalate(t, id);
            rules.decide(
                t,
                _signDecision(t, id, _beaconDecision(id, role, H.OUTCOME_REJECT, round), appealAdj, AP_PK),
                _noDelivery(),
                ""
            );
        }
    }

    function _who(uint8 role) internal view returns (address) {
        return role == H.ROLE_PRIMARY ? adjudicator : role == H.ROLE_FALLBACK ? fallbackAdj : appealAdj;
    }

    function _decider(uint8 role) internal pure returns (IHoldbackRules.Decider) {
        return role == H.ROLE_PRIMARY
            ? IHoldbackRules.Decider.Primary
            : role == H.ROLE_FALLBACK ? IHoldbackRules.Decider.Fallback : IHoldbackRules.Decider.Appeal;
    }
}

contract RejectGraceTest is GraceBase {
    uint8[3] internal ROLES = [H.ROLE_PRIMARY, H.ROLE_FALLBACK, H.ROLE_APPEAL];

    function test_reject_paysTheFeeAndHoldsThePrice_forEachAdjudicator() public {
        for (uint256 i; i < 3; i++) {
            setUp();
            uint8 role = ROLES[i];
            (H.Terms memory t, bytes32 id) = _fundedWithGrace(GRACE);
            _deliver(t, id);
            uint256 buyerBefore = usdc.balanceOf(buyer);
            _rejectAs(role, t, id);
            _assertWord(id, IHoldbackRules.Stage.Rejected, IHoldbackRules.Reason.Open, _decider(role), "rejected");
            assertEq(_word(id).t1, block.timestamp, "t1 is the reject's time");
            assertEq(usdc.balanceOf(_who(role)), FEE, "the decider's fee");
            assertEq(_held(t), PRICE, "the price stays held");
            assertEq(usdc.balanceOf(buyer), buyerBefore, "nothing back to the buyer yet");
        }
    }

    function test_reject_emitsDecidedJobRejectedRejectHeldAndFeePaid_andNoRefunded() public {
        (H.Terms memory t, bytes32 id) = _fundedWithGrace(GRACE);
        _deliver(t, id);
        H.Decision memory m = _primary(t, id, H.OUTCOME_REJECT);
        vm.recordLogs();
        rules.decide(t, m, _noDelivery(), "");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32[4] memory want = [
            IHoldbackRules.Decided.selector,
            IHoldbackRules.JobRejected.selector,
            IHoldbackRules.RejectHeld.selector,
            IHoldbackRules.FeePaid.selector
        ];
        uint256 n;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != address(rules)) continue;
            assertLt(n, 4, "one event too many");
            assertEq(logs[i].topics[0], want[n], "event order");
            if (n == 2) assertEq(abi.decode(logs[i].data, (uint256)), block.timestamp + GRACE, "until");
            n++;
        }
        assertEq(n, 4, "events");
    }

    function test_buyerAccepts_duringTheGrace_paysTheSellerThePriceAndLeavesTheFee() public {
        for (uint256 i; i < 3; i++) {
            setUp();
            uint8 role = ROLES[i];
            (H.Terms memory t, bytes32 id) = _fundedWithGrace(GRACE);
            (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
            _rejectAs(role, t, id);
            uint256 sellerBefore = usdc.balanceOf(seller);
            uint256 buyerBefore = usdc.balanceOf(buyer);
            H.EarlyAccept memory e = _early(t, id, BUYER_PK);
            vm.warp(uint256(_word(id).t1) + GRACE - 1);
            vm.expectEmit(address(rules));
            emit IHoldbackRules.KeyReleased(id, buyer, rules.KEY_AFTER_REJECT(), k.scheme, k.ciphertext);
            rules.earlyAccept(t, e, d, "", k);
            _assertWord(
                id, IHoldbackRules.Stage.Released, IHoldbackRules.Reason.AcceptedAfterReject, _decider(role), "accepted"
            );
            assertEq(usdc.balanceOf(seller), sellerBefore + PRICE, "the price to the seller");
            assertEq(usdc.balanceOf(buyer), buyerBefore, "no fee back");
            assertEq(usdc.balanceOf(_who(role)), FEE, "the decider keeps its fee");
            assertEq(_held(t), 0);
        }
    }

    function test_aRejectEndsEverySettlementAndAcceptSignedBeforeIt() public {
        for (uint256 i; i < 3; i++) {
            setUp();
            (H.Terms memory t, bytes32 id) = _fundedWithGrace(GRACE);
            (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
            H.Mutual memory half = _settlement(t, id, PRICE / 2);
            H.EarlyAccept memory early = _early(t, id, BUYER_PK);
            uint256 sellerBefore = usdc.balanceOf(seller);
            uint256 buyerBefore = usdc.balanceOf(buyer);
            _rejectAs(ROLES[i], t, id);

            vm.prank(seller);
            vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
            rules.mutualSettle(t, half, _noDelivery(), _noProof());
            vm.prank(seller);
            vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
            rules.earlyAccept(t, early, d, "", k);

            vm.warp(uint256(_word(id).t1) + GRACE);
            rules.triggerRefund(t);
            assertEq(usdc.balanceOf(seller), sellerBefore);
            assertEq(usdc.balanceOf(buyer), buyerBefore + PRICE);
        }
    }

    function test_aRejectJustAheadOfTheBuyersAccept_inTheSameBlock_endsTheAccept() public {
        (H.Terms memory t, bytes32 id) = _fundedWithGrace(GRACE);
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        H.EarlyAccept memory sent = _early(t, id, BUYER_PK);
        uint256 sellerBefore = usdc.balanceOf(seller);
        uint256 at = block.number;
        _reject(t, id);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.earlyAccept(t, sent, d, "", k);
        assertEq(block.number, at);
        assertEq(usdc.balanceOf(seller), sellerBefore);
        rules.earlyAccept(t, _early(t, id, BUYER_PK), d, "", k);
        assertEq(usdc.balanceOf(seller), sellerBefore + PRICE);
    }

    function test_aMessageForAfterAReject_waitsForTheReject() public {
        (H.Terms memory t, bytes32 id) = _fundedWithGrace(GRACE);
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        e.afterReject = true;
        e.signature = _sign(BUYER_PK, hx.early(id, buyer, e));
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.earlyAccept(t, e, d, "", k);
        _reject(t, id);
        rules.earlyAccept(t, e, d, "", k);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
    }

    function test_mutualSettle_duringTheGrace_splitsThePriceAlone() public {
        for (uint256 i; i < 3; i++) {
            setUp();
            uint8 role = ROLES[i];
            (H.Terms memory t, bytes32 id) = _fundedWithGrace(GRACE);
            _deliver(t, id);
            _rejectAs(role, t, id);
            uint256 sellerBefore = usdc.balanceOf(seller);
            uint256 buyerBefore = usdc.balanceOf(buyer);
            rules.mutualSettle(t, _settlement(t, id, 10_000_000), _noDelivery(), _noProof());
            _assertWord(id, IHoldbackRules.Stage.Settled, IHoldbackRules.Reason.Settled, _decider(role), "settled");
            assertEq(usdc.balanceOf(seller), sellerBefore + 10_000_000);
            assertEq(usdc.balanceOf(buyer), buyerBefore + PRICE - 10_000_000, "the rest, without the fee");
            assertEq(usdc.balanceOf(_who(role)), FEE);
            assertEq(_held(t), 0);
        }
    }

    function test_mutualSettle_wholePriceEitherWay_duringTheGrace() public {
        for (uint256 i; i < 2; i++) {
            setUp();
            (H.Terms memory t, bytes32 id,,) = _rejected(GRACE);
            uint256 sellerBefore = usdc.balanceOf(seller);
            uint256 buyerBefore = usdc.balanceOf(buyer);
            rules.mutualSettle(t, _settlement(t, id, i * PRICE), _noDelivery(), _noProof());
            assertEq(usdc.balanceOf(seller), sellerBefore + i * PRICE);
            assertEq(usdc.balanceOf(buyer), buyerBefore + (1 - i) * PRICE);
            assertEq(_held(t), 0);
        }
    }

    function test_anyoneTriggersTheRefund_fromTheGraceEnd() public {
        for (uint256 i; i < 3; i++) {
            setUp();
            uint8 role = ROLES[i];
            (H.Terms memory t, bytes32 id) = _fundedWithGrace(GRACE);
            _deliver(t, id);
            _rejectAs(role, t, id);
            uint256 buyerBefore = usdc.balanceOf(buyer);
            vm.warp(uint256(_word(id).t1) + GRACE);
            vm.expectEmit(address(rules));
            emit IHoldbackRules.RejectGraceEnded(id);
            vm.expectEmit(address(rules));
            emit IHoldbackRules.Refunded(id, buyer, PRICE);
            vm.prank(makeAddr("anyone"));
            rules.triggerRefund(t);
            _assertWord(id, IHoldbackRules.Stage.Refunded, IHoldbackRules.Reason.Decided, _decider(role), "refunded");
            assertEq(usdc.balanceOf(buyer), buyerBefore + PRICE);
            assertEq(_held(t), 0);
        }
    }

    function test_triggerRefund_beforeTheGraceEnd_isRefused() public {
        (H.Terms memory t,,,) = _rejected(GRACE);
        vm.warp(block.timestamp + GRACE - 1);
        vm.expectRevert(IHoldbackRules.TooEarly.selector);
        rules.triggerRefund(t);
    }

    function test_triggerRefund_outsideRejected_isRefused() public {
        (H.Terms memory t, bytes32 id) = _fundedWithGrace(GRACE);
        _expectWrongStage(IHoldbackRules.Stage.Held);
        rules.triggerRefund(t);
        _deliver(t, id);
        _expectWrongStage(IHoldbackRules.Stage.Delivered);
        rules.triggerRefund(t);
        _reject(t, id);
        vm.warp(block.timestamp + GRACE);
        rules.triggerRefund(t);
        _expectWrongStage(IHoldbackRules.Stage.Refunded);
        rules.triggerRefund(t);
    }

    function _expectWrongStage(IHoldbackRules.Stage s) internal {
        vm.expectRevert(abi.encodeWithSelector(IHoldbackRules.WrongStage.selector, s));
    }

    function test_acceptAndSettle_fromTheGraceEnd_areRefused() public {
        (H.Terms memory t, bytes32 id, H.Delivery memory d, H.SealedKey memory k) = _rejected(GRACE);
        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        H.Mutual memory m = _settlement(t, id, PRICE);
        vm.warp(block.timestamp + GRACE);
        vm.expectRevert(IHoldbackRules.DeadlinePassed.selector);
        rules.earlyAccept(t, e, d, "", k);
        vm.expectRevert(IHoldbackRules.DeadlinePassed.selector);
        rules.mutualSettle(t, m, _noDelivery(), _noProof());
    }

    function test_rejected_takesNoOtherStep() public {
        (H.Terms memory t, bytes32 id, H.Delivery memory d,) = _rejected(GRACE);
        bytes memory sig = _deliverySig(id, d, SELLER_PK);
        H.Decision memory m = _primary(t, id, H.OUTCOME_ACCEPT);
        H.Decision memory c = _primaryCure(t, id);
        vm.warp(t.timing.fallbackBy + t.timing.appealDecideSec);
        IHoldbackRules.Stage r = IHoldbackRules.Stage.Rejected;
        c.expiresAt = type(uint64).max;
        _expectWrongStage(r);
        rules.deliver(t, d, sig);
        _expectWrongStage(r);
        rules.decide(t, m, _posted(), "");
        _expectWrongStage(r);
        rules.decide(t, c, _noDelivery(), "");
        _expectWrongStage(r);
        rules.reclaim(t);
        _expectWrongStage(r);
        rules.triggerFallback(t);
        _expectWrongStage(r);
        rules.triggerDefault(t);
    }

    function test_acceptAfterReject_needsTheBuyerThePostedDeliveryAndItsKey() public {
        (H.Terms memory t, bytes32 id, H.Delivery memory d, H.SealedKey memory k) = _rejected(GRACE);
        H.EarlyAccept memory bad = _early(t, id, SELLER_PK);
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.earlyAccept(t, bad, d, "", k);

        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        (H.Delivery memory other,) = _redelivery(1);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.earlyAccept(t, e, other, "", k);

        H.SealedKey memory wrong = k;
        wrong.ciphertext = "another envelope";
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.earlyAccept(t, e, d, "", wrong);
    }

    function test_acceptIsNotAffected_byTheGrace() public {
        (H.Terms memory t, bytes32 id) = _fundedWithGrace(GRACE);
        _deliver(t, id);
        uint256 sellerBefore = usdc.balanceOf(seller);
        rules.decide(t, _primary(t, id, H.OUTCOME_ACCEPT), _posted(), "");
        _assertWord(
            id, IHoldbackRules.Stage.Released, IHoldbackRules.Reason.Decided, IHoldbackRules.Decider.Primary, "accept"
        );
        assertEq(usdc.balanceOf(seller), sellerBefore + PRICE);
    }

    function test_graceZero_refundsAtTheReject_andNeverStandsInRejected() public {
        (H.Terms memory t, bytes32 id) = _fundedWithGrace(0);
        _deliver(t, id);
        uint256 buyerBefore = usdc.balanceOf(buyer);
        _reject(t, id);
        _assertWord(
            id, IHoldbackRules.Stage.Refunded, IHoldbackRules.Reason.Decided, IHoldbackRules.Decider.Primary, "reject"
        );
        assertEq(usdc.balanceOf(buyer), buyerBefore + PRICE);
        _expectWrongStage(IHoldbackRules.Stage.Refunded);
        rules.triggerRefund(t);
    }

    function test_grace_takesTheLargestWindow_andRefusesOneAbove32Bits() public {
        (, bytes32 id) = _fundedWithGrace(type(uint32).max);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held));
        H.Terms memory t = _terms();
        t.timing.rejectGraceSec = uint64(type(uint32).max) + 1;
        bytes memory sellerSig = _sellerSig(t, SELLER_PK);
        H.Acceptance memory a = _acceptance(t, ADJ_PK);
        H.Agree memory g = _agree(t, BUYER_PK);
        H.Funding memory f = _erc3009(t, BUYER_PK);
        vm.expectRevert(IHoldbackRules.Unrepresentable.selector);
        rules.agreeAndFund(t, sellerSig, a, g, f);
    }

    function test_latestRejectWithTheLargestWindow_canStillBeAcceptedAndRefunded() public {
        for (uint256 i; i < 2; i++) {
            setUp();
            H.Terms memory t = _terms();
            t.timing.rejectGraceSec = type(uint32).max;
            bytes32 id = _fund(t);
            (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
            vm.warp(t.timing.judgeBy);
            rules.triggerFallback(t);
            vm.warp(t.timing.fallbackBy - 1);
            uint64 round = rules.BEACON().roundAt(t.timing.judgeBy - 1) + 1;
            rules.decide(
                t,
                _signDecision(
                    t, id, _beaconDecision(id, H.ROLE_FALLBACK, H.OUTCOME_ESCALATE, round), fallbackAdj, FB_PK
                ),
                _noDelivery(),
                ""
            );
            uint64 next = rules.BEACON().roundAt(block.timestamp) + 1;
            vm.warp(uint256(_word(id).t1) + t.timing.appealDecideSec - 1);
            rules.decide(
                t,
                _signDecision(t, id, _beaconDecision(id, H.ROLE_APPEAL, H.OUTCOME_REJECT, next), appealAdj, AP_PK),
                _noDelivery(),
                ""
            );
            uint256 end = uint256(_word(id).t1) + type(uint32).max;
            assertLt(end, _pi(t).authorizationExpiry, "the grace ends before the escrow's expiry");
            if (i == 0) {
                vm.warp(end - 1);
                rules.earlyAccept(t, _early(t, id, BUYER_PK), d, "", k);
                assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
            } else {
                vm.warp(end);
                rules.triggerRefund(t);
                assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded));
            }
        }
    }

    function test_buyerReclaimsOnTheEscrowAfterItsExpiry_thenTheRefundClosesTheDealWithNothingLeft() public {
        (H.Terms memory t, bytes32 id,,) = _rejected(GRACE);
        uint256 buyerBefore = usdc.balanceOf(buyer);
        AuthCaptureEscrow.PaymentInfo memory pi = _pi(t);
        vm.warp(pi.authorizationExpiry);
        vm.prank(buyer);
        escrow.reclaim(pi);
        assertEq(usdc.balanceOf(buyer), buyerBefore + PRICE, "the price alone");
        vm.recordLogs();
        rules.triggerRefund(t);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1, "nothing was refunded twice");
        assertEq(logs[0].topics[0], IHoldbackRules.RejectGraceEnded.selector);
        _assertWord(
            id, IHoldbackRules.Stage.Refunded, IHoldbackRules.Reason.Decided, IHoldbackRules.Decider.Primary, "closed"
        );
    }

    function test_zeroPriceOrZeroFee_goThroughTheGrace() public {
        for (uint256 i; i < 6; i++) {
            setUp();
            H.Terms memory t = _terms();
            t.timing.rejectGraceSec = GRACE;
            if (i % 2 == 0) t.price = 0;
            else t.fee = 0;
            bytes32 id = _fund(t);
            (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
            uint256 sellerBefore = usdc.balanceOf(seller);
            uint256 buyerBefore = usdc.balanceOf(buyer);
            _reject(t, id);
            assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Rejected));
            assertEq(_held(t), t.price);
            if (i < 2) {
                rules.earlyAccept(t, _early(t, id, BUYER_PK), d, "", k);
                assertEq(usdc.balanceOf(seller), sellerBefore + t.price);
            } else if (i < 4) {
                vm.warp(block.timestamp + GRACE);
                rules.triggerRefund(t);
                assertEq(usdc.balanceOf(buyer), buyerBefore + t.price);
            } else {
                H.Mutual memory m = _settlement(t, id, t.price);
                if (t.price == 0) {
                    m.payouts = new H.Payout[](0);
                    bytes32 h = hx.mutual(id, t.token, m);
                    m.buyerSignature = _sign(BUYER_PK, h);
                    m.sellerSignature = _sign(SELLER_PK, h);
                }
                rules.mutualSettle(t, m, _noDelivery(), _noProof());
                assertEq(usdc.balanceOf(seller), sellerBefore + t.price);
            }
            assertEq(_held(t), 0);
            assertEq(usdc.balanceOf(adjudicator), t.fee);
        }
    }

    function test_rejectCarryingTheDeliveryFromHeld_isRefusedWithAGracePeriodToo() public {
        (H.Terms memory t, bytes32 id) = _fundedWithGrace(GRACE);
        (H.Delivery memory d,) = _delivery();
        H.Decision memory m = _primary(t, id, H.OUTCOME_REJECT);
        bytes memory sig = _deliverySig(id, d, SELLER_PK);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, m, d, sig);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held));
        assertEq(_held(t), PRICE + FEE);
    }

    function test_cureThenReject_holdsTheRedelivery_andTheReturnedOneCannotBeAccepted() public {
        (H.Terms memory t, bytes32 id) = _fundedWithGrace(GRACE);
        (H.Delivery memory first, H.SealedKey memory k) = _deliver(t, id);
        H.EarlyAccept memory forFirst = _early(t, id, BUYER_PK);
        _applyPrimaryCure(t, id);
        H.Delivery memory second = _redeliver(t, id, 1);
        _reject(t, id);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.earlyAccept(t, forFirst, first, "", k);
        H.EarlyAccept memory now_ = _early(t, id, BUYER_PK);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.earlyAccept(t, now_, first, "", k);
        now_.deliveryHash = hx.delivery(id, first);
        now_.signature = _sign(BUYER_PK, hx.early(id, buyer, now_));
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.earlyAccept(t, now_, first, "", k);
        rules.earlyAccept(t, _early(t, id, BUYER_PK), second, "", k);
        assertEq(uint8(_word(id).reason), uint8(IHoldbackRules.Reason.AcceptedAfterReject));
    }
}

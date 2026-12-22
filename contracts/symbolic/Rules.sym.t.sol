// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {AuthCaptureEscrow} from "commerce-payments/AuthCaptureEscrow.sol";

import {IHoldbackRules} from "../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../src/HoldbackTypes.sol";
import {BeaconAnswers, EscrowRecorder, RulesHarness} from "./Harness.sol";

contract RulesSymbolicTest is Test {
    address internal constant COLLECTOR = address(0xC011EC7);
    address internal constant TOKEN = address(0x70CE);
    uint64 internal constant EXPIRY_MARGIN = 86_400;
    uint64 internal constant BEACON_MARGIN = 29;
    uint64 internal constant LAST_TIMESTAMP = 253_402_387_139;

    EscrowRecorder internal escrow;
    RulesHarness internal rules;

    function setUp() public {
        escrow = new EscrowRecorder();
        rules = new RulesHarness(
            AuthCaptureEscrow(address(escrow)), COLLECTOR, EXPIRY_MARGIN, new BeaconAnswers(), TOKEN, BEACON_MARGIN
        );
    }

    function _start(H.Terms memory t, IHoldbackRules.Deal calldata d, bytes32 posted, uint40 time, uint120 held)
        internal
        returns (bytes32 id)
    {
        t.token = TOKEN;
        vm.warp(time);
        id = rules.idOf(t);
        rules.setDeal(id, d, posted);
        escrow.setHeld(held);
    }

    function _funded(H.Terms memory t) internal pure {
        H.Timing memory tm = t.timing;
        vm.assume(
            tm.offerExpiresAt < tm.fundBy && tm.fundBy < tm.deliverBy && tm.deliverBy < tm.judgeBy
                && tm.judgeBy < tm.fallbackBy
        );
        vm.assume(
            tm.fallbackBy <= LAST_TIMESTAMP && tm.appealDecideSec <= type(uint32).max
                && tm.rejectGraceSec <= type(uint32).max
        );
    }

    function _closed(IHoldbackRules.Stage s) internal pure returns (bool) {
        return s == IHoldbackRules.Stage.Released || s == IHoldbackRules.Stage.Refunded
            || s == IHoldbackRules.Stage.Settled;
    }

    function _noEscrowCall() internal view {
        assert(escrow.seen() == 0);
    }

    function _paymentOfTerms(H.Terms memory t, bytes32 id) internal view {
        if (escrow.seen() == 0) return;
        assert(!escrow.changed());
        AuthCaptureEscrow.PaymentInfo memory pi = escrow.first();
        assert(pi.operator == address(rules));
        assert(pi.payer == t.buyerPaymentAddress);
        assert(pi.receiver == t.sellerPayoutAddress);
        assert(pi.token == TOKEN);
        assert(uint256(pi.maxAmount) == t.price + t.fee);
        assert(uint256(pi.preApprovalExpiry) == t.timing.fundBy);
        assert(
            uint256(pi.authorizationExpiry)
                == uint256(t.timing.fallbackBy) + t.timing.appealDecideSec + t.timing.rejectGraceSec + EXPIRY_MARGIN
        );
        assert(pi.refundExpiry == pi.authorizationExpiry);
        assert(pi.feeReceiver == address(0));
        assert(pi.salt == uint256(id));
    }

    function _feeOnlyTo(address who) internal view {
        assert(escrow.fees() == 0 || escrow.feeReceiver() == who);
    }

    function check_closed_agreeAndFund(
        H.Terms memory t,
        bytes calldata sellerSignature,
        H.Acceptance calldata acc,
        H.Agree calldata ag,
        H.Funding calldata f,
        IHoldbackRules.Deal calldata d,
        bytes32 posted,
        uint40 time
    ) public {
        vm.assume(d.stage != IHoldbackRules.Stage.None);
        _start(t, d, posted, time, 0);
        try rules.agreeAndFund(t, sellerSignature, acc, ag, f) {
            assert(false);
        } catch {}
    }

    function check_closed_deliver(
        H.Terms memory t,
        H.Delivery calldata dv,
        bytes calldata sellerSignature,
        IHoldbackRules.Deal calldata d,
        bytes32 posted,
        uint40 time
    ) public {
        vm.assume(_closed(d.stage));
        _start(t, d, posted, time, 0);
        try rules.deliver(t, dv, sellerSignature) {
            assert(false);
        } catch {}
    }

    function check_closed_cancel(
        H.Terms memory t,
        H.Cancel calldata m,
        IHoldbackRules.Deal calldata d,
        bytes32 posted,
        uint40 time
    ) public {
        vm.assume(d.stage != IHoldbackRules.Stage.Held);
        _start(t, d, posted, time, 0);
        try rules.cancel(t, m) {
            assert(false);
        } catch {}
    }

    function check_closed_decide(
        H.Terms memory t,
        H.Decision calldata m,
        H.Delivery calldata dv,
        bytes calldata sellerSignature,
        IHoldbackRules.Deal calldata d,
        bytes32 posted,
        uint40 time
    ) public {
        vm.assume(_closed(d.stage) || d.stage == IHoldbackRules.Stage.Rejected);
        _start(t, d, posted, time, 0);
        try rules.decide(t, m, dv, sellerSignature) {
            assert(false);
        } catch {}
    }

    function check_closed_earlyAccept(
        H.Terms memory t,
        H.EarlyAccept calldata m,
        H.Delivery calldata dv,
        bytes calldata sellerSignature,
        H.SealedKey calldata k,
        IHoldbackRules.Deal calldata d,
        bytes32 posted,
        uint40 time
    ) public {
        vm.assume(_closed(d.stage));
        _start(t, d, posted, time, 0);
        try rules.earlyAccept(t, m, dv, sellerSignature, k) {
            assert(false);
        } catch {}
    }

    function check_closed_mutualSettle(
        H.Terms memory t,
        H.Mutual calldata m,
        H.Delivery calldata dv,
        H.SealedKey calldata k,
        IHoldbackRules.Deal calldata d,
        bytes32 posted,
        uint40 time
    ) public {
        vm.assume(_closed(d.stage));
        _start(t, d, posted, time, 0);
        try rules.mutualSettle(t, m, dv, k) {
            assert(false);
        } catch {}
    }

    function check_closed_timeouts(
        H.Terms memory t,
        IHoldbackRules.Deal calldata d,
        bytes32 posted,
        uint40 time,
        uint120 held
    ) public {
        vm.assume(_closed(d.stage));
        _start(t, d, posted, time, held);
        try rules.reclaim(t) {
            assert(false);
        } catch {}
        try rules.triggerFallback(t) {
            assert(false);
        } catch {}
        try rules.triggerDefault(t) {
            assert(false);
        } catch {}
        try rules.triggerRefund(t) {
            assert(false);
        } catch {}
        _noEscrowCall();
    }

    function check_reclaim(H.Terms memory t, IHoldbackRules.Deal calldata d, bytes32 posted, uint40 time, uint120 held)
        public
    {
        _funded(t);
        bytes32 id = _start(t, d, posted, time, held);
        try rules.reclaim(t) {
            assert(d.stage == IHoldbackRules.Stage.Held);
            assert(time >= t.timing.deliverBy);
            IHoldbackRules.Deal memory a = rules.dealOf(id);
            assert(a.stage == IHoldbackRules.Stage.Refunded && a.reason == IHoldbackRules.Reason.Reclaimed);
            assert(escrow.captures() == 0 && escrow.authorizes() == 0 && escrow.voids() <= 1);
            _paymentOfTerms(t, id);
        } catch {}
    }

    function check_triggerFallback(
        H.Terms memory t,
        IHoldbackRules.Deal calldata d,
        bytes32 posted,
        uint40 time,
        uint120 held
    ) public {
        bytes32 id = _start(t, d, posted, time, held);
        try rules.triggerFallback(t) {
            assert(d.stage == IHoldbackRules.Stage.Delivered);
            assert(time >= t.timing.judgeBy);
            assert(rules.dealOf(id).stage == IHoldbackRules.Stage.FallbackJudging);
            _noEscrowCall();
        } catch {}
    }

    function check_triggerDefault(
        H.Terms memory t,
        IHoldbackRules.Deal calldata d,
        bytes32 posted,
        uint40 time,
        uint120 held
    ) public {
        _funded(t);
        bytes32 id = _start(t, d, posted, time, held);
        try rules.triggerDefault(t) {
            if (d.stage == IHoldbackRules.Stage.FallbackJudging) {
                assert(time >= t.timing.fallbackBy);
            } else {
                assert(d.stage == IHoldbackRules.Stage.Escalated);
                assert(uint256(time) >= uint256(d.t1) + t.timing.appealDecideSec);
            }
            IHoldbackRules.Deal memory a = rules.dealOf(id);
            assert(a.stage == IHoldbackRules.Stage.Refunded && a.reason == IHoldbackRules.Reason.Defaulted);
            assert(escrow.captures() == 0 && escrow.authorizes() == 0 && escrow.voids() <= 1);
            _paymentOfTerms(t, id);
        } catch {}
    }

    function check_triggerRefund(
        H.Terms memory t,
        IHoldbackRules.Deal calldata d,
        bytes32 posted,
        uint40 time,
        uint120 held
    ) public {
        _funded(t);
        bytes32 id = _start(t, d, posted, time, held);
        try rules.triggerRefund(t) {
            assert(d.stage == IHoldbackRules.Stage.Rejected);
            assert(uint256(time) >= uint256(d.t1) + t.timing.rejectGraceSec);
            IHoldbackRules.Deal memory a = rules.dealOf(id);
            assert(a.stage == IHoldbackRules.Stage.Refunded && a.reason == IHoldbackRules.Reason.Decided);
            assert(a.decider == d.decider);
            assert(escrow.captures() == 0 && escrow.authorizes() == 0 && escrow.voids() <= 1);
            if (t.price == 0) assert(escrow.voids() == 0);
            _paymentOfTerms(t, id);
        } catch {}
    }

    function check_deliver(
        H.Terms memory t,
        H.Delivery calldata dv,
        bytes calldata sellerSignature,
        IHoldbackRules.Deal calldata d,
        bytes32 posted,
        uint40 time,
        bool returned
    ) public {
        bytes32 id = _start(t, d, posted, time, 0);
        rules.setReturned(id, rules.deliveryHashFor(id, dv), returned);
        try rules.deliver(t, dv, sellerSignature) {
            assert(d.stage == IHoldbackRules.Stage.Held);
            assert(time < t.timing.deliverBy);
            assert(dv.attempt == 1);
            assert(!returned);
            assert(rules.dealOf(id).stage == IHoldbackRules.Stage.Delivered);
            assert(rules.deliveryHashOf(id) == rules.deliveryHashFor(id, dv));
            _noEscrowCall();
        } catch {}
    }

    function check_cancel(
        H.Terms memory t,
        H.Cancel calldata m,
        IHoldbackRules.Deal calldata d,
        bytes32 posted,
        uint40 time,
        uint120 held
    ) public {
        _funded(t);
        bytes32 id = _start(t, d, posted, time, held);
        try rules.cancel(t, m) {
            assert(d.stage == IHoldbackRules.Stage.Held);
            assert(time < m.expiresAt && time < t.timing.deliverBy);
            assert(posted == bytes32(0));
            IHoldbackRules.Deal memory a = rules.dealOf(id);
            assert(a.stage == IHoldbackRules.Stage.Refunded && a.reason == IHoldbackRules.Reason.Cancelled);
            assert(a.decider == d.decider);
            assert(escrow.captures() == 0 && escrow.authorizes() == 0 && escrow.voids() <= 1);
            _paymentOfTerms(t, id);
        } catch {}
    }

    function check_agreeAndFund(
        H.Terms memory t,
        bytes calldata sellerSignature,
        H.Acceptance calldata acc,
        H.Agree calldata ag,
        H.Funding calldata f,
        IHoldbackRules.Deal calldata d,
        bytes32 posted,
        uint40 time
    ) public {
        bytes32 id = _start(t, d, posted, time, 0);
        try rules.agreeAndFund(t, sellerSignature, acc, ag, f) returns (bytes32 funded) {
            assert(funded == id);
            assert(d.stage == IHoldbackRules.Stage.None);
            H.Timing memory tm = t.timing;
            assert(time < tm.offerExpiresAt && time < acc.expiresAt && time < ag.expiresAt);
            assert(
                tm.offerExpiresAt < tm.fundBy && tm.fundBy < tm.deliverBy && tm.deliverBy < tm.judgeBy
                    && tm.judgeBy < tm.fallbackBy
            );
            assert(tm.maxSubmissions == 1 && tm.appealDecideSec >= 1 && tm.appealWindowSec == 0);
            assert(tm.disputeBy == 0 && tm.disputeJudgeSec == 0 && tm.disputeFallbackSec == 0);
            assert(tm.fallbackBy <= LAST_TIMESTAMP && tm.appealDecideSec <= type(uint32).max);
            assert(tm.rejectGraceSec <= type(uint32).max);
            assert(t.releaseHash == keccak256("on_decision") || t.releaseHash == keccak256("on_decision_and_key"));
            assert(acc.bondReserved == 0);
            assert(rules.dealOf(id).stage == IHoldbackRules.Stage.Held);
            assert(escrow.authorizes() == 1 && escrow.authorized() == t.price + t.fee);
            assert(escrow.collector() == COLLECTOR);
            assert(escrow.captures() == 0 && escrow.voids() == 0);
            _paymentOfTerms(t, id);
        } catch {}
    }

    function check_decide(
        H.Terms memory t,
        H.Decision calldata m,
        H.Delivery calldata dv,
        bytes calldata sellerSignature,
        IHoldbackRules.Deal calldata d,
        bytes32 posted,
        uint40 time,
        bool returned
    ) public {
        _funded(t);
        bytes32 id = _start(t, d, posted, time, 0);
        rules.setReturned(id, rules.deliveryHashFor(id, dv), returned);
        try rules.decide(t, m, dv, sellerSignature) {
            assert(time < m.expiresAt);
            address turn;
            if (d.stage == IHoldbackRules.Stage.Held) {
                assert(time < t.timing.deliverBy && !returned);
                assert(m.outcome == 0 || m.outcome == 3);
                turn = t.adjudicator;
            } else if (d.stage == IHoldbackRules.Stage.Delivered) {
                assert(time < t.timing.judgeBy);
                turn = t.adjudicator;
            } else if (d.stage == IHoldbackRules.Stage.FallbackJudging) {
                assert(time < t.timing.fallbackBy);
                turn = t.fallbackAdjudicator;
            } else {
                assert(d.stage == IHoldbackRules.Stage.Escalated);
                assert(uint256(time) < uint256(d.t1) + t.timing.appealDecideSec);
                turn = t.appealAdjudicator;
            }
            IHoldbackRules.Deal memory a = rules.dealOf(id);
            if (a.stage == IHoldbackRules.Stage.Held) {
                assert(m.outcome == 3 && turn == t.adjudicator);
                assert(d.stage == IHoldbackRules.Stage.Held || d.stage == IHoldbackRules.Stage.Delivered);
                assert(time < t.timing.deliverBy && m.expiresAt <= t.timing.deliverBy);
                assert(m.seed == bytes32(0));
                assert(rules.returnedOf(id, m.deliveryHash));
                _noEscrowCall();
            } else if (a.stage == IHoldbackRules.Stage.Escalated) {
                assert(d.stage == IHoldbackRules.Stage.Delivered || d.stage == IHoldbackRules.Stage.FallbackJudging);
                _noEscrowCall();
            } else if (a.stage == IHoldbackRules.Stage.Released) {
                assert(a.reason == IHoldbackRules.Reason.Decided);
                assert(escrow.captures() == 1 && escrow.voids() == 0);
                assert(escrow.captured() == t.price + t.fee && escrow.fees() == t.fee);
            } else if (a.stage == IHoldbackRules.Stage.Rejected) {
                assert(t.timing.rejectGraceSec > 0 && d.stage != IHoldbackRules.Stage.Held);
                assert(a.reason == IHoldbackRules.Reason.Open && a.t1 == time);
                assert(escrow.captured() == t.fee && escrow.fees() == t.fee);
                assert(escrow.captures() == (t.fee > 0 ? 1 : 0) && escrow.voids() == 0);
            } else {
                assert(a.stage == IHoldbackRules.Stage.Refunded && a.reason == IHoldbackRules.Reason.Decided);
                assert(t.timing.rejectGraceSec == 0 && d.stage != IHoldbackRules.Stage.Held);
                assert(escrow.captured() == t.fee && escrow.fees() == t.fee);
                assert(escrow.captures() == (t.fee > 0 ? 1 : 0));
                assert(escrow.voids() == (t.price > 0 ? 1 : 0));
            }
            assert(escrow.authorizes() == 0);
            _feeOnlyTo(turn);
            _paymentOfTerms(t, id);
        } catch {}
    }

    function check_earlyAccept(
        H.Terms memory t,
        H.EarlyAccept calldata m,
        H.Delivery calldata dv,
        bytes calldata sellerSignature,
        H.SealedKey calldata k,
        IHoldbackRules.Deal calldata d,
        bytes32 posted,
        uint40 time,
        bool returned
    ) public {
        _funded(t);
        bytes32 id = _start(t, d, posted, time, 0);
        rules.setReturned(id, rules.deliveryHashFor(id, dv), returned);
        try rules.earlyAccept(t, m, dv, sellerSignature, k) {
            bool rejected = d.stage == IHoldbackRules.Stage.Rejected;
            assert(rejected || d.stage == IHoldbackRules.Stage.Held || d.stage == IHoldbackRules.Stage.Delivered);
            if (d.stage == IHoldbackRules.Stage.Held) assert(time < t.timing.deliverBy);
            if (rejected) assert(uint256(time) < uint256(d.t1) + t.timing.rejectGraceSec);
            assert(m.afterReject == rejected);
            assert(time < m.expiresAt);
            IHoldbackRules.Deal memory a = rules.dealOf(id);
            assert(a.stage == IHoldbackRules.Stage.Released);
            assert(
                a.reason == (rejected ? IHoldbackRules.Reason.AcceptedAfterReject : IHoldbackRules.Reason.AcceptedEarly)
            );
            assert(escrow.captured() == t.price && escrow.fees() == 0);
            assert(escrow.captures() == (t.price > 0 ? 1 : 0));
            assert(escrow.voids() == (t.fee > 0 && !rejected ? 1 : 0));
            assert(escrow.authorizes() == 0);
            _feeOnlyTo(address(0));
            _paymentOfTerms(t, id);
        } catch {}
    }

    function check_mutualSettle(
        H.Terms memory t,
        H.Mutual calldata m,
        H.Delivery calldata dv,
        H.SealedKey calldata k,
        IHoldbackRules.Deal calldata d,
        bytes32 posted,
        uint40 time,
        bool returned
    ) public {
        _funded(t);
        bytes32 id = _start(t, d, posted, time, 0);
        rules.setReturned(id, m.deliveryHash, returned);
        try rules.mutualSettle(t, m, dv, k) {
            bool rejected = d.stage == IHoldbackRules.Stage.Rejected;
            assert(
                rejected || d.stage == IHoldbackRules.Stage.Held || d.stage == IHoldbackRules.Stage.Delivered
                    || d.stage == IHoldbackRules.Stage.FallbackJudging || d.stage == IHoldbackRules.Stage.Escalated
            );
            if (rejected) assert(uint256(time) < uint256(d.t1) + t.timing.rejectGraceSec);
            assert(m.afterReject == rejected);
            assert(time < m.expiresAt);
            IHoldbackRules.Deal memory a = rules.dealOf(id);
            assert(a.stage == IHoldbackRules.Stage.Settled && a.reason == IHoldbackRules.Reason.Settled);
            assert(escrow.captured() <= t.price && escrow.fees() == 0);
            assert(escrow.captures() <= 1 && escrow.voids() <= 1 && escrow.authorizes() == 0);
            assert((escrow.voids() == 1) == (escrow.captured() < (rejected ? t.price : t.price + t.fee)));
            _feeOnlyTo(address(0));
            _paymentOfTerms(t, id);
        } catch {}
    }

    function check_paymentInfo_isExact(H.Terms memory t) public view {
        t.token = TOKEN;
        try rules.paymentInfoOf(t) returns (AuthCaptureEscrow.PaymentInfo memory pi) {
            assert(t.price <= type(uint256).max - t.fee);
            assert(uint256(pi.maxAmount) == t.price + t.fee);
            assert(
                uint256(pi.authorizationExpiry)
                    == uint256(t.timing.fallbackBy) + t.timing.appealDecideSec + t.timing.rejectGraceSec + EXPIRY_MARGIN
            );
            assert(uint256(pi.preApprovalExpiry) == t.timing.fundBy || t.timing.fundBy > type(uint48).max);
        } catch {}
    }

    function check_paymentInfo_fundByFits(H.Terms memory t) public view {
        vm.assume(t.timing.fundBy < t.timing.fallbackBy && t.timing.fallbackBy <= LAST_TIMESTAMP);
        t.token = TOKEN;
        try rules.paymentInfoOf(t) returns (AuthCaptureEscrow.PaymentInfo memory pi) {
            assert(uint256(pi.preApprovalExpiry) == t.timing.fundBy);
        } catch {}
    }
}

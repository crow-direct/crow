// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AuthCaptureEscrow} from "commerce-payments/AuthCaptureEscrow.sol";

import {HoldbackRules} from "../../src/HoldbackRules.sol";
import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {GraceBase} from "../unit/RejectGrace.t.sol";

contract ReviewMoneyPathsTest is GraceBase {
    uint256 internal constant PAY_PK = 0x9A1D;
    address internal pay;
    address internal payout;

    struct Exp {
        uint256 toPayout;
        uint256 toPay;
        uint256 toDecider;
        address decider;
    }

    function setUp() public override {
        super.setUp();
        pay = vm.addr(PAY_PK);
        payout = makeAddr("review payout");
        usdc.mint(pay, 1_000_000_000_000);
    }

    function _open(uint256 price, uint256 fee, uint64 grace) internal returns (H.Terms memory t, bytes32 id) {
        t = _terms();
        (t.price, t.fee) = (price, fee);
        t.timing.rejectGraceSec = grace;
        (t.buyerPaymentAddress, t.sellerPayoutAddress) = (pay, payout);
        id = rules.agreeAndFund(
            t, _sellerSig(t, SELLER_PK), _acceptance(t, ADJ_PK), _agree(t, BUYER_PK), _erc3009(t, PAY_PK)
        );
    }

    function _settle(H.Terms memory t, bytes32 id, uint256 toSeller) internal view returns (H.Mutual memory m) {
        m.deliveryHash = rules.deliveryHashOf(id);
        m.hasDelivery = m.deliveryHash != bytes32(0);
        m.afterReject = _stage(id) == IHoldbackRules.Stage.Rejected;
        uint256 rest = t.price - toSeller;
        m.payouts = new H.Payout[]((toSeller > 0 ? 1 : 0) + (rest > 0 ? 1 : 0));
        uint256 i;
        if (toSeller > 0) m.payouts[i++] = H.Payout(t.sellerPayoutAddress, toSeller);
        if (rest > 0) m.payouts[i] = H.Payout(t.buyerPaymentAddress, rest);
        m.expiresAt = type(uint64).max;
        bytes32 h = hx.mutual(id, t.token, m);
        m.buyerSignature = _sign(BUYER_PK, h);
        m.sellerSignature = _sign(SELLER_PK, h);
    }

    function _bal() internal view returns (uint256[7] memory b) {
        b = [
            usdc.balanceOf(pay),
            usdc.balanceOf(payout),
            usdc.balanceOf(adjudicator),
            usdc.balanceOf(fallbackAdj),
            usdc.balanceOf(appealAdj),
            usdc.balanceOf(buyer),
            usdc.balanceOf(seller)
        ];
    }

    function _scenario(uint256 s, uint256 e, H.Terms memory t, bytes32 id)
        internal
        returns (bytes memory closing, Exp memory x)
    {
        (H.Delivery memory d, H.SealedKey memory k) = _delivery();
        (uint256 p, uint256 f) = (t.price, t.fee);
        if (s <= 5) {
            _deliver(t, id);
            uint8 role = uint8(s / 2);
            uint8 outcome = s % 2 == 0 ? H.OUTCOME_ACCEPT : H.OUTCOME_REJECT;
            H.Decision memory m;
            if (role == H.ROLE_PRIMARY) {
                m = _primary(t, id, outcome);
            } else if (role == H.ROLE_FALLBACK) {
                uint64 r = _toFallback(t, id);
                m = _signDecision(t, id, _beaconDecision(id, role, outcome, r), fallbackAdj, FB_PK);
            } else {
                uint64 r = _escalate(t, id);
                m = _signDecision(t, id, _beaconDecision(id, role, outcome, r), appealAdj, AP_PK);
            }
            closing = abi.encodeCall(HoldbackRules.decide, (t, m, outcome == H.OUTCOME_ACCEPT ? d : _noDelivery(), ""));
            (x.decider, x.toDecider) = (_who(role), f);
            if (outcome == H.OUTCOME_ACCEPT) {
                x.toPayout = p;
                return (closing, x);
            }
            if (t.timing.rejectGraceSec == 0) {
                x.toPay = p;
                return (closing, x);
            }
            (bool ok,) = address(rules).call(closing);
            assertTrue(ok, "the reject lands");
            assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Rejected), "Rejected");
            assertEq(_held(t), p, "the price alone stays held");
            if (e == 0) {
                closing = abi.encodeCall(HoldbackRules.earlyAccept, (t, _early(t, id, BUYER_PK), d, "", k));
                x.toPayout = p;
            } else if (e == 1) {
                closing =
                    abi.encodeCall(HoldbackRules.mutualSettle, (t, _settle(t, id, p / 2), _noDelivery(), _noProof()));
                (x.toPayout, x.toPay) = (p / 2, p - p / 2);
            } else {
                vm.warp(uint256(rules.dealOf(id).t1) + t.timing.rejectGraceSec);
                closing = abi.encodeCall(HoldbackRules.triggerRefund, (t));
                x.toPay = p;
            }
            return (closing, x);
        }
        if (s == 6 || s == 7) {
            bytes memory sig = _deliverySig(id, d, SELLER_PK);
            if (s == 7) {
                _deliver(t, id);
                sig = "";
            }
            closing = abi.encodeCall(HoldbackRules.earlyAccept, (t, _early(t, id, BUYER_PK), d, sig, k));
            (x.toPayout, x.toPay) = (p, f);
        } else if (s <= 11) {
            uint256 toSeller = p / 2;
            if (s >= 9) _deliver(t, id);
            if (s == 10) {
                _toFallback(t, id);
                toSeller = 0;
            }
            if (s == 11) {
                _escalate(t, id);
                toSeller = p;
            }
            closing =
                abi.encodeCall(HoldbackRules.mutualSettle, (t, _settle(t, id, toSeller), _noDelivery(), _noProof()));
            (x.toPayout, x.toPay) = (toSeller, p - toSeller + f);
        } else {
            x.toPay = p + f;
            if (s == 12) {
                H.Cancel memory c = H.Cancel({
                    reasonCode: keccak256("review"),
                    nonce: keccak256("review cancel"),
                    expiresAt: type(uint64).max,
                    signature: ""
                });
                c.signature = _sign(SELLER_PK, hx.cancel(id, t.seller, c));
                closing = abi.encodeCall(HoldbackRules.cancel, (t, c));
            } else if (s == 13) {
                vm.warp(t.timing.deliverBy);
                closing = abi.encodeCall(HoldbackRules.reclaim, (t));
            } else {
                _deliver(t, id);
                if (s == 14) {
                    vm.warp(t.timing.judgeBy);
                    rules.triggerFallback(t);
                    vm.warp(t.timing.fallbackBy);
                } else {
                    _escalate(t, id);
                    vm.warp(uint256(rules.dealOf(id).t1) + t.timing.appealDecideSec);
                }
                closing = abi.encodeCall(HoldbackRules.triggerDefault, (t));
            }
        }
    }

    function _check(uint256 s, uint256 e, uint256 price, uint256 fee, uint64 grace) internal {
        string memory tag = string.concat(
            "s",
            vm.toString(s),
            " e",
            vm.toString(e),
            " P",
            vm.toString(price),
            " F",
            vm.toString(fee),
            " G",
            vm.toString(uint256(grace))
        );
        uint256[7] memory b0 = _bal();
        (H.Terms memory t, bytes32 id) = _open(price, fee, grace);
        assertEq(_held(t), price + fee, tag);
        (bytes memory closing, Exp memory x) = _scenario(s, e, t, id);
        (bool ok,) = address(rules).call(closing);
        assertTrue(ok, string.concat(tag, ": the closing call"));

        _assertPaid(b0, x, price, fee, tag);
        assertEq(_held(t), 0, string.concat(tag, ": nothing stays in the token store"));
        AuthCaptureEscrow.PaymentInfo memory pi = _pi(t);
        (, uint120 capturable,) = escrow.paymentState(escrow.getHash(pi));
        assertEq(capturable, 0, string.concat(tag, ": nothing stays capturable"));
        IHoldbackRules.Stage st = _stage(id);
        assertTrue(
            st == IHoldbackRules.Stage.Released || st == IHoldbackRules.Stage.Refunded
                || st == IHoldbackRules.Stage.Settled,
            string.concat(tag, ": closed")
        );

        for (uint256 i; i < 2; i++) {
            (ok,) = address(rules).call(closing);
            assertFalse(ok, string.concat(tag, ": the closing call again"));
            (ok,) = address(rules).call(abi.encodeCall(HoldbackRules.reclaim, (t)));
            assertFalse(ok, string.concat(tag, ": reclaim"));
            (ok,) = address(rules).call(abi.encodeCall(HoldbackRules.triggerFallback, (t)));
            assertFalse(ok, string.concat(tag, ": triggerFallback"));
            (ok,) = address(rules).call(abi.encodeCall(HoldbackRules.triggerDefault, (t)));
            assertFalse(ok, string.concat(tag, ": triggerDefault"));
            (ok,) = address(rules).call(abi.encodeCall(HoldbackRules.triggerRefund, (t)));
            assertFalse(ok, string.concat(tag, ": triggerRefund"));
            vm.prank(pay);
            (ok,) = address(escrow).call(abi.encodeCall(AuthCaptureEscrow.reclaim, (pi)));
            assertFalse(ok, string.concat(tag, ": the payer's reclaim on the escrow"));
            vm.warp(uint256(pi.authorizationExpiry) + 1);
        }
        _assertPaid(b0, x, price, fee, tag);
    }

    function _assertPaid(uint256[7] memory b0, Exp memory x, uint256 price, uint256 fee, string memory tag)
        internal
        view
    {
        uint256[7] memory b1 = _bal();
        assertEq(x.toPayout + x.toPay + x.toDecider, price + fee, string.concat(tag, ": expectation adds up"));
        assertEq(b1[0], b0[0] - price - fee + x.toPay, string.concat(tag, ": payment address"));
        assertEq(b1[1], b0[1] + x.toPayout, string.concat(tag, ": payout address"));
        assertEq((b1[2] - b0[2]) + (b1[3] - b0[3]) + (b1[4] - b0[4]), x.toDecider, string.concat(tag, ": adjudicators"));
        if (x.decider != address(0)) {
            uint256 at = x.decider == adjudicator ? 2 : x.decider == fallbackAdj ? 3 : 4;
            assertEq(b1[at] - b0[at], x.toDecider, string.concat(tag, ": the deciding adjudicator"));
        }
        assertEq(b1[5], b0[5], string.concat(tag, ": the buyer's signing address"));
        assertEq(b1[6], b0[6], string.concat(tag, ": the seller's signing address"));
    }

    function test_everyMoneyPath_conservesTheHold_paysOnlyTheThreeAddresses_andRunsOnce() public {
        uint256[2][4] memory combos = [[PRICE, FEE], [uint256(0), FEE], [PRICE, uint256(0)], [uint256(1), 2 * FEE]];
        uint64[2] memory graces = [uint64(0), GRACE];
        uint256 n;
        for (uint256 c; c < 4; c++) {
            for (uint256 g; g < 2; g++) {
                for (uint256 s; s < 16; s++) {
                    uint256 exits = (s <= 5 && s % 2 == 1 && graces[g] > 0) ? 3 : 1;
                    for (uint256 e; e < exits; e++) {
                        _check(s, e, combos[c][0], combos[c][1], graces[g]);
                        n++;
                    }
                }
            }
        }
        emit log_named_uint("closing paths checked", n);
    }

    function _latestRejectAtMarginZero()
        internal
        returns (H.Terms memory t, bytes32 id, H.Delivery memory d, H.SealedKey memory k, uint256 end)
    {
        rules = new HoldbackRules(escrow, address(collector3009), 0, sim, address(usdc), 0);
        (t, id) = _open(PRICE, FEE, type(uint32).max);
        (d, k) = _deliver(t, id);
        uint64 r = _toFallback(t, id);
        vm.warp(uint256(t.timing.fallbackBy) - 1);
        rules.decide(
            t,
            _signDecision(t, id, _beaconDecision(id, H.ROLE_FALLBACK, H.OUTCOME_ESCALATE, r), fallbackAdj, FB_PK),
            _noDelivery(),
            ""
        );
        uint256 t1 = rules.dealOf(id).t1;
        assertEq(t1, uint256(t.timing.fallbackBy) - 1, "the latest escalation");
        uint64 next = rules.BEACON().roundAt(t1) + 1;
        vm.warp(t1 + t.timing.appealDecideSec - 1);
        rules.decide(
            t,
            _signDecision(t, id, _beaconDecision(id, H.ROLE_APPEAL, H.OUTCOME_REJECT, next), appealAdj, AP_PK),
            _noDelivery(),
            ""
        );
        end = uint256(rules.dealOf(id).t1) + type(uint32).max;
        assertEq(end + 2, uint256(_pi(t).authorizationExpiry), "the grace ends two seconds before the expiry");
        assertEq(usdc.balanceOf(appealAdj), FEE, "the appeal adjudicator has its fee");
    }

    function test_marginZero_largestGrace_latestReject_theLastAcceptStillCaptures() public {
        (H.Terms memory t, bytes32 id, H.Delivery memory d, H.SealedKey memory k, uint256 end) =
            _latestRejectAtMarginZero();
        AuthCaptureEscrow.PaymentInfo memory pi = _pi(t);
        vm.warp(end - 1);
        vm.prank(pay);
        (bool ok,) = address(escrow).call(abi.encodeCall(AuthCaptureEscrow.reclaim, (pi)));
        assertFalse(ok, "the payer cannot reclaim during the grace");
        rules.earlyAccept(t, _early(t, id, BUYER_PK), d, "", k);
        assertEq(usdc.balanceOf(payout), PRICE, "the last accept pays the payout address");
        assertEq(_held(t), 0);
    }

    function test_marginZero_largestGrace_latestReject_theRefundOpensBeforeThePayersReclaim() public {
        (H.Terms memory t,,,, uint256 end) = _latestRejectAtMarginZero();
        AuthCaptureEscrow.PaymentInfo memory pi = _pi(t);
        uint256 payBefore = usdc.balanceOf(pay);
        vm.warp(end + 1);
        vm.prank(pay);
        (bool ok,) = address(escrow).call(abi.encodeCall(AuthCaptureEscrow.reclaim, (pi)));
        assertFalse(ok, "no reclaim on the escrow in the second between the grace end and the expiry");
        rules.triggerRefund(t);
        assertEq(usdc.balanceOf(pay) - payBefore, PRICE, "the refund returns the price");
        assertEq(_held(t), 0);
    }
}

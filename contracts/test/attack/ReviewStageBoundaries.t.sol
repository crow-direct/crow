// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AuthCaptureEscrow} from "commerce-payments/AuthCaptureEscrow.sol";

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {ReviewStageBase} from "./ReviewStageBase.sol";

contract ReviewReenteringSigner {
    address public target;
    bytes public payload;

    function arm(address target_, bytes calldata payload_) external {
        (target, payload) = (target_, payload_);
    }

    function isValidSignature(bytes32, bytes calldata) external returns (bytes4) {
        if (payload.length == 0) return 0x1626ba7e;
        (bool ok,) = target.call(payload);
        return ok ? bytes4(0xffffffff) : bytes4(0x1626ba7e);
    }
}

contract ReviewStageBoundariesTest is ReviewStageBase {
    function test_offerExpiresAt_fundingLandsUntilTheSecondBefore() public {
        H.Terms memory t = _terms();
        bytes memory fund = abi.encodeCall(
            rules.agreeAndFund,
            (t, _sellerSig(t, SELLER_PK), _acceptance(t, ADJ_PK), _agree(t, BUYER_PK), _erc3009(t, BUYER_PK))
        );
        vm.warp(t.timing.offerExpiresAt - 1);
        assertTrue(_can(fund), "funds at offerExpiresAt - 1");
        vm.warp(t.timing.offerExpiresAt);
        assertFalse(_can(fund), "refused at offerExpiresAt");
    }

    function test_deliverBy_inHeld_everyDeliveryPathAndTheCancelStopWhereTheReclaimStarts() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d1, H.SealedKey memory k) = _delivery();
        bytes memory s1 = _deliverySig(id, d1, SELLER_PK);
        bytes[6] memory step = [
            abi.encodeCall(rules.deliver, (t, d1, s1)),
            abi.encodeCall(rules.cancel, (t, _sellerCancel(t, id))),
            abi.encodeCall(rules.decide, (t, _primary(t, id, H.OUTCOME_ACCEPT), d1, s1)),
            abi.encodeCall(rules.decide, (t, _primaryCure(t, id), d1, s1)),
            abi.encodeCall(rules.earlyAccept, (t, _early(t, id, BUYER_PK), d1, s1, k)),
            abi.encodeCall(rules.mutualSettle, (t, _mutual(t, id, hx.delivery(id, d1), true, true, false, PRICE), d1, k))
        ];
        bytes memory reclaim = abi.encodeCall(rules.reclaim, (t));

        vm.warp(t.timing.deliverBy - 1);
        for (uint256 i; i < 6; i++) {
            assertTrue(_can(step[i]), "lands at deliverBy - 1");
        }
        assertFalse(_can(reclaim), "no reclaim at deliverBy - 1");

        vm.warp(t.timing.deliverBy);
        for (uint256 i; i < 5; i++) {
            assertFalse(_can(step[i]), "refused at deliverBy");
        }
        assertTrue(_can(reclaim), "reclaim at deliverBy");
        assertTrue(_can(step[5]), "known overlap: the key-bearing settlement and the reclaim are both valid");
    }

    function test_deliverBy_afterAReturn_theAcceptAndTheRedeliveryStop_andLateWorkAndTheReclaimStart() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d1, H.SealedKey memory k) = _deliver(t, id);
        vm.warp(t.timing.deliverBy - 1);
        _applyPrimaryCure(t, id);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "a return for cure lands in the last second");

        (H.Delivery memory d2,) = _redelivery(1);
        (H.Delivery memory d3,) = _redelivery(2);
        bytes memory acceptReturned = abi.encodeCall(rules.earlyAccept, (t, _early(t, id, BUYER_PK), d1, "", k));
        bytes memory redeliver = abi.encodeCall(rules.deliver, (t, d2, _deliverySig(id, d2, SELLER_PK)));
        bytes memory lateWork = abi.encodeCall(
            rules.mutualSettle, (t, _mutual(t, id, hx.delivery(id, d3), true, true, false, PRICE), d3, k)
        );
        bytes memory onReturned = abi.encodeCall(
            rules.mutualSettle, (t, _mutual(t, id, hx.delivery(id, d1), true, false, false, PRICE / 2), d1, _noProof())
        );
        bytes memory reclaim = abi.encodeCall(rules.reclaim, (t));
        bytes memory cancel = abi.encodeCall(rules.cancel, (t, _sellerCancel(t, id)));

        assertTrue(_can(acceptReturned), "accept of the returned delivery at deliverBy - 1");
        assertTrue(_can(redeliver), "redelivery at deliverBy - 1");
        assertFalse(_can(lateWork), "no late work before deliverBy");
        assertTrue(_can(onReturned), "a settlement on the returned delivery");
        assertFalse(_can(reclaim), "no reclaim at deliverBy - 1");
        assertFalse(_can(cancel), "no cancel once a delivery was posted");

        vm.warp(t.timing.deliverBy);
        assertFalse(_can(acceptReturned), "D142: no accept from deliverBy");
        assertFalse(_can(redeliver), "no redelivery from deliverBy");
        assertTrue(_can(lateWork), "late work from deliverBy");
        assertTrue(_can(onReturned), "known overlap with the reclaim (NV-2, NV-10)");
        assertTrue(_can(reclaim), "reclaim at deliverBy");

        rules.reclaim(t);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded), "the reclaim closes the deal");
        assertEq(_held(t), 0, "the reclaim empties the hold");
        assertFalse(_can(lateWork), "no late work after the reclaim");
        assertFalse(_can(onReturned), "no settlement after the reclaim");
        assertFalse(_can(reclaim), "no second reclaim");
    }

    function test_judgeBy_thePrimaryStopsWhereTheFallbackStarts() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        bytes memory reject = abi.encodeCall(rules.decide, (t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), ""));
        bytes memory takeover = abi.encodeCall(rules.triggerFallback, (t));
        bytes memory early = abi.encodeCall(rules.earlyAccept, (t, _early(t, id, BUYER_PK), d, "", k));

        vm.warp(t.timing.judgeBy - 1);
        assertTrue(_can(reject), "the primary decides at judgeBy - 1");
        assertFalse(_can(takeover), "no takeover at judgeBy - 1");
        assertTrue(_can(early), "the buyer accepts at judgeBy - 1");
        vm.warp(t.timing.judgeBy);
        assertFalse(_can(reject), "the primary is refused at judgeBy");
        assertTrue(_can(takeover), "the takeover opens at judgeBy");
        assertTrue(_can(early), "known overlap (H-2 limit): the accept in Delivered has no deadline");
    }

    function test_fallbackBy_theFallbackStopsWhereTheDefaultStarts() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        uint64 round = _toFallback(t, id);
        bytes memory reject = abi.encodeCall(
            rules.decide,
            (
                t,
                _signDecision(t, id, _beaconDecision(id, H.ROLE_FALLBACK, H.OUTCOME_REJECT, round), fallbackAdj, FB_PK),
                _noDelivery(),
                ""
            )
        );
        bytes memory dflt = abi.encodeCall(rules.triggerDefault, (t));

        vm.warp(t.timing.fallbackBy - 1);
        assertTrue(_can(reject), "the fallback decides at fallbackBy - 1");
        assertFalse(_can(dflt), "no default at fallbackBy - 1");
        vm.warp(t.timing.fallbackBy);
        assertFalse(_can(reject), "the fallback is refused at fallbackBy");
        assertTrue(_can(dflt), "the default opens at fallbackBy");
    }

    function test_escalationWindow_ofTwoSecondsGivesOneSecond_andOfOneSecondGivesNone() public {
        for (uint64 window = 2; window >= 1; window--) {
            setUp();
            H.Terms memory t = _terms();
            t.timing.appealDecideSec = window;
            bytes32 id = _fund(t);
            _deliver(t, id);
            vm.warp(t.timing.judgeBy - 1);
            rules.decide(t, _primary(t, id, H.OUTCOME_ESCALATE), _noDelivery(), "");
            uint64 t1 = t.timing.judgeBy - 1;
            assertEq(rules.dealOf(id).t1, t1, "the escalation lands in the primary's last second");
            bytes memory decision = abi.encodeCall(
                rules.decide,
                (
                    t,
                    _signDecision(t, id, _beaconDecision(id, H.ROLE_APPEAL, H.OUTCOME_REJECT, t1 + 1), appealAdj, AP_PK),
                    _noDelivery(),
                    ""
                )
            );
            bytes memory dflt = abi.encodeCall(rules.triggerDefault, (t));

            assertFalse(_can(decision), "the round is not out in the escalation's own second");
            assertFalse(_can(dflt), "no default in the escalation's own second");
            vm.warp(t1 + 1);
            assertEq(_can(decision), window == 2, "the decision has one second with a window of 2 s, none with 1 s");
            assertEq(_can(dflt), window == 1, "no second takes both the decision and the default");
            vm.warp(t1 + 2);
            assertFalse(_can(decision), "the decision is refused once the window ends");
            assertTrue(_can(dflt), "the default always opens");
        }
    }

    function test_graceEnd_afterAnAppealReject_runsFromTheReject() public {
        (H.Terms memory t, bytes32 id) = _fundedWithGrace(GRACE);
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        uint256 escalatedAt = vm.getBlockTimestamp();
        _rejectAs(H.ROLE_APPEAL, t, id);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Rejected));
        uint256 rejectedAt = vm.getBlockTimestamp();
        assertGt(rejectedAt, escalatedAt);
        assertEq(rules.dealOf(id).t1, rejectedAt, "t1 is the reject's time now");
        bytes memory accept = abi.encodeCall(rules.earlyAccept, (t, _early(t, id, BUYER_PK), d, "", k));
        bytes memory settle = abi.encodeCall(
            rules.mutualSettle,
            (t, _mutual(t, id, rules.deliveryHashOf(id), true, false, true, PRICE / 2), d, _noProof())
        );
        bytes memory refund = abi.encodeCall(rules.triggerRefund, (t));

        vm.warp(rejectedAt + GRACE - 1);
        assertTrue(_can(accept), "the accept lands in the last second of the grace period");
        assertTrue(_can(settle), "the settlement lands in the last second of the grace period");
        assertFalse(_can(refund), "no refund inside the grace period");
        vm.warp(rejectedAt + GRACE);
        assertFalse(_can(accept), "the accept stops where the refund opens");
        assertFalse(_can(settle), "the settlement stops where the refund opens");
        assertTrue(_can(refund), "the refund opens at the end of the grace period");
    }

    function test_escrowExpiry_theCaptureStopsWhereThePayersReclaimStarts_andTheDealStillCloses() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        AuthCaptureEscrow.PaymentInfo memory pi = _pi(t);
        bytes memory early = abi.encodeCall(rules.earlyAccept, (t, _early(t, id, BUYER_PK), d, "", k));
        bytes memory settle = abi.encodeCall(
            rules.mutualSettle, (t, _mutual(t, id, rules.deliveryHashOf(id), true, false, false, PRICE), d, _noProof())
        );

        vm.warp(pi.authorizationExpiry - 1);
        assertTrue(_can(early), "the accept captures in the last second before the expiry");
        assertTrue(_can(settle), "the settlement captures in the last second before the expiry");
        assertFalse(_canPayerReclaim(t), "the payer cannot reclaim before the expiry");
        vm.warp(pi.authorizationExpiry);
        assertFalse(_can(early), "no capture by an accept from the expiry");
        assertFalse(_can(settle), "no capture by a settlement from the expiry");
        assertTrue(_canPayerReclaim(t), "the payer's own reclaim opens at the expiry");

        uint256 b0 = usdc.balanceOf(buyer);
        vm.prank(buyer);
        escrow.reclaim(pi);
        assertEq(usdc.balanceOf(buyer), b0 + PRICE + FEE, "the escrow returns the whole hold to the payer");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "the word did not move");
        rules.triggerFallback(t);
        rules.triggerDefault(t);
        assertEq(
            uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded), "the takeover and the default still close the deal"
        );
        assertEq(usdc.balanceOf(buyer), b0 + PRICE + FEE, "nothing is paid twice");
        assertFalse(_can(abi.encodeCall(rules.triggerDefault, (t))), "no second default");
        assertFalse(_can(abi.encodeCall(rules.triggerFallback, (t))), "no second takeover");
        assertFalse(_can(early), "no accept after the deal closed");
    }

    function test_aContractAdjudicatorCannotLandAnotherStepInsideItsSignatureCheck() public {
        ReviewReenteringSigner signer = new ReviewReenteringSigner();
        H.Terms memory t = _terms();
        t.adjudicator = address(signer);
        bytes32 id = _fund(t);
        (H.Delivery memory d,) = _deliver(t, id);
        bytes memory settle = abi.encodeCall(
            rules.mutualSettle, (t, _mutual(t, id, rules.deliveryHashOf(id), true, false, false, PRICE), d, _noProof())
        );
        assertTrue(_can(settle), "the settlement is valid on its own");
        signer.arm(address(rules), settle);

        uint256 s0 = usdc.balanceOf(seller);
        H.Decision memory accept = _signDecision(t, id, _decision(H.ROLE_PRIMARY, H.OUTCOME_ACCEPT), address(signer), 1);
        rules.decide(t, accept, d, "");
        IHoldbackRules.Deal memory w = rules.dealOf(id);
        assertEq(
            uint8(w.stage), uint8(IHoldbackRules.Stage.Released), "the decision lands, so the inner settlement failed"
        );
        assertEq(
            uint8(w.reason), uint8(IHoldbackRules.Reason.Decided), "the decision closed the deal, not the settlement"
        );
        assertEq(usdc.balanceOf(seller), s0 + PRICE, "paid once");
        assertEq(usdc.balanceOf(address(signer)), FEE, "the contract adjudicator has its fee once");
        assertEq(_held(t), 0, "nothing stays held");
    }
}

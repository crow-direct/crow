// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AuthCaptureEscrow} from "commerce-payments/AuthCaptureEscrow.sol";

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {ReviewStageBase} from "./ReviewStageBase.sol";

contract ReviewZeroPriceAfterExpiryTest is ReviewStageBase {
    function _delivered(uint256 price)
        internal
        returns (H.Terms memory t, bytes32 id, bytes memory accept, AuthCaptureEscrow.PaymentInfo memory pi)
    {
        t = _terms();
        t.price = price;
        id = _fund(t);
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        accept = abi.encodeCall(rules.earlyAccept, (t, _early(t, id, BUYER_PK), d, "", k));
        pi = _pi(t);
    }

    function _capturable(AuthCaptureEscrow.PaymentInfo memory pi) internal view returns (uint256 c) {
        (, c,) = escrow.paymentState(escrow.getHash(pi));
    }

    function _theAcceptLandsAndVoidsTheFee(
        H.Terms memory t,
        bytes32 id,
        bytes memory accept,
        AuthCaptureEscrow.PaymentInfo memory pi
    ) internal {
        uint8 path = rules.KEY_EARLY_ACCEPT();
        uint256[4] memory before = _balances(t);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "the deal is still Delivered");
        assertEq(before[3], FEE, "the fee is still in the escrow");
        assertEq(_capturable(pi), FEE, "and the escrow still holds it for this deal");

        vm.expectEmit(address(rules));
        emit IHoldbackRules.PaymentReleased(id, seller, 0);
        vm.expectEmit(address(rules));
        emit IHoldbackRules.Refunded(id, buyer, FEE);
        vm.expectEmit(address(rules));
        emit IHoldbackRules.KeyReleased(id, buyer, path, KEY_SCHEME, KEY_CT);
        (bool ok,) = address(rules).call(accept);
        assertTrue(ok, "the early accept of a deal with price 0 lands from the escrow's expiry: it makes no capture");

        IHoldbackRules.Deal memory w = rules.dealOf(id);
        assertEq(uint8(w.stage), uint8(IHoldbackRules.Stage.Released), "the accept releases the deal");
        assertEq(uint8(w.reason), uint8(IHoldbackRules.Reason.AcceptedEarly), "as an early accept");
        uint256[4] memory later = _balances(t);
        assertEq(later[0], before[0] + FEE, "the void returns the fee to the payer");
        assertEq(later[1], before[1], "the seller is paid nothing");
        assertEq(later[2], before[2], "the primary is paid nothing");
        assertEq(later[3], 0, "nothing stays held");
        assertEq(_capturable(pi), 0, "the escrow holds nothing for this deal");
    }

    function test_issue_aZeroPriceDealsEarlyAcceptLandsAtAndAfterTheEscrowExpiry_voidsTheFeeAndReleasesTheKey()
        public
    {
        (H.Terms memory t, bytes32 id, bytes memory accept, AuthCaptureEscrow.PaymentInfo memory pi) = _delivered(0);

        vm.warp(pi.authorizationExpiry);
        assertTrue(_canPayerReclaim(t), "the payer's own reclaim is open at the expiry");
        uint256 atExpiry = vm.snapshotState();
        _theAcceptLandsAndVoidsTheFee(t, id, accept, pi);
        assertFalse(_canPayerReclaim(t), "the payer's reclaim finds nothing after the accept");
        vm.revertToState(atExpiry);

        vm.warp(uint256(pi.authorizationExpiry) + 365 days);
        _theAcceptLandsAndVoidsTheFee(t, id, accept, pi);
    }

    function test_afterThePayersOwnReclaim_aZeroPriceDealsEarlyAcceptRevertsOnTheVoid_andTheDealStaysDelivered()
        public
    {
        (H.Terms memory t, bytes32 id, bytes memory accept, AuthCaptureEscrow.PaymentInfo memory pi) = _delivered(0);
        uint256[4] memory before = _balances(t);

        vm.warp(pi.authorizationExpiry);
        vm.prank(buyer);
        escrow.reclaim(pi);
        uint256[4] memory reclaimed = _balances(t);
        assertEq(reclaimed[0], before[0] + FEE, "the escrow returns the fee to the payer");
        assertEq(reclaimed[3], 0, "nothing stays held");

        vm.recordLogs();
        (bool ok, bytes memory why) = address(rules).call(accept);
        assertFalse(ok, "the early accept reverts once the payer reclaimed the fee");
        assertEq(
            why,
            abi.encodeWithSelector(AuthCaptureEscrow.ZeroAuthorization.selector, escrow.getHash(pi)),
            "the void finds nothing held"
        );
        assertEq(vm.getRecordedLogs().length, 0, "the reverted accept emits no KeyReleased");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "the deal stays Delivered");
        uint256[4] memory later = _balances(t);
        for (uint256 i; i < 4; i++) {
            assertEq(later[i], reclaimed[i], "the reverted accept moves no money");
        }

        rules.triggerFallback(t);
        rules.triggerDefault(t);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded), "the takeover and the default close the deal");
        assertEq(usdc.balanceOf(buyer), before[0] + FEE, "the payer has the fee once");
        assertFalse(_can(accept), "no accept after the deal closed");
    }

    function test_aPricedDealsEarlyAcceptRevertsOnTheCaptureFromTheEscrowExpiry_andTheHoldStaysInTheEscrow() public {
        (H.Terms memory t, bytes32 id, bytes memory accept, AuthCaptureEscrow.PaymentInfo memory pi) = _delivered(PRICE);
        uint256[4] memory before = _balances(t);

        vm.warp(pi.authorizationExpiry - 1);
        assertTrue(_can(accept), "the accept captures in the last second before the expiry");
        vm.warp(pi.authorizationExpiry);
        vm.recordLogs();
        (bool ok, bytes memory why) = address(rules).call(accept);
        assertFalse(ok, "the early accept of a deal with a price reverts from the expiry");
        assertEq(
            why,
            abi.encodeWithSelector(
                AuthCaptureEscrow.AfterAuthorizationExpiry.selector, pi.authorizationExpiry, pi.authorizationExpiry
            ),
            "the escrow refuses the capture"
        );
        assertEq(vm.getRecordedLogs().length, 0, "the reverted accept emits no KeyReleased");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "the deal stays Delivered");
        uint256[4] memory later = _balances(t);
        for (uint256 i; i < 4; i++) {
            assertEq(later[i], before[i], "the reverted accept moves no money");
        }
        assertEq(later[3], PRICE + FEE, "the whole hold stays in the escrow");
        assertEq(_capturable(pi), PRICE + FEE, "and the escrow still holds it for this deal");
    }
}

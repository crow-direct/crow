// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AuthCaptureEscrow} from "commerce-payments/AuthCaptureEscrow.sol";

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {GraceBase} from "../unit/RejectGrace.t.sol";

abstract contract ReviewStageBase is GraceBase {
    function _can(bytes memory cd) internal returns (bool ok) {
        uint256 snap = vm.snapshotState();
        (ok,) = address(rules).call(cd);
        vm.revertToStateAndDelete(snap);
    }

    function _canPayerReclaim(H.Terms memory t) internal returns (bool ok) {
        AuthCaptureEscrow.PaymentInfo memory pi = _pi(t);
        bytes memory cd = abi.encodeCall(escrow.reclaim, (pi));
        uint256 snap = vm.snapshotState();
        vm.prank(t.buyerPaymentAddress);
        (ok,) = address(escrow).call(cd);
        vm.revertToStateAndDelete(snap);
    }

    function _sellerCancel(H.Terms memory t, bytes32 id) internal view returns (H.Cancel memory m) {
        m = H.Cancel({
            reasonCode: "cannot-deliver",
            nonce: keccak256("review cancel"),
            expiresAt: type(uint64).max,
            signature: ""
        });
        m.signature = _sign(SELLER_PK, hx.cancel(id, t.seller, m));
    }

    function _mutual(
        H.Terms memory t,
        bytes32 id,
        bytes32 dh,
        bool hasDelivery,
        bool releaseKey,
        bool afterReject,
        uint256 toSeller
    ) internal view returns (H.Mutual memory m) {
        m.hasDelivery = hasDelivery;
        m.deliveryHash = dh;
        m.releaseKey = releaseKey;
        m.afterReject = afterReject;
        bool split = toSeller > 0 && toSeller < t.price;
        m.payouts = new H.Payout[](split ? 2 : 1);
        m.payouts[0] =
            toSeller > 0 ? H.Payout(t.sellerPayoutAddress, toSeller) : H.Payout(t.buyerPaymentAddress, t.price);
        if (split) m.payouts[1] = H.Payout(t.buyerPaymentAddress, t.price - toSeller);
        m.nonce = keccak256("review settlement");
        m.expiresAt = type(uint64).max;
        bytes32 h = hx.mutual(id, t.token, m);
        m.buyerSignature = _sign(BUYER_PK, h);
        m.sellerSignature = _sign(SELLER_PK, h);
    }

    function _wrong(IHoldbackRules.Stage s) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IHoldbackRules.WrongStage.selector, s);
    }
}

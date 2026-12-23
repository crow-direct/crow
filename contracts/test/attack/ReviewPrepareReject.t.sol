// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {HoldbackRules} from "../../src/HoldbackRules.sol";
import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {Erc6492PrepareTest} from "../crosscheck/Erc6492Prepare.t.sol";

contract ReviewPrepareRejectTest is Erc6492PrepareTest {
    function test_issue_thePrepareCallRejectsAZeroFeeDealWithGraceInsideItsFunding_andTheMoneyStaysRight() public {
        H.Terms memory t = _terms();
        t.fee = 0;
        t.timing.rejectGraceSec = 1 days;
        bytes32 id = hx.id(t);
        (H.Delivery memory dv, H.SealedKey memory k) = _delivery();
        bytes memory dSig = _deliverySig(id, dv, SELLER_PK);
        bytes32 dh = hx.delivery(id, dv);

        H.Decision memory rej = _primary(t, id, H.OUTCOME_REJECT);
        H.Payout[] memory payouts = new H.Payout[](1);
        payouts[0] = H.Payout({to: seller, amount: PRICE});
        H.Mutual memory mu = H.Mutual({
            hasDelivery: true,
            deliveryHash: dh,
            payouts: payouts,
            releaseKey: false,
            afterReject: true,
            nonce: keccak256("review settlement"),
            expiresAt: type(uint64).max,
            buyerSignature: "",
            sellerSignature: ""
        });
        bytes32 muHash = hx.mutual(id, t.token, mu);
        mu.buyerSignature = _sign(BUYER_PK, muHash);
        mu.sellerSignature = _sign(SELLER_PK, muHash);
        H.SealedKey memory none;

        probe.add(address(rules), abi.encodeCall(HoldbackRules.deliver, (t, dv, dSig)));
        probe.add(address(rules), abi.encodeCall(HoldbackRules.decide, (t, rej, _noDelivery(), "")));
        probe.add(address(rules), abi.encodeCall(HoldbackRules.mutualSettle, (t, mu, _noDelivery(), none)));

        uint256 sellerBefore = usdc.balanceOf(seller);
        uint256 buyerBefore = usdc.balanceOf(buyer);
        _fundWrapped(t, address(probe), _runProbe());

        assertTrue(probe.ok(0), "the delivery landed inside the funding");
        assertTrue(probe.ok(1), "the reject landed inside the funding: it makes no escrow call");
        assertFalse(probe.ok(2), "the settlement after the reject did not");
        assertEq(bytes4(probe.ret(2)), REENTRANCY, "it hit the escrow's guard");

        IHoldbackRules.Deal memory w = rules.dealOf(id);
        assertEq(uint8(w.stage), uint8(IHoldbackRules.Stage.Rejected), "Rejected in the funding transaction");
        assertEq(w.t1, block.timestamp, "the grace runs from the funding block");
        assertEq(_held(t), PRICE, "the funding still collected the price");
        (, uint120 capturable,) = escrow.paymentState(escrow.getHash(_pi(t)));
        assertEq(capturable, PRICE, "and the escrow holds it for this deal");
        assertEq(usdc.balanceOf(buyer), buyerBefore - PRICE);
        assertEq(usdc.balanceOf(adjudicator), 0, "no fee");

        rules.earlyAccept(t, _early(t, id, BUYER_PK), dv, "", k);
        assertEq(usdc.balanceOf(seller), sellerBefore + PRICE, "the accept after the reject pays the price");
        assertEq(_held(t), 0);
    }

    function test_issue_thePrepareCallReturnsADeliveryForCureInsideItsFunding_andTheMoneyStaysRight() public {
        H.Terms memory t = _terms();
        bytes32 id = hx.id(t);
        (H.Delivery memory dv, H.SealedKey memory k) = _delivery();
        bytes memory dSig = _deliverySig(id, dv, SELLER_PK);
        bytes32 dh = hx.delivery(id, dv);

        H.Decision memory cure = _decision(H.ROLE_PRIMARY, H.OUTCOME_CURE);
        cure.seed = bytes32(0);
        cure.expiresAt = t.timing.deliverBy;
        cure = _signDecision(t, id, cure, adjudicator, ADJ_PK);

        probe.add(address(rules), abi.encodeCall(HoldbackRules.deliver, (t, dv, dSig)));
        probe.add(address(rules), abi.encodeCall(HoldbackRules.decide, (t, cure, _noDelivery(), "")));
        probe.add(address(rules), abi.encodeCall(HoldbackRules.deliver, (t, dv, dSig)));

        uint256 sellerBefore = usdc.balanceOf(seller);
        uint256 buyerBefore = usdc.balanceOf(buyer);
        _fundWrapped(t, address(probe), _runProbe());

        assertTrue(probe.ok(0), "the delivery landed inside the funding");
        assertTrue(probe.ok(1), "the return for cure landed inside the funding: it makes no escrow call");
        assertFalse(probe.ok(2), "the returned delivery did not land again");
        assertEq(bytes4(probe.ret(2)), IHoldbackRules.DeliveryReturned.selector, "it is marked returned");

        IHoldbackRules.Deal memory w = rules.dealOf(id);
        assertEq(uint8(w.stage), uint8(IHoldbackRules.Stage.Held), "Held again in the funding transaction");
        assertEq(w.attempt, 1, "the return keeps the attempt");
        assertEq(rules.deliveryHashOf(id), dh, "the returned delivery stays posted");
        assertTrue(rules.returnedOf(id, dh), "and is marked returned");
        assertEq(rules.curesOf(id), 1, "one return is counted");
        assertEq(_held(t), PRICE + FEE, "the funding still collected the whole hold");
        (, uint120 capturable,) = escrow.paymentState(escrow.getHash(_pi(t)));
        assertEq(capturable, PRICE + FEE, "and the escrow holds it for this deal");
        assertEq(usdc.balanceOf(buyer), buyerBefore - PRICE - FEE, "the buyer paid the hold once");
        assertEq(usdc.balanceOf(seller), sellerBefore, "the seller is paid nothing");
        assertEq(usdc.balanceOf(adjudicator), 0, "the primary is paid nothing");

        rules.earlyAccept(t, _early(t, id, BUYER_PK), dv, "", k);
        assertEq(usdc.balanceOf(seller), sellerBefore + PRICE, "the accept after the return pays the price");
        assertEq(usdc.balanceOf(buyer), buyerBefore - PRICE, "and returns the fee to the buyer");
        assertEq(_held(t), 0);
    }
}

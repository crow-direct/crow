// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {GraceBase} from "../unit/RejectGrace.t.sol";

contract RejectGraceFuzzTest is GraceBase {
    function testFuzz_acceptSettleAndRefund_splitTimeAtTheGraceEnd(uint32 rawGrace, uint256 rawAt) public {
        uint64 grace = uint64(bound(rawGrace, 1, type(uint32).max));
        (H.Terms memory t, bytes32 id, H.Delivery memory d, H.SealedKey memory k) = _rejected(grace);
        uint256 end = block.timestamp + grace;
        uint256 at = bound(rawAt, block.timestamp, end + 1 hours);
        if (rawAt % 4 == 0) at = end;
        if (rawAt % 4 == 1) at = end - 1;
        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        H.Mutual memory m = _settlement(t, id, PRICE);
        vm.warp(at);
        uint256 snap = vm.snapshotState();
        (bool accepted,) = address(rules).call(abi.encodeCall(rules.earlyAccept, (t, e, d, "", k)));
        vm.revertToState(snap);
        (bool settled,) = address(rules).call(abi.encodeCall(rules.mutualSettle, (t, m, _noDelivery(), _noProof())));
        vm.revertToState(snap);
        (bool refunded,) = address(rules).call(abi.encodeCall(rules.triggerRefund, (t)));
        assertEq(accepted, at < end, "accept");
        assertEq(settled, at < end, "settle");
        assertEq(refunded, at >= end, "refund");
    }

    function testFuzz_everyWayOut_conservesTheHold_andPaysTheFeeOnce(
        uint96 rawPrice,
        uint96 rawFee,
        uint8 way,
        uint256 share
    ) public {
        H.Terms memory t = _terms();
        t.price = bound(rawPrice, 0, 400_000_000);
        t.fee = bound(rawFee, t.price == 0 ? 1 : 0, 400_000_000);
        t.timing.rejectGraceSec = GRACE;
        uint256 buyerStart = usdc.balanceOf(buyer);
        uint256 sellerStart = usdc.balanceOf(seller);
        bytes32 id = _fund(t);
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        _reject(t, id);
        uint256 toSeller;
        if (way % 3 == 0) {
            rules.earlyAccept(t, _early(t, id, BUYER_PK), d, "", k);
            toSeller = t.price;
        } else if (way % 3 == 1 && t.price > 0) {
            toSeller = bound(share, 0, t.price);
            rules.mutualSettle(t, _settlement(t, id, toSeller), _noDelivery(), _noProof());
        } else {
            vm.warp(block.timestamp + GRACE);
            rules.triggerRefund(t);
        }
        assertEq(usdc.balanceOf(seller), sellerStart + toSeller, "seller");
        assertEq(usdc.balanceOf(buyer), buyerStart - t.fee - toSeller, "buyer");
        assertEq(usdc.balanceOf(adjudicator), t.fee, "the fee once");
        assertEq(_held(t), 0, "nothing stays held");
    }

    function testFuzz_aReject_movesTheSameMoney_withAndWithoutTheGrace(uint96 rawPrice, uint96 rawFee, uint32 rawGrace)
        public
    {
        uint256[3][2] memory end;
        uint256 price = bound(rawPrice, 0, 400_000_000);
        uint256 fee = bound(rawFee, price == 0 ? 1 : 0, 400_000_000);
        for (uint256 i; i < 2; i++) {
            setUp();
            H.Terms memory t = _terms();
            (t.price, t.fee) = (price, fee);
            t.timing.rejectGraceSec = i == 0 ? 0 : uint64(bound(rawGrace, 1, type(uint32).max));
            bytes32 id = _fund(t);
            _deliver(t, id);
            _reject(t, id);
            if (i == 1) {
                vm.warp(block.timestamp + t.timing.rejectGraceSec);
                rules.triggerRefund(t);
            }
            assertEq(uint8(_word(id).stage), uint8(IHoldbackRules.Stage.Refunded));
            assertEq(uint8(_word(id).reason), uint8(IHoldbackRules.Reason.Decided));
            end[i] = [usdc.balanceOf(buyer), usdc.balanceOf(seller), usdc.balanceOf(adjudicator)];
        }
        for (uint256 k; k < 3; k++) {
            assertEq(end[0][k], end[1][k]);
        }
    }
}

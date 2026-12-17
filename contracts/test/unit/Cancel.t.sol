// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";

import {HoldbackRules} from "../../src/HoldbackRules.sol";
import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {SwitchWallet} from "../crosscheck/ContractSigners.sol";
import {CureBase} from "./Cure.t.sol";
import {StandingSellerBase} from "./StandingSellerBase.sol";

abstract contract CancelBase is CureBase {
    bytes32 internal constant WHY = "cannot-deliver";

    /// The seller's cancel of `id`, signed by `pk` as `t.seller`, good for ten minutes.
    function _cancel(H.Terms memory t, bytes32 id, uint256 pk) internal view returns (H.Cancel memory m) {
        m = H.Cancel({
            reasonCode: WHY,
            nonce: keccak256("cancel"),
            expiresAt: uint64(block.timestamp) + 10 minutes,
            signature: ""
        });
        m.signature = _sign(pk, hx.cancel(id, t.seller, m));
    }

    function _resign(H.Terms memory t, bytes32 id, H.Cancel memory m, uint256 pk) internal view {
        m.signature = _sign(pk, hx.cancel(id, t.seller, m));
    }

    function _refused(H.Terms memory t, H.Cancel memory m, bytes memory why, string memory what) internal {
        uint256 held = _held(t);
        bytes32 word = keccak256(abi.encode(rules.dealOf(hx.id(t))));
        try rules.cancel(t, m) {
            assertTrue(false, string.concat("a cancel landed: ", what));
        } catch (bytes memory got) {
            assertEq(got, why, what);
        }
        assertEq(_held(t), held, "a refused cancel moved money");
        assertEq(keccak256(abi.encode(rules.dealOf(hx.id(t)))), word, "a refused cancel changed the deal");
    }

    function _err(bytes4 e) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(e);
    }

    function _wrongStage(IHoldbackRules.Stage s) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IHoldbackRules.WrongStage.selector, s);
    }
}

/// @title The seller's cancel (ADR-0073, crow#1159)
/// @notice One seller signature, in Held, before `deliverBy`, before any delivery was posted: the whole hold goes back
///         to the buyer's payment address. The tests that carry a fixture's name hold its contract side.
contract CancelTest is CancelBase {
    uint256 internal constant PAY_PK = 0xBA1D;

    // ------------------------------------------------------------ the effect

    function test_cancel_refundsTheWholeHold_toThePaymentAddress_whoeverSubmits() public {
        H.Terms memory t = _terms();
        address vault = address(new SwitchWallet(vm.addr(PAY_PK)));
        address payout = makeAddr("payout");
        (t.buyerPaymentAddress, t.sellerPayoutAddress) = (vault, payout);
        usdc.mint(vault, PRICE + FEE);
        uint256[2] memory signers = [usdc.balanceOf(buyer), usdc.balanceOf(seller)];
        vm.prank(relayer);
        bytes32 id = rules.agreeAndFund(
            t, _sellerSig(t, SELLER_PK), _acceptance(t, ADJ_PK), _agree(t, BUYER_PK), _erc3009(t, PAY_PK)
        );
        assertEq(usdc.balanceOf(vault), 0, "the vault funded the hold");
        H.Cancel memory m = _cancel(t, id, SELLER_PK);

        vm.recordLogs();
        vm.prank(makeAddr("a stranger"));
        rules.cancel(t, m);

        assertEq(usdc.balanceOf(vault), PRICE + FEE, "price + fee to the buyer's payment address");
        assertEq(usdc.balanceOf(payout), 0, "nothing to the seller's payout address");
        assertEq(usdc.balanceOf(buyer), signers[0], "the buyer's signing address");
        assertEq(usdc.balanceOf(seller), signers[1], "the seller's signing address");
        assertEq(_held(t), 0, "nothing stays held");
        _assertClosedByCancel(id);
        _assertLogs(vm.getRecordedLogs(), id, hx.cancel(id, seller, m));
    }

    function _assertClosedByCancel(bytes32 id) internal view {
        IHoldbackRules.Deal memory d = rules.dealOf(id);
        assertEq(uint8(d.stage), uint8(IHoldbackRules.Stage.Refunded), "stage");
        assertEq(uint8(d.reason), uint8(IHoldbackRules.Reason.Cancelled), "reason");
        assertEq(uint8(d.decider), uint8(IHoldbackRules.Decider.None), "no adjudicator decided");
        assertEq(d.attempt, 0, "no delivery");
        assertEq(d.t1, 0);
        assertEq(rules.deliveryHashOf(id), bytes32(0));
    }

    /// The rules contract's events are `Cancelled`, with the cancel's struct hash and nothing else, then `Refunded`.
    function _assertLogs(Vm.Log[] memory logs, bytes32 id, bytes32 cancelHash) internal view {
        uint256 n;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != address(rules)) continue;
            if (n == 0) {
                assertEq(logs[i].topics.length, 2);
                assertEq(logs[i].topics[0], keccak256("Cancelled(bytes32,bytes32)"), "Cancelled comes first");
                assertEq(logs[i].topics[1], id);
                assertEq(logs[i].data, abi.encode(cancelHash), "the cancel's struct hash, and nothing else");
            } else {
                assertEq(logs[i].topics[0], IHoldbackRules.Refunded.selector, "then Refunded");
                assertEq(logs[i].topics[1], id);
                assertEq(logs[i].data, abi.encode(PRICE + FEE));
            }
            n++;
        }
        assertEq(n, 2, "two events");
    }

    /// Fixture `attack.cancel-skips-reclaim-fee`. Terms 0.9 carry one fee, the adjudicator's, and name no ends: a
    /// cancel pays it to nobody, as a reclaim does, so a seller denies no fee by cancelling before the reclaim.
    function test_attack_cancelSkipsReclaimFee_neitherPaysTheAdjudicator() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Terms memory t2,) = _funded();
        uint256 before = usdc.balanceOf(buyer);
        rules.cancel(t, _cancel(t, id, SELLER_PK));
        assertEq(usdc.balanceOf(buyer) - before, PRICE + FEE, "a cancel returns the fee");
        vm.warp(t2.timing.deliverBy);
        rules.reclaim(t2);
        assertEq(usdc.balanceOf(buyer) - before, 2 * (PRICE + FEE), "so does a reclaim");
        assertEq(usdc.balanceOf(adjudicator), 0, "the adjudicator judged nothing");
    }

    function testFuzz_cancel_anyPriceAndFee_returnsTheHold(uint96 price, uint96 fee) public {
        vm.assume(uint256(price) + fee > 0);
        H.Terms memory t = _terms();
        (t.price, t.fee) = (price, fee);
        usdc.mint(buyer, uint256(price) + fee);
        uint256 before = usdc.balanceOf(buyer);
        bytes32 id = _fund(t);
        rules.cancel(t, _cancel(t, id, SELLER_PK));
        assertEq(usdc.balanceOf(buyer), before);
        assertEq(_held(t), 0);
        _assertClosedByCancel(id);
    }

    // ------------------------------------------------------------ the signature

    function test_cancel_signedByAnyoneButTheSeller_isRefused() public {
        (H.Terms memory t, bytes32 id) = _funded();
        uint256[5] memory pks = [BUYER_PK, ADJ_PK, FB_PK, AP_PK, OTHER_PK];
        for (uint256 i; i < pks.length; i++) {
            _refused(t, _cancel(t, id, pks[i]), _err(IHoldbackRules.BadSignature.selector), "not the seller's key");
        }
        H.Cancel memory m = _cancel(t, id, SELLER_PK);
        m.signature = "";
        _refused(t, m, _err(IHoldbackRules.BadSignature.selector), "no signature");
    }

    /// 7.7 rule 1: the message names the terms' seller. The seller's own key over a cancel that names another fails.
    function test_cancel_thatNamesAnotherSeller_isRefused() public {
        (H.Terms memory t, bytes32 id) = _funded();
        H.Cancel memory m = _cancel(t, id, SELLER_PK);
        m.signature = _sign(SELLER_PK, hx.cancel(id, buyer, m));
        _refused(t, m, _err(IHoldbackRules.BadSignature.selector), "another seller");
    }

    /// Whoever relays a cancel can change none of its fields.
    function testFuzz_cancel_withAFieldChangedAfterSigning_isRefused(bytes32 other, uint32 later, uint8 which) public {
        (H.Terms memory t, bytes32 id) = _funded();
        H.Cancel memory m = _cancel(t, id, SELLER_PK);
        which = which % 3;
        if (which == 0) {
            vm.assume(other != m.reasonCode);
            m.reasonCode = other;
        } else if (which == 1) {
            vm.assume(other != m.nonce);
            m.nonce = other;
        } else {
            m.expiresAt += uint64(later) + 1;
        }
        _refused(t, m, _err(IHoldbackRules.BadSignature.selector), "a field changed");
    }

    /// Fixture `attack.cancel-reason-code-smuggling`: settlement refuses no reason code, reads none and puts none in an
    /// event. A reader finds it only in the call's data, as 32 bytes the seller chose.
    function testFuzz_attack_cancelReasonCode_isNeverReadOrEmitted(bytes32 code) public {
        (H.Terms memory t, bytes32 id) = _funded();
        H.Cancel memory m = _cancel(t, id, SELLER_PK);
        m.reasonCode = code;
        _resign(t, id, m, SELLER_PK);
        vm.recordLogs();
        rules.cancel(t, m);
        _assertLogs(vm.getRecordedLogs(), id, hx.cancel(id, seller, m));
        _assertClosedByCancel(id);
    }

    // ------------------------------------------------------------ replays

    function test_cancel_ofOneDeal_isRefusedOnAnother() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Terms memory t2,) = _funded();
        H.Cancel memory m = _cancel(t, id, SELLER_PK);
        _refused(t2, m, _err(IHoldbackRules.BadSignature.selector), "another deal");
        rules.cancel(t, m);
        _refused(t2, m, _err(IHoldbackRules.BadSignature.selector), "another deal, after the cancel landed");
    }

    /// The same terms funded on two deployments have one commitment ID; a cancel signed for one ends only that one.
    function test_cancel_forOneDeployment_isRefusedOnAnother() public {
        (H.Terms memory t, bytes32 id) = _funded();
        H.Cancel memory m = _cancel(t, id, SELLER_PK);
        HoldbackRules first = rules;
        rules = new HoldbackRules(escrow, address(collector3009), MARGIN, sim, address(usdc), 0);
        assertEq(_fund(t), id, "one commitment ID");
        _refused(t, m, _err(IHoldbackRules.BadSignature.selector), "another deployment");
        first.cancel(t, m);
        assertEq(uint8(first.dealOf(id).stage), uint8(IHoldbackRules.Stage.Refunded), "it ends the deal it names");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "and no other");
    }

    function test_cancel_forOneChain_isRefusedOnAnother() public {
        (H.Terms memory t, bytes32 id) = _funded();
        H.Cancel memory m = _cancel(t, id, SELLER_PK);
        vm.chainId(84532);
        _refused(t, m, _err(IHoldbackRules.BadSignature.selector), "another chain");
        vm.chainId(31337);
        rules.cancel(t, m);
    }

    // ------------------------------------------------------------ the window

    function test_cancel_expires() public {
        (H.Terms memory t, bytes32 id) = _funded();
        H.Cancel memory m = _cancel(t, id, SELLER_PK);
        uint256 snap = vm.snapshotState();
        vm.warp(m.expiresAt - 1);
        rules.cancel(t, m);
        vm.revertToState(snap);
        vm.warp(m.expiresAt);
        _refused(t, m, _err(IHoldbackRules.MessageExpired.selector), "expired");
    }

    /// Fixture `attack.cancel-at-deliverby-instant`: in no second are a cancel and the reclaim both allowed, and in no
    /// second before `deliverBy` is a cancel refused that a delivery would not be.
    function test_attack_cancelAtTheDeliverByInstant_isRefused_andTheReclaimLands() public {
        (H.Terms memory t, bytes32 id) = _funded();
        H.Cancel memory m = _cancel(t, id, SELLER_PK);
        m.expiresAt = type(uint64).max;
        _resign(t, id, m, SELLER_PK);

        vm.warp(t.timing.deliverBy - 1);
        vm.expectRevert(IHoldbackRules.TooEarly.selector);
        rules.reclaim(t);
        uint256 snap = vm.snapshotState();
        rules.cancel(t, m);
        _assertClosedByCancel(id);
        vm.revertToState(snap);
        _deliver(t, id);
        vm.revertToState(snap);

        vm.warp(t.timing.deliverBy);
        _refused(t, m, _err(IHoldbackRules.DeadlinePassed.selector), "at deliverBy");
        (H.Delivery memory d,) = _delivery();
        bytes memory sig = _deliverySig(id, d, SELLER_PK);
        vm.expectRevert(IHoldbackRules.DeadlinePassed.selector);
        rules.deliver(t, d, sig);
        rules.reclaim(t);
        assertEq(uint8(rules.dealOf(id).reason), uint8(IHoldbackRules.Reason.Reclaimed));
    }

    /// Fixture `attack.cancel-after-cure-return`: the returned delivery is posted, so the buyer keeps its accept.
    function test_attack_cancelAfterACureReturn_isRefused_andTheBuyerStillAccepts() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        _applyPrimaryCure(t, id);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held));
        _refused(t, _cancel(t, id, SELLER_PK), _err(IHoldbackRules.DeliveryPosted.selector), "after a return");
        rules.earlyAccept(t, _early(t, id, BUYER_PK), d, "", k);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
    }

    /// The same when the cure carried the delivery, so it was never in Delivered between two calls.
    function test_attack_cancelAfterACureThatCarriedTheDelivery_isRefused() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d,) = _delivery();
        rules.decide(t, _primaryCure(t, id), d, _deliverySig(id, d, SELLER_PK));
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held));
        _refused(t, _cancel(t, id, SELLER_PK), _err(IHoldbackRules.DeliveryPosted.selector), "after a carried return");
    }

    function test_cancel_isRefusedInEveryOtherStage() public {
        H.Terms memory t = _terms();
        t.timing.rejectGraceSec = 1 days;
        bytes32 id = hx.id(t);
        _refusedIn(t, id, IHoldbackRules.Stage.None);
        _fund(t);
        uint256 held = vm.snapshotState();
        _settleAll(t, id);
        _refusedIn(t, id, IHoldbackRules.Stage.Settled);
        vm.revertToState(held);

        _deliver(t, id);
        _refusedIn(t, id, IHoldbackRules.Stage.Delivered);
        uint256 delivered = vm.snapshotState();
        rules.decide(t, _primary(t, id, H.OUTCOME_ACCEPT), _posted(), "");
        _refusedIn(t, id, IHoldbackRules.Stage.Released);
        vm.revertToState(delivered);
        _escalate(t, id);
        _refusedIn(t, id, IHoldbackRules.Stage.Escalated);
        vm.revertToState(delivered);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        _refusedIn(t, id, IHoldbackRules.Stage.Rejected);
        vm.warp(block.timestamp + 1 days);
        rules.triggerRefund(t);
        _refusedIn(t, id, IHoldbackRules.Stage.Refunded);
        vm.revertToState(delivered);
        vm.warp(t.timing.judgeBy);
        rules.triggerFallback(t);
        _refusedIn(t, id, IHoldbackRules.Stage.FallbackJudging);
    }

    function _refusedIn(H.Terms memory t, bytes32 id, IHoldbackRules.Stage s) internal {
        assertEq(uint8(_stage(id)), uint8(s), "the stage under test");
        _refused(t, _cancel(t, id, SELLER_PK), _wrongStage(s), "another stage");
    }

    function _settleAll(H.Terms memory t, bytes32 id) internal {
        H.Mutual memory m;
        m.payouts = new H.Payout[](1);
        m.payouts[0] = H.Payout(t.sellerPayoutAddress, t.price);
        m.expiresAt = type(uint64).max;
        bytes32 h = hx.mutual(id, t.token, m);
        (m.buyerSignature, m.sellerSignature) = (_sign(BUYER_PK, h), _sign(SELLER_PK, h));
        rules.mutualSettle(t, m, _noDelivery(), _buyerKey());
    }

    // ------------------------------------------------------------ once, and races

    /// 7.7 rule 4. A second deal keeps money in the operator's store, so a second refund would have funds to take.
    function test_cancel_landsOnce_theSameOneOrAnother() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _funded();
        H.Cancel memory m = _cancel(t, id, SELLER_PK);
        rules.cancel(t, m);
        _refused(t, m, _wrongStage(IHoldbackRules.Stage.Refunded), "the same cancel again");
        m.nonce = keccak256("another");
        _resign(t, id, m, SELLER_PK);
        _refused(t, m, _wrongStage(IHoldbackRules.Stage.Refunded), "another cancel");
        vm.warp(t.timing.deliverBy);
        vm.expectRevert(_wrongStage(IHoldbackRules.Stage.Refunded));
        rules.reclaim(t);
    }

    /// 7.7 rule 5, in one block: whichever of the seller's two messages lands first wins.
    function test_race_cancelAndTheSellersOwnDelivery_theFirstWins() public {
        (H.Terms memory t, bytes32 id) = _funded();
        H.Cancel memory m = _cancel(t, id, SELLER_PK);
        (H.Delivery memory d, H.SealedKey memory k) = _delivery();
        bytes memory sig = _deliverySig(id, d, SELLER_PK);
        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        H.Decision memory accept = _primary(t, id, H.OUTCOME_ACCEPT);
        uint256 snap = vm.snapshotState();

        rules.deliver(t, d, sig);
        _refused(t, m, _wrongStage(IHoldbackRules.Stage.Delivered), "the delivery landed first");
        vm.revertToState(snap);

        rules.cancel(t, m);
        bytes memory closed = _wrongStage(IHoldbackRules.Stage.Refunded);
        vm.expectRevert(closed);
        rules.deliver(t, d, sig);
        vm.expectRevert(closed);
        rules.earlyAccept(t, e, d, sig, k);
        vm.expectRevert(closed);
        rules.decide(t, accept, d, sig);
        assertEq(_held(t), 0);
    }

    // ------------------------------------------------------------ sellers with code

    /// ERC-1271: the wallet's own answer decides, and a wallet that does not say yes never cancels.
    function test_cancel_byAContractWalletSeller() public {
        SwitchWallet w = new SwitchWallet(vm.addr(OTHER_PK));
        (H.Terms memory t, bytes32 id) = _fundedBy(address(w));
        H.Cancel memory m = _cancel(t, id, OTHER_PK);
        for (uint8 mode = w.WRONG_MAGIC(); mode <= w.EMPTY(); mode++) {
            w.setMode(mode);
            _refused(t, m, _err(IHoldbackRules.BadSignature.selector), "the wallet did not say yes");
        }
        w.setMode(w.HONEST());
        _refused(t, _cancel(t, id, SELLER_PK), _err(IHoldbackRules.BadSignature.selector), "not the wallet's owner");
        rules.cancel(t, m);
        _assertClosedByCancel(id);
    }

    /// Two wallets with one owner accept the same bytes. The message names the seller, so a cancel its owner signed as
    /// one wallet is refused for the other, even over the other wallet's own deal.
    function test_cancel_signedForOneWallet_isRefusedForAnotherWithTheSameOwner() public {
        address one = address(new SwitchWallet(vm.addr(OTHER_PK)));
        address two = address(new SwitchWallet(vm.addr(OTHER_PK)));
        (H.Terms memory t, bytes32 id) = _fundedBy(two);
        H.Cancel memory m = _cancel(t, id, OTHER_PK);
        m.signature = _sign(OTHER_PK, hx.cancel(id, one, m));
        _refused(t, m, _err(IHoldbackRules.BadSignature.selector), "signed as another wallet");
    }

    function _fundedBy(address wallet) internal returns (H.Terms memory t, bytes32 id) {
        t = _terms();
        t.seller = wallet;
        bytes memory sellerSig = _sellerSig(t, OTHER_PK);
        id = rules.agreeAndFund(t, sellerSig, _acceptance(t, ADJ_PK), _agree(t, BUYER_PK), _erc3009(t, BUYER_PK));
    }
}

/// Crow's standing-offer wallet (ADR-0040) as the seller: its key cancels a take with one plain signature.
contract CancelStandingSellerTest is StandingSellerBase {
    function test_cancel_byAStandingSellersKey() public {
        H.Terms memory t = _terms();
        t.seller = address(ss);
        bytes32 id = rules.agreeAndFund(
            t, _sellerSig(t, KEY_PK), _acceptance(t, ADJ_PK), _agree(t, BUYER_PK), _erc3009(t, BUYER_PK)
        );
        H.Cancel memory m =
            H.Cancel({reasonCode: 0, nonce: 0, expiresAt: uint64(block.timestamp) + 60, signature: ""});
        m.signature = _sign(BUYER_PK, hx.cancel(id, t.seller, m));
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.cancel(t, m);
        m.signature = _sign(KEY_PK, hx.cancel(id, t.seller, m));
        uint256 before = usdc.balanceOf(buyer);
        rules.cancel(t, m);
        assertEq(usdc.balanceOf(buyer) - before, t.price + t.fee);
        assertEq(uint8(rules.dealOf(id).reason), uint8(IHoldbackRules.Reason.Cancelled));
    }
}

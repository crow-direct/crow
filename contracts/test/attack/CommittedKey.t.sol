// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {Base} from "../unit/Base.sol";

contract CommittedKeyTest is Base {
    uint64 internal constant GRACE = 1 hours;

    function _keyDeal(uint64 grace) internal returns (H.Terms memory t, bytes32 id) {
        t = _terms();
        t.releaseHash = H.RELEASE_ON_DECISION_AND_KEY;
        t.timing.rejectGraceSec = grace;
        id = _fund(t);
    }

    function _accept(H.Terms memory t, bytes32 id, string memory ciphertext)
        internal
        view
        returns (H.Decision memory m)
    {
        m = _decision(H.ROLE_PRIMARY, H.OUTCOME_ACCEPT);
        m.keyCiphertext = ciphertext;
        m = _signDecision(t, id, m, adjudicator, ADJ_PK);
    }

    function _wrong() internal pure returns (H.SealedKey memory k) {
        k = H.SealedKey({scheme: KEY_SCHEME, ciphertext: "a key that opens nothing"});
    }

    function _settlement(H.Terms memory t, bytes32 id, bytes32 dh, bool releaseKey)
        internal
        view
        returns (H.Mutual memory m)
    {
        m.hasDelivery = true;
        m.deliveryHash = dh;
        m.payouts = new H.Payout[](1);
        m.payouts[0] = H.Payout({to: t.sellerPayoutAddress, amount: t.price});
        m.releaseKey = releaseKey;
        m.afterReject = _stage(id) == IHoldbackRules.Stage.Rejected;
        m.nonce = keccak256("settlement");
        m.expiresAt = type(uint64).max;
        bytes32 h = hx.mutual(id, t.token, m);
        m.buyerSignature = _sign(BUYER_PK, h);
        m.sellerSignature = _sign(SELLER_PK, h);
    }

    function _unpaid(H.Terms memory t, uint256 sellerBefore) internal view {
        assertEq(usdc.balanceOf(t.sellerPayoutAddress), sellerBefore, "the seller was paid");
    }

    function test_attack_aDeciderSignsAnAcceptWithAnotherKey() public {
        (H.Terms memory t, bytes32 id) = _keyDeal(0);
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        uint256 s0 = usdc.balanceOf(seller);
        H.Decision memory bad = _accept(t, id, _wrong().ciphertext);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.decide(t, bad, d, "");
        H.Decision memory badScheme = _accept(t, id, k.ciphertext);
        badScheme.keyScheme = "another scheme";
        badScheme = _signDecision(t, id, badScheme, adjudicator, ADJ_PK);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.decide(t, badScheme, d, "");
        _unpaid(t, s0);
        rules.decide(t, _accept(t, id, k.ciphertext), d, "");
        assertEq(usdc.balanceOf(seller), s0 + PRICE);
    }

    function test_attack_anAcceptMustCarryThePostedDelivery() public {
        (H.Terms memory t, bytes32 id) = _keyDeal(0);
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        H.Decision memory m = _accept(t, id, k.ciphertext);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.decide(t, m, _noDelivery(), "");
        H.Decision memory forged = _accept(t, id, _wrong().ciphertext);
        d.buyerSealedKeyHash = hx.key(buyer, _wrong());
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.decide(t, forged, d, "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered));
    }

    function test_attack_everyDeciderIsBoundByTheCommittedKey() public {
        (H.Terms memory t, bytes32 id) = _keyDeal(0);
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        vm.warp(t.timing.judgeBy);
        rules.triggerFallback(t);
        uint256 judging = vm.snapshotState();
        H.Decision memory fb = _beaconDecision(id, H.ROLE_FALLBACK, H.OUTCOME_ACCEPT, rules.BEACON().roundAt(t.timing.judgeBy));
        fb.keyCiphertext = _wrong().ciphertext;
        fb = _signDecision(t, id, fb, fallbackAdj, FB_PK);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.decide(t, fb, d, "");
        vm.revertToState(judging);

        H.Decision memory esc = _beaconDecision(id, H.ROLE_FALLBACK, H.OUTCOME_ESCALATE, rules.BEACON().roundAt(t.timing.judgeBy));
        rules.decide(t, _signDecision(t, id, esc, fallbackAdj, FB_PK), _noDelivery(), "");
        uint64 round = rules.BEACON().roundAt(block.timestamp) + 1;
        vm.warp(round);
        H.Decision memory ap = _beaconDecision(id, H.ROLE_APPEAL, H.OUTCOME_ACCEPT, round);
        ap.keyCiphertext = _wrong().ciphertext;
        H.Decision memory apBad = _signDecision(t, id, ap, appealAdj, AP_PK);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.decide(t, apBad, d, "");
        ap.keyCiphertext = k.ciphertext;
        ap.signature = "";
        rules.decide(t, _signDecision(t, id, ap, appealAdj, AP_PK), d, "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
    }

    function test_attack_theBuyersEnvelopeHoldsAnotherKey_andTheBuyerAcceptsEarly() public {
        (H.Terms memory t, bytes32 id) = _keyDeal(0);
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        uint256 s0 = usdc.balanceOf(seller);
        H.EarlyAccept memory m = _early(t, id, BUYER_PK);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.earlyAccept(t, m, d, "", _wrong());
        _unpaid(t, s0);
        vm.expectEmit(true, true, false, true, address(rules));
        emit IHoldbackRules.KeyReleased(id, buyer, 1, k.scheme, k.ciphertext);
        rules.earlyAccept(t, m, d, "", k);
    }

    function test_attack_twoEnvelopesForTheBuyer_onlyTheCommittedOneIsReleased() public {
        (H.Terms memory t, bytes32 id) = _keyDeal(0);
        (H.Delivery memory d, H.SealedKey memory good) = _delivery();
        bytes32 second = hx.key(buyer, _wrong());
        d.encryptedKeysHash = keccak256(abi.encodePacked(second, hx.key(buyer, good)));
        rules.deliver(t, d, _deliverySig(id, d, SELLER_PK));
        H.EarlyAccept memory m = _early(t, id, BUYER_PK);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.earlyAccept(t, m, d, "", _wrong());
        rules.earlyAccept(t, m, d, "", good);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
    }

    function test_attack_inTheGracePeriod_onlyTheCommittedKeyIsReleased() public {
        (H.Terms memory t, bytes32 id) = _keyDeal(GRACE);
        (H.Delivery memory d, H.SealedKey memory k) = _deliver(t, id);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Rejected));
        uint256 s0 = usdc.balanceOf(seller);
        uint256 rejected = vm.snapshotState();

        H.EarlyAccept memory m = _early(t, id, BUYER_PK);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.earlyAccept(t, m, d, "", _wrong());
        H.Mutual memory s = _settlement(t, id, hx.delivery(id, d), true);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.mutualSettle(t, s, d, _wrong());
        _unpaid(t, s0);

        rules.earlyAccept(t, m, d, "", k);
        assertEq(usdc.balanceOf(seller), s0 + PRICE);
        vm.revertToState(rejected);
        rules.mutualSettle(t, s, d, k);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Settled));
    }

    function test_attack_aDeliveryWithNoCommitment_releasesNoKey() public {
        (H.Terms memory t, bytes32 id) = _keyDeal(0);
        (H.Delivery memory d, H.SealedKey memory k) = _delivery();
        d.buyerSealedKeyHash = bytes32(0);
        rules.deliver(t, d, _deliverySig(id, d, SELLER_PK));
        H.Decision memory m = _accept(t, id, k.ciphertext);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.decide(t, m, d, "");
        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.earlyAccept(t, e, d, "", k);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded));
    }

    function test_attack_theSellerCommitsAnEmptyKey_andNoPathPaysForIt() public {
        (H.Terms memory t, bytes32 id) = _keyDeal(0);
        (H.Delivery memory d,) = _delivery();
        H.SealedKey memory none = H.SealedKey("", "");
        d.buyerSealedKeyHash = hx.key(buyer, none);
        rules.deliver(t, d, _deliverySig(id, d, SELLER_PK));
        H.Decision memory m = _decision(H.ROLE_PRIMARY, H.OUTCOME_ACCEPT);
        (m.keyScheme, m.keyCiphertext) = ("", "");
        m = _signDecision(t, id, m, adjudicator, ADJ_PK);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.decide(t, m, d, "");
        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.earlyAccept(t, e, d, "", none);
        H.Mutual memory s = _settlement(t, id, hx.delivery(id, d), true);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.mutualSettle(t, s, d, none);
    }

    function test_attack_aKeySealedToAnotherRecipientIsNotTheCommittedOne() public {
        (H.Terms memory t, bytes32 id) = _keyDeal(0);
        (H.Delivery memory d, H.SealedKey memory k) = _delivery();
        d.buyerSealedKeyHash = hx.key(makeAddr("another buyer"), k);
        rules.deliver(t, d, _deliverySig(id, d, SELLER_PK));
        H.Decision memory m = _accept(t, id, k.ciphertext);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.decide(t, m, d, "");
    }

    function test_lateWorkAfterACure_releasesTheKeyItCommitted() public {
        (H.Terms memory t, bytes32 id) = _keyDeal(0);
        (H.Delivery memory first,) = _deliver(t, id);
        H.Decision memory cure = _decision(H.ROLE_PRIMARY, H.OUTCOME_CURE);
        (cure.seed, cure.expiresAt) = (bytes32(0), t.timing.deliverBy);
        rules.decide(t, _signDecision(t, id, cure, adjudicator, ADJ_PK), _noDelivery(), "");
        vm.warp(t.timing.deliverBy);
        (H.Delivery memory late,) = _delivery();
        H.SealedKey memory lateKey = H.SealedKey({scheme: KEY_SCHEME, ciphertext: "the key of the late work"});
        (late.ciphertextHash, late.buyerSealedKeyHash) = (keccak256("late work"), hx.key(buyer, lateKey));
        H.Mutual memory m = _settlement(t, id, hx.delivery(id, late), true);
        (, H.SealedKey memory oldKey) = _delivery();
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.mutualSettle(t, m, late, oldKey);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.mutualSettle(t, m, first, oldKey);
        rules.mutualSettle(t, m, late, lateKey);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Settled));
    }

    function test_aListOfProofsOfAnyLength_costsTheAcceptNothing() public {
        (H.Terms memory t, bytes32 id) = _keyDeal(0);
        (H.Delivery memory d, H.SealedKey memory k) = _delivery();
        d.proofsHash = keccak256(new bytes(32 * 100_000));
        rules.deliver(t, d, _deliverySig(id, d, SELLER_PK));
        H.Decision memory m = _accept(t, id, k.ciphertext);
        uint256 g = gasleft();
        rules.decide(t, m, d, "");
        assertLt(g - gasleft(), 200_000);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
    }

    function test_anAcceptThatCarriesTheDeliveryFromHeld_isBoundToo() public {
        (H.Terms memory t, bytes32 id) = _keyDeal(0);
        (H.Delivery memory d, H.SealedKey memory k) = _delivery();
        bytes memory sig = _deliverySig(id, d, SELLER_PK);
        H.Decision memory bad = _accept(t, id, _wrong().ciphertext);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.decide(t, bad, d, sig);
        assertEq(rules.deliveryHashOf(id), bytes32(0));
        rules.decide(t, _accept(t, id, k.ciphertext), d, sig);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
    }

    function _ruleOnDecision(bool commits)
        internal
        returns (H.Terms memory t, bytes32 id, H.Delivery memory d, H.SealedKey memory k)
    {
        t = _terms();
        t.releaseHash = H.RELEASE_ON_DECISION;
        id = _fund(t);
        (d, k) = _delivery();
        if (!commits) d.buyerSealedKeyHash = bytes32(0);
        rules.deliver(t, d, _deliverySig(id, d, SELLER_PK));
    }

    function test_attack_onDecision_neverReplacesAKeyTheDeliveryCommits() public {
        (H.Terms memory t, bytes32 id, H.Delivery memory d, H.SealedKey memory k) = _ruleOnDecision(true);
        H.Decision memory other = _accept(t, id, _wrong().ciphertext);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.decide(t, other, d, "");
        H.Delivery memory blank = _posted();
        blank.buyerSealedKeyHash = bytes32(0);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.decide(t, other, blank, "");
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.decide(t, other, _noDelivery(), "");
        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.earlyAccept(t, e, d, "", _wrong());
        rules.decide(t, _accept(t, id, k.ciphertext), d, "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
    }

    function test_onDecision_aDeliveryThatCommitsNoKey_paysOnTheDecisionAlone() public {
        (H.Terms memory t, bytes32 id, H.Delivery memory d, H.SealedKey memory k) = _ruleOnDecision(false);
        uint256 delivered = vm.snapshotState();
        H.SealedKey memory made = _wrong();
        vm.expectEmit(true, true, false, true, address(rules));
        emit IHoldbackRules.KeyReleased(id, buyer, 0, made.scheme, made.ciphertext);
        rules.decide(t, _accept(t, id, made.ciphertext), d, "");
        vm.revertToState(delivered);
        H.Decision memory none = _accept(t, id, "");
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, none, d, "");
        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.earlyAccept(t, e, d, "", k);
        H.Mutual memory keyed = _settlement(t, id, hx.delivery(id, d), true);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.mutualSettle(t, keyed, d, k);
        rules.mutualSettle(t, _settlement(t, id, hx.delivery(id, d), false), _noDelivery(), H.SealedKey("", ""));
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Settled));
    }

    function test_aReleaseRuleTheContractDoesNotKnow_isRefusedAtFunding() public {
        H.Terms memory t = _terms();
        t.releaseHash = keccak256("on_payment");
        bytes memory s = _sellerSig(t, SELLER_PK);
        H.Acceptance memory a = _acceptance(t, ADJ_PK);
        H.Agree memory g = _agree(t, BUYER_PK);
        H.Funding memory f = _erc3009(t, BUYER_PK);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.agreeAndFund(t, s, a, g, f);
    }
}

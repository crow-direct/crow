// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {AuthCaptureEscrow} from "commerce-payments/AuthCaptureEscrow.sol";
import {IHoldbackRules} from "holdback/IHoldbackRules.sol";
import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestVault} from "../../src/ICrestVault.sol";
import {IHoldbackModule} from "../../src/modules/holdback/IHoldbackModule.sol";
import {Audit09Base} from "./Audit09Base.sol";

/// `readMessage`, and what the 0.9 module does at funding and at `close`.
contract Audit09ReadAndFundingTest is Audit09Base {
    event Charged(
        uint256 indexed grant, bytes32 indexed commitment, address indexed module, uint256 amount, bytes32 counterparty
    );

    bytes32 internal constant READ_TOKEN_TYPEHASH = keccak256(
        "ReadToken(address viewer,bytes32 commitmentId,bool hasAudience,address audience,bytes32 nonce,uint64 expiresAt)"
    );

    /// The time every test starts at, kept because a snapshot returns to it.
    uint256 internal start;

    function setUp() public override {
        super.setUp();
        start = block.timestamp;
    }

    function _readDigest(IHoldbackModule.ReadToken memory r) internal view returns (bytes32) {
        return rules.typedDataHash(
            keccak256(
                abi.encode(
                    READ_TOKEN_TYPEHASH, r.viewer, r.commitmentId, r.hasAudience, r.audience, r.nonce, r.expiresAt
                )
            )
        );
    }

    /// The vault's signature for a read: the read view, beside `pk`'s signature of `digest`.
    function _readEnvelope(IHoldbackModule.ReadToken memory r, bytes32 digest, uint256 pk)
        internal
        view
        returns (bytes memory)
    {
        return abi.encode(address(module), abi.encodeCall(module.readMessage, (r)), _ecdsa(pk, digest));
    }

    function _reads(CrestVault v, IHoldbackModule.ReadToken memory r, uint256 pk) internal view returns (bool) {
        return _says(v, _readDigest(r), _readEnvelope(r, _readDigest(r), pk));
    }

    function _token(address viewer, bytes32 id) internal view returns (IHoldbackModule.ReadToken memory) {
        return IHoldbackModule.ReadToken(viewer, id, true, relayer, keccak256("n1 read"), uint64(start + 300));
    }

    // readMessage

    /// What the vault signs through `readMessage`, and on whose signature: a request that names the vault as the
    /// viewer and a deal the vault has open through this module, beside the signature of a key that signs for the
    /// grant that paid. It reads none of the request's other fields.
    function test_finding_VB5_read_onWhoseSignature_andTheFieldsItDoesNotRead() public {
        (, bytes32 id) = _open(vault, AG0_PK);
        IHoldbackModule.ReadToken memory r = _token(address(vault), id);

        // The module's answer is the ReadToken's digest under Holdback's domain, and names nothing to pay.
        assertEq(module.readMessage(r).digest, _readDigest(r));
        assertEq(module.readMessage(r).commitment, id);
        assertEq(module.readMessage(r).buyer, address(vault));
        assertFalse(module.readMessage(r).beforeFunding);
        assertEq(module.readMessage(r).amount, 0);

        assertTrue(_reads(vault, r, AG0_PK), "the paying agent");
        assertTrue(_reads(vault, r, MID0_PK), "the controller above it");
        assertTrue(_reads(vault, r, PRINCIPAL_PK), "the principal");
        assertFalse(_reads(vault, r, BUYER_PK), "another agent of the vault");
        assertFalse(_reads(vault, r, K1_PK), "a child vault's principal");
        assertFalse(_reads(vault, r, OTHER_PK), "a stranger");

        // The fields it does not read: any audience, any nonce, any end time, one already past included.
        r.expiresAt = 0;
        assertTrue(_reads(vault, r, AG0_PK), "an end time in the past");
        r.expiresAt = type(uint64).max;
        assertTrue(_reads(vault, r, AG0_PK), "no end in practice");
        (r.hasAudience, r.audience) = (false, address(0));
        assertTrue(_reads(vault, r, AG0_PK), "any operator");
        (r.hasAudience, r.audience) = (false, stranger);
        assertTrue(_reads(vault, r, AG0_PK), "no audience, with an audience: not the form Holdback's core signs");
    }

    /// For which deals, and for which viewer: only the vault itself, only a deal it has open.
    function test_read_forWhichDeals_andUntilWhen() public {
        (H.Terms memory t, bytes32 id) = _open(vault, AG0_PK);
        (, bytes32 childId) = _open(c1, AG1_PK);

        assertFalse(_reads(vault, _token(vm.addr(AG0_PK), id), AG0_PK), "the agent's key as the viewer");
        assertFalse(_reads(vault, _token(address(c1), id), AG0_PK), "another vault as the viewer");
        assertFalse(_reads(vault, _token(address(vault), bytes32(0)), AG0_PK), "Holdback's list scope, a zero ID");
        assertFalse(_reads(vault, _token(address(vault), keccak256("never funded")), AG0_PK), "a deal it never paid");
        assertFalse(_reads(vault, _token(address(vault), childId), AG0_PK), "its child's deal");
        assertFalse(_reads(vault, _token(address(vault), childId), PRINCIPAL_PK), "its child's deal, the principal");
        assertTrue(_reads(c1, _token(address(c1), childId), AG1_PK), "the child reads its own");
        assertTrue(_reads(c1, _token(address(c1), childId), PRINCIPAL_PK), "the top principal reads the child's");
        assertFalse(_reads(c1, _token(address(c1), id), AG1_PK), "the child does not read its parent's");

        // A stop silences the agent here as everywhere, and K-33: no one reads once the ended deal is closed.
        IHoldbackModule.ReadToken memory r = _token(address(vault), id);
        vm.prank(principal);
        vault.setPaused(ag0, true, "");
        assertFalse(_reads(vault, r, AG0_PK), "a paused agent");
        vm.prank(principal);
        vault.setPaused(ag0, false, "");
        vm.warp(t.timing.deliverBy);
        rules.reclaim(t);
        assertTrue(_reads(vault, r, AG0_PK), "ended, not closed");
        module.close(t);
        assertFalse(_reads(vault, r, AG0_PK), "closed");
        assertFalse(_reads(vault, r, PRINCIPAL_PK), "closed, the principal");
    }

    function _yesOnlyFor(IHoldbackModule.ReadToken memory r, bool rightViewer, bool rightDeal) internal {
        (, bytes32 id) = _open(vault, AG0_PK);
        if (rightViewer) r.viewer = address(vault);
        if (rightDeal) r.commitmentId = id;
        assertEq(_reads(vault, r, AG0_PK), r.viewer == address(vault) && r.commitmentId == id);
    }

    /// The vault says yes to a read exactly when the request names the vault and a deal it has open.
    function testFuzz_read_yesOnlyForThisVaultAndAnOpenDeal(
        IHoldbackModule.ReadToken memory r,
        bool rightViewer,
        bool rightDeal
    ) public {
        _yesOnlyFor(r, rightViewer, rightDeal);
    }

    /// A read request is its own EIP-712 type.
    function test_read_itsTypeIsNoOtherMessages() public pure {
        assertTrue(READ_TOKEN_TYPEHASH != H.TERMS_TYPEHASH);
        assertTrue(READ_TOKEN_TYPEHASH != H.AGREE_TYPEHASH);
        assertTrue(READ_TOKEN_TYPEHASH != H.EARLY_ACCEPT_TYPEHASH);
        assertTrue(READ_TOKEN_TYPEHASH != H.MUTUAL_TYPEHASH);
        assertTrue(READ_TOKEN_TYPEHASH != H.ACCEPTANCE_TYPEHASH);
        assertTrue(READ_TOKEN_TYPEHASH != H.DELIVERY_TYPEHASH);
        assertTrue(READ_TOKEN_TYPEHASH != H.DECISION_TYPEHASH);
    }

    /// The read view rebuilds nothing but a read. As the agreement of a funding: the module charges the key inside,
    /// the vault then refuses the read view, and the whole funding reverts.
    function test_read_standsInForNoAgreement() public {
        H.Terms memory t = _bterms(vault);
        bytes32 id = hx.id(t);
        H.Agree memory a = H.Agree({nonce: keccak256("agree"), expiresAt: t.timing.offerExpiresAt, signature: ""});
        a.signature = _readEnvelope(_token(address(vault), id), _agreeDigest(t, a), AG0_PK);
        _expectFundRefused(t, a, abi.encodeWithSelector(IHoldbackRules.BadSignature.selector));
        assertEq(vault.getOpen(id).module, address(0), "nothing charged");
    }

    /// As an accept and as a settlement of a funded deal, signed by the principal itself; and a read's own digest
    /// asked through a payment's view.
    function test_read_standsInForNoAcceptAndNoSettlement() public {
        (H.Terms memory t, bytes32 id) = _open(vault, AG0_PK);
        IHoldbackModule.ReadToken memory r = _token(address(vault), id);

        H.Mutual memory m = _mutualNow(id, _fullRefund(t));
        m.buyerSignature = _readEnvelope(r, _mutualDigest(t, id, m), PRINCIPAL_PK);
        m.sellerSignature = _sign(SELLER_PK, hx.mutual(id, t.token, m));
        assertFalse(_says(vault, _mutualDigest(t, id, m), m.buyerSignature));
        _expectSettleRefused(t, m, IHoldbackRules.BadSignature.selector);

        Early memory e = _acceptOf(t, id, false);
        bytes32 digest = _earlyDigest(t, id, e.m);
        e.m.signature = _readEnvelope(r, digest, PRINCIPAL_PK);
        assertFalse(_says(vault, digest, e.m.signature));
        _expectEarlyRefused(t, e);

        e.m.signature = "";
        bytes memory viaAccept = abi.encode(
            address(module),
            abi.encodeCall(module.earlyAcceptMessage, (id, address(vault), e.m)),
            _ecdsa(AG0_PK, _readDigest(r))
        );
        assertFalse(_says(vault, _readDigest(r), viaAccept));
    }

    // Funding

    /// The counterparty key: the payout address and the three adjudicators, each of which changes it.
    function test_funding_theCounterpartyKey() public view {
        bytes32 counterparty = keccak256(abi.encode(seller, adjudicator, fallbackAdj, appealAdj));
        assertEq(module.counterpartyOf(seller, adjudicator, fallbackAdj, appealAdj), counterparty);
        assertTrue(module.counterpartyOf(stranger, adjudicator, fallbackAdj, appealAdj) != counterparty);
        assertTrue(module.counterpartyOf(seller, stranger, fallbackAdj, appealAdj) != counterparty);
        assertTrue(module.counterpartyOf(seller, adjudicator, stranger, appealAdj) != counterparty);
        assertTrue(module.counterpartyOf(seller, adjudicator, fallbackAdj, stranger) != counterparty);
    }

    /// Funds `t` on `pk`'s agreement and expects the vault to charge `grant` with the hold for the deal's counterparty.
    function _fundExpecting(H.Terms memory t, uint256 pk, uint256 grant) internal returns (bytes32 id) {
        bytes memory s = _sellerSig(t, SELLER_PK);
        H.Acceptance memory acc = _acceptance(t, ADJ_PK);
        H.Agree memory a = _agreeAs(t, pk);
        H.Funding memory f = H.Funding({signature: new bytes(65)});
        bytes32 expected = hx.id(t);
        bytes32 counterparty = _merchant();
        vm.expectEmit(true, true, true, true, address(vault));
        emit Charged(grant, expected, address(module), HOLD, counterparty);
        id = module.agreeAndFund(t, s, acc, a, f);
        assertEq(id, expected);
    }

    /// The module charges the grant of the key that signed inside the vault's signature, for the hold, the deal's
    /// payout address and its three adjudicators.
    function test_funding_chargesTheKeyInside_forTheHoldAndTheCounterparty() public {
        H.Terms memory t = _bterms(vault);
        t.timing.rejectGraceSec = GRACE;
        uint256 before = usdc.balanceOf(address(vault));
        bytes32 id = _fundExpecting(t, AG0_PK, ag0);
        assertEq(before - usdc.balanceOf(address(vault)), HOLD);
        ICrestVault.Open memory o = vault.getOpen(id);
        assertEq(o.grant, ag0);
        assertEq(o.amount, HOLD);
        assertEq(o.module, address(module));

        // The controller above signs its own agreement: its own grant is charged, not the agent's.
        assertEq(vault.getOpen(_fundExpecting(_bterms(vault), MID0_PK, mid0)).grant, mid0);
    }

    /// A grant that names a list pays only the counterparty listed: one adjudicator or the payout address changed is
    /// another counterparty.
    function test_funding_aListedGrant_paysOnlyTheListedCounterparty() public {
        H.Terms memory t = _bterms(vault);
        t.appealAdjudicator = stranger;
        _expectFundRefused(
            t, _agreeAs(t, BUYER_PK), abi.encodeWithSelector(ICrestVault.CounterpartyNotAllowed.selector, agentGrant)
        );
        t = _bterms(vault);
        t.sellerPayoutAddress = stranger;
        _expectFundRefused(
            t, _agreeAs(t, BUYER_PK), abi.encodeWithSelector(ICrestVault.CounterpartyNotAllowed.selector, agentGrant)
        );
        _fundAs(_bterms(vault), BUYER_PK);
    }

    function _filled(uint256 n) internal pure returns (bytes memory b) {
        b = new bytes(n);
        for (uint256 i; i < n; ++i) {
            b[i] = 0xff;
        }
    }

    /// Funds `t` with the buyer signature `signature` and expects `err`.
    function _expectAgreementRefused(H.Terms memory t, bytes memory signature, bytes4 err) internal {
        H.Agree memory a =
            H.Agree({nonce: keccak256("agree"), expiresAt: t.timing.offerExpiresAt, signature: signature});
        _expectFundRefused(t, a, abi.encodeWithSelector(err));
    }

    /// The buyer signature `agreeAndFund` reads, as the interface states it.
    function test_funding_theBuyerSignatureTheModuleReads() public {
        H.Terms memory t = _bterms(vault);
        H.Agree memory a = _agreeAs(t, AG0_PK);
        bytes32 digest = _agreeDigest(t, a);
        bytes memory message = abi.encodeCall(module.agreeMessage, (t, a));

        _expectAgreementRefused(t, _ecdsa(AG0_PK, digest), IHoldbackModule.BadBuyerSignature.selector);
        _expectAgreementRefused(
            t, abi.encode(address(module), message, new bytes(64)), IHoldbackModule.BadBuyerSignature.selector
        );
        _expectAgreementRefused(
            t, abi.encode(address(module), message, new bytes(65)), IHoldbackModule.BadBuyerSignature.selector
        );
        _expectAgreementRefused(
            t, abi.encode(address(module), message, _ecdsa(OTHER_PK, digest)), ICrestVault.NoGrant.selector
        );
        _expectAgreementRefused(
            t,
            abi.encode(address(module), message, _ecdsa(AG0_PK, keccak256("another digest"))),
            ICrestVault.NoGrant.selector
        );
    }

    /// One that does not decode reverts; the funding signature must be 65 bytes and is not read; and this module
    /// takes only the paying vault as the buyer.
    function test_funding_theOtherRefusals_andAny65Bytes() public {
        H.Terms memory t = _bterms(vault);
        H.Agree memory a = _agreeAs(t, AG0_PK);
        bytes memory s = _sellerSig(t, SELLER_PK);
        H.Acceptance memory acc = _acceptance(t, ADJ_PK);
        bytes memory good = a.signature;

        a.signature = _filled(100);
        vm.expectRevert();
        module.agreeAndFund(t, s, acc, a, H.Funding({signature: new bytes(65)}));

        a.signature = good;
        vm.expectRevert(IHoldbackModule.FundingSignatureNot65Bytes.selector);
        module.agreeAndFund(t, s, acc, a, H.Funding({signature: new bytes(64)}));
        vm.expectRevert(IHoldbackModule.FundingSignatureNot65Bytes.selector);
        module.agreeAndFund(t, s, acc, a, H.Funding({signature: new bytes(66)}));

        H.Terms memory own = _vterms(address(vault), vm.addr(AG0_PK));
        _expectRefused(own, AG0_PK, abi.encodeWithSelector(IHoldbackModule.BuyerNotTheVault.selector));
        own = _vterms(address(vault), address(c1));
        _expectFundRefused(
            own, _agreeAs(own, AG1_PK), abi.encodeWithSelector(IHoldbackModule.BuyerNotTheVault.selector)
        );

        assertEq(module.agreeAndFund(t, s, acc, a, H.Funding({signature: _filled(65)})), hx.id(t), "any 65 bytes");
    }

    /// After a funding: the escrow holds the rules contract's own payment record for `t`, the token has spent the
    /// collector's nonce for it, and `close` opens at that record's expiry and not a second before.
    function _checkFunded(H.Terms memory t, bytes32 id) internal {
        AuthCaptureEscrow.PaymentInfo memory pi = _pi(t);
        (bool collected, uint120 capturable,) = escrow.paymentState(escrow.getHash(pi));
        assertTrue(collected, "the escrow holds the rules contract's own payment record");
        assertEq(capturable, t.price + t.fee);
        assertTrue(usdc.authorizationState(address(vault), _payerAgnosticHash(_pi(t))), "the collector's nonce");

        uint256 expiry =
            uint256(t.timing.fallbackBy) + t.timing.appealDecideSec + t.timing.rejectGraceSec + rules.EXPIRY_MARGIN();
        assertEq(pi.authorizationExpiry, expiry);
        vm.warp(expiry - 1);
        vm.expectRevert(IHoldbackModule.NotEnded.selector);
        module.close(t);
        vm.warp(expiry);
        module.close(t);
        assertEq(vault.getOpen(id).module, address(0));
    }

    /// The module's expiry and nonce are the rules contract's for any grace period, appeal window, price and fee.
    function testFuzz_funding_theExpiryAndTheNonce_areTheRulesContracts(
        uint32 grace,
        uint32 appealDecideSec,
        uint64 price,
        uint64 fee
    ) public {
        H.Terms memory t = _bterms(vault);
        t.timing.rejectGraceSec = grace;
        t.timing.appealDecideSec = uint64(bound(appealDecideSec, 1, type(uint32).max));
        t.price = bound(price, 1, 1_000_000_000);
        t.fee = bound(fee, 0, 100_000_000);
        uint256 before = usdc.balanceOf(address(vault));
        bytes32 id = _fundAs(t, AG0_PK);
        assertEq(before - usdc.balanceOf(address(vault)), t.price + t.fee);
        _checkFunded(t, id);
    }

    // close

    function _staysOpen(H.Terms memory t, bytes32 id, IHoldbackRules.Stage want) internal {
        assertEq(uint8(_stage(id)), uint8(want));
        vm.expectRevert(IHoldbackModule.NotEnded.selector);
        module.close(t);
        uint256 snap = vm.snapshotState();
        uint256 expiry = _pi(t).authorizationExpiry;
        vm.warp(expiry - 1);
        vm.expectRevert(IHoldbackModule.NotEnded.selector);
        module.close(t);
        vm.warp(expiry);
        module.close(t);
        bool closed = vault.getOpen(id).module == address(0);
        vm.revertToStateAndDelete(snap);
        assertTrue(closed, "the escrow's expiry ends any deal");
    }

    function _closes(H.Terms memory t, bytes32 id, IHoldbackRules.Stage want) internal {
        assertEq(uint8(_stage(id)), uint8(want));
        assertEq(vault.getGrant(ag0).open, 1);
        vm.prank(seller);
        module.close(t);
        assertEq(vault.getOpen(id).module, address(0));
        assertEq(vault.getGrant(ag0).open, 0, "the agent's open count");
        assertEq(vault.getGrant(mid0).open, 0, "the controller's open count");
        assertEq(vault.getGrant(ROOT).open, 0, "the root's open count");
        vm.expectRevert(ICrestVault.NotOpen.selector);
        module.close(t);
    }

    /// `close` for a deal that was never funded, and from `Held`: refused until a settlement, the seller's missed
    /// deadline, or the escrow's expiry.
    function test_close_neverFunded_andFromHeld() public {
        H.Terms memory never = _bterms(vault);
        vm.expectRevert(IHoldbackModule.NotEnded.selector);
        module.close(never);
        vm.warp(_pi(never).authorizationExpiry);
        vm.expectRevert(ICrestVault.NotOpen.selector);
        module.close(never);
        vm.warp(start);

        (H.Terms memory t, bytes32 id) = _open(vault, AG0_PK);
        _staysOpen(t, id, IHoldbackRules.Stage.Held);
        uint256 held = vm.snapshotState();

        _send(_mutualCall(t, id, _mutualNow(id, _fullRefund(t)), _plain(AG0_PK)));
        _closes(t, id, IHoldbackRules.Stage.Settled);
        vm.revertToState(held);

        vm.warp(t.timing.deliverBy);
        rules.reclaim(t);
        _closes(t, id, IHoldbackRules.Stage.Refunded);
    }

    /// From `Delivered`, `Escalated` and `FallbackJudging`: refused until an accept or a default.
    function test_close_fromDelivered_escalatedAndFallbackJudging() public {
        (H.Terms memory t, bytes32 id) = _open(vault, AG0_PK);
        H.Delivery memory d = _deliverTo(t, id);
        _staysOpen(t, id, IHoldbackRules.Stage.Delivered);
        uint256 delivered = vm.snapshotState();

        rules.decide(t, _primary(t, id, H.OUTCOME_ACCEPT), d, "");
        _closes(t, id, IHoldbackRules.Stage.Released);
        vm.revertToState(delivered);

        rules.decide(t, _primary(t, id, H.OUTCOME_ESCALATE), _noDelivery(), "");
        _staysOpen(t, id, IHoldbackRules.Stage.Escalated);
        vm.warp(start + t.timing.appealDecideSec);
        rules.triggerDefault(t);
        _closes(t, id, IHoldbackRules.Stage.Refunded);
        vm.revertToState(delivered);

        vm.warp(t.timing.judgeBy);
        rules.triggerFallback(t);
        _staysOpen(t, id, IHoldbackRules.Stage.FallbackJudging);
        vm.warp(t.timing.fallbackBy);
        rules.triggerDefault(t);
        _closes(t, id, IHoldbackRules.Stage.Refunded);
    }

    /// From `Rejected`, the stage 0.9 added: the price is still held, so `close` is refused until the principal's
    /// accept, a settlement, or the refund at the end of the grace period.
    function test_close_fromRejected() public {
        (H.Terms memory t, bytes32 id) = _open(vault, AG0_PK);
        _deliverTo(t, id);
        _reject(t, id);
        _staysOpen(t, id, IHoldbackRules.Stage.Rejected);
        uint256 rejected = vm.snapshotState();

        _send(_acceptCall(t, id, true, _principals(PRINCIPAL_PK, PRINCIPAL_PK)));
        _closes(t, id, IHoldbackRules.Stage.Released);
        vm.revertToState(rejected);

        _send(_mutualCall(t, id, _mutualNow(id, _fullRefund(t)), _plain(AG0_PK)));
        _closes(t, id, IHoldbackRules.Stage.Settled);
        vm.revertToState(rejected);

        vm.warp(start + GRACE - 1);
        vm.expectRevert(IHoldbackModule.NotEnded.selector);
        module.close(t);
        vm.expectRevert(IHoldbackRules.TooEarly.selector);
        rules.triggerRefund(t);
        vm.warp(start + GRACE);
        rules.triggerRefund(t);
        _closes(t, id, IHoldbackRules.Stage.Refunded);
    }

    /// With no grace period a reject refunds at once, as in 0.8, and the deal closes.
    function test_close_aRejectWithNoGracePeriod_closesAtOnce() public {
        H.Terms memory t = _bterms(vault);
        bytes32 id = _fundAs(t, AG0_PK);
        _deliverTo(t, id);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        _closes(t, id, IHoldbackRules.Stage.Refunded);
    }
}

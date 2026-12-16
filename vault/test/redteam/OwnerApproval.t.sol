// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IHoldbackRules} from "holdback/IHoldbackRules.sol";
import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {CrestVault} from "../../src/CrestVault.sol";
import {IHoldbackModule} from "../../src/modules/holdback/IHoldbackModule.sol";
import {VaultBuyerBase} from "../VaultBuyerBase.sol";

/// A wallet with no key of its own, as a passkey wallet is to this module: it acts only by calls, which its owner sends.
contract PasskeyWallet {
    address internal immutable OWNER = msg.sender;

    function execute(address target, bytes calldata data) external {
        require(msg.sender == OWNER, "not the passkey");
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
    }
}

/// The owner is a contract and approves one exact message by transaction (crow#1273). Each attack starts from a real
/// approval and tries to make it pay something else, or to make one without the owner.
contract OwnerApprovalTest is VaultBuyerBase {
    bytes4 internal constant MAGIC = 0x1626ba7e;
    PasskeyWallet internal wallet;

    function setUp() public override {
        super.setUp();
        wallet = new PasskeyWallet();
        vm.prank(principal);
        vault.proposePrincipal(address(wallet), "");
        wallet.execute(address(vault), abi.encodeCall(vault.acceptPrincipal, ("")));
    }

    function _rejected() internal returns (H.Terms memory t, bytes32 id) {
        t = _bterms(vault);
        t.timing.rejectGraceSec = 1 days;
        id = _fundAs(t, BUYER_PK);
        _deliverTo(t, id);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
    }

    function _accept(H.Terms memory t, bytes32 id) internal view returns (Early memory e) {
        (e.d, e.k) = _deliveryTo(t.buyer);
        e.m = H.EarlyAccept({
            attempt: 1,
            deliveryHash: rules.deliveryHashOf(id),
            afterReject: true,
            nonce: keccak256("owner"),
            expiresAt: uint64(block.timestamp + 1 hours),
            signature: ""
        });
    }

    function _split(H.Terms memory t, bytes32 id, uint256 toSeller) internal view returns (H.Mutual memory m) {
        m.hasDelivery = true;
        m.deliveryHash = rules.deliveryHashOf(id);
        m.payouts = new H.Payout[](2);
        m.payouts[0] = H.Payout(t.sellerPayoutAddress, toSeller);
        m.payouts[1] = H.Payout(address(vault), t.price - toSeller);
        m.afterReject = true;
        m.nonce = keccak256("owner split");
        m.expiresAt = uint64(block.timestamp + 1 hours);
    }

    function _wrapAccept(H.Terms memory t, bytes32 id, Early memory e, uint256 pk) internal view {
        e.m.signature = "";
        e.m.signature =
            _wrap(abi.encodeCall(module.principalAcceptMessage, (id, t.buyer, e.m)), _earlyDigest(t, id, e.m), pk);
    }

    function _wrapSplit(H.Terms memory t, bytes32 id, H.Mutual memory m, uint256 pk) internal view {
        m.buyerSignature = "";
        bytes32 digest = _mutualDigest(t, id, m);
        m.buyerSignature = _wrap(abi.encodeCall(module.principalMutualMessage, (id, t.buyer, m)), digest, pk);
        m.sellerSignature = _sign(SELLER_PK, hx.mutual(id, t.token, m));
    }

    function _ownerApproves(bytes32 id, Early memory e) internal {
        wallet.execute(address(module), abi.encodeCall(module.approveAccept, (id, address(vault), e.m)));
    }

    function _ownerApproves(bytes32 id, H.Mutual memory m) internal {
        wallet.execute(address(module), abi.encodeCall(module.approveMutual, (id, address(vault), m)));
    }

    function test_theOwnerPaysForRejectedWork_once() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        Early memory e = _accept(t, id);
        _wrapAccept(t, id, e, BUYER_PK);
        _expectEarlyRefused(t, e);
        uint256 vaultBefore = usdc.balanceOf(address(vault));
        _ownerApproves(id, e);
        assertEq(usdc.balanceOf(address(vault)), vaultBefore, "an approval moves nothing by itself");
        uint256 before = usdc.balanceOf(seller);
        vm.prank(relayer);
        rules.earlyAccept(t, e.m, e.d, "", e.k);
        assertEq(usdc.balanceOf(seller) - before, PRICE);
        vm.expectRevert(abi.encodeWithSelector(IHoldbackRules.WrongStage.selector, IHoldbackRules.Stage.Released));
        rules.earlyAccept(t, e.m, e.d, "", e.k);
    }

    function test_theOwnerSplitsThePriceWithTheSeller() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        H.Mutual memory m = _split(t, id, PRICE / 4);
        _wrapSplit(t, id, m, BUYER_PK);
        _expectSettleRefused(t, m, IHoldbackRules.BadSignature.selector);
        _ownerApproves(id, m);
        (uint256 s, uint256 v) = (usdc.balanceOf(seller), usdc.balanceOf(address(vault)));
        _settle(t, m);
        assertEq(usdc.balanceOf(seller) - s, PRICE / 4);
        assertEq(usdc.balanceOf(address(vault)) - v, PRICE - PRICE / 4);
    }

    function test_attack_anyoneButTheOwnerApproves_refused() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        Early memory e = _accept(t, id);
        H.Mutual memory m = _split(t, id, PRICE / 4);
        address[5] memory others = [buyer, seller, relayer, principal, adjudicator];
        for (uint256 i; i < others.length; ++i) {
            vm.startPrank(others[i]);
            vm.expectRevert(IHoldbackModule.OnlyThePrincipal.selector);
            module.approveAccept(id, address(vault), e.m);
            vm.expectRevert(IHoldbackModule.OnlyThePrincipal.selector);
            module.approveMutual(id, address(vault), m);
            vm.stopPrank();
        }
    }

    /// The agent, the relay or the approval site changes one field after the owner approved.
    function test_attack_anApprovedMessageWithOneFieldChanged_refused() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        _ownerApproves(id, _accept(t, id));
        _ownerApproves(id, _split(t, id, PRICE / 4));

        Early memory e = _accept(t, id);
        e.m.expiresAt += 1;
        _wrapAccept(t, id, e, BUYER_PK);
        _expectEarlyRefused(t, e);
        e = _accept(t, id);
        e.m.nonce = keccak256("another");
        _wrapAccept(t, id, e, BUYER_PK);
        _expectEarlyRefused(t, e);

        H.Mutual memory m = _split(t, id, PRICE / 4 + 1);
        _wrapSplit(t, id, m, BUYER_PK);
        _expectSettleRefused(t, m, IHoldbackRules.BadSignature.selector);
        m = _split(t, id, PRICE / 4);
        m.expiresAt += 1;
        _wrapSplit(t, id, m, BUYER_PK);
        _expectSettleRefused(t, m, IHoldbackRules.BadSignature.selector);
        m = _split(t, id, PRICE / 4);
        m.releaseKey = true;
        _wrapSplit(t, id, m, BUYER_PK);
        H.Delivery memory d = e.d;
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.mutualSettle(t, m, d, e.k);
    }

    function test_attack_anApprovalForOneDealUsedOnAnother_refused() public {
        (H.Terms memory t1, bytes32 id1) = _rejected();
        (H.Terms memory t2, bytes32 id2) = _rejected();
        _ownerApproves(id1, _accept(t1, id1));
        Early memory e = _accept(t2, id2);
        _wrapAccept(t2, id2, e, BUYER_PK);
        _expectEarlyRefused(t2, e);
    }

    /// The seller takes the approval for a split and presents it as an accept of the whole price.
    function test_attack_aSplitsApprovalUsedToPayInFull_refused() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        _ownerApproves(id, _split(t, id, 1));
        Early memory e = _accept(t, id);
        _wrapAccept(t, id, e, BUYER_PK);
        _expectEarlyRefused(t, e);
    }

    /// The owner approved a split that adds up to more than the deal holds: the rules contract refuses it.
    function test_attack_anApprovedSplitAboveWhatTheDealHolds_refused() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        H.Mutual memory m = _split(t, id, PRICE / 4);
        m.payouts[0].amount = PRICE;
        _wrapSplit(t, id, m, BUYER_PK);
        _ownerApproves(id, m);
        _expectSettleRefused(t, m, IHoldbackRules.InvalidMessage.selector);
    }

    function test_attack_anApprovalAfterItsEnd_refused() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        Early memory e = _accept(t, id);
        _wrapAccept(t, id, e, BUYER_PK);
        _ownerApproves(id, e);
        vm.warp(e.m.expiresAt);
        vm.expectRevert(IHoldbackRules.MessageExpired.selector);
        rules.earlyAccept(t, e.m, e.d, "", e.k);
    }

    function test_attack_afterAHandover_theOldOwnersApproval_refused() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        Early memory e = _accept(t, id);
        _wrapAccept(t, id, e, BUYER_PK);
        _ownerApproves(id, e);
        wallet.execute(address(vault), abi.encodeCall(vault.proposePrincipal, (principal, "")));
        vm.prank(principal);
        vault.acceptPrincipal("");
        _expectEarlyRefused(t, e);
    }

    /// The same owner holds another vault and approves the same settlement there: it says nothing for this one.
    function test_attack_anApprovalStoredUnderAnotherVaultOfTheSameOwner_refused() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        address other = factory.create(address(wallet), address(usdc), bytes32("the owner's other vault"));
        H.Mutual memory m = _split(t, id, PRICE / 4);
        wallet.execute(address(module), abi.encodeCall(module.approveMutual, (id, other, m)));
        (bytes32 digest, address by) = module.approvalOf(other, id);
        assertEq(digest, _mutualDigest(t, id, m));
        assertEq(by, address(wallet));
        _wrapSplit(t, id, m, BUYER_PK);
        _expectSettleRefused(t, m, IHoldbackRules.BadSignature.selector);
    }

    /// The owner withdrew the approval; the seller, or anyone, still holds the finished message and sends it.
    function test_attack_aWithdrawnApprovalSentBySomeoneElse_refused() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        Early memory e = _accept(t, id);
        _wrapAccept(t, id, e, BUYER_PK);
        _ownerApproves(id, e);
        assertTrue(vault.isValidSignature(_earlyDigest(t, id, e.m), e.m.signature) == MAGIC, "approved until withdrawn");
        wallet.execute(address(module), abi.encodeCall(module.withdrawApproval, (id, address(vault))));
        vm.prank(seller);
        _expectEarlyRefused(t, e);
        _ownerApproves(id, e);
        _acceptEarly(t, e);
    }

    function test_attack_anyoneButTheOwnerWithdraws_refused() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        Early memory e = _accept(t, id);
        _ownerApproves(id, e);
        vm.prank(buyer);
        vm.expectRevert(IHoldbackModule.OnlyThePrincipal.selector);
        module.withdrawApproval(id, address(vault));
    }

    /// The owner approved the full price, then a split instead. The seller sends the older, larger payment.
    function test_attack_theOlderApprovalAfterANewOne_refused() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        Early memory e = _accept(t, id);
        _wrapAccept(t, id, e, BUYER_PK);
        _ownerApproves(id, e);
        H.Mutual memory m = _split(t, id, 1);
        _wrapSplit(t, id, m, BUYER_PK);
        _ownerApproves(id, m);
        vm.prank(seller);
        _expectEarlyRefused(t, e);
        _settle(t, m);
    }

    /// A split before any judge decided: work that is late or only partly done. A reject ends it (D140).
    function test_theOwnerSplitsBeforeAReject_andARejectEndsThatApproval() public {
        for (uint256 i; i < 2; ++i) {
            H.Terms memory t = _bterms(vault);
            t.timing.rejectGraceSec = 1 days;
            bytes32 id = _fundAs(t, BUYER_PK);
            if (i == 1) _deliverTo(t, id);
            H.Mutual memory m = _split(t, id, PRICE / 4);
            (m.afterReject, m.hasDelivery) = (false, i == 1);
            _wrapSplit(t, id, m, BUYER_PK);
            _ownerApproves(id, m);
            uint256 before = usdc.balanceOf(address(vault));
            if (i == 1) {
                rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
                _expectSettleRefused(t, m, IHoldbackRules.InvalidMessage.selector);
            } else {
                _settle(t, m);
                assertEq(usdc.balanceOf(address(vault)) - before, PRICE - PRICE / 4 + FEE, "the fee comes back too");
            }
        }
    }

    function _readToken(address viewer, bytes32 id, uint256 pk)
        internal
        view
        returns (bytes32 digest, bytes memory signature)
    {
        IHoldbackModule.ReadToken memory r =
            IHoldbackModule.ReadToken(viewer, id, true, relayer, keccak256("read"), uint64(block.timestamp + 300));
        digest = rules.typedDataHash(
            keccak256(
                abi.encode(
                    keccak256(
                        "ReadToken(address viewer,bytes32 commitmentId,bool hasAudience,address audience,bytes32 nonce,uint64 expiresAt)"
                    ),
                    r.viewer,
                    r.commitmentId,
                    r.hasAudience,
                    r.audience,
                    r.nonce,
                    r.expiresAt
                )
            )
        );
        signature = _wrap(abi.encodeCall(module.readMessage, (r)), digest, pk);
    }

    /// A read request wrapped around the digest of a payment says nothing about the payment.
    function test_attack_aReadRequestAroundAPaymentsDigest_refused() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        H.Mutual memory m = _split(t, id, PRICE / 4);
        bytes32 digest = _mutualDigest(t, id, m);
        IHoldbackModule.ReadToken memory r = IHoldbackModule.ReadToken(
            address(vault), id, true, relayer, keccak256("read"), uint64(block.timestamp + 300)
        );
        m.buyerSignature = _wrap(abi.encodeCall(module.readMessage, (r)), digest, BUYER_PK);
        m.sellerSignature = _sign(SELLER_PK, hx.mutual(id, t.token, m));
        _expectSettleRefused(t, m, IHoldbackRules.BadSignature.selector);
    }

    function test_theAgentReadsItsVaultsPrivateDeal_andNoOneElse() public {
        (, bytes32 id) = _rejected();
        (bytes32 digest, bytes memory signature) = _readToken(address(vault), id, BUYER_PK);
        assertEq(vault.isValidSignature(digest, signature), MAGIC);
        (digest, signature) = _readToken(address(vault), id, OTHER_PK);
        assertTrue(vault.isValidSignature(digest, signature) != MAGIC, "a stranger's key");
        (digest, signature) = _readToken(address(vault), keccak256("another deal"), BUYER_PK);
        assertTrue(vault.isValidSignature(digest, signature) != MAGIC, "a deal the vault did not pay");
        (digest, signature) = _readToken(buyer, id, BUYER_PK);
        assertTrue(vault.isValidSignature(digest, signature) != MAGIC, "another viewer");
    }

    /// K-33: a paused agent reads nothing, and nobody reads for the vault once the ended deal is closed.
    function test_aPausedAgentReadsNothing_andNobodyReadsAClosedDeal() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        (bytes32 digest, bytes memory signature) = _readToken(address(vault), id, BUYER_PK);
        assertEq(vault.isValidSignature(digest, signature), MAGIC);
        uint256 live = vm.snapshotState();
        uint256 grantId = vault.grantOf(buyer);
        wallet.execute(address(vault), abi.encodeCall(vault.setPaused, (grantId, true, "")));
        assertTrue(vault.isValidSignature(digest, signature) != MAGIC, "a paused agent");
        vm.revertToState(live);
        vm.warp(block.timestamp + 30 days);
        rules.triggerRefund(t);
        (digest, signature) = _readToken(address(vault), id, BUYER_PK);
        assertEq(vault.isValidSignature(digest, signature), MAGIC, "refunded, not closed");
        vm.prank(seller);
        module.close(t);
        assertTrue(vault.isValidSignature(digest, signature) != MAGIC, "closed");
    }

    /// A child vault's deal answers to the owner at the top, not to the agent that holds the child.
    function test_aChildVaultsDeal_theTopOwnerApproves_theAgentAboveMayNot() public {
        uint256 grant = vault.grantOf(buyer);
        wallet.execute(address(vault), abi.encodeCall(vault.setCaps, (grant, _wide(), "")));
        (CrestVault child, uint256 childPk,) = _deeper(vault, BUYER_PK, grant, 1);
        H.Terms memory t = _bterms(child);
        bytes32 id = _fundAs(t, childPk);
        H.Mutual memory m;
        m.payouts = _allToTheSeller(t);
        m.nonce = keccak256("child");
        m.expiresAt = type(uint64).max;
        vm.prank(buyer);
        vm.expectRevert(IHoldbackModule.OnlyThePrincipal.selector);
        module.approveMutual(id, address(child), m);
        wallet.execute(address(module), abi.encodeCall(module.approveMutual, (id, address(child), m)));
        _wrapSplit(t, id, m, childPk);
        _settle(t, m);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Settled));
    }

    /// The vault needs a live key beside the approval, so a stranger's, or a stopped agent's, is not enough.
    function test_attack_anApprovalWithoutALiveAgentsSignature_refused() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        Early memory e = _accept(t, id);
        _ownerApproves(id, e);
        _wrapAccept(t, id, e, OTHER_PK);
        _expectEarlyRefused(t, e);
        wallet.execute(address(vault), abi.encodeCall(vault.setPaused, (vault.grantOf(buyer), true, "")));
        _wrapAccept(t, id, e, BUYER_PK);
        _expectEarlyRefused(t, e);
    }
}

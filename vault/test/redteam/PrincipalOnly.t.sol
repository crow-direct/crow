// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IHoldbackRules} from "holdback/IHoldbackRules.sol";
import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {CrestVault} from "../../src/CrestVault.sol";
import {HoldbackModule} from "../../src/modules/holdback/HoldbackModule.sol";
import {IHoldbackModule} from "../../src/modules/holdback/IHoldbackModule.sol";
import {VaultBuyerBase} from "../VaultBuyerBase.sol";

contract FakeVault {
    address public parent;
    address public principal;

    constructor(address parent_, address principal_) {
        (parent, principal) = (parent_, principal_);
    }
}

/// Holdback 0.9 with the vault as the buyer: after a reject, and in a settlement, only the principal's key may pay the
/// seller. Each attack signs every message the rules contract would otherwise apply.
contract PrincipalOnlyTest is VaultBuyerBase {
    uint64 internal constant GRACE = 1 days;

    function _gracedTerms() internal returns (H.Terms memory t) {
        t = _bterms(vault);
        t.timing.rejectGraceSec = GRACE;
    }

    function _fundedWithGrace() internal returns (H.Terms memory t, bytes32 id) {
        t = _gracedTerms();
        id = _fundAs(t, BUYER_PK);
    }

    function _rejected() internal returns (H.Terms memory t, bytes32 id) {
        (t, id) = _fundedWithGrace();
        _deliverTo(t, id);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Rejected));
    }

    /// The settlement the deal's stage allows, unsigned.
    function _mutualNow(bytes32 id, H.Payout[] memory payouts) internal view returns (H.Mutual memory m) {
        IHoldbackRules.Stage s = _stage(id);
        m.payouts = payouts;
        m.hasDelivery = s != IHoldbackRules.Stage.Held;
        if (m.hasDelivery) m.deliveryHash = rules.deliveryHashOf(id);
        m.afterReject = s == IHoldbackRules.Stage.Rejected;
        m.nonce = keccak256("mutual now");
        m.expiresAt = type(uint64).max;
    }

    function _signPlain(H.Terms memory t, bytes32 id, H.Mutual memory m, uint256 pk) internal view {
        bytes32 digest = _mutualDigest(t, id, m);
        m.buyerSignature = _wrap(abi.encodeCall(module.mutualMessage, (id, t.buyer, m)), digest, pk);
        m.sellerSignature = _sign(SELLER_PK, hx.mutual(id, t.token, m));
    }

    function _lateAccept(H.Terms memory t, bytes32 id) internal view returns (Early memory e) {
        (e.d, e.k) = _deliveryTo(t.buyer);
        e.m = H.EarlyAccept({
            attempt: 1,
            deliveryHash: rules.deliveryHashOf(id),
            afterReject: true,
            nonce: keccak256("late"),
            expiresAt: type(uint64).max,
            signature: ""
        });
    }

    function _signAccept(H.Terms memory t, bytes32 id, Early memory e, uint256 approverPk, uint256 signerPk)
        internal
        view
    {
        bytes32 digest = _earlyDigest(t, id, e.m);
        e.m.signature = _ecdsa(approverPk, digest);
        e.m.signature = _wrap(abi.encodeCall(module.principalAcceptMessage, (id, t.buyer, e.m)), digest, signerPk);
    }

    function _expectNoPaymentToTheSeller(H.Terms memory t, bytes32 id, uint256 pk) internal {
        H.Payout[] memory partly = new H.Payout[](2);
        partly[0] = H.Payout(address(vault), PRICE - 1);
        partly[1] = H.Payout(t.sellerPayoutAddress, 1);
        H.Payout[][2] memory tries = [_allToTheSeller(t), partly];
        for (uint256 i; i < tries.length; ++i) {
            H.Mutual memory m = _mutualNow(id, tries[i]);
            _signPlain(t, id, m, pk);
            _expectSettleRefused(t, m, IHoldbackRules.BadSignature.selector);
            _signMutual(t, id, m, pk, pk);
            _expectSettleRefused(t, m, IHoldbackRules.BadSignature.selector);
        }
    }

    // Issue 1167

    function test_attack_vaultAgentSignsPaySellerSettlement_refusedInEveryStage() public {
        (H.Terms memory t, bytes32 id) = _fundedWithGrace();
        _expectNoPaymentToTheSeller(t, id, BUYER_PK);
        _deliverTo(t, id);
        _expectNoPaymentToTheSeller(t, id, BUYER_PK);
        uint256 snap = vm.snapshotState();
        vm.warp(t.timing.judgeBy);
        rules.triggerFallback(t);
        _expectNoPaymentToTheSeller(t, id, BUYER_PK);
        vm.revertToState(snap);
        rules.decide(t, _primary(t, id, H.OUTCOME_ESCALATE), _noDelivery(), "");
        _expectNoPaymentToTheSeller(t, id, BUYER_PK);
        vm.revertToState(snap);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        _expectNoPaymentToTheSeller(t, id, BUYER_PK);
    }

    /// The seller's payout address differs from the vault's in one bit, or is another vault of the same principal: the
    /// rules contract would pay it, so only the module stands in the way.
    function test_attack_aPayoutAddressThatLooksLikeTheVault_refused() public {
        _setAgentCaps(_wide());
        address[3] memory lookalikes = [
            address(uint160(address(vault)) ^ uint160(1) << 80),
            address(uint160(address(vault)) ^ 1),
            factory.create(principal, address(usdc), bytes32("the principal's other vault"))
        ];
        for (uint256 i; i < lookalikes.length; ++i) {
            H.Terms memory t = _gracedTerms();
            t.sellerPayoutAddress = lookalikes[i];
            bytes32 id = _fundAs(t, BUYER_PK);
            _expectNoPaymentToTheSeller(t, id, BUYER_PK);
        }
    }

    function test_theAgentsFullRefund_landsBeforeADeliveryAndAfterAReject() public {
        (H.Terms memory t, bytes32 id) = _fundedWithGrace();
        uint256 before = usdc.balanceOf(address(vault));
        H.Mutual memory m = _mutualNow(id, _fullRefund(t));
        _signPlain(t, id, m, BUYER_PK);
        _settle(t, m);
        assertEq(usdc.balanceOf(address(vault)) - before, HOLD);

        (t, id) = _rejected();
        before = usdc.balanceOf(address(vault));
        m = _mutualNow(id, _fullRefund(t));
        _signPlain(t, id, m, BUYER_PK);
        _settle(t, m);
        assertEq(usdc.balanceOf(address(vault)) - before, PRICE, "the fee went to the adjudicator that rejected");
    }

    function test_thePrincipalSettlesWithTheSeller_afterAReject() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        H.Payout[] memory split = new H.Payout[](2);
        split[0] = H.Payout(t.sellerPayoutAddress, PRICE / 4);
        split[1] = H.Payout(address(vault), PRICE - PRICE / 4);
        H.Mutual memory m = _mutualNow(id, split);
        uint256 before = usdc.balanceOf(seller);
        _signMutual(t, id, m, PRINCIPAL_PK, PRINCIPAL_PK);
        _settle(t, m);
        assertEq(usdc.balanceOf(seller) - before, PRICE / 4);
    }

    // An accept after a reject

    function test_attack_theAgentAcceptsRejectedWork_refused_andTheRefundReturns() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        Early memory e = _lateAccept(t, id);
        bytes32 digest = _earlyDigest(t, id, e.m);
        e.m.signature = _wrap(abi.encodeCall(module.earlyAcceptMessage, (id, t.buyer, e.m)), digest, BUYER_PK);
        _expectEarlyRefused(t, e);
        _signAccept(t, id, e, BUYER_PK, BUYER_PK);
        _expectEarlyRefused(t, e);

        vm.expectRevert(IHoldbackModule.NotEnded.selector);
        module.close(t);
        uint256 before = usdc.balanceOf(address(vault));
        vm.warp(block.timestamp + GRACE);
        vm.prank(stranger);
        rules.triggerRefund(t);
        assertEq(usdc.balanceOf(address(vault)) - before, PRICE);
        module.close(t);
        assertEq(_grantOf(vault, agentGrant).open, 0);
    }

    function test_attack_theAgentsAcceptSignedBeforeTheReject_diesWithIt() public {
        (H.Terms memory t, bytes32 id) = _fundedWithGrace();
        Early memory e = _earlyAs(t, id, BUYER_PK);
        _deliverTo(t, id);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.earlyAccept(t, e.m, e.d, e.dsig, e.k);
    }

    function test_attack_theAgentSignsAnAfterRejectAcceptBeforeTheReject_refused() public {
        (H.Terms memory t, bytes32 id) = _fundedWithGrace();
        _deliverTo(t, id);
        Early memory e = _lateAccept(t, id);
        bytes32 digest = _earlyDigest(t, id, e.m);
        e.m.signature = _wrap(abi.encodeCall(module.earlyAcceptMessage, (id, t.buyer, e.m)), digest, BUYER_PK);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        _expectEarlyRefused(t, e);
    }

    function test_thePrincipalAcceptsRejectedWork_itsApprovalCarriedByEitherKey() public {
        for (uint256 i; i < 2; ++i) {
            (H.Terms memory t, bytes32 id) = _rejected();
            Early memory e = _lateAccept(t, id);
            _signAccept(t, id, e, PRINCIPAL_PK, i == 0 ? PRINCIPAL_PK : BUYER_PK);
            uint256 before = usdc.balanceOf(seller);
            _acceptEarly(t, e);
            assertEq(usdc.balanceOf(seller) - before, PRICE);
        }
    }

    // Standing in for the principal

    function test_attack_aDelegatingAgentPaysThroughItsSecondKey_andSignsFromAbove_refused() public {
        vm.prank(buyer);
        vault.grant(agentGrant, sub, _wide(), 0, "my second key");
        H.Terms memory t = _gracedTerms();
        bytes32 id = _fundAs(t, SUB_PK);
        assertTrue(vault.signsAbove(buyer, vault.getOpen(id).grant));
        _expectNoPaymentToTheSeller(t, id, BUYER_PK);
        _deliverTo(t, id);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        _expectNoPaymentToTheSeller(t, id, BUYER_PK);
        Early memory e = _lateAccept(t, id);
        _signAccept(t, id, e, BUYER_PK, SUB_PK);
        _expectEarlyRefused(t, e);
    }

    function test_attack_aChildVaultsPrincipalIsAnAgent_refused_andTheTopPrincipalMay() public {
        _setAgentCaps(_wide());
        (CrestVault child, uint256 childPk,) = _deeper(vault, BUYER_PK, agentGrant, 1);
        assertEq(child.principal(), buyer);
        H.Terms memory t = _bterms(child);
        bytes32 id = _fundAs(t, childPk);
        _expectNoPaymentToTheSeller(t, id, BUYER_PK);
        _expectNoPaymentToTheSeller(t, id, childPk);
        _settle(t, _mutualAsPrincipal(t, id, _allToTheSeller(t)));
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Settled));
    }

    function test_attack_thePrincipalsApprovalOfAnotherDealOrAmount_refused() public {
        (H.Terms memory t1, bytes32 id1) = _fundedWithGrace();
        (H.Terms memory t2, bytes32 id2) = _fundedWithGrace();
        H.Mutual memory refund = _mutualNow(id2, _fullRefund(t2));
        H.Mutual memory pay = _mutualNow(id2, _allToTheSeller(t2));
        bytes[2] memory stolen = [
            _ecdsa(PRINCIPAL_PK, _mutualDigest(t1, id1, _mutualNow(id1, _allToTheSeller(t1)))),
            _ecdsa(PRINCIPAL_PK, _mutualDigest(t2, id2, refund))
        ];
        bytes32 digest = _mutualDigest(t2, id2, pay);
        pay.sellerSignature = _sign(SELLER_PK, hx.mutual(id2, t2.token, pay));
        for (uint256 i; i < stolen.length; ++i) {
            pay.buyerSignature = stolen[i];
            pay.buyerSignature =
                _wrap(abi.encodeCall(module.principalMutualMessage, (id2, t2.buyer, pay)), digest, BUYER_PK);
            _expectSettleRefused(t2, pay, IHoldbackRules.BadSignature.selector);
        }
    }

    function test_attack_aVaultTheAgentOwnsNamedAsTheBuyer_refused() public {
        (H.Terms memory t, bytes32 id) = _fundedWithGrace();
        CrestVault own = CrestVault(factory.create(buyer, address(usdc), bytes32("the agent's own")));
        H.Mutual memory m = _mutualNow(id, _allToTheSeller(t));
        bytes32 digest = _mutualDigest(t, id, m);
        m.buyerSignature = _ecdsa(BUYER_PK, digest);
        m.buyerSignature = _wrap(abi.encodeCall(module.principalMutualMessage, (id, address(own), m)), digest, BUYER_PK);
        m.sellerSignature = _sign(SELLER_PK, hx.mutual(id, t.token, m));
        _expectSettleRefused(t, m, IHoldbackRules.BadSignature.selector);
    }

    function test_attack_aHostileBuyerThatNamesItsOwnPrincipal_refused() public {
        (H.Terms memory t, bytes32 id) = _fundedWithGrace();
        FakeVault fake = new FakeVault(address(0), vm.addr(BUYER_PK));
        FakeVault below = new FakeVault(address(fake), address(0));
        address[2] memory buyers = [address(fake), address(below)];
        for (uint256 i; i < buyers.length; ++i) {
            H.Mutual memory m = _mutualNow(id, _allToTheSeller(t));
            bytes32 digest = _mutualDigest(t, id, m);
            m.buyerSignature = _ecdsa(BUYER_PK, digest);
            assertEq(module.principalMutualMessage(id, buyers[i], m).digest, digest, "the module alone is fooled");
            m.buyerSignature =
                _wrap(abi.encodeCall(module.principalMutualMessage, (id, buyers[i], m)), digest, BUYER_PK);
            m.sellerSignature = _sign(SELLER_PK, hx.mutual(id, t.token, m));
            _expectSettleRefused(t, m, IHoldbackRules.BadSignature.selector);
        }
    }

    function test_attack_afterAHandover_theOldPrincipalsApproval_refused() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        H.Mutual memory m = _mutualNow(id, _allToTheSeller(t));
        _signMutual(t, id, m, PRINCIPAL_PK, BUYER_PK);
        vm.prank(principal);
        vault.proposePrincipal(sub2, "");
        H.Mutual memory early = _mutualNow(id, _allToTheSeller(t));
        _signMutual(t, id, early, SUB2_PK, BUYER_PK);
        _expectSettleRefused(t, early, IHoldbackRules.BadSignature.selector);
        vm.prank(sub2);
        vault.acceptPrincipal("");
        _expectSettleRefused(t, m, IHoldbackRules.BadSignature.selector);
        _settle(t, early);
    }

    function test_attack_anotherEnabledModuleNamedInTheSignature_refused() public {
        (H.Terms memory t, bytes32 id) = _fundedWithGrace();
        HoldbackModule second = new HoldbackModule(rules, true);
        address payee = second.payee();
        vm.prank(principal);
        vault.setModule(address(second), payee, "");
        H.Mutual memory m = _mutualNow(id, _allToTheSeller(t));
        bytes32 digest = _mutualDigest(t, id, m);
        m.buyerSignature = _ecdsa(PRINCIPAL_PK, digest);
        m.buyerSignature = abi.encode(
            address(second),
            abi.encodeCall(second.principalMutualMessage, (id, t.buyer, m)),
            _ecdsa(PRINCIPAL_PK, digest)
        );
        m.sellerSignature = _sign(SELLER_PK, hx.mutual(id, t.token, m));
        _expectSettleRefused(t, m, IHoldbackRules.BadSignature.selector);
    }

    /// Every 4-byte offset of a well-formed signature that pays the seller, overwritten: the vault never says yes.
    function test_attack_malformedEncodingsOfASettlementThatPaysTheSeller_refused() public {
        (H.Terms memory t, bytes32 id) = _fundedWithGrace();
        for (uint256 view_; view_ < 2; ++view_) {
            H.Mutual memory m = _mutualNow(id, _allToTheSeller(t));
            if (view_ == 0) _signPlain(t, id, m, BUYER_PK);
            else _signMutual(t, id, m, BUYER_PK, BUYER_PK);
            bytes32 digest = _mutualDigest(t, id, m);
            bytes memory good = m.buyerSignature;
            uint256[6] memory words = [uint256(0), 1, 0x20, 0x40, uint256(uint160(address(vault))), type(uint256).max];
            for (uint256 at; at + 32 <= good.length; at += 4) {
                for (uint256 w; w < words.length; ++w) {
                    bytes memory bad = bytes.concat(good);
                    uint256 word = words[w];
                    assembly ("memory-safe") {
                        mstore(add(add(bad, 0x20), at), word)
                    }
                    try vault.isValidSignature(digest, bad) returns (bytes4 answer) {
                        assertTrue(answer != vault.isValidSignature.selector, "a malformed signature got a yes");
                    } catch {}
                }
            }
        }
    }

    // The escrow's expiry

    function test_closeInTheGracePeriod_waitsForTheEscrowsExpiryGraceIncluded() public {
        (H.Terms memory t, bytes32 id) = _rejected();
        uint256 withoutGrace = uint256(t.timing.fallbackBy) + t.timing.appealDecideSec + rules.EXPIRY_MARGIN();
        vm.warp(withoutGrace + GRACE - 1);
        vm.expectRevert(IHoldbackModule.NotEnded.selector);
        module.close(t);
        vm.warp(withoutGrace + GRACE);
        module.close(t);
        assertEq(vault.getOpen(id).module, address(0));
    }
}

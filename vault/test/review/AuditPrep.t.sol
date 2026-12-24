// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IHoldbackRules} from "holdback/IHoldbackRules.sol";
import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestVault} from "../../src/ICrestVault.sol";
import {VaultBuyerBase} from "../VaultBuyerBase.sol";

/// Tests kept from the analysis of 2026-12-22 (docs/audit/known-issues.md). They are kept here as the 0.9 module behaves. A
/// `test_observe_*` records a known limit as it behaves today; a `test_attack_*` passes when the defence holds.
contract AuditPrepTest is VaultBuyerBase {
    function _toSeller(H.Terms memory t, uint256 amount) internal pure returns (H.Payout[] memory p) {
        p = new H.Payout[](amount == t.price ? 1 : 2);
        p[0] = H.Payout(t.sellerPayoutAddress, amount);
        if (amount != t.price) p[1] = H.Payout(t.buyerPaymentAddress, t.price - amount);
    }

    // VA-8 (crow#1167): what an agent's key signs for the vault after funding

    /// The agent's key and the seller cannot settle a held deal to the seller: on 0.9 that needs the principal's own
    /// signature. With it the whole price goes to the terms' payout address, the adjudication fee comes back to the
    /// vault, and the spend stays counted.
    function test_VA8_theAgentsKeyAloneSettlesNothingToTheSeller_thePrincipalsDoes() public {
        H.Terms memory t = _bterms(vault);
        uint256 vaultBefore = usdc.balanceOf(address(vault));
        uint256 sellerBefore = usdc.balanceOf(seller);
        bytes32 id = _fundAs(t, BUYER_PK);
        _expectSettleRefused(t, _mutualAs(t, id, _toSeller(t, t.price), BUYER_PK), IHoldbackRules.BadSignature.selector);
        _settle(t, _mutualAsPrincipal(t, id, _toSeller(t, t.price)));
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Settled));
        assertEq(usdc.balanceOf(seller) - sellerBefore, PRICE, "the listed payout address got the price");
        assertEq(vaultBefore - usdc.balanceOf(address(vault)), PRICE, "the vault got only the fee back");
        assertEq(_grantOf(vault, agentGrant).spent, HOLD, "inside the limits, and counted");
    }

    /// Any split between the payout address and the vault goes the same way.
    function test_VA8_aSplitNeedsThePrincipalToo() public {
        H.Terms memory t = _bterms(vault);
        uint256 sellerBefore = usdc.balanceOf(seller);
        bytes32 id = _fundAs(t, BUYER_PK);
        _expectSettleRefused(
            t, _mutualAs(t, id, _toSeller(t, t.price - 1), BUYER_PK), IHoldbackRules.BadSignature.selector
        );
        _settle(t, _mutualAsPrincipal(t, id, _toSeller(t, t.price - 1)));
        assertEq(usdc.balanceOf(seller) - sellerBefore, PRICE - 1);
    }

    /// The bound: a settlement pays only the terms' payout address or the vault. A payout to the agent's own key, or to
    /// any other address, is refused by Holdback whatever the vault signs.
    function test_attack_VA8_aSettlementToTheAgentsOwnKey_refused() public {
        H.Terms memory t = _bterms(vault);
        bytes32 id = _fundAs(t, BUYER_PK);
        H.Payout[] memory p = new H.Payout[](1);
        p[0] = H.Payout(buyer, t.price);
        _expectSettleRefused(t, _mutualAsPrincipal(t, id, p), IHoldbackRules.InvalidMessage.selector);
        p[0] = H.Payout(stranger, t.price);
        _expectSettleRefused(t, _mutualAsPrincipal(t, id, p), IHoldbackRules.InvalidMessage.selector);
    }

    /// The stop: once the agent's grant is paused, its key's pay-the-seller settlement is refused, and the principal's
    /// refund settlement lands in its place.
    function test_attack_VA8_afterAPause_theAgentsSettlementToTheSeller_refused() public {
        H.Terms memory t = _bterms(vault);
        uint256 vaultBefore = usdc.balanceOf(address(vault));
        bytes32 id = _fundAs(t, BUYER_PK);
        vm.prank(principal);
        vault.setPaused(agentGrant, true, "stop");
        _expectSettleRefused(t, _mutualAs(t, id, _toSeller(t, t.price), BUYER_PK), IHoldbackRules.BadSignature.selector);
        _settle(t, _mutualAs(t, id, _fullRefund(t), PRINCIPAL_PK));
        assertEq(usdc.balanceOf(address(vault)), vaultBefore, "the whole hold came back");
    }

    /// A key with a grant in the same vault that did not pay the deal, and is not above the grant that did, signs
    /// nothing for it.
    function test_attack_VA8_aSiblingAgentsSettlement_refused() public {
        vm.prank(principal);
        vault.grant(ROOT, sub, _wide(), bytes32("sibling"), "");
        H.Terms memory t = _bterms(vault);
        bytes32 id = _fundAs(t, BUYER_PK);
        _expectSettleRefused(t, _mutualAs(t, id, _toSeller(t, t.price), SUB_PK), IHoldbackRules.BadSignature.selector);
    }

    // crow#1040, rule 6.6: a return lands whatever the creating grant's state

    function test_aTakeBackLands_whateverTheCreatingGrantsState() public {
        _setAgentCaps(_caps(HOLD, 6 * HOLD, type(uint128).max, 10, true, true));
        vm.startPrank(buyer);
        CrestVault child = CrestVault(vault.createChild(agentGrant, 0, ""));
        vault.fundChild(address(child), 3 * HOLD, "");
        vm.stopPrank();
        uint256 before = usdc.balanceOf(address(vault));

        vm.startPrank(principal);
        vault.setPaused(agentGrant, true, "");
        vault.takeBackFromChild(address(child), HOLD, "while paused");
        ICrestVault.Caps memory c = vault.getGrant(agentGrant).caps;
        c.expiresAt = uint40(vm.getBlockTimestamp());
        vault.setCaps(agentGrant, c, "expired");
        vault.takeBackFromChild(address(child), HOLD, "while expired");
        vault.close(agentGrant, "");
        vault.takeBackFromChild(address(child), HOLD, "while closed");
        vm.stopPrank();

        assertEq(usdc.balanceOf(address(vault)) - before, 3 * HOLD);
        assertEq(usdc.balanceOf(address(child)), 0);
    }
}

// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IHoldbackRules} from "holdback/IHoldbackRules.sol";
import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {CrestVault} from "../src/CrestVault.sol";
import {ICrestVault} from "../src/ICrestVault.sol";
import {ContractSignersBase} from "./ContractSignersBase.sol";
import {MultisigOwner, SmartAccount} from "./mocks/Signers.sol";

/// Contract owners and contract agents sign through ERC-1271 wherever a key signs (T-711): grants by signature, and
/// the vault's buyer messages to Holdback. Direct calls from a contract work as before.
contract ContractSignersTest is ContractSignersBase {
    // Grants by signature

    function test_aMultisigOwner_signsAGrant_andItLands() public {
        (ICrestVault.SignedGrant memory s, bytes memory sig) = _slipBy(teamVault, address(team), ROOT, sub, "team slip");
        vm.expectEmit(address(teamVault));
        emit ICrestVault.Granted(_idOf(s), ROOT, sub, s.caps, address(team), s.note);
        uint256 id = teamVault.grantBySig(s, sig);
        assertEq(teamVault.grantOf(sub), id);
    }

    function test_anAccountOwner_signsAGrant_andItLands() public {
        (ICrestVault.SignedGrant memory s, bytes memory sig) =
            _slipBy(accountVault, address(ownerAccount), ROOT, sub, "account slip");
        assertEq(accountVault.grantBySig(s, sig), _idOf(s));
        assertEq(accountVault.getGrant(_idOf(s)).controller, sub);
    }

    function test_aContractAgent_signsAGrantForItsSubAgent_insideItsOwnLimits() public {
        (ICrestVault.SignedGrant memory s, bytes memory sig) =
            _slipBy(teamVault, address(agentAccount), teamAgentGrant, sub, "sub-agent");
        uint256 id = teamVault.grantBySig(s, sig);
        assertEq(teamVault.getGrant(id).parent, teamAgentGrant);
        assertTrue(teamVault.isAbove(address(agentAccount), id));
    }

    function test_aSlipCanGrantAContract_asAFreshKey() public {
        SmartAccount subAccount = new SmartAccount(vm.addr(0x5AB5), true);
        (ICrestVault.SignedGrant memory s, bytes memory sig) =
            _slipBy(teamVault, address(team), ROOT, address(subAccount), "a contract sub-agent");
        assertEq(teamVault.grantBySig(s, sig), teamVault.grantOf(address(subAccount)));
    }

    function test_oneOwnerOfATwoOfThree_cannotSignAGrant() public {
        _register(address(team), Kind.Multisig, _one(OWNER1_PK));
        (ICrestVault.SignedGrant memory s, bytes memory sig) = _slipBy(teamVault, address(team), ROOT, sub, "one owner");
        vm.expectRevert(ICrestVault.BadGrantSignature.selector);
        teamVault.grantBySig(s, sig);
    }

    function test_afterAnOwnerIsRemoved_itsSignatureNoLongerCounts_andTheNewOwnersDoes() public {
        (ICrestVault.SignedGrant memory s, bytes memory sig) = _slipBy(teamVault, address(team), ROOT, sub, "rotate");
        vm.startPrank(address(team));
        team.setOwner(vm.addr(OWNER3_PK), false);
        team.setOwner(vm.addr(0x0E4), true);
        vm.stopPrank();
        vm.expectRevert(ICrestVault.BadGrantSignature.selector);
        teamVault.grantBySig(s, sig);
        _register(address(team), Kind.Multisig, _two(OWNER1_PK, 0x0E4));
        (s, sig) = _slipBy(teamVault, address(team), ROOT, sub, "rotate");
        teamVault.grantBySig(s, sig);
    }

    /// An EIP-7702 account is a key with code: its key's signature lands without asking its code.
    function test_aKeyWithCode_signsWithItsKey() public {
        vm.etch(buyer, address(new MultisigOwner(new address[](0), 1)).code);
        (ICrestVault.SignedGrant memory s, bytes memory sig) = _slipBy(vault, buyer, agentGrant, sub, "7702");
        assertEq(vault.grantBySig(s, sig), _idOf(s));
    }

    function test_aContractOwner_stillActsByTransaction() public {
        vm.prank(address(team));
        uint256 id = teamVault.grant(ROOT, sub2, _wide(), "by transaction", "");
        vm.prank(address(team));
        teamVault.setPaused(id, true, "");
        assertTrue(teamVault.getGrant(id).paused);
    }

    // The vault as the buyer, with a contract agent

    function test_aContractAgent_agreesForTheVault_andTheDealFundsAndReleases() public {
        H.Terms memory t = _bterms(teamVault);
        bytes32 id = _fundFor(t, address(agentAccount));
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held));
        assertEq(teamVault.getOpen(id).grant, teamAgentGrant, "the agent account's grant paid");
        assertEq(teamVault.getGrant(teamAgentGrant).spent, HOLD);
        _release(t, id);
    }

    function test_aContractAgent_acceptsEarlyForTheVault() public {
        H.Terms memory t = _bterms(accountVault);
        bytes32 id = _fundFor(t, address(agentAccount));
        uint256 sellerBefore = usdc.balanceOf(seller);
        _acceptEarly(t, _earlyFor(t, id, address(agentAccount)));
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
        assertEq(usdc.balanceOf(seller) - sellerBefore, PRICE);
    }

    function test_aContractAgent_andTheSellerSettleForTheVault() public {
        H.Terms memory t = _bterms(teamVault);
        uint256 before = usdc.balanceOf(address(teamVault));
        bytes32 id = _fundFor(t, address(agentAccount));
        _settle(t, _mutualFor(t, id, _fullRefund(t), address(agentAccount)));
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Settled));
        assertEq(usdc.balanceOf(address(teamVault)), before, "the whole hold came back");
    }

    function test_theVaultAnswersTheTermsForAContractAgent_beforeFunding() public {
        H.Terms memory t = _bterms(teamVault);
        bytes32 digest = rules.typedDataHash(hx.id(t));
        bytes memory sig = _blob(abi.encodeCall(module.termsMessage, (t)), digest, address(agentAccount));
        assertEq(teamVault.isValidSignature(digest, sig), MAGIC_1271);
    }

    function test_aMultisigAgent_agreesForTheVault() public {
        vm.prank(principal);
        uint256 g = vault.grant(ROOT, address(team), _caps(HOLD, 3 * HOLD, type(uint128).max, 2, true, true), 0, "");
        bytes32 merchant = _merchant();
        vm.prank(principal);
        allowList.set(vault, g, merchant, true, "");
        H.Terms memory t = _bterms(vault);
        bytes32 id = _fundFor(t, address(team));
        assertEq(vault.getOpen(id).grant, g);
    }

    // A contract owner steps in

    function test_afterAPause_theContractAgentIsRefused_andTheMultisigOwnerAcceptsEarlyInItsPlace() public {
        H.Terms memory t = _bterms(teamVault);
        bytes32 id = _fundFor(t, address(agentAccount));
        vm.prank(address(team));
        teamVault.setPaused(teamAgentGrant, true, "stop");
        _expectEarlyRefused(t, _earlyFor(t, id, address(agentAccount)));
        _acceptEarly(t, _earlyFor(t, id, address(team)));
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
    }

    function test_afterAClose_theAccountOwnerSettlesInTheAgentsPlace() public {
        H.Terms memory t = _bterms(accountVault);
        bytes32 id = _fundFor(t, address(agentAccount));
        vm.prank(address(ownerAccount));
        accountVault.close(accountAgentGrant, "stop");
        _expectSettleRefused(
            t, _mutualFor(t, id, _fullRefund(t), address(agentAccount)), IHoldbackRules.BadSignature.selector
        );
        _settle(t, _mutualFor(t, id, _fullRefund(t), address(ownerAccount)));
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Settled));
    }

    function test_aContractPrincipal_handsTheVaultToAnotherContract() public {
        vm.prank(address(team));
        teamVault.proposePrincipal(address(ownerAccount), "");
        vm.prank(address(ownerAccount));
        teamVault.acceptPrincipal("");
        (ICrestVault.SignedGrant memory s, bytes memory sig) = _slipBy(teamVault, address(team), ROOT, sub, "old");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        teamVault.grantBySig(s, sig);
        (s, sig) = _slipBy(teamVault, address(ownerAccount), ROOT, sub, "new");
        teamVault.grantBySig(s, sig);
    }

    // Gas, measured with `forge test --isolate --match-contract ContractSignersTest --match-test test_gas_ -vv`: each
    // logs the execution gas of one call from cold storage.

    function test_gas_aSlipSignedByAKey() public {
        (ICrestVault.SignedGrant memory s, bytes memory sig) = _slipBy(vault, principal, ROOT, sub, "key");
        uint256 g = gasleft();
        vault.grantBySig(s, sig);
        emit log_named_uint("a slip signed by a key", g - gasleft());
    }

    function test_gas_aSlipSignedByATwoOfThreeMultisig() public {
        (ICrestVault.SignedGrant memory s, bytes memory sig) = _slipBy(teamVault, address(team), ROOT, sub, "multisig");
        uint256 g = gasleft();
        teamVault.grantBySig(s, sig);
        emit log_named_uint("a slip signed by a 2-of-3 multisig", g - gasleft());
    }

    function test_gas_aSlipSignedByAnAccount() public {
        (ICrestVault.SignedGrant memory s, bytes memory sig) =
            _slipBy(accountVault, address(ownerAccount), ROOT, sub, "account");
        uint256 g = gasleft();
        accountVault.grantBySig(s, sig);
        emit log_named_uint("a slip signed by an account", g - gasleft());
    }

    function test_gas_aFundingAgreedByAKey() public {
        _measureFundingFor(vault, buyer, "a funding agreed by a key");
    }

    function test_gas_aFundingAgreedByAnAccount() public {
        _measureFundingFor(teamVault, address(agentAccount), "a funding agreed by an account");
    }

    function _measureFundingFor(CrestVault v, address signer, string memory label) internal {
        H.Terms memory t = _bterms(v);
        bytes memory sellerSig = _sellerSig(t, SELLER_PK);
        H.Acceptance memory acc = _acceptance(t, ADJ_PK);
        H.Agree memory a = _agreeFor(t, signer);
        uint256 g = gasleft();
        module.agreeAndFund(t, sellerSig, acc, a, H.Funding({signature: new bytes(65)}));
        emit log_named_uint(label, g - gasleft());
    }

    function _idOf(ICrestVault.SignedGrant memory s) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(s.parent, s.controller, s.salt)));
    }
}

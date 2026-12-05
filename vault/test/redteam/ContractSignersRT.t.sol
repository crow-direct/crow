// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IHoldbackRules} from "holdback/IHoldbackRules.sol";
import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestVault} from "../../src/ICrestVault.sol";
import {IHoldbackModule} from "../../src/modules/holdback/IHoldbackModule.sol";
import {ContractSignersBase} from "../ContractSignersBase.sol";
import {SmartAccount} from "../mocks/Signers.sol";

/// The red team's attacks on PR 962 (T-711). F1: a relabel of a key agent's agreement onto the grant of a raw-hash
/// principal that the same key owns. The vault says no to a key's signature that recovers another address with standing
/// here, and the module asks the vault again after its charge, so each relabel is refused by the module before Holdback
/// runs.
contract ContractSignersOutsideRedTeam is ContractSignersBase {
    uint256 internal constant K_PK = 0xBEEF01;

    SmartAccount internal naivePrincipal;
    CrestVault internal nv;
    uint256 internal kGrant;

    function _naiveSetUp(uint256 kPerSpend) internal {
        address k = vm.addr(K_PK);
        naivePrincipal = new SmartAccount(k, false);
        _register(address(naivePrincipal), Kind.Account, _one(K_PK));
        _register(k, Kind.Key, _one(K_PK));
        nv = CrestVault(factory.create(address(naivePrincipal), address(usdc), bytes32("naive")));
        vm.startPrank(address(naivePrincipal));
        nv.setModule(address(module), module.payee(), "");
        kGrant = nv.grant(ROOT, k, _caps(kPerSpend, 3 * HOLD, type(uint128).max, 2, true, false), 0, "");
        allowList.set(nv, kGrant, _merchant(), true, "");
        vm.stopPrank();
        usdc.mint(address(nv), 100 * HOLD);
    }

    function _relabel(H.Agree memory a, address to) internal pure returns (H.Agree memory) {
        (address m, bytes memory message,, bytes memory inner) =
            abi.decode(a.signature, (address, bytes, address, bytes));
        a.signature = abi.encode(m, message, to, inner);
        return a;
    }

    function test_attack_aKeyAgentsAgreementOverItsCap_relabelledToARawHashPrincipal_refused() public {
        _naiveSetUp(HOLD - 1);
        H.Terms memory t = _bterms(nv);
        H.Agree memory a = _agreeFor(t, vm.addr(K_PK));
        _expectFundRefused(t, a, abi.encodeWithSelector(ICrestVault.OverPerSpend.selector, kGrant));
        a = _relabel(a, address(naivePrincipal));
        assertEq(nv.isValidSignature(_agreeDigest(t, a), a.signature), bytes4(0xffffffff), "the vault says no");
        _expectFundRefused(t, a, abi.encodeWithSelector(IHoldbackModule.BadBuyerSignature.selector));
        assertEq(nv.getGrant(ROOT).spent, 0);
    }

    function test_attack_aPausedKeyAgentsAgreement_relabelledToARawHashPrincipal_refused() public {
        _naiveSetUp(HOLD);
        vm.prank(address(naivePrincipal));
        nv.setPaused(kGrant, true, "stop");
        H.Terms memory t = _bterms(nv);
        H.Agree memory a = _agreeFor(t, vm.addr(K_PK));
        _expectFundRefused(t, a, abi.encodeWithSelector(ICrestVault.Paused.selector, kGrant));
        a = _relabel(a, address(naivePrincipal));
        assertEq(nv.isValidSignature(_agreeDigest(t, a), a.signature), bytes4(0xffffffff), "the vault says no");
        _expectFundRefused(t, a, abi.encodeWithSelector(IHoldbackModule.BadBuyerSignature.selector));
        assertEq(nv.getGrant(ROOT).spent, 0);
    }

    function test_attack_aContractPrincipalsSlipReplayedOnAnotherChain_refused() public {
        (ICrestVault.SignedGrant memory s, bytes memory sig) =
            _slipBy(teamVault, address(team), ROOT, makeAddr("fresh"), bytes32("x"));
        vm.chainId(8453);
        vm.expectRevert(ICrestVault.BadGrantSignature.selector);
        teamVault.grantBySig(s, sig);
        vm.chainId(31337);
        teamVault.grantBySig(s, sig);
    }

    function test_attack_aContractPrincipalsSlip_afterAHandOver_refused() public {
        (ICrestVault.SignedGrant memory s, bytes memory sig) =
            _slipBy(teamVault, address(team), ROOT, makeAddr("fresh"), bytes32("y"));
        vm.prank(address(team));
        teamVault.proposePrincipal(address(ownerAccount), "");
        vm.prank(address(ownerAccount));
        teamVault.acceptPrincipal("");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        teamVault.grantBySig(s, sig);
    }

    function test_attack_aSlipNamingTheVaultAsSigner_refused() public {
        ICrestVault.SignedGrant memory s;
        (s,) = _slipBy(teamVault, address(teamVault), ROOT, makeAddr("fresh"), bytes32("z"));
        bytes memory blob = abi.encode(address(module), bytes(""), address(team), new bytes(65));
        vm.expectRevert();
        teamVault.grantBySig(s, blob);
    }

    function test_attack_aSlipSignedByAKeyForAContractSigner_refused() public {
        (ICrestVault.SignedGrant memory s,) =
            _slipBy(accountVault, address(ownerAccount), ROOT, makeAddr("fresh"), bytes32("w"));
        bytes memory raw = _ecdsa(ACCOUNT_OWNER_PK, _slipDigest(accountVault, s));
        vm.expectRevert(ICrestVault.BadGrantSignature.selector);
        accountVault.grantBySig(s, raw);
    }
}

/// What fix (a) costs: a raw-hash principal whose owner key also holds a grant in the vault cannot sign as the principal,
/// since its signature is the key's own. A principal that binds its own address signs as before, and so does a
/// raw-hash principal whose key holds no grant.
contract ContractSignersOutsideObserve is ContractSignersBase {
    uint256 internal constant K_PK = 0xBEEF01;

    function _vaultOf(SmartAccount owner, bool keyHoldsAGrant) internal returns (CrestVault v) {
        address k = vm.addr(K_PK);
        v = CrestVault(factory.create(address(owner), address(usdc), bytes32(uint256(uint160(address(owner))))));
        bytes32 merchant = _merchant();
        vm.startPrank(address(owner));
        v.setModule(address(module), module.payee(), "");
        allowList.set(v, ROOT, merchant, true, "");
        if (keyHoldsAGrant) v.grant(ROOT, k, _caps(HOLD, 3 * HOLD, type(uint128).max, 2, true, false), 0, "");
        vm.stopPrank();
        usdc.mint(address(v), 100 * HOLD);
    }

    function test_observe_aRawHashPrincipalWhoseKeyHoldsAGrant_cannotSignAsThePrincipal() public {
        SmartAccount naive = new SmartAccount(vm.addr(K_PK), false);
        _register(address(naive), Kind.Account, _one(K_PK));
        CrestVault v = _vaultOf(naive, true);
        H.Terms memory t = _bterms(v);
        _expectFundRefused(
            t, _agreeFor(t, address(naive)), abi.encodeWithSelector(IHoldbackModule.BadBuyerSignature.selector)
        );
    }

    function test_observe_aRawHashPrincipalWhoseKeyHoldsNoGrant_signsAsThePrincipal() public {
        SmartAccount naive = new SmartAccount(vm.addr(K_PK), false);
        _register(address(naive), Kind.Account, _one(K_PK));
        CrestVault v = _vaultOf(naive, false);
        H.Terms memory t = _bterms(v);
        assertEq(v.getOpen(_fundFor(t, address(naive))).grant, ROOT);
    }

    function test_aReplaySafePrincipalWhoseKeyHoldsAGrant_signsAsThePrincipal() public {
        SmartAccount safe = new SmartAccount(vm.addr(K_PK), true);
        _register(address(safe), Kind.Account, _one(K_PK));
        CrestVault v = _vaultOf(safe, true);
        H.Terms memory t = _bterms(v);
        assertEq(v.getOpen(_fundFor(t, address(safe))).grant, ROOT);
    }
}

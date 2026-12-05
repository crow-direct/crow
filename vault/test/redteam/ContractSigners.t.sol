// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IHoldbackRules} from "holdback/IHoldbackRules.sol";
import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestVault} from "../../src/ICrestVault.sol";
import {IHoldbackModule} from "../../src/modules/holdback/IHoldbackModule.sol";
import {ContractSignersBase} from "../ContractSignersBase.sol";
import {
    Echo,
    FailOpenWhenStarved,
    GasBurner,
    MultisigOwner,
    Reentrant,
    ReturnBomb,
    ReturnSized,
    RevertSigner,
    SmartAccount,
    Switchable,
    TunableGuardian,
    WrongMagic,
    YesSigner
} from "../mocks/Signers.sol";

/// Attacks on the ERC-1271 paths (T-711). Each attack test is refused, or shows its harm stays inside the limits the
/// principal set. "Limits are hard or they are not limits": a contract signer, however it answers, never lets money
/// past a grant's limits, out of a hold, or into a deal its standing does not cover.
contract ContractSignersRedTeam is ContractSignersBase {
    bytes4 internal constant NO = 0xffffffff;

    /// Grants `who` an agent grant in `vault`: one hold per deal, three a day, two open at once, the test merchant only.
    function _agent(address who) internal returns (uint256 g) {
        bytes32 merchant = _merchant();
        vm.startPrank(principal);
        g = vault.grant(ROOT, who, _caps(HOLD, 3 * HOLD, type(uint128).max, 2, true, true), 0, "");
        allowList.set(vault, g, merchant, true, "");
        vm.stopPrank();
    }

    function _expectFundRefusedFor(H.Terms memory t, address signer, bytes memory err) internal {
        _expectFundRefused(t, _agreeFor(t, signer), err);
    }

    // 1. A signer that always says yes

    /// The principal grants a contract that says yes to everything. Anyone can then sign for it, so anyone can fund
    /// deals from its grant, but only inside that grant's limits and list, and a stop silences it.
    function test_attack_anAlwaysYesAgent_paysOnlyInsideItsGrant_refused() public {
        address yes = address(new YesSigner());
        uint256 g = _agent(yes);
        _fundFor(_bterms(vault), yes);
        _fundFor(_bterms(vault), yes);
        _expectFundRefusedFor(_bterms(vault), yes, abi.encodeWithSelector(ICrestVault.TooManyOpen.selector, g));

        H.Terms memory t = _bterms(vault);
        t.sellerPayoutAddress = stranger;
        _expectFundRefusedFor(t, yes, abi.encodeWithSelector(ICrestVault.CounterpartyNotAllowed.selector, g));

        vm.prank(principal);
        vault.setPaused(g, true, "stop");
        _expectFundRefusedFor(_bterms(vault), yes, abi.encodeWithSelector(ICrestVault.Paused.selector, g));
        assertEq(vault.getGrant(g).spent, 2 * HOLD, "two holds, no more");
    }

    /// An always-yes contract with no grant and no authority signs nothing: its slip is not its signer's to give, and
    /// the vault never asks it about a buyer message.
    function test_attack_anAlwaysYesSignerWithNoStanding_signsNothing_refused() public {
        address yes = address(new YesSigner());
        (ICrestVault.SignedGrant memory s, bytes memory sig) = _slipBy(vault, yes, agentGrant, sub, "no standing");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.grantBySig(s, sig);

        H.Terms memory t = _bterms(vault);
        H.Agree memory a = _agreeFor(t, yes);
        assertEq(vault.isValidSignature(_agreeDigest(t, a), a.signature), NO);
        _expectFundRefused(t, a, abi.encodeWithSelector(ICrestVault.NoGrant.selector));
    }

    /// An always-yes sub-agent signs a slip with limits wider than its parent's. It lands, and every payment below it
    /// is still charged to the parent's path, so the parent's limits hold.
    function test_attack_anAlwaysYesSubAgent_cannotPassItsParentsLimits_refused() public {
        address yes = address(new YesSigner());
        vm.prank(buyer);
        uint256 mid = vault.grant(agentGrant, yes, _wide(), 0, "");
        ICrestVault.SignedGrant memory s = ICrestVault.SignedGrant({
            parent: mid,
            controller: sub,
            caps: _wide(),
            salt: "wide",
            deadline: uint40(vm.getBlockTimestamp() + 1 hours),
            note: "",
            signer: yes
        });
        uint256 leaf = vault.grantBySig(s, "");
        _register(sub, Kind.Key, _one(SUB_PK));
        _fundFor(_bterms(vault), sub);
        _fundFor(_bterms(vault), sub);
        _expectFundRefusedFor(_bterms(vault), sub, abi.encodeWithSelector(ICrestVault.TooManyOpen.selector, agentGrant));
        assertEq(vault.getGrant(leaf).spent, vault.getGrant(agentGrant).spent, "the parent counted every payment");
    }

    // 2. Signers that revert, burn gas, flood the return data or answer almost right

    function test_attack_aRevertingSigner_isANo_andNothingIsCounted_refused() public {
        address r = address(new RevertSigner());
        uint256 g = _agent(r);
        _expectFundRefusedFor(_bterms(vault), r, abi.encodeWithSelector(IHoldbackModule.BadBuyerSignature.selector));
        assertEq(vault.getGrant(g).spent, 0);

        CrestVault rv = CrestVault(factory.create(r, address(usdc), "reverting owner"));
        (ICrestVault.SignedGrant memory s, bytes memory sig) = _slipBy(rv, r, ROOT, sub, "x");
        vm.expectRevert(ICrestVault.BadGrantSignature.selector);
        rv.grantBySig(s, sig);
    }

    /// A signer that burns every unit of gas it gets only spends the sender's gas: the answer is a no, the sender's call
    /// reverts by name, and nothing is counted.
    function test_attack_aGasBurningSigner_isANo_andCostsOnlyTheSender_refused() public {
        address burner = address(new GasBurner());
        CrestVault bv = CrestVault(factory.create(burner, address(usdc), "burning owner"));
        (ICrestVault.SignedGrant memory s, bytes memory sig) = _slipBy(bv, burner, ROOT, sub, "x");
        vm.expectRevert(ICrestVault.BadGrantSignature.selector);
        bv.grantBySig{gas: 2_000_000}(s, sig);
        assertEq(bv.grantOf(sub), 0);

        uint256 g = _agent(burner);
        H.Terms memory t = _bterms(vault);
        bytes memory sellerSig = _sellerSig(t, SELLER_PK);
        H.Acceptance memory acc = _acceptance(t, ADJ_PK);
        H.Agree memory a = _agreeFor(t, burner);
        vm.expectRevert(IHoldbackModule.BadBuyerSignature.selector);
        module.agreeAndFund{gas: 5_000_000}(t, sellerSig, acc, a, H.Funding({signature: new bytes(65)}));
        assertEq(vault.getGrant(g).spent, 0);
    }

    /// A return of 100,000 bytes that starts with the magic value, and a value one bit off, are each a no; the vault
    /// copies only 32 bytes of any answer.
    function test_attack_aReturnBombOrAWrongMagic_isANo_refused() public {
        address bomb = address(new ReturnBomb());
        address wrong = address(new WrongMagic());
        _agent(bomb);
        _agent(wrong);
        H.Terms memory t = _bterms(vault);
        bytes32 digest = rules.typedDataHash(hx.id(t));
        bytes memory message = abi.encodeCall(module.termsMessage, (t));
        uint256 g = gasleft();
        assertEq(vault.isValidSignature(digest, _blob(message, digest, bomb)), NO);
        assertLt(g - gasleft(), 200_000, "the bomb's payload is never copied");
        assertEq(vault.isValidSignature(digest, _blob(message, digest, wrong)), NO);
    }

    // 3. Reentrancy

    /// A signer that tries to write state while it answers is a no: the vault asks by a static call.
    function test_attack_aSignerThatWritesState_isANo_refused() public {
        Reentrant w = new Reentrant();
        w.set(address(new YesSigner()), true);
        uint256 g = _agent(address(w));
        H.Terms memory t = _bterms(vault);
        bytes memory sellerSig = _sellerSig(t, SELLER_PK);
        H.Acceptance memory acc = _acceptance(t, ADJ_PK);
        H.Agree memory a = _agreeFor(t, address(w));
        vm.expectRevert(IHoldbackModule.BadBuyerSignature.selector);
        module.agreeAndFund{gas: 5_000_000}(t, sellerSig, acc, a, H.Funding({signature: new bytes(65)}));
        assertEq(w.writes(), 0);
        assertEq(vault.getGrant(g).spent, 0);
    }

    /// The vault's agent is a contract that answers by asking the vault the same question, nested three deep. The loop
    /// ends in a no at the bottom, which every level passes up.
    function test_attack_aLoopBetweenTheVaultAndItsContractAgent_isANo_refused() public {
        Reentrant loop = new Reentrant();
        loop.set(address(vault), false);
        _agent(address(loop));
        H.Terms memory t = _bterms(vault);
        bytes32 digest = rules.typedDataHash(hx.id(t));
        bytes memory message = abi.encodeCall(module.termsMessage, (t));
        bytes memory inner = new bytes(65);
        for (uint256 i; i < 3; i++) {
            inner = abi.encode(address(module), message, address(loop), inner);
        }
        assertEq(vault.isValidSignature(digest, abi.encode(address(module), message, address(loop), inner)), NO);
    }

    /// A contract agent that answers by forwarding another agent's signature to the vault gains only what that agent
    /// could sign: a sibling's signature does not open a deal on the forwarder's grant, and an agent above it could
    /// sign for that grant anyway.
    function test_attack_aContractAgentForwardsASiblingsSignature_refused() public {
        Reentrant fwd = new Reentrant();
        fwd.set(address(vault), false);
        uint256 g = _agent(address(fwd));
        H.Terms memory t = _bterms(vault);
        H.Agree memory a = H.Agree({nonce: keccak256("agree"), expiresAt: t.timing.offerExpiresAt, signature: ""});
        bytes memory message = abi.encodeCall(module.agreeMessage, (t, a));
        bytes memory siblings = abi.encode(address(module), message, buyer, _ecdsa(BUYER_PK, _agreeDigest(t, a)));
        a.signature = abi.encode(address(module), message, address(fwd), siblings);
        _expectFundRefused(t, a, abi.encodeWithSelector(IHoldbackModule.BadBuyerSignature.selector));
        assertEq(vault.getGrant(g).spent, 0);
    }

    // 4. Replay

    /// One multisig owns two vaults. A slip it signed for one is not a slip for the other: the vault's domain names it.
    function test_attack_aSlipReplayedInAnotherVaultOfTheSameMultisig_refused() public {
        CrestVault second = CrestVault(factory.create(address(team), address(usdc), bytes32("team 2")));
        (ICrestVault.SignedGrant memory s, bytes memory sig) = _slipBy(teamVault, address(team), ROOT, sub, "once");
        vm.expectRevert(ICrestVault.BadGrantSignature.selector);
        second.grantBySig(s, sig);
        teamVault.grantBySig(s, sig);
    }

    /// One contract agent serves two vaults. Its agreement for a deal one vault buys is a no in the other, and does not
    /// fund the other's deal: Holdback's digest names the buyer.
    function test_attack_aBuyerSignatureReplayedInAnotherVaultOfTheSameAgent_refused() public {
        H.Terms memory t1 = _bterms(teamVault);
        H.Agree memory a1 = _agreeFor(t1, address(agentAccount));
        assertEq(accountVault.isValidSignature(_agreeDigest(t1, a1), a1.signature), NO);
        H.Terms memory t2 = _bterms(accountVault);
        _expectFundRefused(t2, a1, abi.encodeWithSelector(IHoldbackModule.BadBuyerSignature.selector));
        assertEq(accountVault.getGrant(accountAgentGrant).spent, 0);
    }

    /// Two naive accounts share one owner key and each checks the raw hash. A slip one signed, relabelled as the
    /// other's, is refused: the slip names its signer, so the other's digest differs.
    function test_attack_aSlipRelabelledToAnotherAccountWithTheSameOwner_refused() public {
        SmartAccount n1 = new SmartAccount(vm.addr(AGENT_OWNER_PK), false);
        SmartAccount n2 = new SmartAccount(vm.addr(AGENT_OWNER_PK), false);
        _register(address(n1), Kind.Account, _one(AGENT_OWNER_PK));
        _agent(address(n1));
        uint256 g2 = _agent(address(n2));
        (ICrestVault.SignedGrant memory s, bytes memory sig) =
            _slipBy(vault, address(n1), vault.grantOf(address(n1)), sub, "n1");
        (s.parent, s.signer) = (g2, address(n2));
        vm.expectRevert(ICrestVault.BadGrantSignature.selector);
        vault.grantBySig(s, sig);
    }

    /// The same relabelling on a buyer message, between two accounts that rehash for replay safety, is refused.
    function test_attack_aBuyerSignatureRelabelledToAnotherReplaySafeAccount_refused() public {
        SmartAccount other = new SmartAccount(vm.addr(AGENT_OWNER_PK), true);
        _agent(address(agentAccount));
        uint256 g2 = _agent(address(other));
        H.Terms memory t = _bterms(vault);
        H.Agree memory a = _agreeFor(t, address(agentAccount));
        (address m, bytes memory message,, bytes memory inner) =
            abi.decode(a.signature, (address, bytes, address, bytes));
        a.signature = abi.encode(m, message, address(other), inner);
        _expectFundRefused(t, a, abi.encodeWithSelector(IHoldbackModule.BadBuyerSignature.selector));
        assertEq(vault.getGrant(g2).spent, 0);
    }

    /// Known limit: Holdback's digest cannot name the vault's signer, so two naive accounts with one owner key, both
    /// agents of one vault, accept each other's buyer signatures. A relayer can move an agreement from one account's
    /// grant to the other's. Both answer to one key, and each grant's limits hold.
    function test_observe_twoNaiveAccountsWithOneOwner_shareBuyerSignatures_withinEachGrant() public {
        SmartAccount n1 = new SmartAccount(vm.addr(AGENT_OWNER_PK), false);
        SmartAccount n2 = new SmartAccount(vm.addr(AGENT_OWNER_PK), false);
        _register(address(n1), Kind.Account, _one(AGENT_OWNER_PK));
        _agent(address(n1));
        uint256 g2 = _agent(address(n2));
        H.Terms memory t = _bterms(vault);
        H.Agree memory a = _agreeFor(t, address(n1));
        (address m, bytes memory message,, bytes memory inner) =
            abi.decode(a.signature, (address, bytes, address, bytes));
        a.signature = abi.encode(m, message, address(n2), inner);
        bytes32 id = module.agreeAndFund(
            t, _sellerSig(t, SELLER_PK), _acceptance(t, ADJ_PK), a, H.Funding({signature: new bytes(65)})
        );
        assertEq(vault.getOpen(id).grant, g2, "charged to the account the relayer named");
    }

    // 5. Accounts that do not exist yet, contracts that never signed, vaults as signers

    /// An account not yet deployed has no code, so only a key's signature that recovers its address could count. Its
    /// owner's signature and an ERC-6492 wrapper that would deploy it are each a no.
    function test_attack_anUndeployedAccountsSignature_isANo_refused() public {
        address future = makeAddr("account not yet deployed");
        CrestVault fv = CrestVault(factory.create(future, address(usdc), "future"));
        _register(future, Kind.Key, _one(AGENT_OWNER_PK));
        (ICrestVault.SignedGrant memory s, bytes memory sig) = _slipBy(fv, future, ROOT, sub, "x");
        vm.expectRevert(ICrestVault.BadGrantSignature.selector);
        fv.grantBySig(s, sig);
        bytes memory wrapped =
            _erc6492(address(factory), abi.encodeCall(factory.create, (future, address(usdc), 0)), sig);
        vm.expectRevert(ICrestVault.BadGrantSignature.selector);
        fv.grantBySig(s, wrapped);
    }

    /// A multisig named as the signer of a slip it never signed: empty, zero, too few or foreign signatures are a no.
    function test_attack_aContractNamedAsSignerThatNeverSigned_refused() public {
        (ICrestVault.SignedGrant memory s,) = _slipBy(teamVault, address(team), ROOT, sub, "never");
        vm.expectRevert(ICrestVault.BadGrantSignature.selector);
        teamVault.grantBySig(s, "");
        vm.expectRevert(ICrestVault.BadGrantSignature.selector);
        teamVault.grantBySig(s, new bytes(130));
        vm.expectRevert(ICrestVault.BadGrantSignature.selector);
        teamVault.grantBySig(s, _ecdsa(STRANGER_PK_RT, _slipDigest(teamVault, s)));
    }

    /// The vault checks a signer's standing before it asks it. A gas burner named by a stranger, with no grant here,
    /// is never asked, so the vault's no costs little gas.
    function test_attack_aSignerWithNoStanding_isNeverAsked() public {
        address burner = address(new GasBurner());
        H.Terms memory t = _bterms(vault);
        bytes32 digest = rules.typedDataHash(hx.id(t));
        bytes memory blob = _blob(abi.encodeCall(module.termsMessage, (t)), digest, burner);
        uint256 g = gasleft();
        assertEq(vault.isValidSignature{gas: 1_000_000}(digest, blob), NO);
        assertLt(g - gasleft(), 200_000, "the burner was never called");
    }

    /// A vault owned by another vault. The owner vault answers only the token, for its own approvals, and buyer
    /// messages that name it as the buyer, so it never says yes to the owned vault's slip or to a buyer message of a
    /// vault it is an agent of.
    function test_attack_aVaultAsSigner_neverSaysYesForAnotherVault_refused() public {
        CrestVault owned = CrestVault(factory.create(address(vault), address(usdc), "owned by a vault"));
        (ICrestVault.SignedGrant memory s,) = _slipBy(owned, address(vault), ROOT, sub, "x");
        bytes32 digest = _slipDigest(owned, s);
        bytes memory asBuyer = abi.encode(
            address(module), abi.encodeCall(module.termsMessage, (_bterms(vault))), buyer, _ecdsa(BUYER_PK, digest)
        );
        vm.expectRevert(ICrestVault.BadGrantSignature.selector);
        owned.grantBySig(s, asBuyer);

        bytes32 merchant = _merchant();
        vm.startPrank(address(team));
        uint256 g =
            teamVault.grant(ROOT, address(vault), _caps(HOLD, 3 * HOLD, type(uint128).max, 2, true, true), 0, "");
        allowList.set(teamVault, g, merchant, true, "");
        vm.stopPrank();
        H.Terms memory t = _bterms(teamVault);
        H.Agree memory a = H.Agree({nonce: keccak256("agree"), expiresAt: t.timing.offerExpiresAt, signature: ""});
        bytes memory message = abi.encodeCall(module.agreeMessage, (t, a));
        bytes memory vaultsYes = abi.encode(address(module), message, buyer, _ecdsa(BUYER_PK, _agreeDigest(t, a)));
        a.signature = abi.encode(address(module), message, address(vault), vaultsYes);
        _expectFundRefused(t, a, abi.encodeWithSelector(IHoldbackModule.BadBuyerSignature.selector));
        assertEq(teamVault.getGrant(g).spent, 0);
    }

    // 6. Answers that change

    /// A contract signer's answer can change: owners rotate, or a signature is revoked and restored. A slip refused
    /// while its signer says no lands once it says yes again, before the deadline; the deadline and a cancel still end
    /// it for good.
    function test_observe_aContractSignersAnswerCanChange_theDeadlineAndACancelStillEndASlip() public {
        Switchable sw = new Switchable();
        CrestVault v = CrestVault(factory.create(address(sw), address(usdc), "switchable"));
        (ICrestVault.SignedGrant memory s,) = _slipBy(v, address(sw), ROOT, sub, "x");
        sw.set(false);
        vm.expectRevert(ICrestVault.BadGrantSignature.selector);
        v.grantBySig(s, "");
        sw.set(true);
        uint256 snap = vm.snapshotState();
        v.grantBySig(s, "");
        vm.revertToState(snap);
        vm.warp(s.deadline + 1);
        vm.expectRevert(ICrestVault.SignedGrantExpired.selector);
        v.grantBySig(s, "");
        vm.revertToState(snap);
        vm.prank(address(sw));
        v.cancelSignedGrant(ROOT, sub, "x", "");
        vm.expectRevert(ICrestVault.GrantExists.selector);
        v.grantBySig(s, "");
    }

    /// A key's signature with a high `s`, or in 64-byte compact form, is a no on both paths, as before.
    function test_attack_aKeysMalleableOrCompactSignature_isANoOnBothPaths_refused() public {
        (ICrestVault.SignedGrant memory s, bytes memory sig) = _slipBy(vault, buyer, agentGrant, sub, "keys");
        (bytes32 r, bytes32 sLow, uint8 v) = _split(sig);
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory high = abi.encodePacked(r, bytes32(n - uint256(sLow)), v == 27 ? uint8(28) : uint8(27));
        bytes memory compact = abi.encodePacked(r, bytes32(uint256(sLow) | (uint256(v - 27) << 255)));
        vm.expectRevert(ICrestVault.BadGrantSignature.selector);
        vault.grantBySig(s, high);
        vm.expectRevert(ICrestVault.BadGrantSignature.selector);
        vault.grantBySig(s, compact);

        H.Terms memory t = _bterms(vault);
        bytes32 digest = rules.typedDataHash(hx.id(t));
        bytes memory message = abi.encodeCall(module.termsMessage, (t));
        (r, sLow, v) = _split(_ecdsa(BUYER_PK, digest));
        high = abi.encodePacked(r, bytes32(n - uint256(sLow)), v == 27 ? uint8(28) : uint8(27));
        compact = abi.encodePacked(r, bytes32(uint256(sLow) | (uint256(v - 27) << 255)));
        assertEq(vault.isValidSignature(digest, abi.encode(address(module), message, buyer, high)), NO);
        assertEq(vault.isValidSignature(digest, abi.encode(address(module), message, buyer, compact)), NO);
        assertEq(vault.isValidSignature(digest, _blob(message, digest, buyer)), MAGIC_1271);
    }

    /// The module refuses a blob that names no signer before it charges anything.
    function test_attack_aBlobNamingNoSigner_refusedByTheModule() public {
        H.Terms memory t = _bterms(vault);
        H.Agree memory a = _agreeFor(t, buyer);
        (address m, bytes memory message,, bytes memory inner) =
            abi.decode(a.signature, (address, bytes, address, bytes));
        a.signature = abi.encode(m, message, address(0), inner);
        _expectFundRefused(t, a, abi.encodeWithSelector(IHoldbackModule.BadBuyerSignature.selector));
    }

    // 7. From the research pass (T-711): answer lengths, precompiles, starving, vaults as signers or tokens

    /// An answer of 4 or 64 bytes that starts with the magic value is a no: only exactly 32 bytes count.
    function test_attack_anAnswerThatIsNotExactly32BytesOfMagic_refused() public {
        address four = address(new ReturnSized(4));
        address sixtyFour = address(new ReturnSized(64));
        address thirtyTwo = address(new ReturnSized(32));
        _agent(four);
        _agent(sixtyFour);
        _agent(thirtyTwo);
        H.Terms memory t = _bterms(vault);
        bytes32 digest = rules.typedDataHash(hx.id(t));
        bytes memory message = abi.encodeCall(module.termsMessage, (t));
        assertEq(vault.isValidSignature(digest, _blob(message, digest, four)), NO);
        assertEq(vault.isValidSignature(digest, _blob(message, digest, sixtyFour)), NO);
        assertEq(vault.isValidSignature(digest, _blob(message, digest, thirtyTwo)), MAGIC_1271, "32 bytes of magic");
    }

    /// A precompile has no code, so it is never asked; a contract that echoes its calldata does not answer the magic
    /// value. Each is a no as a vault's principal.
    function test_attack_aPrecompileOrAnEchoAsSigner_refused() public {
        address[3] memory signers = [address(4), address(1), address(new Echo())];
        for (uint256 i; i < signers.length; i++) {
            CrestVault v = CrestVault(factory.create(signers[i], address(usdc), bytes32(i)));
            (ICrestVault.SignedGrant memory s,) = _slipBy(v, signers[i], ROOT, sub, "x");
            bytes memory sig = _ecdsa(BUYER_PK, _slipDigest(v, s));
            vm.expectRevert(ICrestVault.BadGrantSignature.selector);
            v.grantBySig(s, sig);
        }
    }

    /// A defective account that skips a veto when its guardian's call runs out of gas. With a veto that costs under a
    /// million gas, no gas value the sender picks lands a slip it vetoed: the vault forwards all gas, and the call must
    /// still finish on what is left.
    function test_attack_starvingADefectiveSigner_landsNoSlip_whenItsCheckCostsUnderAMillionGas() public {
        (FailOpenWhenStarved defective, TunableGuardian guardian) = _defective();
        guardian.set(4_000);
        vm.prank(principal);
        uint256 parentId = vault.grant(ROOT, address(defective), _wide(), "defective", "");
        (ICrestVault.SignedGrant memory s,) = _slipBy(vault, address(defective), parentId, sub, "slip");
        bytes32 digest = _slipDigest(vault, s);
        bytes memory sig = _ecdsa(AGENT_OWNER_PK, digest);
        guardian.veto(digest, true);
        uint256 landed;
        for (uint256 g = 1_400_000; g > 60_000; g -= 4_000) {
            try vault.grantBySig{gas: g}(s, sig) {
                landed++;
            } catch {}
        }
        assertEq(landed, 0);
        guardian.veto(digest, false);
        vault.grantBySig(s, sig);
    }

    /// The same for an early accept through Holdback.
    function test_attack_starvingADefectiveSigner_landsNoEarlyAccept_whenItsCheckCostsUnderAMillionGas() public {
        (FailOpenWhenStarved defective, TunableGuardian guardian) = _defective();
        _register(address(defective), Kind.Key, _one(AGENT_OWNER_PK));
        _agent(address(defective));
        H.Terms memory t = _bterms(vault);
        bytes32 id = _fundFor(t, address(defective));
        Early memory e = _earlyFor(t, id, address(defective));
        guardian.set(4_000);
        guardian.veto(_earlyDigest(t, id, e.m), true);
        _expectEarlyRefused(t, e);
        uint256 landed;
        for (uint256 g = 1_400_000; g > 60_000; g -= 4_000) {
            try rules.earlyAccept{gas: g}(t, e.m, e.d, e.dsig, e.k) {
                landed++;
            } catch {}
        }
        assertEq(landed, 0);
        guardian.veto(_earlyDigest(t, id, e.m), false);
        _acceptEarly(t, e);
    }

    function _defective() internal returns (FailOpenWhenStarved defective, TunableGuardian guardian) {
        guardian = new TunableGuardian();
        defective = new FailOpenWhenStarved(vm.addr(AGENT_OWNER_PK), guardian);
    }

    /// On a slip the vault asks the named signer before it checks the signer's authority. A stranger's gas burner,
    /// named in a slip sent with 3,000,000 gas, spends almost all of it, and only the sender pays.
    function test_observe_onASlip_aSignerWithNoStandingIsAsked_andSpendsTheSendersGas() public {
        GasBurner burner = new GasBurner();
        (ICrestVault.SignedGrant memory s,) = _slipBy(vault, address(burner), ROOT, sub, "burn");
        uint256 before = gasleft();
        try vault.grantBySig{gas: 3_000_000}(s, hex"00") {
            revert("landed");
        } catch (bytes memory err) {
            assertEq(bytes4(err), ICrestVault.BadGrantSignature.selector);
        }
        assertGt(before - gasleft(), 2_900_000);
    }

    /// The vault holds a grant in itself above an agent. After the agent is paused, a nested signature that names the
    /// vault and carries the agent's yes is a no; the same nesting with the principal's yes lands.
    function test_attack_theVaultAsAControllerAboveAStoppedAgent_doesNotSignForIt_refused() public {
        vm.startPrank(principal);
        uint256 own = vault.grant(ROOT, address(vault), _wide(), "the vault itself", "");
        uint256 g = vault.grant(own, sub, _caps(HOLD, 3 * HOLD, type(uint128).max, 2, false, false), "under it", "");
        vm.stopPrank();
        _register(sub, Kind.Key, _one(SUB_PK));
        H.Terms memory t = _bterms(vault);
        bytes32 id = _fundFor(t, sub);
        assertEq(vault.getOpen(id).grant, g);
        vm.prank(principal);
        vault.setPaused(g, true, "stop");
        Early memory e = _earlyFor(t, id, sub);
        _expectEarlyRefused(t, e);

        bytes memory message = abi.encodeCall(module.earlyAcceptMessage, (id, t.buyer, e.m));
        bytes32 digest = _earlyDigest(t, id, e.m);
        bytes memory innerBlob = abi.encode(address(module), message, sub, _ecdsa(SUB_PK, digest));
        e.m.signature = abi.encode(address(module), message, address(vault), innerBlob);
        _expectEarlyRefused(t, e);

        innerBlob = abi.encode(address(module), message, principal, _ecdsa(PRINCIPAL_PK, digest));
        e.m.signature = abi.encode(address(module), message, address(vault), innerBlob);
        _acceptEarly(t, e);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
    }

    /// A vault made with another vault as its token cannot charge, and answers that vault no as its token.
    function test_attack_aVaultWhoseTokenIsAnotherVault_neverAnswersItAsItsToken_refused() public {
        CrestVault fake = CrestVault(factory.create(principal, address(vault), bytes32("token is a vault")));
        vm.prank(principal);
        fake.setModule(address(this), address(0xBEEF), "");
        vm.expectRevert();
        fake.charge(principal, 1, bytes32(0), bytes32("c"), block.timestamp + 1, bytes32("n"));
        vm.prank(address(vault));
        assertEq(fake.isValidSignature(keccak256("anything"), ""), NO);
    }

    /// A principal that says yes to everything lets anyone grant anything in its vault: an owner account is the
    /// owner's own choice, as a leaked key is.
    function test_observe_anAlwaysYesPrincipal_isTheWholeVault() public {
        YesSigner yes = new YesSigner();
        CrestVault v = CrestVault(factory.create(address(yes), address(usdc), bytes32("yes")));
        (ICrestVault.SignedGrant memory s,) = _slipBy(v, address(yes), ROOT, stranger, "anyone");
        s.caps = _wide();
        assertEq(v.grantBySig(s, ""), v.grantOf(stranger));
    }

    uint256 internal constant STRANGER_PK_RT = 0x57A;

    function _split(bytes memory sig) internal pure returns (bytes32 r, bytes32 s, uint8 v) {
        assembly {
            r := mload(add(sig, 0x20))
            s := mload(add(sig, 0x40))
            v := byte(0, mload(add(sig, 0x60)))
        }
    }
}

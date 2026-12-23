// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {ERC20} from "solady/tokens/ERC20.sol";
import {SignatureCheckerLib} from "solady/utils/SignatureCheckerLib.sol";
import {IHoldbackRules} from "holdback/IHoldbackRules.sol";
import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestVault} from "../../src/ICrestVault.sol";
import {VaultBuyerBase} from "../VaultBuyerBase.sol";

/// A token with the whole ERC-3009 surface of a FiatToken (transfer, receive and cancel authorizations) and a permit,
/// each of which asks a contract signer through ERC-1271, as USDC v2.2 does. The repository's mock token has only
/// `receiveWithAuthorization`, so the other three routes are otherwise checked by digest alone.
contract FiatLikeToken is ERC20 {
    bytes32 public constant TRANSFER_WITH_AUTHORIZATION_TYPEHASH = keccak256(
        "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    bytes32 public constant RECEIVE_WITH_AUTHORIZATION_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    bytes32 public constant CANCEL_AUTHORIZATION_TYPEHASH =
        keccak256("CancelAuthorization(address authorizer,bytes32 nonce)");
    bytes32 public constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    mapping(address => mapping(bytes32 => bool)) public authorizationState;

    function name() public pure override returns (string memory) {
        return "Fiat Like";
    }

    function symbol() public pure override returns (string memory) {
        return "FIAT";
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function digestOf(bytes32 structHash) public view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));
    }

    function _spend(
        address from,
        bytes32 nonce,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 structHash,
        bytes memory signature
    ) internal {
        require(block.timestamp > validAfter, "not yet valid");
        require(block.timestamp < validBefore, "expired");
        require(!authorizationState[from][nonce], "used");
        require(SignatureCheckerLib.isValidSignatureNow(from, digestOf(structHash), signature), "invalid signature");
        authorizationState[from][nonce] = true;
    }

    function transferWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external {
        bytes32 structHash =
            keccak256(abi.encode(TRANSFER_WITH_AUTHORIZATION_TYPEHASH, from, to, value, validAfter, validBefore, nonce));
        _spend(from, nonce, validAfter, validBefore, structHash, signature);
        _transfer(from, to, value);
    }

    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external {
        require(to == msg.sender, "caller must be the payee");
        bytes32 structHash =
            keccak256(abi.encode(RECEIVE_WITH_AUTHORIZATION_TYPEHASH, from, to, value, validAfter, validBefore, nonce));
        _spend(from, nonce, validAfter, validBefore, structHash, signature);
        _transfer(from, to, value);
    }

    function cancelAuthorization(address authorizer, bytes32 nonce, bytes memory signature) external {
        require(!authorizationState[authorizer][nonce], "used");
        bytes32 digest = digestOf(keccak256(abi.encode(CANCEL_AUTHORIZATION_TYPEHASH, authorizer, nonce)));
        require(SignatureCheckerLib.isValidSignatureNow(authorizer, digest, signature), "invalid signature");
        authorizationState[authorizer][nonce] = true;
    }

    function permit(address owner, address spender, uint256 value, uint256 deadline, bytes memory signature) external {
        require(block.timestamp <= deadline, "expired");
        bytes32 digest =
            digestOf(keccak256(abi.encode(PERMIT_TYPEHASH, owner, spender, value, nonces(owner), deadline)));
        require(SignatureCheckerLib.isValidSignatureNow(owner, digest, signature), "invalid signature");
        _approve(owner, spender, value);
    }
}

/// The worst module the trust model allows short of a hostile one: it is its own pinned payee, charges the vault, and
/// then lets someone else's code run before it pulls. Before the right pull it also tries every wrong one itself.
contract LeakyModule {
    FiatLikeToken public immutable TOKEN;
    uint256 public wrongPullsLanded;
    uint256 public wrongPullsTried;

    constructor(FiatLikeToken token) {
        TOKEN = token;
    }

    function chargeHookPull(
        ICrestVault vault,
        address twin,
        address controller,
        uint256 amount,
        uint256 validBefore,
        bytes32 nonce,
        address hook,
        bytes calldata hookData
    ) external {
        vault.charge(controller, amount, bytes32(0), nonce, validBefore, nonce);
        (bool ok,) = hook.call(hookData);
        require(ok, "hook");
        _wrong(address(vault), amount + 1, 0, validBefore, nonce); // more
        _wrong(address(vault), amount - 1, 0, validBefore, nonce); // less
        _wrong(address(vault), amount, 1, validBefore, nonce); // another validAfter
        _wrong(address(vault), amount, 0, validBefore + 1, nonce); // another deadline
        _wrong(address(vault), amount, 0, validBefore, bytes32(uint256(nonce) + 1)); // another nonce
        _wrong(twin, amount, 0, validBefore, nonce); // the same principal's other vault
        TOKEN.receiveWithAuthorization(address(vault), address(this), amount, 0, validBefore, nonce, "");
    }

    function pull(address vault, uint256 amount, uint256 validBefore, bytes32 nonce) external {
        TOKEN.receiveWithAuthorization(vault, address(this), amount, 0, validBefore, nonce, "");
    }

    function _wrong(address from, uint256 amount, uint256 validAfter, uint256 validBefore, bytes32 nonce) internal {
        wrongPullsTried++;
        try TOKEN.receiveWithAuthorization(from, address(this), amount, validAfter, validBefore, nonce, "") {
            wrongPullsLanded++;
        } catch {}
    }
}

/// Runs between a charge and its pull, while the vault's approval stands and its nonce is unspent.
contract Thief {
    FiatLikeToken internal immutable TOKEN;
    uint256 public landed;
    uint256 public tried;

    constructor(FiatLikeToken token) {
        TOKEN = token;
    }

    function steal(
        address vault,
        address twin,
        address payee,
        uint256 amount,
        uint256 validBefore,
        bytes32 nonce,
        bytes[] calldata sigs
    ) external {
        for (uint256 i; i < sigs.length; ++i) {
            bytes memory s = sigs[i];
            address me = address(this);
            _try(abi.encodeCall(TOKEN.transferWithAuthorization, (vault, me, amount, 0, validBefore, nonce, s)));
            _try(abi.encodeCall(TOKEN.transferWithAuthorization, (vault, payee, amount, 0, validBefore, nonce, s)));
            _try(abi.encodeCall(TOKEN.transferWithAuthorization, (twin, me, amount, 0, validBefore, nonce, s)));
            _try(abi.encodeCall(TOKEN.receiveWithAuthorization, (vault, me, amount, 0, validBefore, nonce, s)));
            _try(abi.encodeCall(TOKEN.receiveWithAuthorization, (vault, payee, amount, 0, validBefore, nonce, s)));
            _try(abi.encodeCall(TOKEN.cancelAuthorization, (vault, nonce, s)));
            _try(
                abi.encodeWithSignature(
                    "permit(address,address,uint256,uint256,bytes)", vault, me, type(uint256).max, type(uint256).max, s
                )
            );
        }
    }

    function _try(bytes memory data) internal {
        tried++;
        (bool ok,) = address(TOKEN).call(data);
        if (ok) landed++;
    }
}

/// The analysis of 2026-12-22 (docs/audit/known-issues.md): signatures, replay, and the vault's ERC-1271 answers.
///
/// `test_B*` are proof-of-concept tests: each passes while the behaviour it describes is present. `test_held_*` and
/// `testFuzz_held_*` pass while the defence holds.
contract AuditSignaturesTest is VaultBuyerBase {
    bytes32 internal constant CAPS_TYPEHASH = keccak256(
        "Caps(uint128 perSpend,uint128 perPeriod,uint128 lifetime,uint32 maxOpen,uint32 period,uint40 expiresAt,bool mayDelegate,address list)"
    );
    bytes32 internal constant SIGNED_GRANT_TYPEHASH = keccak256(
        "SignedGrant(uint256 parent,address controller,Caps caps,bytes32 salt,uint40 deadline,bytes note)Caps(uint128 perSpend,uint128 perPeriod,uint128 lifetime,uint32 maxOpen,uint32 period,uint40 expiresAt,bool mayDelegate,address list)"
    );
    uint256 internal constant KEY_PK = 0xF2E5;

    // Helpers

    function _slip(uint256 parentId, address controller, ICrestVault.Caps memory caps, bytes32 salt)
        internal
        view
        returns (ICrestVault.SignedGrant memory)
    {
        return ICrestVault.SignedGrant({
            parent: parentId,
            controller: controller,
            caps: caps,
            salt: salt,
            deadline: uint40(vm.getBlockTimestamp() + 7 days),
            note: "audit b"
        });
    }

    function _idOf(ICrestVault.SignedGrant memory s) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(s.parent, s.controller, s.salt)));
    }

    function _slipSig(uint256 pk, CrestVault v, ICrestVault.SignedGrant memory s)
        internal
        view
        returns (bytes memory)
    {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Crest"),
                keccak256("1"),
                block.chainid,
                address(v)
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                SIGNED_GRANT_TYPEHASH,
                s.parent,
                s.controller,
                keccak256(abi.encode(CAPS_TYPEHASH, s.caps)),
                s.salt,
                s.deadline,
                keccak256(s.note)
            )
        );
        return _ecdsa(pk, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
    }

    // VA-9

    /// The interface says of `cancelSignedGrant`: "so a signer can always void its own slips". A slip under a parent
    /// grant that has not landed yet cannot be voided by anyone, the top principal included: the cancel asks for an
    /// existing parent first (`NoGrant`). The holder of the two slips then lands both and pays in one transaction.
    function test_finding_VA9_aSlipUnderAParentThatHasNotLandedYet_cannotBeVoided_andLandsWithItsFirstPayment()
        public
    {
        // Offline, the principal signs an agent's slip, and under that agent's future grant a slip for a sub-agent.
        ICrestVault.SignedGrant memory s1 = _slip(ROOT, sub, _caps(HOLD, 3 * HOLD, 3 * HOLD, 2, false, true), "agent");
        uint256 id1 = _idOf(s1);
        ICrestVault.SignedGrant memory s2 = _slip(id1, sub2, _wide(), "sub-agent");
        bytes memory sig1 = _slipSig(PRINCIPAL_PK, vault, s1);
        bytes memory sig2 = _slipSig(PRINCIPAL_PK, vault, s2);

        // The principal changes its mind about the sub-agent only. No one can void that slip.
        vm.prank(principal);
        vm.expectRevert(ICrestVault.NoGrant.selector);
        vault.cancelSignedGrant(id1, sub2, s2.salt, "void the sub-agent's slip");
        assertEq(vault.getGrant(_idOf(s2)).controller, address(0), "nothing was written");

        // The holder lands both slips and the sub-agent's first deal together; the principal had no transaction between.
        H.Terms memory t = _bterms(vault);
        uint256 before = usdc.balanceOf(address(vault));
        vm.startPrank(stranger);
        vault.grantBySig(s1, sig1);
        vault.grantBySig(s2, sig2);
        vm.stopPrank();
        bytes32 id = _fundAs(t, SUB2_PK);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held));
        assertEq(before - usdc.balanceOf(address(vault)), HOLD, "the slip the principal wanted void paid a hold");
        assertEq(vault.getGrant(_idOf(s2)).spent, HOLD);
    }

    /// The same for a signer below the principal: the agent-to-be signs its sub-agent's slip before its own grant lands
    /// and has no authority to cancel it until then. The only cancel that works before is the principal's, of the
    /// agent's own slip, which voids both.
    function test_finding_VA9_theAgentToBe_cannotVoidItsOwnSlip_untilItsOwnGrantLands() public {
        ICrestVault.SignedGrant memory s1 = _slip(ROOT, sub, _caps(HOLD, 3 * HOLD, 3 * HOLD, 2, false, true), "agent");
        uint256 id1 = _idOf(s1);
        ICrestVault.SignedGrant memory s2 = _slip(id1, sub2, _wide(), "sub-agent");
        bytes memory sig1 = _slipSig(PRINCIPAL_PK, vault, s1);
        bytes memory sig2 = _slipSig(SUB_PK, vault, s2);

        vm.prank(sub);
        vm.expectRevert(ICrestVault.NoGrant.selector);
        vault.cancelSignedGrant(id1, sub2, s2.salt, "");

        uint256 snap = vm.snapshotState();
        // Landed together by the holder: the signer never had a block in which its cancel could land.
        vault.grantBySig(s1, sig1);
        vault.grantBySig(s2, sig2);
        assertEq(vault.grantOf(sub2), _idOf(s2));
        vm.revertToState(snap);

        // The blunt remedy: the principal voids the agent's slip, and with it the agent's onboarding.
        vm.prank(principal);
        vault.cancelSignedGrant(ROOT, sub, s1.salt, "");
        vm.expectRevert(ICrestVault.GrantExists.selector);
        vault.grantBySig(s1, sig1);
        vm.expectRevert(abi.encodeWithSelector(ICrestVault.GrantClosed.selector, id1));
        vault.grantBySig(s2, sig2);
    }

    /// A second way the same sentence fails: a signer that lost its authority cannot void its slips either. Here a
    /// principal signs a slip, hands the vault on, and tries to void it (`NotAuthorized`). When the vault is handed
    /// back before the slip's deadline, the slip is live again in the very transaction of the handover.
    function test_finding_VA9_aPreviousPrincipal_cannotVoidItsSlip_whichLandsOnceTheVaultIsHandedBack() public {
        address key = vm.addr(KEY_PK);
        ICrestVault.SignedGrant memory s = _slip(ROOT, sub2, _wide(), "before the handover");
        bytes memory sig = _slipSig(PRINCIPAL_PK, vault, s);
        vm.prank(principal);
        vault.proposePrincipal(key, "");
        vm.prank(key);
        vault.acceptPrincipal("");

        vm.prank(principal);
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.cancelSignedGrant(ROOT, sub2, s.salt, "void my old slip");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.grantBySig(s, sig);

        vm.prank(key);
        vault.proposePrincipal(principal, "");
        vm.prank(principal);
        vault.acceptPrincipal("");
        assertEq(vault.grantBySig(s, sig), _idOf(s), "the old slip landed behind the handover");
    }

    // VA-1

    /// The interface says "a handover never leaves a child with the previous principal". An agent with a child vault
    /// that becomes the principal and later hands the vault on stays that child's principal for good. It gains
    /// nothing by it: the child's parent grant closed when the agent took the root, so the child cannot pay and its
    /// principal cannot sign; it keeps managing the child's dead grants and can still send the child's money up.
    function test_finding_VA1_anAgentThatBecamePrincipalAndHandedOn_keepsItsChildVault_withoutPower() public {
        (CrestVault child, uint256 subInChild) = _agentChild(2 * HOLD);
        H.Terms memory t = _bterms(child);
        bytes32 id = _fundAs(t, SUB_PK);

        vm.prank(principal);
        vault.proposePrincipal(buyer, "");
        vm.prank(buyer);
        vault.acceptPrincipal("");
        vm.prank(buyer);
        vault.proposePrincipal(stranger, "");
        vm.prank(stranger);
        vault.acceptPrincipal("");

        assertEq(vault.principal(), stranger);
        assertEq(child.principal(), buyer, "the previous principal is still the child's principal");
        assertTrue(child.authorityOver(buyer, ROOT));
        assertTrue(vault.authorityOver(buyer, agentGrant), "and still has authority over its closed grant");

        // What it can still do: manage the child's grants, and move the child's money up, by either route.
        vm.startPrank(buyer);
        child.setPaused(subInChild, true, "");
        child.returnToParent(1, "");
        vault.takeBackFromChild(address(child), 1, "");
        vm.stopPrank();

        // What it cannot: pay from the child, grant in it, or sign for the deal the child paid.
        assertFalse(child.pathLive(ROOT));
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(ICrestVault.GrantClosed.selector, agentGrant));
        child.grant(ROOT, sub2, _wide(), 0, "");
        Early memory e = _earlyAs(t, id, BUYER_PK);
        assertEq(child.isValidSignature(_earlyDigest(t, id, e.m), e.m.signature), NO_1271);
        assertFalse(child.signsFor(buyer, subInChild));
        assertFalse(child.signsFor(principal, subInChild), "nor the principal before it");
        assertTrue(child.signsFor(stranger, subInChild), "the new principal signs");

        // The new principal takes the rest back.
        uint256 rest = usdc.balanceOf(address(child));
        vm.prank(stranger);
        vault.takeBackFromChild(address(child), rest, "");
        assertEq(usdc.balanceOf(address(child)), 0);
    }

    // VA-10

    /// Design section 18 records that an agent can stop a principal's slip by granting its key first, and that "the
    /// principal grants the key by transaction". For a signer that is not above the squatter, the transaction grant is
    /// refused as well, the slip stays dead after the key frees itself, and the squatter can take the key again.
    function test_finding_VA10_aSiblingBurnsAnAgentsSlip_andTheAgentsOwnTransactionGrantIsRefusedToo() public {
        address key = vm.addr(KEY_PK);
        vm.prank(principal);
        uint256 siblingGrant = vault.grant(ROOT, sub2, _wide(), "sibling", "");
        ICrestVault.SignedGrant memory s = _slip(agentGrant, key, _caps(HOLD, HOLD, HOLD, 1, false, false), "task");
        bytes memory sig = _slipSig(BUYER_PK, vault, s);
        ICrestVault.Caps memory nothing = _caps(0, 0, 0, 0, false, false);

        // The sibling sees the slip and grants its key a grant that pays nothing.
        vm.prank(sub2);
        uint256 squat = vault.grant(siblingGrant, key, nothing, 0, "");
        vm.expectRevert(ICrestVault.KeyNotFresh.selector);
        vault.grantBySig(s, sig);
        vm.prank(buyer);
        vm.expectRevert(ICrestVault.GrantExists.selector);
        vault.grant(agentGrant, key, s.caps, s.salt, "by transaction");

        // The key frees itself. The slip is dead for good, and the sibling takes the key again before the agent's grant.
        vm.prank(key);
        vault.close(squat, "");
        vm.expectRevert(ICrestVault.KeyNotFresh.selector);
        vault.grantBySig(s, sig);
        vm.prank(sub2);
        vault.grant(siblingGrant, key, nothing, bytes32("again"), "");
        vm.prank(buyer);
        vm.expectRevert(ICrestVault.GrantExists.selector);
        vault.grant(agentGrant, key, s.caps, s.salt, "by transaction");

        // Only authority above the sibling ends it.
        vm.prank(principal);
        uint256 id = vault.grant(agentGrant, key, s.caps, s.salt, "the principal's move");
        assertEq(vault.grantOf(key), id);
    }

    // Held: the one ERC-3009 approval per charge

    /// On a token with every ERC-3009 route and an ERC-1271 permit, with someone else's code running between the charge
    /// and the pull: no transfer authorization, no receive to another payee or by another caller, no cancel, no permit,
    /// no other amount, deadline, nonce or vault lands. The payee pulls the charged amount once.
    function test_held_theChargesApproval_paysOnlyItsPayee_once_onATokenWithEveryErc3009Route() public {
        FiatLikeToken fiat = new FiatLikeToken();
        LeakyModule leaky = new LeakyModule(fiat);
        Thief thief = new Thief(fiat);
        CrestVault v = CrestVault(factory.create(principal, address(fiat), "fiat"));
        CrestVault twin = CrestVault(factory.create(principal, address(fiat), "twin"));
        fiat.mint(address(v), 10 * HOLD);
        fiat.mint(address(twin), 10 * HOLD);
        vm.startPrank(principal);
        v.setModule(address(leaky), address(leaky), "");
        twin.setModule(address(leaky), address(leaky), "");
        vm.stopPrank();

        uint256 validBefore = block.timestamp + 1 hours;
        bytes32 nonce = keccak256("audit b nonce");
        bytes[] memory sigs = new bytes[](3);
        sigs[1] = new bytes(65);
        sigs[2] = abi.encode(address(leaky), bytes("message"), new bytes(65));
        bytes memory hook =
            abi.encodeCall(thief.steal, (address(v), address(twin), address(leaky), HOLD, validBefore, nonce, sigs));
        leaky.chargeHookPull(v, address(twin), principal, HOLD, validBefore, nonce, address(thief), hook);

        assertEq(thief.tried(), 21);
        assertEq(thief.landed(), 0, "something other than the payee's pull landed");
        assertEq(leaky.wrongPullsTried(), 6);
        assertEq(leaky.wrongPullsLanded(), 0, "the payee pulled something the vault did not approve");
        assertEq(fiat.balanceOf(address(leaky)), HOLD);
        assertEq(fiat.balanceOf(address(v)), 9 * HOLD);
        assertEq(fiat.balanceOf(address(twin)), 10 * HOLD);
        assertEq(fiat.balanceOf(address(thief)), 0);
        assertEq(fiat.allowance(address(v), address(thief)), 0);
        assertTrue(fiat.authorizationState(address(v), nonce));
        assertFalse(fiat.authorizationState(address(twin), nonce));

        // Later in the same transaction the approval still answers the token (design section 20), and still pays no one.
        vm.expectRevert(bytes("used"));
        leaky.pull(address(v), HOLD, validBefore, nonce);
        vm.expectRevert(bytes("invalid signature"));
        leaky.pull(address(twin), HOLD, validBefore, nonce);

        _tokenControl(fiat, address(thief), validBefore);
    }

    /// Control for the test above: each of the token's other routes lands for a key that signs it, so the refusals
    /// above are the vault's answers and not the token's.
    function _tokenControl(FiatLikeToken fiat, address to, uint256 validBefore) internal {
        uint256 pk = 0xC0FFEE;
        address key = vm.addr(pk);
        fiat.mint(key, HOLD);
        bytes32 n = keccak256("control");
        bytes32 transfer_ = fiat.digestOf(
            keccak256(abi.encode(fiat.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), key, to, HOLD, 0, validBefore, n))
        );
        fiat.transferWithAuthorization(key, to, HOLD, 0, validBefore, n, _ecdsa(pk, transfer_));
        assertEq(fiat.balanceOf(to), HOLD);
        bytes32 permit_ = fiat.digestOf(
            keccak256(abi.encode(fiat.PERMIT_TYPEHASH(), key, to, 7, fiat.nonces(key), type(uint256).max))
        );
        fiat.permit(key, to, 7, type(uint256).max, _ecdsa(pk, permit_));
        assertEq(fiat.allowance(key, to), 7);
        bytes32 cancel_ =
            fiat.digestOf(keccak256(abi.encode(fiat.CANCEL_AUTHORIZATION_TYPEHASH(), key, bytes32("cancel"))));
        fiat.cancelAuthorization(key, bytes32("cancel"), _ecdsa(pk, cancel_));
        assertTrue(fiat.authorizationState(key, bytes32("cancel")));
    }

    /// The digest `charge` approves is the token's own `ReceiveWithAuthorization` digest, field for field, and the
    /// type hash constant in the vault is the hash of the ERC-3009 type string.
    function test_held_theApprovedDigest_isTheTokensReceiveDigest_andNoNeighbour() public {
        assertEq(
            RECEIVE_WITH_AUTHORIZATION_TYPEHASH,
            keccak256(
                "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
            )
        );
        H.Terms memory t = _bterms(vault);
        _fundAs(t, BUYER_PK);
        bytes32 digest = _collectorDigest(_pi(t));
        vm.startPrank(address(usdc));
        assertEq(vault.isValidSignature(digest, ""), MAGIC_1271, "the approved digest, later in the transaction");
        assertEq(vault.isValidSignature(bytes32(uint256(digest) ^ 1), ""), NO_1271);
        assertEq(vault.isValidSignature(keccak256(abi.encode(digest)), ""), NO_1271);
        vm.stopPrank();
        // To anyone else the approved digest is nothing: the buyer branch needs a module's message.
        assertEq(vault.isValidSignature(digest, new bytes(65)), NO_1271);
        vm.prank(address(collector3009));
        assertEq(vault.isValidSignature(digest, ""), NO_1271);
    }

    // Held: the vault as a deal's seller or adjudicator

    /// Holdback asks a deal's seller for the terms digest, the same digest the vault's `termsMessage` rebuilds for a
    /// buyer. A deal that names the vault as its seller only, or as its adjudicator, gets a no for every signer and
    /// every message view, and Holdback refuses the funding. The same deal with key signers funds.
    function test_held_theVaultNeverAnswersAsADealsSellerOrAdjudicator() public {
        uint256[3] memory pks = [PRINCIPAL_PK, BUYER_PK, SELLER_PK];

        // The vault as the seller of a deal that a key buys and pays.
        H.Terms memory t = _terms();
        t.seller = address(vault);
        bytes32 id = hx.id(t);
        bytes32 termsDigest = rules.typedDataHash(id);
        H.Agree memory ag = _agree(t, BUYER_PK);
        H.Acceptance memory acc = _acceptance(t, ADJ_PK);
        H.Funding memory f = _erc3009(t, BUYER_PK);
        for (uint256 i; i < 3; ++i) {
            bytes memory asTerms = _wrap(abi.encodeCall(module.termsMessage, (t)), termsDigest, pks[i]);
            assertEq(vault.isValidSignature(termsDigest, asTerms), NO_1271, "terms, as the seller");
            bytes memory asAgree = _wrap(abi.encodeCall(module.agreeMessage, (t, ag)), termsDigest, pks[i]);
            assertEq(vault.isValidSignature(termsDigest, asAgree), NO_1271, "agree view, terms digest");
            H.Mutual memory mu;
            bytes memory asMutual =
                _wrap(abi.encodeCall(module.mutualMessage, (id, address(vault), mu)), termsDigest, pks[i]);
            assertEq(vault.isValidSignature(termsDigest, asMutual), NO_1271, "mutual view, terms digest");
            vm.expectRevert(IHoldbackRules.BadSignature.selector);
            rules.agreeAndFund(t, asTerms, acc, ag, f);
        }

        // The vault as the adjudicator: the acceptance digest is one no message view rebuilds.
        H.Terms memory u = _terms();
        u.adjudicator = address(vault);
        H.Acceptance memory a2 = _acceptance(u, ADJ_PK);
        bytes32 accDigest = rules.typedDataHash(hx.acceptance(hx.id(u), u, a2));
        H.Agree memory ag2 = _agree(u, BUYER_PK);
        bytes memory sellerSig = _sellerSig(u, SELLER_PK);
        H.Funding memory f2 = _erc3009(u, BUYER_PK);
        for (uint256 i; i < 3; ++i) {
            a2.signature = _wrap(abi.encodeCall(module.termsMessage, (u)), accDigest, pks[i]);
            assertEq(vault.isValidSignature(accDigest, a2.signature), NO_1271, "acceptance, as the adjudicator");
            vm.expectRevert(IHoldbackRules.BadSignature.selector);
            rules.agreeAndFund(u, sellerSig, a2, ag2, f2);
        }

        // Control: the same shape of deal with keys as seller and adjudicator funds.
        H.Terms memory c = _terms();
        bytes32 cid = _fund(c);
        assertEq(uint8(_stage(cid)), uint8(IHoldbackRules.Stage.Held));
    }

    /// For a deal the vault bought and paid, the digests Holdback asks the seller and the adjudicator for (the
    /// delivery and the decision) get a no from the vault through every message view, even signed by the principal.
    function test_held_onADealTheVaultPaid_theSellersAndAdjudicatorsDigests_getANo() public {
        H.Terms memory t = _bterms(vault);
        bytes32 id = _fundAs(t, BUYER_PK);
        Early memory e = _earlyAs(t, id, PRINCIPAL_PK);
        H.Agree memory ag = _agreeAs(t, PRINCIPAL_PK);
        H.Mutual memory mu = _mutualAs(t, id, _fullRefund(t), PRINCIPAL_PK);
        H.Decision memory d = _primary(t, id, H.OUTCOME_ACCEPT);

        bytes32[3] memory asked = [
            rules.typedDataHash(hx.delivery(id, e.d)),
            rules.typedDataHash(hx.decision(id, adjudicator, t, d)),
            rules.typedDataHash(hx.acceptance(id, t, _acceptance(t, ADJ_PK)))
        ];
        bytes[4] memory views = [
            abi.encodeCall(module.termsMessage, (t)),
            abi.encodeCall(module.agreeMessage, (t, ag)),
            abi.encodeCall(module.earlyAcceptMessage, (id, address(vault), e.m)),
            abi.encodeCall(module.mutualMessage, (id, address(vault), mu))
        ];
        for (uint256 i; i < 3; ++i) {
            for (uint256 j; j < 4; ++j) {
                assertEq(vault.isValidSignature(asked[i], _wrap(views[j], asked[i], PRINCIPAL_PK)), NO_1271);
            }
        }
        // Control: the principal's early accept on the same deal is a yes.
        assertEq(vault.isValidSignature(_earlyDigest(t, id, e.m), e.m.signature), MAGIC_1271);
    }

    // Held: gas never turns a no into a yes

    /// A child vault's deal, with a stop on the agent's grant in the top vault, so the answer walks two vaults. The
    /// stopped keys' early accept is a no with all the gas, and with any amount of gas it is a no or a failed call,
    /// never the magic value. So is a terms message for a merchant the list above refuses, where the answer comes from a
    /// gas-capped list call.
    function testFuzz_held_noAmountOfGas_turnsARefusalIntoAYes(uint32 gasSeed) public {
        (CrestVault child,) = _agentChild(2 * HOLD);
        H.Terms memory t = _bterms(child);
        bytes32 id = _fundAs(t, SUB_PK);
        vm.prank(principal);
        vault.setPaused(agentGrant, true, "stop");
        uint256 gasAmount = bound(gasSeed, 2_500, 600_000);

        Early memory bySub = _earlyAs(t, id, SUB_PK);
        Early memory byAgent = _earlyAs(t, id, BUYER_PK);
        bytes32 digest = _earlyDigest(t, id, bySub.m);
        _assertNeverYes(child, digest, bySub.m.signature, gasAmount);
        _assertNeverYes(child, digest, byAgent.m.signature, gasAmount);

        vm.prank(principal);
        vault.setPaused(agentGrant, false, "");
        H.Terms memory unlisted = _bterms(child);
        unlisted.sellerPayoutAddress = vm.addr(OTHER_PK);
        bytes32 termsDigest = rules.typedDataHash(hx.id(unlisted));
        _assertNeverYes(child, termsDigest, _termsSig(unlisted, SUB_PK), gasAmount);

        // Control, with all the gas: the same terms for the listed merchant are a yes.
        H.Terms memory listed = _bterms(child);
        assertEq(child.isValidSignature(rules.typedDataHash(hx.id(listed)), _termsSig(listed, SUB_PK)), MAGIC_1271);
    }

    // Held: slips

    /// Every form of a slip's signature but the one low-`s`, 65-byte form with `v` of 27 or 28 is refused by name, for a
    /// signer with full authority.
    function test_held_aSlipLandsOnlyWithTheOneCanonicalSignatureForm() public {
        ICrestVault.SignedGrant memory s = _slip(agentGrant, sub, _wide(), "forms");
        bytes memory sig = _slipSig(BUYER_PK, vault, s);
        (bytes32 r, bytes32 sv, uint8 v) = _split(sig);
        uint256 n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141;
        bytes[7] memory bad = [
            abi.encodePacked(r, bytes32(n - uint256(sv)), uint8(v == 27 ? 28 : 27)), // the high-s twin
            abi.encodePacked(r, sv, uint8(v - 27)), // v as 0 or 1
            abi.encodePacked(r, sv, uint8(v + 4)), // v as 31 or 32
            abi.encodePacked(r, bytes32(uint256(sv) | (uint256(v - 27) << 255))), // EIP-2098 compact
            abi.encodePacked(sig, uint8(0)), // 66 bytes
            abi.encodePacked(bytes32(0), sv, v), // r of 0
            abi.encodePacked(r, bytes32(0), v) // s of 0
        ];
        for (uint256 i; i < 7; ++i) {
            vm.expectRevert(ICrestVault.BadGrantSignature.selector);
            vault.grantBySig(s, bad[i]);
        }
        // The other `v` with the same r and s recovers another address, which has no authority.
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.grantBySig(s, abi.encodePacked(r, sv, uint8(v == 27 ? 28 : 27)));
        assertEq(vault.grantBySig(s, sig), _idOf(s));
    }

    /// The freshness rule, by every route that ends a key's grant: its own close, a close from above, a move and then a
    /// close, a handover (for the previous principal), and a grant under a path closed above it. A spare slip for the
    /// key lands after none of them.
    function test_held_noRouteThatEndsAKeysGrant_makesItFreshForASpareSlip() public {
        address key = vm.addr(KEY_PK);
        ICrestVault.SignedGrant memory spare = _slip(ROOT, key, _wide(), "spare");
        bytes memory sig = _slipSig(PRINCIPAL_PK, vault, spare);
        uint256 snap = vm.snapshotState();

        // Its own close.
        vm.prank(principal);
        uint256 g = vault.grant(ROOT, key, _wide(), "first", "");
        vm.prank(key);
        vault.close(g, "");
        _expectNotFresh(spare, sig);
        vm.revertToState(snap);

        // A close from above.
        vm.prank(principal);
        g = vault.grant(agentGrant, key, _wide(), "first", "");
        vm.prank(buyer);
        vault.close(g, "");
        _expectNotFresh(spare, sig);
        vm.revertToState(snap);

        // A move, then a close of the grant it moved to.
        vm.prank(buyer);
        vault.grant(agentGrant, key, _wide(), "first", "");
        vm.prank(principal);
        g = vault.grant(ROOT, key, _wide(), "moved", "");
        _expectNotFresh(spare, sig);
        vm.prank(principal);
        vault.close(g, "");
        _expectNotFresh(spare, sig);
        vm.revertToState(snap);

        // A close of the grant above it: the key still holds its own grant.
        vm.prank(buyer);
        vault.grant(agentGrant, key, _wide(), "first", "");
        vm.prank(principal);
        vault.close(agentGrant, "");
        _expectNotFresh(spare, sig);
        vm.revertToState(snap);

        // A handover: a slip the new principal signs for the previous principal's key.
        ICrestVault.SignedGrant memory forPrevious = _slip(ROOT, principal, _wide(), "previous principal");
        bytes memory sig2 = _slipSig(KEY_PK, vault, forPrevious);
        vm.prank(principal);
        vault.proposePrincipal(key, "");
        vm.prank(key);
        vault.acceptPrincipal("");
        _expectNotFresh(forPrevious, sig2);
        // And the previous principal's own slips are dead: it has no authority.
        vm.expectRevert(ICrestVault.KeyNotFresh.selector);
        vault.grantBySig(spare, sig); // names the new principal's key, which now holds the root
        ICrestVault.SignedGrant memory old = _slip(ROOT, sub2, _wide(), "signed before the handover");
        bytes memory sig3 = _slipSig(PRINCIPAL_PK, vault, old);
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.grantBySig(old, sig3);
    }

    function _expectNotFresh(ICrestVault.SignedGrant memory s, bytes memory sig) internal {
        vm.expectRevert(ICrestVault.KeyNotFresh.selector);
        vault.grantBySig(s, sig);
    }

    function _split(bytes memory sig) internal pure returns (bytes32 r, bytes32 s, uint8 v) {
        assembly {
            r := mload(add(sig, 0x20))
            s := mload(add(sig, 0x40))
            v := byte(0, mload(add(sig, 0x60)))
        }
    }

    // Held: the buyer signature's envelope

    /// Forms of the key's signature inside the vault's buyer signature. Only a 65-byte signature with `v` of 27 or 28
    /// counts; its high-`s` twin also counts (known limit K-6). A compact signature, `v` of 0 or 1, and a blob whose
    /// message and signature fields point at the same bytes are a no or a revert.
    function test_held_theEnvelopesKeySignature_countsOnlyAs65BytesWithVOf27Or28() public {
        H.Terms memory t = _bterms(vault);
        bytes32 id = _fundAs(t, BUYER_PK);
        Early memory e = _earlyAs(t, id, BUYER_PK);
        bytes32 digest = _earlyDigest(t, id, e.m);
        bytes memory message = abi.encodeCall(module.earlyAcceptMessage, (id, address(vault), e.m));
        (bytes32 r, bytes32 s, uint8 v) = _split(_ecdsa(BUYER_PK, digest));
        assertEq(
            vault.isValidSignature(digest, abi.encode(address(module), message, abi.encodePacked(r, s, v))), MAGIC_1271
        );

        bytes memory compact = abi.encodePacked(r, bytes32(uint256(s) | (uint256(v - 27) << 255)));
        assertEq(vault.isValidSignature(digest, abi.encode(address(module), message, compact)), NO_1271, "compact");
        bytes memory v01 = abi.encodePacked(r, s, uint8(v - 27));
        assertEq(vault.isValidSignature(digest, abi.encode(address(module), message, v01)), NO_1271, "v of 0 or 1");
        bytes memory long_ = abi.encodePacked(r, s, v, uint8(0));
        assertEq(vault.isValidSignature(digest, abi.encode(address(module), message, long_)), NO_1271, "66 bytes");

        // Both dynamic fields at one offset: the "message" is the 65-byte signature, which is no message view.
        bytes memory aliased = abi.encodePacked(
            abi.encode(address(module), uint256(0x60), uint256(0x60), uint256(65)), r, s, v, bytes31(0)
        );
        (bool ok, bytes memory ret) =
            address(vault).staticcall(abi.encodeCall(vault.isValidSignature, (digest, aliased)));
        assertTrue(!ok || bytes4(abi.decode(ret, (bytes32))) != MAGIC_1271, "an aliased blob was a yes");

        // The legacy module, enabled beside the vault-buyer one, rebuilds the same digest but did not pay this deal.
        _useLegacyModule();
        assertEq(
            vault.isValidSignature(digest, abi.encode(address(legacy), message, abi.encodePacked(r, s, v))),
            NO_1271,
            "another enabled module on a funded deal"
        );
    }

    function _assertNeverYes(CrestVault v, bytes32 digest, bytes memory signature, uint256 gasAmount) internal view {
        assertEq(v.isValidSignature(digest, signature), NO_1271, "a no with all the gas");
        (bool ok, bytes memory ret) =
            address(v).staticcall{gas: gasAmount}(abi.encodeCall(v.isValidSignature, (digest, signature)));
        if (ok && ret.length >= 32) assertTrue(bytes4(abi.decode(ret, (bytes32))) != MAGIC_1271, "starved into a yes");
    }
}

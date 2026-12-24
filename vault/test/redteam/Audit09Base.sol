// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IHoldbackRules} from "holdback/IHoldbackRules.sol";
import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestVault} from "../../src/ICrestVault.sol";
import {VaultBuyerBase} from "../VaultBuyerBase.sol";

/// The audit's world for the rule on who signs what for the vault after funding (design record, sections 21 and 22).
/// One tree, three vaults deep, with the Holdback 0.9 module that takes the vault as the buyer:
///
///   top vault (principal: PRINCIPAL_PK)
///     ROOT -> mid0 (MID0_PK) -> agent0 (AG0_PK)
///     ROOT -> k1 (K1_PK), which creates child vault c1 and is its principal
///   c1  ROOT (K1) -> mid1 (MID1_PK) -> agent1 (AG1_PK)
///       ROOT (K1) -> k2 (K2_PK), which creates grandchild vault c2 and is its principal
///   c2  ROOT (K2) -> mid2 (MID2_PK) -> agent2 (AG2_PK)
///
/// Every grant is wide and names no list, so only the rule under test can refuse.
abstract contract Audit09Base is VaultBuyerBase {
    uint64 internal constant GRACE = 1 days;
    bytes4 internal constant MAGIC = 0x1626ba7e;

    uint256 internal constant MID0_PK = 0xA0A0;
    uint256 internal constant AG0_PK = 0xA0A1;
    uint256 internal constant K1_PK = 0xB0B0;
    uint256 internal constant MID1_PK = 0xB0B1;
    uint256 internal constant AG1_PK = 0xB0B2;
    uint256 internal constant K2_PK = 0xC0C0;
    uint256 internal constant MID2_PK = 0xC0C1;
    uint256 internal constant AG2_PK = 0xC0C2;
    uint256 internal constant NEWP_PK = 0xD0D0;

    CrestVault internal c1;
    CrestVault internal c2;
    uint256 internal mid0;
    uint256 internal ag0;
    uint256 internal k1Grant;
    uint256 internal k2Grant;

    /// One attempt at the rules contract, undone afterwards.
    struct Outcome {
        bool landed;
        bytes4 err;
        uint256 toSeller;
        uint256 toVault;
    }

    /// A signer under test: whether the vault takes its signature for the deal (`signsFor`), and whether it is the
    /// principal at the top of the tree.
    struct Who {
        string name;
        uint256 pk;
        bool signs;
        bool top;
    }

    /// How a message is signed for the vault: through the plain view, or through the principal's view with
    /// `innerPk`'s signature inside the message (none when 0); `outerPk` signs beside it.
    struct By {
        bool principalView;
        uint256 innerPk;
        uint256 outerPk;
    }

    function _plain(uint256 pk) internal pure returns (By memory) {
        return By(false, 0, pk);
    }

    function _principals(uint256 innerPk, uint256 outerPk) internal pure returns (By memory) {
        return By(true, innerPk, outerPk);
    }

    function setUp() public virtual override {
        super.setUp();
        address[8] memory key = [
            vm.addr(MID0_PK),
            vm.addr(AG0_PK),
            vm.addr(K1_PK),
            vm.addr(MID1_PK),
            vm.addr(AG1_PK),
            vm.addr(K2_PK),
            vm.addr(MID2_PK),
            vm.addr(AG2_PK)
        ];
        ICrestVault.Caps memory wide = _wide();
        vm.startPrank(principal);
        mid0 = vault.grant(ROOT, key[0], wide, 0, "");
        k1Grant = vault.grant(ROOT, key[2], wide, 0, "");
        vm.stopPrank();
        vm.prank(key[0]);
        ag0 = vault.grant(mid0, key[1], wide, 0, "");

        vm.startPrank(key[2]);
        c1 = CrestVault(vault.createChild(k1Grant, bytes32("c1"), ""));
        vault.fundChild(address(c1), 200 * HOLD, "");
        uint256 mid1 = c1.grant(ROOT, key[3], wide, 0, "");
        k2Grant = c1.grant(ROOT, key[5], wide, 0, "");
        vm.stopPrank();
        vm.prank(key[3]);
        c1.grant(mid1, key[4], wide, 0, "");

        vm.startPrank(key[5]);
        c2 = CrestVault(c1.createChild(k2Grant, bytes32("c2"), ""));
        c1.fundChild(address(c2), 80 * HOLD, "");
        uint256 mid2 = c2.grant(ROOT, key[6], wide, 0, "");
        vm.stopPrank();
        vm.prank(key[6]);
        c2.grant(mid2, key[7], wide, 0, "");
    }

    function _who(string memory name, uint256 pk, bool signs, bool top) internal pure returns (Who memory) {
        return Who(name, pk, signs, top);
    }

    /// The vault at depth `n` and the key of the agent that pays there.
    function _level(uint256 n) internal view returns (CrestVault v, uint256 agentPk) {
        if (n == 0) return (vault, AG0_PK);
        if (n == 1) return (c1, AG1_PK);
        return (c2, AG2_PK);
    }

    /// A deal `v` buys and pays, with a grace period after a reject, agreed by `agentPk`.
    function _open(CrestVault v, uint256 agentPk) internal returns (H.Terms memory t, bytes32 id) {
        t = _bterms(v);
        t.timing.rejectGraceSec = GRACE;
        id = _fundAs(t, agentPk);
    }

    function _reject(H.Terms memory t, bytes32 id) internal {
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
        m.nonce = keccak256("n1 mutual");
        m.expiresAt = type(uint64).max;
    }

    function _partly(H.Terms memory t) internal pure returns (H.Payout[] memory p) {
        p = new H.Payout[](2);
        p[0] = H.Payout(t.buyerPaymentAddress, t.price - 1);
        p[1] = H.Payout(t.sellerPayoutAddress, 1);
    }

    /// The vault's signature for the settlement `m`.
    function _mutualEnvelope(H.Terms memory t, bytes32 id, H.Mutual memory m, By memory by)
        internal
        view
        returns (bytes memory)
    {
        bytes32 digest = _mutualDigest(t, id, m);
        m.buyerSignature = by.principalView && by.innerPk != 0 ? _ecdsa(by.innerPk, digest) : bytes("");
        bytes memory message = by.principalView
            ? abi.encodeCall(module.principalMutualMessage, (id, t.buyer, m))
            : abi.encodeCall(module.mutualMessage, (id, t.buyer, m));
        return abi.encode(address(module), message, _ecdsa(by.outerPk, digest));
    }

    /// The call that settles `m` on the rules contract, the seller's half signed.
    function _mutualCall(H.Terms memory t, bytes32 id, H.Mutual memory m, By memory by)
        internal
        view
        returns (bytes memory)
    {
        m.buyerSignature = _mutualEnvelope(t, id, m, by);
        m.sellerSignature = _sign(SELLER_PK, hx.mutual(id, t.token, m));
        H.SealedKey memory none;
        return abi.encodeCall(rules.mutualSettle, (t, m, _noDelivery(), none));
    }

    /// An accept of the delivery `_deliveryTo(t.buyer)`, unsigned.
    function _acceptOf(H.Terms memory t, bytes32 id, bool afterReject) internal view returns (Early memory e) {
        (e.d, e.k) = _deliveryTo(t.buyer);
        e.dsig = _deliverySig(id, e.d, SELLER_PK);
        e.m = H.EarlyAccept({
            attempt: 1,
            deliveryHash: hx.delivery(id, e.d),
            afterReject: afterReject,
            nonce: keccak256("n1 accept"),
            expiresAt: type(uint64).max,
            signature: ""
        });
    }

    /// The vault's signature for the accept `m`.
    function _acceptEnvelope(H.Terms memory t, bytes32 id, H.EarlyAccept memory m, By memory by)
        internal
        view
        returns (bytes memory)
    {
        bytes32 digest = _earlyDigest(t, id, m);
        m.signature = by.principalView && by.innerPk != 0 ? _ecdsa(by.innerPk, digest) : bytes("");
        bytes memory message = by.principalView
            ? abi.encodeCall(module.principalAcceptMessage, (id, t.buyer, m))
            : abi.encodeCall(module.earlyAcceptMessage, (id, t.buyer, m));
        return abi.encode(address(module), message, _ecdsa(by.outerPk, digest));
    }

    /// The call that accepts on the rules contract.
    function _acceptCall(H.Terms memory t, bytes32 id, bool afterReject, By memory by)
        internal
        view
        returns (bytes memory)
    {
        Early memory e = _acceptOf(t, id, afterReject);
        e.m.signature = _acceptEnvelope(t, id, e.m, by);
        return abi.encodeCall(rules.earlyAccept, (t, e.m, e.d, e.dsig, e.k));
    }

    /// Sends `call_` to the rules contract, records what happened and what reached the seller and `v`, and undoes it.
    function _attempt(address v, bytes memory call_) internal returns (Outcome memory o) {
        uint256 snap = vm.snapshotState();
        uint256 s0 = usdc.balanceOf(seller);
        uint256 v0 = usdc.balanceOf(v);
        (bool ok, bytes memory ret) = address(rules).call(call_);
        o.landed = ok;
        if (!ok && ret.length >= 4) o.err = bytes4(ret);
        o.toSeller = usdc.balanceOf(seller) - s0;
        o.toVault = usdc.balanceOf(v) - v0;
        vm.revertToStateAndDelete(snap);
    }

    /// Sends `call_` to the rules contract for good; it must land.
    function _send(bytes memory call_) internal {
        (bool ok,) = address(rules).call(call_);
        assertTrue(ok, "the call did not land");
    }

    /// A no for a reason of the rules contract's own, after the vault said yes.
    function _expectError(Outcome memory o, bytes4 err, string memory label) internal pure {
        assertFalse(o.landed, label);
        assertEq(bytes32(o.err), bytes32(err), label);
    }

    /// A yes must land; a no must be refused for the signature and for nothing else, so the same call with a good
    /// signature would have landed.
    function _expect(Outcome memory o, bool yes, string memory label) internal pure {
        if (yes) {
            assertTrue(o.landed, label);
        } else {
            assertFalse(o.landed, label);
            assertEq(bytes32(o.err), bytes32(IHoldbackRules.BadSignature.selector), label);
            assertEq(o.toSeller, 0, label);
        }
    }

    /// The vault's own answer, with a revert read as a no, as the rules contract reads it.
    function _says(CrestVault v, bytes32 digest, bytes memory signature) internal view returns (bool yes) {
        try v.isValidSignature(digest, signature) returns (bytes4 answer) {
            yes = answer == MAGIC;
        } catch {}
    }

    /// The top vault goes to `NEWP_PK`.
    function _handOver() internal {
        address next = vm.addr(NEWP_PK);
        address current = vault.principal();
        vm.prank(current);
        vault.proposePrincipal(next, "");
        vm.prank(next);
        vault.acceptPrincipal("");
    }
}

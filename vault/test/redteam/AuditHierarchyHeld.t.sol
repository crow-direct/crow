// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MockERC3009Token} from "commerce-payments-test/mocks/MockERC3009Token.sol";

import {CrestAllowList} from "../../src/CrestAllowList.sol";
import {CrestFactory} from "../../src/CrestFactory.sol";
import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestVault} from "../../src/ICrestVault.sol";
import {PayModule} from "../mocks/PayModule.sol";

/// This pass's world without Holdback: a mock ERC-3009 token, the test venue that pulls its own payments
/// (`PayModule`, which is its own payee), a rate-0 factory and one top vault.
abstract contract AuditHierarchyBase is Test {
    uint256 internal constant ROOT = 1;
    uint256 internal constant MAX128 = type(uint128).max;
    bytes32 internal constant M = keccak256("merchant");

    MockERC3009Token internal token;
    PayModule internal module;
    CrestFactory internal factory;
    CrestAllowList internal allowList;
    CrestVault internal vault;
    address internal principal = makeAddr("principal");
    address internal agent = makeAddr("agent");
    address internal sub = makeAddr("sub");
    address internal sub2 = makeAddr("sub2");
    address internal other = makeAddr("other");
    address internal stranger = makeAddr("stranger");

    function setUp() public virtual {
        vm.warp(1_790_000_000);
        token = new MockERC3009Token("Mock USDC", "mUSDC", 6);
        module = new PayModule(address(token));
        factory = new CrestFactory(0, address(0));
        allowList = new CrestAllowList();
        vault = CrestVault(factory.create(principal, address(token), 0));
        vm.prank(principal);
        vault.setModule(address(module), address(module), "");
        token.mint(address(vault), 1e15);
    }

    /// The chain's time. Under the IR pipeline a test's own `block.timestamp` can be stale after `vm.warp`.
    function _now() internal view returns (uint256) {
        return vm.getBlockTimestamp();
    }

    function _caps(
        uint256 perSpend,
        uint256 perPeriod,
        uint256 lifetime,
        uint32 maxOpen,
        uint32 period,
        bool mayDelegate
    ) internal pure returns (ICrestVault.Caps memory) {
        return ICrestVault.Caps({
            perSpend: uint128(perSpend),
            perPeriod: uint128(perPeriod),
            lifetime: uint128(lifetime),
            maxOpen: maxOpen,
            period: period,
            expiresAt: 0,
            mayDelegate: mayDelegate,
            list: address(0)
        });
    }

    function _wide() internal pure returns (ICrestVault.Caps memory) {
        return _caps(MAX128, MAX128, MAX128, type(uint32).max, 1 days, true);
    }

    function _grant(CrestVault v, address by, uint256 parentId, address key, ICrestVault.Caps memory c)
        internal
        returns (uint256 id)
    {
        vm.prank(by);
        id = v.grant(parentId, key, c, 0, "");
    }

    function _child(CrestVault v, address by, uint256 grantId, bytes32 salt) internal returns (CrestVault) {
        vm.prank(by);
        return CrestVault(v.createChild(grantId, salt, ""));
    }

    function _fill(CrestVault v, address by, CrestVault child, uint256 amount) internal returns (bool ok) {
        vm.prank(by);
        try v.fundChild(address(child), amount, "") {
            ok = true;
        } catch {}
    }

    function _pay(CrestVault v, address key, uint256 amount) internal returns (bool ok, bytes32 c) {
        try module.pay(v, key, amount, M) returns (bytes32 c_) {
            (ok, c) = (true, c_);
        } catch {}
    }

    function _paid(CrestVault v, address key, uint256 amount) internal returns (bool ok) {
        (ok,) = _pay(v, key, amount);
    }

    function _g(CrestVault v, uint256 id) internal view returns (ICrestVault.Grant memory) {
        return v.getGrant(id);
    }
}

/// Attacks on limits, counters, child vaults and authority that the vault refused. Each `test_held_*` passes when the
/// defence holds.
contract AuditHierarchyHeldTest is AuditHierarchyBase {
    // Limits at every level, payments and fills together

    /// Agent: 100 a day, 250 ever. Its sub-agent has no limits of its own. Payments by either key and fills of the
    /// agent's and the sub-agent's child vaults all count in the agent's one window and one total, exactly.
    function test_held_paymentsAndFillsShareTheAgentsWindowAndTotal_atTheExactBoundary() public {
        uint256 ga = _grant(vault, principal, ROOT, agent, _caps(MAX128, 100, 250, type(uint32).max, 1 days, true));
        uint256 gs = _grant(vault, agent, ga, sub, _wide());
        CrestVault ca = _child(vault, agent, ga, 0);
        CrestVault cs = _child(vault, sub, gs, 0);

        assertTrue(_paid(vault, sub, 30));
        assertTrue(_fill(vault, sub, cs, 30));
        assertTrue(_fill(vault, agent, ca, 39));
        assertFalse(_paid(vault, agent, 2), "a payment passed the day by 1");
        assertFalse(_paid(vault, sub, 2), "a sub-agent's payment passed the agent's day by 1");
        assertFalse(_fill(vault, agent, ca, 2), "a fill passed the day by 1");
        assertFalse(_fill(vault, sub, cs, 2), "a sub-agent's fill passed the agent's day by 1");
        assertFalse(_fill(vault, principal, cs, 2), "the principal's fill of the sub-agent's child passed the day");
        assertTrue(_paid(vault, agent, 1));
        assertEq(_g(vault, ga).inPeriod, 100);

        // One second before the window ends nothing more; at its end a fresh window.
        uint256 end = _g(vault, ga).windowEnd;
        vm.warp(end - 1);
        assertFalse(_paid(vault, sub, 1));
        vm.warp(end);
        assertTrue(_fill(vault, sub, cs, 100));
        vm.warp(end + 1 days);
        assertTrue(_paid(vault, sub, 49));
        assertFalse(_fill(vault, agent, ca, 2), "a fill passed the lifetime by 1");
        assertFalse(_paid(vault, sub, 2), "a payment passed the lifetime by 1");
        assertTrue(_fill(vault, agent, ca, 1));
        assertEq(_g(vault, ga).spent, 250);
        assertEq(_g(vault, gs).spent, 30 + 30 + 100 + 49);
        assertEq(_g(vault, ROOT).spent, 250);

        // Money coming back up gives no limit back.
        vm.prank(agent);
        ca.returnToParent(40, "");
        vm.prank(principal);
        vault.takeBackFromChild(address(cs), 130, "");
        vm.warp(end + 2 days);
        assertFalse(_paid(vault, agent, 1));
        assertEq(_g(vault, ga).spent, 250);
    }

    /// The same per-payment, list and state checks reach a payment three vaults down, and a fill two vaults down needs
    /// the whole path above to be open and allowed to delegate. The top vault's counters do not move for either.
    function test_held_aThirdLevelVault_isBoundByEveryPathAbove() public {
        ICrestVault.Caps memory c = _caps(50, 1000, MAX128, type(uint32).max, 1 days, true);
        c.list = address(allowList);
        uint256 ga = _grant(vault, principal, ROOT, agent, c);
        vm.prank(principal);
        allowList.set(vault, ga, M, true, "");
        CrestVault c1 = _child(vault, agent, ga, 0);
        assertTrue(_fill(vault, agent, c1, 600));
        uint256 gb = _grant(c1, agent, ROOT, sub, _wide());
        CrestVault c2 = _child(c1, sub, gb, 0);
        assertTrue(_fill(c1, sub, c2, 400));
        CrestVault c3 = _child(c2, sub, ROOT, 0); // a child of a child's root
        assertTrue(_fill(c2, sub, c3, 200));
        _grant(c3, sub, ROOT, sub2, _wide());

        uint256 spentTop = _g(vault, ga).spent;
        assertFalse(_paid(c3, sub2, 51), "the third level paid past the top grant's per-payment limit");
        assertTrue(_paid(c3, sub2, 50));
        bool unlistedPaid;
        try module.pay(c3, sub2, 1, keccak256("unlisted")) {
            unlistedPaid = true;
        } catch {}
        assertFalse(unlistedPaid, "the third level paid a counterparty the top grant's list refuses");
        assertEq(_g(vault, ga).spent, spentTop, "a payment below moved the top vault's counter");

        // The principal stops the first child's root: nothing below pays or fills, and the agent cannot lift it.
        vm.prank(principal);
        c1.setPaused(ROOT, true, "");
        assertFalse(_paid(c3, sub2, 1));
        assertFalse(_paid(c2, sub, 1));
        assertFalse(_fill(c2, sub, c3, 1), "a fill two vaults down ignored a pause above");
        vm.startPrank(agent);
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        c1.setPaused(ROOT, false, "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        c1.setCaps(ROOT, _wide(), "");
        vm.stopPrank();
        // The sub-agent is the principal of c2 and c3 and controls both roots; it is not above either.
        vm.startPrank(sub);
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        c3.setCaps(ROOT, _wide(), "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        c2.setCaps(ROOT, _wide(), "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        allowList.set(c3, ROOT, M, true, "");
        vm.stopPrank();
        // The agent is above both, through its root in c1.
        vm.prank(agent);
        c3.setCaps(ROOT, _caps(10, MAX128, MAX128, 2, 1 days, true), "");
        vm.prank(principal);
        c1.setPaused(ROOT, false, "");
        assertFalse(_paid(c3, sub2, 11), "the narrowed root of a child of a child's root did not bind");
        assertTrue(_paid(c3, sub2, 10));
        assertFalse(_paid(c3, sub2, 1), "two open at once on that root did not bind");

        // Delegation off at the top grant: no fill and no new vault anywhere below.
        c.mayDelegate = false;
        vm.prank(principal);
        vault.setCaps(ga, c, "");
        assertFalse(_fill(c2, sub, c3, 1));
        assertFalse(_fill(c1, sub, c2, 1));
        vm.prank(sub);
        vm.expectRevert(ICrestVault.MayNotDelegate.selector);
        c3.createChild(ROOT, bytes32("deeper"), "");
    }

    // Keys moved or closed while a child vault holds money

    /// A key is closed and granted again, and moved, while its child vault holds money. The old child never pays or
    /// takes a fill again, whatever the key now holds; the key's hold on the closed grant gives it no fill, no new child
    /// and no grant; all the money returns upward.
    function test_held_aClosedOrMovedKeysChild_neverPaysAgain_whateverTheKeyHoldsNow() public {
        uint256 ga = _grant(vault, principal, ROOT, agent, _wide());
        CrestVault ca = _child(vault, agent, ga, 0);
        assertTrue(_fill(vault, agent, ca, 500));
        uint256 gsInChild = _grant(ca, agent, ROOT, sub, _wide());

        vm.prank(principal);
        vault.close(ga, "");
        vm.prank(principal);
        uint256 ga2 = vault.grant(ROOT, agent, _wide(), bytes32("again"), "");
        assertEq(vault.grantOf(agent), ga2);

        assertFalse(_paid(ca, agent, 1), "the old child paid through its principal's new grant");
        assertFalse(_paid(ca, sub, 1));
        assertFalse(_fill(vault, agent, ca, 1), "the old child took a fill");
        assertFalse(_fill(vault, principal, ca, 1));
        vm.startPrank(agent);
        vm.expectRevert(abi.encodeWithSelector(ICrestVault.GrantClosed.selector, ga));
        vault.createChild(ga, bytes32("new"), "");
        vm.expectRevert(abi.encodeWithSelector(ICrestVault.GrantClosed.selector, ga));
        vault.grant(ga, other, _wide(), 0, "");
        vm.expectRevert(abi.encodeWithSelector(ICrestVault.GrantClosed.selector, ga));
        ca.grant(ROOT, other, _wide(), 0, "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.setCaps(ga, _wide(), "");
        // It still manages grants in the child that cannot pay, and sends the money up.
        ca.setPaused(gsInChild, true, "");
        ca.returnToParent(200, "");
        vault.takeBackFromChild(address(ca), 300, "");
        vm.stopPrank();
        assertEq(token.balanceOf(address(ca)), 0);
        assertEq(token.balanceOf(address(vault)), 1e15);

        // Moved (not closed first): the same. The principal grants the key anew; the old grant closes.
        CrestVault cb = _child(vault, agent, ga2, 0);
        assertTrue(_fill(vault, agent, cb, 100));
        vm.prank(principal);
        uint256 ga3 = vault.grant(ROOT, agent, _wide(), bytes32("moved"), "");
        assertTrue(_g(vault, ga2).closed);
        assertEq(vault.grantOf(agent), ga3);
        assertFalse(_paid(cb, agent, 1));
        assertFalse(_fill(vault, agent, cb, 1));
        assertTrue(_paid(vault, agent, 1), "the key's new grant pays from the top vault");
    }

    /// No key moves itself, a key above it, a sibling or the principal's key, and a child vault's principal is never
    /// granted again inside its child.
    function test_held_noKeyMovesItselfOrAKeyItIsNotAbove() public {
        uint256 ga = _grant(vault, principal, ROOT, agent, _wide());
        uint256 gs = _grant(vault, agent, ga, sub, _wide());
        uint256 go = _grant(vault, principal, ROOT, other, _wide());
        CrestVault ca = _child(vault, agent, ga, 0);

        vm.startPrank(agent);
        vm.expectRevert(ICrestVault.GrantExists.selector);
        vault.grant(ga, agent, _wide(), bytes32("self"), "");
        vm.expectRevert(ICrestVault.GrantExists.selector);
        vault.grant(gs, agent, _wide(), bytes32("self below"), "");
        vm.expectRevert(ICrestVault.GrantExists.selector);
        vault.grant(ga, other, _wide(), bytes32("sibling"), "");
        vm.expectRevert(ICrestVault.GrantExists.selector);
        vault.grant(ga, principal, _wide(), bytes32("principal"), "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.grant(go, sub2, _wide(), bytes32("under a sibling"), "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.grant(ROOT, sub2, _wide(), bytes32("under the root"), "");
        vm.stopPrank();
        vm.startPrank(sub);
        vm.expectRevert(ICrestVault.GrantExists.selector);
        vault.grant(gs, agent, _wide(), bytes32("the key above"), "");
        vm.expectRevert(ICrestVault.GrantExists.selector);
        vault.grant(gs, sub, _wide(), bytes32("self"), "");
        vm.stopPrank();
        // Inside the child, neither the principal nor the agent moves the child's principal off its root.
        vm.prank(principal);
        vm.expectRevert(ICrestVault.GrantExists.selector);
        ca.grant(ROOT, agent, _wide(), bytes32("in the child"), "");
        assertEq(vault.grantOf(agent), ga);
        assertEq(vault.grantOf(other), go);
        assertFalse(_g(vault, ga).closed);
    }

    // Authority across the vault boundary

    /// A key holds a grant in the top vault and another inside a sibling agent's child vault. Each vault charges the
    /// grant the key holds there, and the grant in the child gives no authority in the top vault or over the child's root.
    function test_held_aKeyWithGrantsInTwoVaults_isChargedWhereItPays_andGainsNothingAbove() public {
        uint256 ga = _grant(vault, principal, ROOT, agent, _wide());
        uint256 go = _grant(vault, principal, ROOT, other, _caps(10, 20, 30, 1, 1 days, true));
        CrestVault ca = _child(vault, agent, ga, 0);
        assertTrue(_fill(vault, agent, ca, 500));
        uint256 goInChild = _grant(ca, agent, ROOT, other, _wide());

        assertFalse(_paid(vault, other, 11), "the wide grant in the child widened the key's grant in the top vault");
        assertTrue(_paid(ca, other, 400));
        assertEq(_g(vault, go).spent, 0);
        assertEq(_g(ca, goInChild).spent, 400);

        vm.startPrank(other);
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        ca.setCaps(ROOT, _wide(), "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        ca.returnToParent(1, "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.fundChild(address(ca), 1, "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.takeBackFromChild(address(ca), 1, "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.setCaps(ga, _wide(), "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.setCaps(go, _wide(), "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.setPaused(go, false, "");
        vm.stopPrank();
        assertFalse(vault.isAbove(other, ga));
        assertFalse(ca.isAbove(other, ROOT));
        assertFalse(ca.isAbove(other, goInChild));
    }

    /// A paused or expired controller keeps its authority over grants below it, and uses all of it: it widens, resumes
    /// and lists. Nothing below pays, nothing delegates, and a fill is refused, until authority above lifts the stop.
    function test_held_aStoppedControllerWidensAndResumesBelow_andNothingPaysOrDelegates() public {
        uint256 ga = _grant(vault, principal, ROOT, agent, _caps(MAX128, MAX128, MAX128, 5, 1 days, true));
        uint256 gs = _grant(vault, agent, ga, sub, _caps(1, 1, 1, 1, 1 days, true));
        CrestVault cs = _child(vault, sub, gs, 0);
        assertTrue(_fill(vault, sub, cs, 1));

        ICrestVault.Caps memory expired = _caps(MAX128, MAX128, MAX128, 5, 1 days, true);
        expired.expiresAt = uint40(_now());
        for (uint256 round; round < 2; round++) {
            vm.startPrank(principal);
            if (round == 0) vault.setPaused(ga, true, "");
            else vault.setCaps(ga, expired, "");
            vault.setPaused(gs, true, "");
            vm.stopPrank();

            vm.startPrank(agent);
            vault.setCaps(gs, _wide(), "");
            vault.setPaused(gs, false, "");
            vm.expectRevert(ICrestVault.NotAuthorized.selector);
            vault.setPaused(ga, false, "");
            vm.expectRevert(ICrestVault.NotAuthorized.selector);
            vault.setCaps(ga, _wide(), "");
            vm.expectRevert();
            vault.grant(gs, sub2, _wide(), bytes32(round), "");
            vm.expectRevert();
            vault.createChild(ga, bytes32(round), "");
            vm.stopPrank();
            assertFalse(_paid(vault, sub, 1));
            assertFalse(_paid(cs, sub, 1));
            assertFalse(_fill(vault, sub, cs, 1));
            assertFalse(_fill(vault, agent, cs, 1));
            assertFalse(vault.pathLive(gs));
            assertFalse(cs.pathLive(ROOT));
            assertFalse(vault.signsFor(agent, gs), "a stopped controller signs for a grant below it");
            assertFalse(cs.signsFor(sub, ROOT));

            vm.prank(principal);
            vault.setPaused(ga, false, "");
        }
        // The expiry stays until authority above moves it.
        assertFalse(_paid(vault, sub, 1));
        vm.prank(principal);
        vault.setCaps(ga, _caps(MAX128, MAX128, MAX128, 5, 1 days, true), "");
        assertTrue(_paid(cs, sub, 1));
    }

    // The handover

    /// After a handover the previous principal, holding no grant anywhere, has no authority in the top vault, in a child
    /// or in a grandchild, and no list entry of its own lands. A proposal it left behind is gone.
    function test_held_thePreviousPrincipal_holdingNoGrant_hasNoAuthorityInAnyVaultOfTheTree() public {
        uint256 ga = _grant(vault, principal, ROOT, agent, _wide());
        CrestVault c1 = _child(vault, agent, ga, 0);
        assertTrue(_fill(vault, agent, c1, 100));
        uint256 gb = _grant(c1, agent, ROOT, sub, _wide());
        CrestVault c2 = _child(c1, sub, gb, 0);
        assertTrue(_fill(c1, sub, c2, 50));

        address next = makeAddr("next");
        vm.prank(principal);
        vault.proposePrincipal(stranger, "");
        vm.prank(principal);
        vault.proposePrincipal(next, "");
        vm.prank(stranger);
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.acceptPrincipal("");
        vm.prank(next);
        vault.acceptPrincipal("");
        assertEq(vault.pendingPrincipal(), address(0));

        vm.startPrank(principal);
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.acceptPrincipal("");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.proposePrincipal(principal, "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.withdraw(principal, 1, "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.setModule(principal, principal, "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.grant(ROOT, other, _wide(), bytes32("x"), "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.setCaps(ga, _wide(), "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.close(ga, "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.fundChild(address(c1), 1, "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.takeBackFromChild(address(c1), 1, "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.cancelSignedGrant(ROOT, other, bytes32("x"), "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        c1.returnToParent(1, "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        c1.setPaused(gb, true, "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        c1.grant(ROOT, other, _wide(), bytes32("x"), "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        c1.fundChild(address(c2), 1, "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        c2.returnToParent(1, "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        c2.setCaps(ROOT, _wide(), "");
        vm.expectRevert(ICrestVault.NotAuthorized.selector); // the list's own error has the same signature
        allowList.set(c2, ROOT, M, true, "");
        vm.stopPrank();
        assertFalse(_paid(vault, principal, 1));
        assertFalse(_paid(c1, principal, 1));
        assertFalse(vault.signsFor(principal, ga));
        assertFalse(c2.signsAbove(principal, ROOT));
        // The new principal has all of it.
        vm.prank(next);
        c2.returnToParent(50, "");
        assertTrue(c2.signsAbove(next, ROOT));
    }

    /// An agent with a funded child vault becomes the principal. Its grant closes, so its child stops paying for good:
    /// the new principal is above the child's root and still cannot reopen the closed grant the root extends. The money
    /// returns upward. When it later hands the vault on, it keeps the dead child and nothing else.
    function test_held_anAgentWithAChildBecomesThePrincipal_itsChildStopsForGood() public {
        uint256 ga = _grant(vault, principal, ROOT, agent, _wide());
        CrestVault ca = _child(vault, agent, ga, 0);
        assertTrue(_fill(vault, agent, ca, 100));
        (bool ok, bytes32 c) = _pay(vault, agent, 5);
        assertTrue(ok);

        vm.prank(principal);
        vault.proposePrincipal(agent, "");
        vm.prank(agent);
        vault.acceptPrincipal("");
        assertTrue(_g(vault, ga).closed);
        assertEq(vault.grantOf(agent), ROOT);
        assertTrue(ca.isAbove(agent, ROOT));

        assertFalse(_paid(ca, agent, 1), "a child under a grant the handover closed paid");
        vm.startPrank(agent);
        ca.setPaused(ROOT, false, "");
        ca.setCaps(ROOT, _wide(), "");
        vault.setCaps(ga, _wide(), "");
        vault.setPaused(ga, false, "");
        vm.stopPrank();
        assertFalse(_paid(ca, agent, 1));
        assertFalse(_fill(vault, agent, ca, 1));
        assertTrue(_paid(vault, agent, 1), "the new principal pays through the root");
        // The commitment opened through the closed grant ends once, on its old path.
        module.end(vault, c);
        assertEq(_g(vault, ga).open, 0);
        assertEq(_g(vault, ROOT).open, 1);

        vm.prank(agent);
        vault.proposePrincipal(other, "");
        vm.prank(other);
        vault.acceptPrincipal("");
        assertEq(ca.principal(), agent);
        assertFalse(_paid(ca, agent, 1));
        assertFalse(ca.isAbove(agent, ROOT));
        vm.prank(agent);
        ca.returnToParent(100, ""); // it controls the dead child's root, and money only goes up
        assertEq(token.balanceOf(address(ca)), 0);
    }

    // Counters

    /// Open counts at each level equal the commitments open through it. A commitment ends once, only by the module
    /// that opened it, on the path that opened it, even after its key moved; a fill opens nothing.
    function test_held_openCounts_endOnce_onTheirOwnPath() public {
        uint256 ga = _grant(vault, principal, ROOT, agent, _caps(MAX128, MAX128, MAX128, 3, 1 days, true));
        uint256 gs = _grant(vault, agent, ga, sub, _caps(MAX128, MAX128, MAX128, 2, 1 days, true));
        CrestVault ca = _child(vault, agent, ga, 0);
        assertTrue(_fill(vault, agent, ca, 10));
        assertEq(_g(vault, ga).open, 0);

        (, bytes32 c1) = _pay(vault, sub, 1);
        (, bytes32 c2) = _pay(vault, sub, 1);
        assertFalse(_paid(vault, sub, 1), "a third open at the sub-agent");
        (, bytes32 c3) = _pay(vault, agent, 1);
        assertFalse(_paid(vault, agent, 1), "a fourth open at the agent");
        assertEq(_g(vault, ROOT).open, 3);

        PayModule second = new PayModule(address(token));
        vm.prank(principal);
        vault.setModule(address(second), address(second), "");
        vm.expectRevert(ICrestVault.NotOpen.selector);
        second.end(vault, c1);
        vm.prank(agent);
        vm.expectRevert(ICrestVault.NotOpen.selector);
        vault.endCommitment(c1);

        // The agent moves the sub-agent's key; the old commitments end on the old path and free the agent's slots.
        vm.prank(agent);
        uint256 gs2 = vault.grant(ga, sub, _caps(MAX128, MAX128, MAX128, 2, 1 days, true), bytes32("moved"), "");
        module.end(vault, c1);
        vm.expectRevert(ICrestVault.NotOpen.selector);
        module.end(vault, c1);
        assertEq(_g(vault, gs).open, 1);
        assertEq(_g(vault, gs2).open, 0);
        assertEq(_g(vault, ga).open, 2);
        assertTrue(_paid(vault, sub, 1));
        assertEq(_g(vault, gs2).open, 1);
        assertFalse(_paid(vault, sub, 1), "the moved key opened past the agent's three");
        module.end(vault, c2);
        module.end(vault, c3);
        assertEq(_g(vault, gs).open, 0);
        assertEq(_g(vault, ga).open, 1);
        assertEq(_g(vault, ROOT).open, 1);
    }

    // Casts and the largest values

    /// The widest values of every limit: counters refuse by name where a sum would pass 128 bits, the longest period
    /// and the latest expiry behave, and the open count stops at its limit.
    function test_held_theWidestLimits_refuseByName_andNeverWrap() public {
        ICrestVault.Caps memory c = _caps(MAX128, MAX128, MAX128, type(uint32).max, type(uint32).max, true);
        c.expiresAt = type(uint40).max;
        uint256 ga = _grant(vault, principal, ROOT, agent, c);
        token.mint(address(vault), MAX128 - 1e15);

        assertTrue(_paid(vault, agent, MAX128 - 5));
        assertEq(_g(vault, ga).windowEnd, uint256(type(uint32).max), "the first window of the longest period");
        vm.expectRevert(abi.encodeWithSelector(ICrestVault.OverPerPeriod.selector, ga));
        module.pay(vault, agent, 6, M);
        vm.expectRevert(ICrestVault.AmountTooLarge.selector);
        module.pay(vault, agent, MAX128 + 1, M);
        vm.expectRevert(ICrestVault.AmountTooLarge.selector);
        module.pay(vault, agent, (1 << 128) + 7, M); // would be 7 after a silent cast
        CrestVault ca = _child(vault, agent, ga, 0);
        vm.prank(agent);
        vm.expectRevert(ICrestVault.AmountTooLarge.selector);
        vault.fundChild(address(ca), (1 << 128) + 1, "");
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(ICrestVault.OverPerPeriod.selector, ga));
        vault.fundChild(address(ca), 6, "");

        // A shorter period starts a new window at once only if the old one ended before it; the total still refuses.
        vm.prank(principal);
        vault.setCaps(ga, _caps(MAX128, MAX128, MAX128, type(uint32).max, 1, true), "");
        assertFalse(_paid(vault, agent, 6), "the spend of the window under way was forgotten");
        vm.warp(_now() + 1);
        vm.expectRevert(abi.encodeWithSelector(ICrestVault.OverLifetime.selector, ga));
        module.pay(vault, agent, 6, M);
        assertTrue(_paid(vault, agent, 5));
        assertEq(_g(vault, ga).spent, MAX128);
        assertEq(_g(vault, ROOT).spent, MAX128);
        vm.warp(_now() + 1);
        assertFalse(_paid(vault, agent, 1));
        assertTrue(_paid(vault, agent, 0), "a payment of nothing still opens a commitment");
        assertEq(_g(vault, ga).open, 3);
    }

    // Known limits K-5 and K-19, with their recorded bound checked

    /// A child's payments are not counted against the parent grant's period or lifetime (K-19) or open limit (K-5).
    /// Two consequences the record does not spell out, and the bound that still holds. The agent: 50 a day, 100 ever,
    /// one open at once.
    /// - Fills saved over two days are paid in one day: 100 on a day whose limit is 50.
    /// - Money a merchant sends back to the child is paid again: 300 paid in all through a grant that may pay 100 ever.
    /// - The bound: what is out of the tree at any moment never passes what was filled, and the top vault's counters
    ///   never move without a fill.
    function test_observe_K19_aChildPaysSavedFillsInOneDay_andPaysRefundsAgain_neverPastWhatWasFilled() public {
        uint256 ga = _grant(vault, principal, ROOT, agent, _caps(MAX128, 50, 100, 1, 1 days, true));
        CrestVault ca = _child(vault, agent, ga, 0);
        assertTrue(_fill(vault, agent, ca, 50));
        vm.warp(_now() + 1 days);
        assertTrue(_fill(vault, agent, ca, 50));
        assertFalse(_fill(vault, agent, ca, 1), "a fill passed the lifetime");
        vm.warp(_now() + 1 days);

        uint256 paid;
        for (uint256 round; round < 3; round++) {
            for (uint256 i; i < 4; i++) {
                assertTrue(_paid(ca, agent, 25));
                paid += 25;
            }
            assertEq(token.balanceOf(address(module)), 100, "more is out of the tree than was filled");
            assertEq(token.balanceOf(address(ca)), 0);
            assertFalse(_paid(ca, agent, 1));
            if (round < 2) {
                vm.prank(address(module)); // the merchant refunds
                token.transfer(address(ca), 100);
            }
        }
        assertEq(paid, 300, "paid in all, on one day, through a grant of 50 a day and 100 ever");
        assertEq(_g(ca, ROOT).open, 12, "open at once, under a grant that allows one");
        assertEq(_g(vault, ga).spent, 100);
        assertEq(_g(vault, ga).open, 0);
        assertFalse(_paid(vault, agent, 1), "the agent's own grant in the top vault is spent");
        assertEq(token.balanceOf(address(vault)) + token.balanceOf(address(module)), 1e15);
    }

    // Period changes

    /// Any number of period changes with no payment between them never forget the last payment while it is in the
    /// current window: the agent, whose window is full, is refused one more unit after each change, at any time that
    /// is still inside the window that holds that payment under the period then in force.
    function testFuzz_held_anyRunOfPeriodChanges_neverForgetsTheLastPayment(
        uint32 first,
        uint32[8] memory periods,
        uint32[8] memory waits
    ) public {
        first = uint32(bound(first, 1, 400 days));
        uint256 cap = 100;
        uint256 ga = _grant(vault, principal, ROOT, agent, _caps(MAX128, cap, MAX128, type(uint32).max, first, false));
        assertTrue(_paid(vault, agent, cap));
        uint256 paidAt = _now();
        for (uint256 i; i < 8; i++) {
            uint32 p = uint32(bound(periods[i], 1, 400 days));
            vm.warp(_now() + waits[i] % (2 * uint256(p)));
            vm.prank(principal);
            vault.setCaps(ga, _caps(MAX128, cap, MAX128, type(uint32).max, p, false), "");
            uint256 start = _now() / p * p;
            bool landed = _paid(vault, agent, 1);
            if (paidAt >= start) {
                assertFalse(landed, "a period change forgot a payment made in the current window");
            } else if (landed) {
                // A fresh window: this payment is now the last one, and it fills a window of 1.
                cap = 1;
                vm.prank(principal);
                vault.setCaps(ga, _caps(MAX128, cap, MAX128, type(uint32).max, p, false), "");
                paidAt = _now();
            }
            ICrestVault.Grant memory g = _g(vault, ga);
            assertLe(g.windowEnd, (_now() / p + 1) * p, "a window ends after the current one");
        }
    }
}

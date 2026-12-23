// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IHoldbackRules} from "holdback/IHoldbackRules.sol";
import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestVault} from "../../src/ICrestVault.sol";
import {RedTeamBase} from "./RedTeamBase.sol";

/// The analysis of 2026-12-22, the pass on grants, limits and counters across the hierarchy and child vaults
/// (docs/audit/known-issues.md): the findings, each on Holdback's own
/// test world, through the real module. A `test_finding_*` passes when the behaviour it describes happens.
contract AuditHierarchyTest is RedTeamBase {
    function _distinct(H.Terms memory t, bytes32 tag) internal pure returns (H.Terms memory) {
        t.deliverableHash = keccak256(abi.encode("audit-a", tag));
        return t;
    }

    // VA-1

    /// `ICrestVault.sol:30-31` and design section 3 ("No handover strands a child"): "a handover never leaves a child
    /// with the previous principal". A top vault's root creates no child, but the principal's key can hold a grant
    /// inside an agent's child vault and be the principal, for good, of a vault below that. A handover touches neither:
    /// `acceptPrincipal` retires the key in the top vault only. After it, the previous principal's key fills its own
    /// vault from the agent's child and funds deals from both, with the tree's money.
    function test_finding_VA1_theHandoverLeavesThePreviousPrincipalAGrantAndAVaultBelowAnAgentsChild() public {
        (CrestVault child,) = _agentChild(3 * HOLD);

        // Before the handover, the principal's key takes a grant inside the agent's child vault (it is above every
        // grant there) and creates its own vault under that grant.
        vm.startPrank(principal);
        uint256 kept = child.grant(ROOT, principal, _wide(), bytes32("kept"), "");
        CrestVault mine = CrestVault(child.createChild(kept, 0, ""));
        vm.stopPrank();

        address next = makeAddr("next principal");
        vm.prank(principal);
        vault.proposePrincipal(next, "");
        vm.prank(next);
        vault.acceptPrincipal("");

        // What the handover did take: the root, and all authority that came from being the top principal.
        assertEq(vault.principal(), next);
        assertEq(vault.grantOf(principal), 0);
        assertFalse(vault.authorityOver(principal, ROOT));
        assertFalse(vault.isAbove(principal, agentGrant));
        assertFalse(child.isAbove(principal, ROOT));

        // What it left: an open grant in the child, and a vault whose principal is the previous principal.
        assertEq(child.grantOf(principal), kept);
        assertFalse(_grantOf(child, kept).closed);
        assertEq(mine.principal(), principal, "a vault in the tree stays with the previous principal");
        assertEq(mine.parent(), address(child));

        // The previous principal moves the child's money into its own vault and funds deals from both.
        vm.prank(principal);
        child.fundChild(address(mine), HOLD, "");
        assertEq(usdc.balanceOf(address(mine)), HOLD);

        H.Terms memory fromMine = _distinct(_vterms(address(mine), principal), "mine");
        bytes32 id1 = _fundVia(fromMine, PRINCIPAL_PK);
        assertEq(uint8(_stage(id1)), uint8(IHoldbackRules.Stage.Held));
        assertEq(usdc.balanceOf(address(mine)), 0, "the previous principal's key paid from its vault in the tree");

        H.Terms memory fromChild = _distinct(_vterms(address(child), principal), "child");
        bytes32 id2 = _fundVia(fromChild, PRINCIPAL_PK);
        assertEq(uint8(_stage(id2)), uint8(IHoldbackRules.Stage.Held));
        assertEq(usdc.balanceOf(address(child)), HOLD, "the previous principal's key paid from the agent's child");

        // The bound: the agent's path in the top vault still checks each payment (here, the list), and the new
        // principal ends it by closing the kept grant, which it has to know about first.
        H.Terms memory unlisted = _distinct(_vterms(address(child), principal), "unlisted");
        unlisted.sellerPayoutAddress = vm.addr(OTHER_PK);
        _expectRefused(
            unlisted, PRINCIPAL_PK, abi.encodeWithSelector(ICrestVault.CounterpartyNotAllowed.selector, agentGrant)
        );
        vm.prank(next);
        child.close(kept, "");
        _expectRefused(
            _distinct(_vterms(address(child), principal), "after the close"),
            PRINCIPAL_PK,
            abi.encodeWithSelector(ICrestVault.NoGrant.selector)
        );
    }

    // VA-2

    /// The principal pauses the agent's child vault at its root, the stop the agent "cannot lift"
    /// (`test_attack_agentResumesItsChildVaultAfterThePrincipalPausedIt_refused`). The agent does not lift it. It
    /// returns the paused child's money to the parent, creates a second child under the same grant, whose root starts
    /// open and unlimited, fills it and has the same sub-agent key pay from it. Each fill is counted against the agent's
    /// grant again, so the agent's own period and lifetime limits are the bound.
    function test_finding_VA2_aPauseOnAChildRoot_isSidesteppedThroughASecondChild() public {
        (CrestVault child,) = _agentChild(HOLD);
        vm.prank(principal);
        child.setPaused(ROOT, true, "stop this child");
        assertFalse(_tryFundVia(_distinct(_vterms(address(child), sub), "paused"), SUB_PK));

        vm.startPrank(buyer);
        child.returnToParent(HOLD, ""); // a paused child still returns its money
        CrestVault second = CrestVault(vault.createChild(agentGrant, bytes32("second"), ""));
        vault.fundChild(address(second), HOLD, "");
        second.grant(ROOT, sub, _wide(), 0, "");
        vm.stopPrank();

        bytes32 id = _fundVia(_distinct(_vterms(address(second), sub), "second"), SUB_PK);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held));
        assertTrue(_grantOf(child, ROOT).paused, "the principal's pause still stands on the first child");
        assertEq(_grantOf(vault, agentGrant).inPeriod, 2 * HOLD, "both fills counted against the agent's day");

        // What does hold: the agent's delegation off (one more call), and a pause on each child that already holds
        // money. The agent then creates and fills nothing, and keeps paying from the top vault.
        ICrestVault.Caps memory off = _grantOf(vault, agentGrant).caps;
        off.mayDelegate = false;
        vm.startPrank(principal);
        vault.setCaps(agentGrant, off, "");
        second.setPaused(ROOT, true, "");
        vm.stopPrank();
        vm.startPrank(buyer);
        vm.expectRevert(ICrestVault.MayNotDelegate.selector);
        vault.createChild(agentGrant, bytes32("third"), "");
        vm.expectRevert(ICrestVault.MayNotDelegate.selector);
        vault.fundChild(address(second), 1, "");
        vm.stopPrank();
        assertFalse(_tryFundVia(_distinct(_vterms(address(second), sub), "second again"), SUB_PK));
        assertTrue(_tryFundVia(_distinct(_vterms(address(vault), buyer), "top"), BUYER_PK));
    }

    /// The same for a narrowing. A child's payments are not counted against the parent grant's open, period or lifetime
    /// limits (K-5, K-19), so the child's root is the only place a principal can cap them. The principal sets the root
    /// to one open commitment and one hold ever. A second child has a fresh root: three holds open at once, where the
    /// agent's own grant allows two and the narrowed root allowed one.
    function test_finding_VA2_aNarrowingOfAChildRoot_isSidesteppedThroughASecondChild() public {
        (CrestVault child,) = _agentChild(0);
        vm.prank(principal);
        child.setCaps(ROOT, _caps(HOLD, HOLD, HOLD, 1, false, true), "one hold, one open, ever");

        vm.startPrank(buyer);
        CrestVault second = CrestVault(vault.createChild(agentGrant, bytes32("second"), ""));
        vault.fundChild(address(second), 3 * HOLD, "");
        second.grant(ROOT, sub, _wide(), 0, "");
        vm.stopPrank();

        for (uint256 i; i < 3; i++) {
            _fundVia(_distinct(_vterms(address(second), sub), bytes32(i)), SUB_PK);
        }
        assertEq(_grantOf(second, ROOT).open, 3, "three open from the second child");
        assertEq(_grantOf(vault, agentGrant).open, 0, "none counted at the agent's grant, which allows two");
        assertEq(_grantOf(child, ROOT).caps.maxOpen, 1, "the narrowing still stands on the first child");
    }

    // VA-3

    /// `close(ROOT)` on a top vault lands for its principal and can never be undone: no payment, no grant under the
    /// root and no fill ever again, for this principal or the next. A resume and new limits land and change nothing.
    /// Only `withdraw` and take-backs still move money. The design treats a closed root as a defect when a
    /// self-handover caused it (`test_attack_aSelfHandoverClosesTheRoot_refused`); one call still does it.
    function test_finding_VA3_closingTheTopRoot_isForever_andSurvivesAHandover() public {
        (CrestVault child,) = _agentChild(HOLD);
        vm.prank(principal);
        vault.close(ROOT, "meant as a stop");

        _expectRefused(
            _distinct(_vterms(address(vault), buyer), "top"),
            BUYER_PK,
            abi.encodeWithSelector(ICrestVault.GrantClosed.selector, ROOT)
        );
        _expectRefused(
            _distinct(_vterms(address(child), sub), "child"),
            SUB_PK,
            abi.encodeWithSelector(ICrestVault.GrantClosed.selector, ROOT)
        );

        vm.startPrank(principal);
        vault.setPaused(ROOT, false, "");
        vault.setCaps(ROOT, _wide(), "");
        vm.expectRevert(abi.encodeWithSelector(ICrestVault.GrantClosed.selector, ROOT));
        vault.grant(ROOT, sub2, _wide(), bytes32("new"), "");
        vm.expectRevert(abi.encodeWithSelector(ICrestVault.GrantClosed.selector, ROOT));
        vault.fundChild(address(child), HOLD, "");
        address next = makeAddr("next principal");
        vault.proposePrincipal(next, "");
        vm.stopPrank();
        vm.prank(next);
        vault.acceptPrincipal("");

        assertTrue(_grantOf(vault, ROOT).closed, "the next principal inherits a closed root");
        vm.startPrank(next);
        vm.expectRevert(abi.encodeWithSelector(ICrestVault.GrantClosed.selector, ROOT));
        vault.grant(ROOT, sub2, _wide(), bytes32("new"), "");
        vault.takeBackFromChild(address(child), HOLD, "");
        uint256 all = usdc.balanceOf(address(vault));
        vault.withdraw(next, all, "");
        vm.stopPrank();
        assertEq(usdc.balanceOf(next), all, "the money is not lost: it leaves by withdrawal");
    }
}

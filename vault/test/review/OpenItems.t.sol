// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestVault} from "../../src/ICrestVault.sol";
import {CrestBase} from "../CrestBase.sol";

/// The cases behind open items 13 and 14 of docs/design.md, which were measured on 2026-11-24 in scratch tests that
/// were not kept. Each test passes on the deployed code and shows what happens today (docs/audit/known-issues.md, K-3
/// and K-4). A `test_observe_*` records behaviour a principal may not expect; a `test_attack_*` passes when the
/// defence holds.
contract OpenItemsTest is CrestBase {
    uint256 internal subGrant;
    CrestVault internal child;

    function setUp() public override {
        super.setUp();
        _setAgentCaps(_caps(HOLD, 3 * HOLD, type(uint128).max, 10, true, true));
        vm.startPrank(buyer);
        subGrant = vault.grant(agentGrant, sub, _wide(), 0, "");
        child = CrestVault(vault.createChild(agentGrant, 0, ""));
        vm.stopPrank();
    }

    function _switchOff() internal {
        ICrestVault.Caps memory c = vault.getGrant(agentGrant).caps;
        c.mayDelegate = false;
        vm.prank(principal);
        vault.setCaps(agentGrant, c, "delegation off");
    }

    // Open item 13: the top principal below a grant that may not delegate (K-3)

    /// The principal's own fill and child creation are refused below a grant whose delegation is off. Only its `grant`
    /// is exempt.
    function test_observe_open13_thePrincipalsFillAndChildCreation_areRefusedBelowASwitchedOffGrant() public {
        _switchOff();
        vm.startPrank(principal);
        vm.expectRevert(ICrestVault.MayNotDelegate.selector);
        vault.fundChild(address(child), HOLD, "");
        vm.expectRevert(ICrestVault.MayNotDelegate.selector);
        vault.createChild(agentGrant, bytes32("second"), "");
        uint256 id = vault.grant(agentGrant, sub2, _wide(), bytes32("by the principal"), "");
        vm.stopPrank();
        assertEq(vault.grantOf(sub2), id, "the principal's grant under the agent lands");
        assertEq(usdc.balanceOf(address(child)), 0);
    }

    /// The principal's other route, a withdrawal to the child's address, lands in one call and is counted nowhere: the
    /// child then pays five holds in a day under a parent grant that allows three a day. The amount withdrawn is the
    /// bound.
    function test_observe_open13_aWithdrawalToTheChild_lands_andNoGrantCountsIt() public {
        _switchOff();
        vm.prank(principal);
        vault.withdraw(address(child), 5 * HOLD, "a fill by withdrawal");
        assertEq(usdc.balanceOf(address(child)), 5 * HOLD);
        assertEq(_grantOf(vault, agentGrant).spent, 0, "the agent's grant counted nothing");
        assertEq(_grantOf(vault, ROOT).spent, 0, "the root counted nothing");
        for (uint256 i; i < 5; i++) {
            _fundVia(_vterms(address(child), buyer), BUYER_PK);
        }
        assertEq(usdc.balanceOf(address(child)), 0, "five holds left the child in one day");
        assertEq(_grantOf(child, ROOT).spent, 5 * HOLD);
        assertEq(_grantOf(vault, agentGrant).inPeriod, 0, "the parent grant's day of three holds counted none");
    }

    // Open item 14: a pause on a sub-agent that its agent can lift (K-4)

    /// Without lifting the principal's pause, the agent replaces the paused grant: one `grant` to the same key closes
    /// it and opens a new, unpaused one.
    function test_observe_open14_theAgentReplacesTheGrantThePrincipalPaused() public {
        vm.prank(principal);
        vault.setPaused(subGrant, true, "stop this sub-agent");
        vm.prank(buyer);
        uint256 again = vault.grant(agentGrant, sub, _wide(), bytes32("again"), "");
        assertTrue(vault.getGrant(subGrant).closed, "the paused grant is closed");
        assertEq(vault.grantOf(sub), again);
        _fundVia(_vterms(address(vault), sub), SUB_PK);
        assertEq(_grantOf(vault, again).spent, HOLD, "the sub-agent pays again");
        assertEq(_grantOf(vault, agentGrant).spent, HOLD, "and the agent's own limits still count it");
    }

    /// A close by the principal does not hold either while the agent may delegate: the agent grants the same key again.
    function test_observe_open14_theAgentGrantsAgainTheKeyThePrincipalClosed() public {
        vm.prank(principal);
        vault.close(subGrant, "stop this sub-agent for good");
        vm.prank(buyer);
        uint256 again = vault.grant(agentGrant, sub, _wide(), bytes32("again"), "");
        _fundVia(_vterms(address(vault), sub), SUB_PK);
        assertEq(_grantOf(vault, again).spent, HOLD);
    }

    /// With delegation off and a pause in place of a close, the agent still lifts the pause.
    function test_observe_open14_withDelegationOff_theAgentStillLiftsAPause() public {
        _switchOff();
        vm.prank(principal);
        vault.setPaused(subGrant, true, "stop this sub-agent");
        vm.prank(buyer);
        vault.setPaused(subGrant, false, "");
        _fundVia(_vterms(address(vault), sub), SUB_PK);
        assertEq(_grantOf(vault, subGrant).spent, HOLD);
    }

    /// What holds: the principal switches off the agent's delegation, then closes the sub-agent's grant. The agent can
    /// grant neither that key nor any other, no function reopens a closed grant, and the agent keeps paying.
    function test_attack_open14_afterTheSwitchAndAClose_theAgentBringsNoSubAgentBack_refused() public {
        _switchOff();
        vm.prank(principal);
        vault.close(subGrant, "stop this sub-agent for good");
        vm.startPrank(buyer);
        vm.expectRevert(ICrestVault.MayNotDelegate.selector);
        vault.grant(agentGrant, sub, _wide(), bytes32("again"), "");
        vm.expectRevert(ICrestVault.MayNotDelegate.selector);
        vault.grant(agentGrant, sub2, _wide(), bytes32("another key"), "");
        vm.stopPrank();
        _expectRefused(_vterms(address(vault), sub), SUB_PK, abi.encodeWithSelector(ICrestVault.NoGrant.selector));
        _fundVia(_vterms(address(vault), buyer), BUYER_PK);
        assertEq(_grantOf(vault, agentGrant).spent, HOLD, "the agent keeps paying");
    }
}

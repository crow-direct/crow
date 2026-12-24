// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {LibClone} from "solady/utils/LibClone.sol";

import {CrestFactory} from "../../src/CrestFactory.sol";
import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestAllowList} from "../../src/ICrestAllowList.sol";
import {ICrestFactory} from "../../src/ICrestFactory.sol";
import {ICrestVault} from "../../src/ICrestVault.sol";
import {CrestBase} from "../CrestBase.sol";
import {StepModule} from "./AuditMocks.sol";

/// Not this factory: it clones the real implementation and initializes the clone with whatever it is told, so the
/// clone runs the vault's real code and names any vault and any grant as its parent.
contract RogueFactory {
    function make(address implementation, address principal, address token, address parent, uint256 parentGrant)
        external
        returns (CrestVault v)
    {
        v = CrestVault(LibClone.clone(implementation));
        v.initialize(principal, token, parent, parentGrant);
    }
}

/// Audit preparation, part 2: the factory and its clones.
contract AuditFactoryTest is CrestBase {
    bytes32 internal constant CP = keccak256("a merchant");
    StepModule internal venue;
    address internal attacker;

    function setUp() public override {
        super.setUp();
        attacker = makeAddr("attacker");
        venue = new StepModule(address(usdc));
        vm.prank(principal);
        vault.setModule(address(venue), address(venue), "");
        // The agent's grant names no list in this suite; `AuditList.t.sol` has the lists.
        vm.prank(principal);
        vault.setCaps(agentGrant, _wide(), "");
    }

    /// The CREATE2 address of a minimal clone of `implementation`, worked out here and not by the factory.
    function _cloneAddress(bytes32 salt) internal view returns (address) {
        bytes32 initCodeHash = LibClone.initCodeHash(factory.IMPLEMENTATION());
        return
            address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(factory), salt, initCodeHash)))));
    }

    // 1. Addresses

    /// HOLDS. A vault's address follows from its principal, its token and a salt, whoever creates it; changing any
    /// one of the three gives another address; the creator is recorded nowhere.
    function testFuzz_holds_aVaultsAddressFollowsFromPrincipalTokenAndSalt(
        address p,
        address token,
        bytes32 salt,
        address creator
    ) public {
        vm.assume(p != address(0) && token != address(0) && creator != p);
        address expected = _cloneAddress(keccak256(abi.encode(p, token, salt)));
        vm.assume(expected.code.length == 0);
        assertEq(factory.addressOf(p, token, salt), expected);
        assertFalse(factory.isVault(expected));

        vm.expectEmit(address(factory));
        emit ICrestFactory.VaultCreated(expected, p, token, salt);
        vm.prank(creator);
        CrestVault v = CrestVault(factory.create(p, token, salt));
        assertEq(address(v), expected);
        assertTrue(factory.isVault(expected));
        assertEq(v.principal(), p);
        assertEq(v.token(), token);
        assertEq(v.factory(), address(factory));
        assertEq(v.parent(), address(0));
        assertEq(v.parentGrant(), 0);
        assertEq(v.getGrant(ROOT).controller, p);
        assertEq(v.grantOf(p), ROOT);
        assertEq(v.grantOf(creator), 0, "the creator holds no grant");
        assertFalse(v.authorityOver(creator, ROOT));
        assertFalse(v.isAbove(creator, ROOT));
        assertFalse(v.signsFor(creator, ROOT));
        assertEq(v.pendingPrincipal(), address(0));

        assertTrue(factory.addressOf(address(uint160(p) ^ 1), token, salt) != expected);
        assertTrue(factory.addressOf(p, address(uint160(token) ^ 1), salt) != expected);
        assertTrue(factory.addressOf(p, token, salt ^ bytes32(uint256(1))) != expected);
    }

    /// HOLDS. A child vault's address follows from its parent vault, its principal, the parent grant and a salt;
    /// its token is the parent's; another salt is another child under the same grant.
    function testFuzz_holds_aChildsAddressFollowsFromParentPrincipalGrantAndSalt(bytes32 salt, bool byThePrincipal)
        public
    {
        address expected = _cloneAddress(keccak256(abi.encode(address(vault), buyer, agentGrant, salt)));
        assertEq(factory.childAddressOf(address(vault), buyer, agentGrant, salt), expected);
        vm.expectEmit(address(factory));
        emit ICrestFactory.ChildVaultCreated(expected, address(vault), buyer, agentGrant);
        vm.prank(byThePrincipal ? principal : buyer);
        CrestVault child = CrestVault(vault.createChild(agentGrant, salt, ""));
        assertEq(address(child), expected);
        assertTrue(factory.isVault(expected));
        assertEq(vault.grantOfChild(expected), agentGrant);
        assertEq(child.principal(), buyer, "the grant's controller, whoever asked");
        assertEq(child.token(), address(usdc));
        assertEq(child.parent(), address(vault));
        assertEq(child.parentGrant(), agentGrant);
        assertEq(child.factory(), address(factory));
        assertEq(child.FEE_BPS(), vault.FEE_BPS());
        assertEq(child.FEE_SWEEPER(), vault.FEE_SWEEPER());

        assertTrue(factory.childAddressOf(address(vault), buyer, agentGrant, salt ^ bytes32(uint256(1))) != expected);
        assertTrue(factory.childAddressOf(address(vault), sub, agentGrant, salt) != expected);
        assertTrue(factory.childAddressOf(address(vault), buyer, agentGrant ^ 1, salt) != expected);
        assertTrue(factory.childAddressOf(address(child), buyer, agentGrant, salt) != expected);
        assertTrue(factory.addressOf(buyer, address(usdc), salt) != expected, "no top vault shares a child's address");
    }

    // 2. A second creation

    /// HOLDS. A second creation, by anyone, returns the vault that is there: no event, and nothing in it changes.
    function test_holds_aSecondCreation_returnsTheVault_andChangesNothing() public {
        vm.prank(principal);
        vault.proposePrincipal(sub, "");
        vm.recordLogs();
        vm.prank(attacker);
        assertEq(factory.create(principal, address(usdc), bytes32(0)), address(vault));
        assertEq(vm.getRecordedLogs().length, 0, "no event");
        assertEq(vault.principal(), principal);
        assertEq(vault.pendingPrincipal(), sub);
        assertEq(vault.getGrant(agentGrant).controller, buyer);
        assertEq(vault.payeeOf(address(venue)), address(venue));
        assertEq(usdc.balanceOf(address(vault)), 1_000 * HOLD);

        vm.prank(buyer);
        CrestVault child = CrestVault(vault.createChild(agentGrant, "s", ""));
        vm.startPrank(buyer);
        vault.fundChild(address(child), HOLD, "");
        uint256 subGrant = child.grant(ROOT, sub, _wide(), 0, "");
        vm.stopPrank();
        vm.recordLogs();
        vm.prank(principal);
        assertEq(vault.createChild(agentGrant, "s", ""), address(child));
        vm.prank(address(vault));
        assertEq(factory.createChild(buyer, agentGrant, "s"), address(child));
        assertEq(vm.getRecordedLogs().length, 0, "no event");
        assertEq(child.principal(), buyer);
        assertEq(child.getGrant(subGrant).controller, sub);
        assertEq(usdc.balanceOf(address(child)), HOLD);
        // A second creation still asks for authority: a stranger learns the address and nothing else.
        vm.prank(attacker);
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.createChild(agentGrant, "s", "");
    }

    // 3. Initializing twice

    /// HOLDS. The implementation, a vault and a child vault each refuse `initialize`, from anyone: a stranger, the
    /// principal, the factory's own address and the parent vault's.
    function test_holds_theImplementationAndEveryClone_refuseASecondInitialize() public {
        vm.prank(buyer);
        CrestVault child = CrestVault(vault.createChild(agentGrant, 0, ""));
        CrestVault implementation = CrestVault(factory.IMPLEMENTATION());
        CrestVault[3] memory targets = [implementation, vault, child];
        address[5] memory callers = [attacker, principal, buyer, address(factory), address(vault)];
        for (uint256 t; t < 3; ++t) {
            for (uint256 c; c < 5; ++c) {
                vm.prank(callers[c]);
                vm.expectRevert(ICrestVault.AlreadyInitialized.selector);
                targets[t].initialize(attacker, address(usdc), address(0), 0);
                vm.prank(callers[c]);
                vm.expectRevert(ICrestVault.AlreadyInitialized.selector);
                targets[t].initialize(attacker, address(usdc), address(vault), agentGrant);
            }
        }
        assertEq(implementation.principal(), address(1), "the implementation's principal is no key");
        assertEq(implementation.token(), address(0));
        assertEq(implementation.getGrant(ROOT).controller, address(0), "and it has no grant");
        assertEq(vault.principal(), principal);
        assertEq(child.principal(), buyer);
        assertFalse(factory.isVault(address(implementation)));
    }

    /// HOLDS. A creation that cannot be initialized leaves nothing behind.
    function test_holds_aCreationWithNoPrincipalOrToken_reverts_andLeavesNoVault() public {
        vm.expectRevert(ICrestVault.ZeroAddress.selector);
        factory.create(address(0), address(usdc), 0);
        vm.expectRevert(ICrestVault.ZeroAddress.selector);
        factory.create(principal, address(0), 0);
        assertEq(factory.addressOf(address(0), address(usdc), 0).code.length, 0);
        assertFalse(factory.isVault(factory.addressOf(address(0), address(usdc), 0)));
        assertFalse(factory.isVault(factory.addressOf(principal, address(0), 0)));
    }

    // 4. Only a vault this factory made creates a child

    /// HOLDS. The factory creates a child only for a vault it made: a stranger, the implementation, a vault of
    /// another factory and a clone made outside the factory are refused.
    function test_holds_onlyAVaultOfThisFactory_createsAChild() public {
        CrestFactory other = new CrestFactory(0, address(0));
        address otherVault = other.create(principal, address(usdc), 0);
        CrestVault rogue =
            new RogueFactory().make(factory.IMPLEMENTATION(), attacker, address(usdc), address(vault), agentGrant);
        address[4] memory callers = [attacker, factory.IMPLEMENTATION(), otherVault, address(rogue)];
        for (uint256 i; i < 4; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(ICrestFactory.NotAVault.selector);
            factory.createChild(attacker, agentGrant, 0);
        }
        // Through a vault, only the grant's controller or authority above it, and never from a top vault's root.
        vm.prank(attacker);
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        vault.createChild(agentGrant, 0, "");
        vm.prank(principal);
        vm.expectRevert(ICrestVault.NoChildFromTheRoot.selector);
        vault.createChild(ROOT, 0, "");
        vm.prank(principal);
        vm.expectRevert(ICrestVault.NoGrant.selector);
        vault.createChild(12_345, 0, "");
        vm.prank(buyer);
        address child = vault.createChild(agentGrant, 0, "");
        assertTrue(factory.isVault(child));
        assertFalse(other.isVault(child));
    }

    // 5. The creator gets no role

    /// HOLDS. Whoever creates a vault, and the factory itself, can do nothing in it.
    function test_holds_theCreatorAndTheFactory_haveNoRoleInAVault() public {
        vm.prank(attacker);
        CrestVault v = CrestVault(factory.create(principal, address(usdc), "made by a stranger"));
        usdc.mint(address(v), HOLD);
        address[2] memory nobodies = [attacker, address(factory)];
        for (uint256 i; i < 2; ++i) {
            address who = nobodies[i];
            assertEq(v.grantOf(who), 0);
            assertFalse(v.authorityOver(who, ROOT));
            vm.startPrank(who);
            vm.expectRevert(ICrestVault.NotAuthorized.selector);
            v.withdraw(who, 1, "");
            vm.expectRevert(ICrestVault.NotAuthorized.selector);
            v.setModule(who, who, "");
            vm.expectRevert(ICrestVault.NotAuthorized.selector);
            v.proposePrincipal(who, "");
            vm.expectRevert(ICrestVault.NotAuthorized.selector);
            v.acceptPrincipal("");
            vm.expectRevert(ICrestVault.NotAuthorized.selector);
            v.grant(ROOT, who, _wide(), 0, "");
            vm.expectRevert(ICrestVault.NotAuthorized.selector);
            v.setCaps(ROOT, _wide(), "");
            vm.expectRevert(ICrestVault.NotAuthorized.selector);
            v.setPaused(ROOT, true, "");
            vm.expectRevert(ICrestVault.NotAuthorized.selector);
            v.close(ROOT, "");
            vm.expectRevert(ICrestVault.NotAuthorized.selector);
            v.cancelSignedGrant(ROOT, who, 0, "");
            vm.expectRevert(ICrestVault.ModuleNotEnabled.selector);
            v.charge(principal, 1, CP, "c", block.timestamp + 1, "n");
            vm.stopPrank();
        }
        assertEq(usdc.balanceOf(address(v)), HOLD);
    }

    /// HOLDS. The principal creates the agent's child vault: the child's principal is the agent, and the principal
    /// has in it only what it already had from above. A child's own creator, the agent, cannot widen the child's
    /// root or send its money anywhere but the parent.
    function test_holds_creatingAChildGivesTheCreatorNothingNew() public {
        vm.prank(principal);
        CrestVault child = CrestVault(vault.createChild(agentGrant, 0, ""));
        assertEq(child.principal(), buyer);
        assertEq(child.grantOf(principal), 0);
        assertEq(child.getGrant(ROOT).controller, buyer);
        assertEq(child.isAbove(principal, ROOT), vault.isAbove(principal, agentGrant));
        assertFalse(child.isAbove(buyer, ROOT), "the child's root extends the agent's grant");
        vm.startPrank(buyer);
        vm.expectRevert(ICrestVault.NotAuthorized.selector);
        child.setCaps(ROOT, _wide(), "");
        vm.expectRevert(ICrestVault.NotTopVault.selector);
        child.withdraw(buyer, 0, "");
        vm.expectRevert(ICrestVault.NotTopVault.selector);
        child.setModule(buyer, buyer, "");
        vm.expectRevert(ICrestVault.NotTopVault.selector);
        child.proposePrincipal(buyer, "");
        vm.stopPrank();
    }

    // 6. A clone made outside the factory that names a real vault as its parent

    /// HOLDS. A clone of the real implementation, initialized outside the factory, names the real vault and the
    /// agent's grant (or the root, which no real child can) as its parent. It gains nothing over a real vault:
    /// - the factory does not know it, and the real vault neither fills it nor takes back from it;
    /// - its principal has no authority in the real vault and writes none of the real vault's list entries;
    /// - it pays through the real vault's modules only its own money, and the real vault's counters, balance and
    ///   open commitments do not move;
    /// - it is bound by the real path it named: a stop there stops it, and the real principal can empty it.
    function test_holds_aCloneFromOutsideTheFactory_gainsNothingByNamingARealParent() public {
        RogueFactory rogueFactory = new RogueFactory();
        address impl = factory.IMPLEMENTATION();
        CrestVault fake = rogueFactory.make(impl, attacker, address(usdc), address(vault), agentGrant);
        CrestVault fakeAtRoot = rogueFactory.make(impl, attacker, address(usdc), address(vault), ROOT);
        assertEq(fake.parent(), address(vault));
        assertEq(fake.factory(), address(rogueFactory));

        CrestVault[2] memory fakes = [fake, fakeAtRoot];
        for (uint256 i; i < 2; ++i) {
            address f = address(fakes[i]);
            assertFalse(factory.isVault(f));
            assertEq(vault.grantOfChild(f), 0);
            vm.prank(principal);
            vm.expectRevert(ICrestVault.UnknownChild.selector);
            vault.fundChild(f, 1, "");
            vm.prank(buyer);
            vm.expectRevert(ICrestVault.UnknownChild.selector);
            vault.fundChild(f, 1, "");
            vm.prank(principal);
            vm.expectRevert(ICrestVault.UnknownChild.selector);
            vault.takeBackFromChild(f, 0, "");
            vm.prank(f);
            vm.expectRevert(ICrestFactory.NotAVault.selector);
            factory.createChild(attacker, ROOT, 0);
        }
        assertFalse(vault.authorityOver(attacker, agentGrant));
        assertFalse(vault.isAbove(attacker, agentGrant));
        assertFalse(vault.signsFor(attacker, agentGrant));
        vm.prank(attacker);
        vm.expectRevert(ICrestAllowList.NotAuthorized.selector);
        allowList.set(vault, agentGrant, CP, true, "");
        vm.prank(attacker);
        vm.expectRevert(ICrestAllowList.NotAuthorized.selector);
        allowList.set(fake, ROOT, CP, true, "");
        assertEq(fake.FEE_BPS(), vault.FEE_BPS(), "the same code, the same fee");

        // It pays through the real vault's module, with its own money only.
        usdc.mint(address(fake), 3 * HOLD);
        ICrestVault.Grant memory agentBefore = vault.getGrant(agentGrant);
        ICrestVault.Grant memory rootBefore = vault.getGrant(ROOT);
        uint256 realBalance = usdc.balanceOf(address(vault));
        venue.pay(fake, attacker, HOLD, CP, "n1");
        assertEq(usdc.balanceOf(address(fake)), 2 * HOLD);
        assertEq(usdc.balanceOf(address(vault)), realBalance, "the real vault paid nothing");
        assertEq(keccak256(abi.encode(vault.getGrant(agentGrant))), keccak256(abi.encode(agentBefore)));
        assertEq(keccak256(abi.encode(vault.getGrant(ROOT))), keccak256(abi.encode(rootBefore)));
        assertEq(vault.getOpen("n1").module, address(0), "and holds no commitment for it");
        // No more than its own balance, whatever the real vault holds.
        vm.expectRevert();
        venue.pay(fake, attacker, 2 * HOLD + 1, CP, "n2");

        // It bound itself to the real path: a stop on the agent's grant stops it, and the real principal, who is
        // above the grant it named, sends its money to the real vault.
        vm.prank(principal);
        vault.setPaused(agentGrant, true, "");
        vm.expectRevert(abi.encodeWithSelector(ICrestVault.Paused.selector, agentGrant));
        venue.pay(fake, attacker, HOLD, CP, "n3");
        vm.prank(principal);
        fake.returnToParent(2 * HOLD, "");
        assertEq(usdc.balanceOf(address(vault)), realBalance + 2 * HOLD);
        assertEq(usdc.balanceOf(address(fake)), 0);
    }
}

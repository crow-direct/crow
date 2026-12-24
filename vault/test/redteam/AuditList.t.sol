// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {CrestAllowList} from "../../src/CrestAllowList.sol";
import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestAllowList} from "../../src/ICrestAllowList.sol";
import {ICrestList, ICrestVault} from "../../src/ICrestVault.sol";
import {CrestBase} from "../CrestBase.sol";
import {FixedList, LIST_YES, LongYesList, LoopList, RawAnswerList, StepModule, WritingList} from "./AuditMocks.sol";

/// Claims every key is above every grant.
contract ClaimsToBeAVault {
    function isAbove(address, uint256) external pure returns (bool) {
        return true;
    }
}

/// Audit preparation, part 3: merchant lists. The gas a list is given is tested with the fix for VA-11 (`ListGasDelegated.t.sol`).
///
/// The world: the top vault, the agent's child vault and the sub-agent's grandchild vault, with a cheap venue module.
/// Path of a payment from the grandchild, walking up: sub2's grant and the root in the grandchild, sub's grant and the
/// root in the child, the agent's grant and the root in the top vault.
contract AuditListTest is CrestBase {
    bytes32 internal constant CP = keccak256("a merchant");
    bytes32 internal constant OTHER = keccak256("another merchant");

    StepModule internal venue;
    CrestVault internal child;
    CrestVault internal grandchild;
    uint256 internal subInChild;
    uint256 internal sub2InGrandchild;
    address internal attacker;
    uint256 internal nonces;

    function setUp() public override {
        super.setUp();
        attacker = makeAddr("attacker");
        venue = new StepModule(address(usdc));
        vm.prank(principal);
        vault.setModule(address(venue), address(venue), "");
        // The agent's grant starts with no limits and no list.
        vm.prank(principal);
        vault.setCaps(agentGrant, _wide(), "");
        vm.startPrank(buyer);
        child = CrestVault(vault.createChild(agentGrant, 0, ""));
        subInChild = child.grant(ROOT, sub, _wide(), 0, "");
        vm.stopPrank();
        vm.startPrank(sub);
        grandchild = CrestVault(child.createChild(subInChild, 0, ""));
        sub2InGrandchild = grandchild.grant(ROOT, sub2, _wide(), 0, "");
        vm.stopPrank();
        usdc.mint(address(child), 100 * HOLD);
        usdc.mint(address(grandchild), 100 * HOLD);
    }

    function _setList(CrestVault v, uint256 id, address list) internal {
        ICrestVault.Caps memory c = v.getGrant(id).caps;
        c.list = list;
        vm.prank(principal);
        v.setCaps(id, c, "");
    }

    function _nonce() internal returns (bytes32) {
        return keccak256(abi.encode("audit list nonce", nonces++));
    }

    function _refused(uint256 id) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(ICrestVault.CounterpartyNotAllowed.selector, id);
    }

    /// The agent pays `CP` from the top vault: refused by its own grant's list, or lands.
    function _agentPays(bool lands) internal {
        if (!lands) vm.expectRevert(_refused(agentGrant));
        venue.pay(vault, buyer, 1_000, CP, _nonce());
    }

    // 1. How the vault asks, and what counts as a yes

    /// HOLDS. The vault asks `allows(vault, grant, counterparty)` with a static call and exactly 30,000 gas, once for
    /// each grant on the path that names a list, each about its own vault and grant.
    function test_holds_theVaultAsksEachList_aboutItsOwnVaultAndGrant_with30000Gas() public {
        FixedList a = new FixedList(true, 0);
        FixedList b = new FixedList(true, 0);
        FixedList c = new FixedList(true, 0);
        _setList(grandchild, sub2InGrandchild, address(a));
        _setList(child, ROOT, address(b));
        _setList(vault, agentGrant, address(c));
        vm.expectCall(
            address(a), 0, 30_000, abi.encodeCall(ICrestList.allows, (address(grandchild), sub2InGrandchild, CP)), 1
        );
        vm.expectCall(address(b), 0, 30_000, abi.encodeCall(ICrestList.allows, (address(child), ROOT, CP)), 1);
        vm.expectCall(address(c), 0, 30_000, abi.encodeCall(ICrestList.allows, (address(vault), agentGrant, CP)), 1);
        venue.pay(grandchild, sub2, 1_000, CP, _nonce());
    }

    /// HOLDS. Only 32 bytes equal to the selector, left-aligned, are a yes. Every other answer of any length, and
    /// every revert whatever it carries, is a no.
    function testFuzz_holds_onlyTheExactSelectorIsAYes(bytes calldata answer, bool reverts) public {
        RawAnswerList list = new RawAnswerList();
        list.set(answer, reverts);
        _setList(vault, agentGrant, address(list));
        _agentPays(!reverts && answer.length == 32 && bytes32(answer) == bytes32(LIST_YES));
    }

    function test_holds_onlyTheExactSelectorIsAYes_theNearMisses() public {
        RawAnswerList list = new RawAnswerList();
        _setList(vault, agentGrant, address(list));
        bytes32 yes = bytes32(LIST_YES);
        bytes[11] memory noes = [
            bytes(""),
            abi.encodePacked(LIST_YES),
            abi.encodePacked(bytes31(yes)),
            abi.encodePacked(yes, bytes1(0)),
            abi.encodePacked(yes, yes),
            abi.encode(true),
            abi.encode(uint256(uint32(LIST_YES))),
            abi.encodePacked(yes | bytes32(uint256(1))),
            abi.encodePacked(yes | bytes32(uint256(1) << 216)),
            abi.encodePacked(bytes32(ICrestVault.isValidSignature.selector)),
            abi.encodePacked(yes, bytes32(0), bytes32(0))
        ];
        for (uint256 i; i < noes.length; ++i) {
            list.set(noes[i], false);
            _agentPays(false);
        }
        list.set(abi.encodePacked(yes), true);
        _agentPays(false);
        // A yes followed by 4,064 more bytes: the vault reads the length, copies 32 bytes, and says no.
        _setList(vault, agentGrant, address(new LongYesList()));
        _agentPays(false);
        _setList(vault, agentGrant, address(list));
        list.set(abi.encodePacked(yes), false);
        _agentPays(true);
    }

    /// HOLDS. A list that writes is stopped by the static call; a list that loops runs out of its 30,000 and costs the
    /// payment little more; an address with no code, a key's address, every precompile, and contracts that are not
    /// lists (the vault itself, its token, its factory, the default list's own interface aside) are each a no.
    function test_holds_aWriteALoopNoCodeAPrecompileOrAnotherContract_isANo() public {
        WritingList writes = new WritingList();
        _setList(vault, agentGrant, address(writes));
        _agentPays(false);
        assertEq(writes.asked(), 0);

        _setList(vault, agentGrant, address(new LoopList()));
        bytes32 n = _nonce();
        uint256 g0 = gasleft();
        (bool ok,) = address(venue).call(abi.encodeCall(StepModule.pay, (vault, buyer, 1_000, CP, n)));
        assertFalse(ok);
        assertLt(g0 - gasleft(), 120_000, "a looping list costs its allowance and no more");

        address[5] memory others = [makeAddr("no code"), sub, address(vault), address(usdc), address(factory)];
        for (uint256 i; i < others.length; ++i) {
            _setList(vault, agentGrant, others[i]);
            _agentPays(false);
        }
        for (uint160 p = 1; p <= 0x11; ++p) {
            _setList(vault, agentGrant, address(p));
            _agentPays(false);
        }
        _setList(vault, agentGrant, address(new FixedList(true, 0)));
        _agentPays(true);
    }

    // 2. Every list on the path, in the paying vault and its ancestors

    /// HOLDS. Six grants in three vaults, each with no list or a list that says yes or no. A payment from the
    /// grandchild lands only when every list on the path says yes, and a refusal names the first grant, walking up,
    /// whose list said no.
    function testFuzz_holds_everyListOnThePathMustSayYes_inThreeVaults(uint8 present, uint8 yes) public {
        CrestVault[6] memory vaults = [grandchild, grandchild, child, child, vault, vault];
        uint256[6] memory ids = [sub2InGrandchild, ROOT, subInChild, ROOT, agentGrant, ROOT];
        address yesList = address(new FixedList(true, 0));
        address noList = address(new FixedList(false, OTHER));
        bool lands = true;
        uint256 firstRefusal;
        for (uint256 i; i < 6; ++i) {
            bool has = (present >> i) & 1 == 1;
            bool says = (yes >> i) & 1 == 1;
            _setList(vaults[i], ids[i], has ? (says ? yesList : noList) : address(0));
            if (has && !says && lands) {
                lands = false;
                firstRefusal = ids[i];
            }
        }
        if (!lands) vm.expectRevert(_refused(firstRefusal));
        venue.pay(grandchild, sub2, 1_000, CP, _nonce());
        // The dry run agrees with the payment.
        if (!lands) vm.expectRevert(_refused(firstRefusal));
        grandchild.checkPath(sub2InGrandchild, 1_000, CP);
        // A counterparty every list allows always lands.
        for (uint256 i; i < 6; ++i) {
            if (vaults[i].getGrant(ids[i]).caps.list == noList) _setList(vaults[i], ids[i], yesList);
        }
        venue.pay(grandchild, sub2, 1_000, CP, _nonce());
    }

    /// HOLDS. A looser list below never widens a stricter one above: the child's and the grandchild's lists allow a
    /// merchant that the agent's list in the top vault refuses, and no payment to it lands from either.
    function test_holds_aListBelowNeverWidensAListAbove() public {
        _setList(vault, agentGrant, address(new FixedList(false, CP)));
        address any = address(new FixedList(true, 0));
        _setList(child, subInChild, any);
        _setList(grandchild, sub2InGrandchild, any);
        vm.expectRevert(_refused(agentGrant));
        venue.pay(child, sub, 1_000, OTHER, _nonce());
        vm.expectRevert(_refused(agentGrant));
        venue.pay(grandchild, sub2, 1_000, OTHER, _nonce());
        venue.pay(child, sub, 1_000, CP, _nonce());
        venue.pay(grandchild, sub2, 1_000, CP, _nonce());
    }

    // 3. Who writes an entry of the default list

    function _canSet(address who, CrestVault v, uint256 id) internal returns (bool ok) {
        bytes32 cp = keccak256(abi.encode("entry", who, address(v), id));
        vm.prank(who);
        try allowList.set(v, id, cp, true, "") {
            ok = true;
            assertTrue(allowList.allowed(address(v), id, cp));
            assertEq(allowList.allows(address(v), id, cp), LIST_YES);
        } catch (bytes memory err) {
            assertEq(bytes4(err), ICrestAllowList.NotAuthorized.selector);
            assertFalse(allowList.allowed(address(v), id, cp));
            assertEq(allowList.allows(address(v), id, cp), bytes4(0));
        }
    }

    /// HOLDS. An entry is written only by authority strictly above the grant it belongs to: never by the grant's own
    /// controller, a key below it or beside it, a stranger, a proposed principal, or a child vault's principal for
    /// the child's root.
    function test_holds_onlyAuthorityStrictlyAboveAGrant_writesItsEntries() public {
        vm.prank(buyer);
        uint256 subGrant = vault.grant(agentGrant, sub, _wide(), 0, "");
        vm.prank(sub);
        uint256 sub2Grant = vault.grant(subGrant, sub2, _wide(), 0, "");
        address sibling = makeAddr("a sibling agent");
        vm.prank(principal);
        uint256 siblingGrant = vault.grant(ROOT, sibling, _wide(), 0, "");
        vm.prank(principal);
        vault.proposePrincipal(attacker, "");

        // The top vault: the root, the agent, the sub-agent, the sub-sub-agent, the sibling.
        address[6] memory who = [principal, buyer, sub, sub2, sibling, attacker];
        uint256[5] memory ids = [ROOT, agentGrant, subGrant, sub2Grant, siblingGrant];
        bool[6][5] memory may = [
            [true, false, false, false, false, false],
            [true, false, false, false, false, false],
            [true, true, false, false, false, false],
            [true, true, true, false, false, false],
            [true, false, false, false, false, false]
        ];
        for (uint256 g; g < 5; ++g) {
            for (uint256 w; w < 6; ++w) {
                assertEq(_canSet(who[w], vault, ids[g]), may[g][w], "top vault");
                assertEq(vault.isAbove(who[w], ids[g]), may[g][w]);
            }
        }

        // The child vault (principal: the agent; its root extends the agent's grant) and sub's grant in it.
        assertTrue(_canSet(principal, child, ROOT));
        assertFalse(_canSet(buyer, child, ROOT), "the child's principal does not write its own root's entries");
        assertFalse(_canSet(sub, child, ROOT));
        assertFalse(_canSet(attacker, child, ROOT));
        assertTrue(_canSet(principal, child, subInChild));
        assertTrue(_canSet(buyer, child, subInChild), "it is above the grants it made in the child");
        assertFalse(_canSet(sub, child, subInChild));
        assertFalse(_canSet(sibling, child, subInChild));

        // The grandchild vault (principal: sub).
        assertTrue(_canSet(principal, grandchild, ROOT));
        assertTrue(_canSet(buyer, grandchild, ROOT), "the agent is above sub's grant, which the grandchild extends");
        assertFalse(_canSet(sub, grandchild, ROOT));
        assertTrue(_canSet(sub, grandchild, sub2InGrandchild));
        assertFalse(_canSet(sub2, grandchild, sub2InGrandchild));
    }

    /// HOLDS. For a grant that does not exist, only the top principal writes in a top vault; in a child vault, only
    /// those above the child's parent grant in the vaults above. The child's own principal does not.
    function test_holds_aGrantThatDoesNotExist_isWrittenOnlyFromAbove() public {
        uint256 none = uint256(keccak256("no such grant"));
        assertTrue(_canSet(principal, vault, none));
        assertFalse(_canSet(buyer, vault, none));
        assertFalse(_canSet(attacker, vault, none));
        assertTrue(_canSet(principal, child, none));
        assertFalse(_canSet(buyer, child, none), "the child's principal");
        assertFalse(_canSet(sub, child, none));
        assertTrue(_canSet(principal, grandchild, none));
        assertTrue(_canSet(buyer, grandchild, none), "above the grandchild's parent grant");
        assertFalse(_canSet(sub, grandchild, none), "the grandchild's principal");
    }

    /// HOLDS. Authority that ends, ends for the list too: a closed agent, a regranted key's old grant, and a
    /// principal that handed the vault over write nothing; an unlisting by current authority binds the next payment.
    function test_holds_aClosedAgentAndAPreviousPrincipal_writeNothing_andAnUnlistingBinds() public {
        vm.prank(buyer);
        uint256 subGrant = vault.grant(agentGrant, sub, _caps(HOLD, HOLD, HOLD, 5, true, false), 0, "");
        vm.prank(buyer);
        allowList.set(vault, subGrant, CP, true, "");
        venue.pay(vault, sub, 1_000, CP, _nonce());

        vm.prank(buyer);
        allowList.set(vault, subGrant, CP, false, "");
        vm.expectRevert(_refused(subGrant));
        venue.pay(vault, sub, 1_000, CP, _nonce());

        vm.prank(principal);
        vault.close(agentGrant, "");
        assertFalse(_canSet(buyer, vault, subGrant), "a closed agent");

        vm.prank(principal);
        vault.proposePrincipal(attacker, "");
        vm.prank(attacker);
        vault.acceptPrincipal("");
        assertFalse(_canSet(principal, vault, subGrant), "the previous principal");
        assertFalse(_canSet(principal, vault, ROOT));
        assertTrue(_canSet(attacker, vault, subGrant), "the principal now");
    }

    /// HOLDS. The default list keeps each vault's entries apart: a contract that claims to be a vault writes only
    /// under its own address, and an entry of one vault or grant never answers for another.
    function test_holds_aContractThatClaimsToBeAVault_writesOnlyItsOwnEntries() public {
        ICrestVault liar = ICrestVault(address(new ClaimsToBeAVault()));
        vm.prank(attacker);
        allowList.set(liar, agentGrant, CP, true, "");
        assertEq(allowList.allows(address(liar), agentGrant, CP), LIST_YES);
        assertEq(allowList.allows(address(vault), agentGrant, CP), bytes4(0));
        assertEq(allowList.allows(address(child), agentGrant, CP), bytes4(0));

        _setList(vault, agentGrant, address(allowList));
        _agentPays(false);
        vm.prank(principal);
        allowList.set(vault, agentGrant, CP, true, "");
        assertEq(allowList.allows(address(vault), agentGrant, OTHER), bytes4(0), "one counterparty");
        assertEq(allowList.allows(address(vault), ROOT, CP), bytes4(0), "one grant");
        _agentPays(true);
        // A vault address that has no code yet cannot be written for in advance.
        address future = factory.addressOf(attacker, address(usdc), "later");
        vm.prank(attacker);
        vm.expectRevert();
        allowList.set(ICrestVault(future), ROOT, CP, true, "");
    }

    // 4. An account with delegated code (EIP-7702) as a list

    /// As the code behaves (known limit K-11, and design section 15, answer 5). "An address with no code is a no"
    /// holds only while the address has none. A key's address gains code when its key signs a delegation, and loses
    /// or changes it the same way, with no transaction to the vault: the list then answers as that code does, and
    /// a delegation that leads to no code, to a precompile or to another delegated account is a no again. Whoever
    /// holds that key decides, always within every limit and list above.
    function test_observe_K11_aKeysAddressAsAList_isANoUntilItsKeyDelegates_thenAnswersAsTheCodeDoes() public {
        uint256 pk = 0x7702;
        address key = vm.addr(pk);
        _setList(vault, agentGrant, key);
        _agentPays(false);

        address anyList = address(new FixedList(true, 0));
        _delegate(key, anyList);
        assertEq(key.code.length, 23, "a delegation designator, not the list's code");
        _agentPays(true);

        _delegate(key, address(new FixedList(false, OTHER)));
        _agentPays(false);
        _delegate(key, makeAddr("an address with no code"));
        _agentPays(false);
        _delegate(key, address(2));
        _agentPays(false);
        address second = vm.addr(0x7703);
        _delegate(second, anyList);
        _delegate(key, second);
        _agentPays(false);
        vm.etch(key, "");
        _agentPays(false);

        // Still inside the lists above: the root's list refuses, whatever the key's code says.
        _delegate(key, anyList);
        _setList(vault, ROOT, address(new FixedList(false, OTHER)));
        vm.expectRevert(_refused(ROOT));
        venue.pay(vault, buyer, 1_000, CP, _nonce());
    }

    /// Writes the EIP-7702 delegation designator for `to` at `account`, as a delegation its key signed would.
    function _delegate(address account, address to) internal {
        vm.etch(account, abi.encodePacked(hex"ef0100", to));
    }
}

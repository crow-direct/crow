// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";

import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";

contract RoleAndOutcomeWords {
    function roleHash(uint8 role) external pure returns (bytes32) {
        return H.roleHash(role);
    }

    function outcomeHash(uint8 outcome) external pure returns (bytes32) {
        return H.outcomeHash(outcome);
    }
}

contract UnknownRoleOrOutcomeTest is Test {
    RoleAndOutcomeWords internal words;

    function setUp() public {
        words = new RoleAndOutcomeWords();
    }

    function _refused(bytes memory call_, bytes32 oldWord, string memory what) internal view {
        (bool ok, bytes memory ret) = address(words).staticcall(call_);
        if (ok) {
            assertTrue(abi.decode(ret, (bytes32)) != oldWord, string.concat(what, " hashes as the catch-all word"));
        }
        assertFalse(ok, string.concat(what, " has a hash"));
        assertEq(ret.length, 0, string.concat(what, " reverts with data"));
    }

    function test_eachKnownRoleAndOutcomeHashesItsSignedWord() public view {
        assertEq(words.roleHash(H.ROLE_PRIMARY), keccak256("primary"));
        assertEq(words.roleHash(H.ROLE_FALLBACK), keccak256("fallback"));
        assertEq(words.roleHash(H.ROLE_APPEAL), keccak256("appeal"));
        assertEq(words.outcomeHash(H.OUTCOME_ACCEPT), keccak256("accept"));
        assertEq(words.outcomeHash(H.OUTCOME_REJECT), keccak256("reject"));
        assertEq(words.outcomeHash(H.OUTCOME_ESCALATE), keccak256("escalate"));
        assertEq(words.outcomeHash(H.OUTCOME_CURE), keccak256("cure"));
    }

    function test_role3HasNoHash() public view {
        _refused(abi.encodeCall(words.roleHash, (3)), keccak256("appeal"), "role 3");
    }

    function test_outcome4HasNoHash() public view {
        _refused(abi.encodeCall(words.outcomeHash, (4)), keccak256("escalate"), "outcome 4");
    }

    function testFuzz_noUnknownRoleHasAHash(uint8 role) public view {
        role = uint8(bound(role, 3, 255));
        _refused(abi.encodeCall(words.roleHash, (role)), keccak256("appeal"), "an unknown role");
    }

    function testFuzz_noUnknownOutcomeHasAHash(uint8 outcome) public view {
        outcome = uint8(bound(outcome, 4, 255));
        _refused(abi.encodeCall(words.outcomeHash, (outcome)), keccak256("escalate"), "an unknown outcome");
    }
}

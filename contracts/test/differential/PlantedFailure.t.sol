// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";

contract PlantedFailureTest is Test {
    function test_plantedFailure_theCheckMustFailOnThis() public pure {
        revert("planted failure: the check must fail on this");
    }
}

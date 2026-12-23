// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {HoldbackRules} from "../../src/HoldbackRules.sol";
import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {IHoldbackBeacon} from "../../src/IHoldbackBeacon.sol";
import {DrandQuicknetBeacon} from "../../src/DrandQuicknetBeacon.sol";
import {Base} from "./Base.sol";

contract OneWordBeacon {
    uint256 internal immutable WORD;

    constructor(uint256 word) {
        WORD = word;
    }

    fallback() external {
        uint256 word = WORD;
        assembly {
            mstore(0, word)
            return(0, 32)
        }
    }
}

contract TwoWordBeacon {
    fallback() external {
        assembly {
            mstore(0, 1)
            mstore(32, 0)
            return(0, 64)
        }
    }
}

contract BeaconProbeStrictTest is Base {
    function deploy(IHoldbackBeacon b) external returns (address) {
        return address(new HoldbackRules(escrow, address(collector3009), MARGIN, b, address(usdc), 0));
    }

    function _refused(address beacon, string memory what) internal {
        (bool ok, bytes memory ret) = address(this).call(abi.encodeCall(this.deploy, (IHoldbackBeacon(beacon))));
        assertFalse(ok, string.concat("the rules contract deploys with ", what));
        assertEq(ret, abi.encodeWithSelector(IHoldbackRules.BadBeacon.selector), what);
    }

    function _deploys(address beacon, string memory what) internal {
        (bool ok,) = address(this).call(abi.encodeCall(this.deploy, (IHoldbackBeacon(beacon))));
        assertTrue(ok, string.concat("the rules contract refuses ", what));
    }

    function test_thePrecompilesThatAnswerAnyCall_areRefused() public {
        for (uint160 a = 2; a <= 4; a++) {
            assertEq(address(a).code.length, 0, "a precompile has no contract code");
            (bool ok, bytes memory out) =
                address(a).staticcall(abi.encodeCall(IHoldbackBeacon.roundAt, (block.timestamp)));
            assertTrue(ok && out.length >= 32, "the precompile answers the probe's call");
        }
        _refused(address(2), "the SHA-256 precompile as its beacon");
        _refused(address(3), "the RIPEMD-160 precompile as its beacon");
        _refused(address(4), "the identity precompile as its beacon");
    }

    function test_aBeaconThatAnswersTheLargestUint64_isRefused() public {
        _refused(address(new OneWordBeacon(type(uint64).max)), "a beacon whose round is the largest uint64");
    }

    function test_aBeaconThatAnswersAWordAboveUint64_isRefused() public {
        _refused(address(new OneWordBeacon(2 ** 64)), "a beacon whose round is 2**64");
        _refused(address(new OneWordBeacon(type(uint256).max)), "a beacon whose round is the largest word");
    }

    function test_aBeaconThatAnswersMoreThanOneWord_isRefused() public {
        _refused(address(new TwoWordBeacon()), "a beacon that answers 64 bytes");
    }

    function test_aBeaconOneBelowTheLargestUint64_stillDeploys() public {
        _deploys(address(new OneWordBeacon(type(uint64).max - 1)), "a beacon whose round is the largest uint64 less 1");
    }

    function test_theSimBeaconAndTheDrandBeacon_stillDeploy() public {
        _deploys(address(sim), "the sim beacon");
        _deploys(address(new DrandQuicknetBeacon(250_000)), "the drand quicknet beacon");
    }
}

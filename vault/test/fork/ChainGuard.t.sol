// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {HoldbackRules} from "holdback/HoldbackRules.sol";

import {Deploy} from "../../script/Deploy.s.sol";

/// Which chain the deploy script deploys to. Forge simulates a script with `block.chainid` 31337 from foundry.toml
/// whatever the RPC, and signs for the chain the RPC answers, so the script asks the RPC. Each suite runs only when
/// its RPC variable is set; skipped otherwise, as in CI. No suite sets an environment variable another one reads.
abstract contract ChainGuardBase is Test {
    function _forkOrSkip(string memory variable) internal {
        string memory url = vm.envOr(variable, string(""));
        if (bytes(url).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(url);
        vm.chainId(31_337);
    }
}

/// `CREST_CHAIN1_URL`: an RPC that answers chain ID 1, as mainnet does (`anvil --chain-id 1` stands in). Every public
/// path refuses before anything is sent, a direct `deploy` with the rules contract of a test chain included.
contract DeployOnChainOneTest is ChainGuardBase {
    function setUp() public {
        _forkOrSkip("CREST_CHAIN1_URL");
    }

    function test_attack_everyPathAgainstChainOne_refused() public {
        Deploy script = new Deploy();
        vm.expectRevert(abi.encodeWithSelector(Deploy.NotATestNetwork.selector, 1));
        script.run();
        vm.expectRevert(abi.encodeWithSelector(Deploy.NotATestNetwork.selector, 1));
        script.deploy(HoldbackRules(makeAddr("a test chain's rules contract")));
        vm.expectRevert(abi.encodeWithSelector(Deploy.NotATestNetwork.selector, 1));
        script.verify();
    }
}

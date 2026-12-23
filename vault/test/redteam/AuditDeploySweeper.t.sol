// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Deploy} from "../../script/Deploy.s.sol";
import {CrestFactory} from "../../src/CrestFactory.sol";
import {CrestFeeSweeper} from "../../src/CrestFeeSweeper.sol";
import {CrestVault} from "../../src/CrestVault.sol";
import {CrestBase} from "../CrestBase.sol";
import {FeeDeployHarness} from "../review/Fee.t.sol";
import {StepModule} from "./AuditMocks.sol";

/// Audit preparation, part 1, beside the contracts: the deploy script's check that a fee's sweeper is a contract.
contract AuditDeploySweeperTest is CrestBase {
    /// As the script behaves (Info). Design section 14: "The deploy script refuses a non-zero rate unless the sweeper
    /// is a contract", and a fee whose sweeper names no destination. A key's address with delegated code (EIP-7702)
    /// passes both checks: it has 23 bytes of code and answers `DESTINATION()` through the code it points at. Fees
    /// collected by vaults of that factory then sit at an address whose key moves them directly.
    function test_observe_VA13_theDeployScriptsSweeperCheck_acceptsAKeysAddressWithDelegatedCode() public {
        FeeDeployHarness script = new FeeDeployHarness();
        script.set(31_337, rules);
        CrestFeeSweeper real = new CrestFeeSweeper(makeAddr("fee destination"));
        address key = vm.addr(0x5EE9);
        script.setFee(100, key);
        vm.expectRevert(abi.encodeWithSelector(Deploy.CheckFailed.selector, "a fee needs a sweeper contract"));
        script.run();

        vm.etch(key, abi.encodePacked(hex"ef0100", address(real)));
        (CrestFactory f,) = script.run();
        assertEq(CrestVault(f.IMPLEMENTATION()).FEE_SWEEPER(), key, "the factory's sweeper is a key's address");

        CrestVault v = CrestVault(f.create(principal, address(usdc), 0));
        StepModule venue = new StepModule(address(usdc));
        vm.startPrank(principal);
        v.setModule(address(venue), address(venue), "");
        v.grant(ROOT, buyer, _wide(), 0, "");
        vm.stopPrank();
        usdc.mint(address(v), 1_000_000);
        venue.pay(v, buyer, 100_000, keccak256("a merchant"), "n");
        assertEq(v.collectFee(), 1_000);
        assertEq(usdc.balanceOf(key), 1_000);
        address elsewhere = makeAddr("not the destination");
        vm.prank(key);
        usdc.transfer(elsewhere, 1_000);
        assertEq(usdc.balanceOf(elsewhere), 1_000, "the key spent the fee without the sweeper's code");
    }
}

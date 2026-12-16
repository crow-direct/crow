// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {AuthCaptureEscrow} from "commerce-payments/AuthCaptureEscrow.sol";
import {MockERC3009Token} from "commerce-payments-test/mocks/MockERC3009Token.sol";
import {SimBeacon} from "holdback-script/SimBeacon.sol";
import {TestUSDC} from "holdback-script/TestUSDC.sol";
import {HoldbackRules} from "holdback/HoldbackRules.sol";
import {IHoldbackRules} from "holdback/IHoldbackRules.sol";
import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {Deploy} from "../../script/Deploy.s.sol";
import {CrestFactory} from "../../src/CrestFactory.sol";
import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestVault} from "../../src/ICrestVault.sol";
import {HoldbackModule} from "../../src/modules/holdback/HoldbackModule.sol";
import {VaultBuyerBase} from "../VaultBuyerBase.sol";

/// The deploy script against the fork's own chain ID, with the rules contract the test names in place of the record's
/// while the record does not exist yet.
contract DeployOnFork is Deploy {
    HoldbackRules internal immutable NAMED;

    constructor(HoldbackRules rules_) {
        NAMED = rules_;
    }

    function rulesFor(uint256) public view override returns (HoldbackRules) {
        return NAMED;
    }
}

/// A fork of Base Sepolia. The rules contract is the one in `contracts/deployments/base-sepolia.json`; until that
/// deploy, a stand-in: this checkout's 0.9 rules over Coinbase's escrow and ERC-3009 collector already on the chain,
/// Crow's test token and a local beacon. Runs only when `CREST_FORK_URL` names a Base Sepolia RPC; skipped otherwise.
abstract contract BaseSepoliaWorld is VaultBuyerBase {
    string internal constant RECORD = "../contracts/deployments/base-sepolia.json";
    AuthCaptureEscrow internal constant COINBASE_ESCROW = AuthCaptureEscrow(0xf96815976523E00e65Be8f34cA5e64b4f41EB19c);
    address internal constant COINBASE_COLLECTOR = 0x8612dfdc421f80336cd14E8EF9cb1E765dB5ab88;

    bool internal forked;

    function setUp() public virtual override {
        string memory url = vm.envOr("CREST_FORK_URL", string(""));
        if (bytes(url).length == 0) {
            vm.skip(true);
            return;
        }
        forked = true;
        uint256 at = vm.envOr("CREST_FORK_BLOCK", uint256(0));
        if (at == 0) vm.createSelectFork(url);
        else vm.createSelectFork(url, at);
        uint256 forkTime = vm.getBlockTimestamp();
        super.setUp();
        vm.warp(forkTime);
        address[5] memory keys = [buyer, seller, adjudicator, fallbackAdj, appealAdj];
        for (uint256 i; i < keys.length; ++i) {
            vm.etch(keys[i], "");
        }
        if (vm.exists(RECORD)) {
            string memory record = vm.readFile(RECORD);
            rules = HoldbackRules(vm.parseJsonAddress(record, ".rules"));
            usdc = MockERC3009Token(vm.parseJsonAddress(record, ".token.address"));
        } else {
            usdc = MockERC3009Token(address(new TestUSDC()));
            rules = new HoldbackRules(
                COINBASE_ESCROW, COINBASE_COLLECTOR, 1 days, new SimBeacon(SIM_SEED), address(usdc), 29
            );
        }
        escrow = AuthCaptureEscrow(rules.ESCROW());
        // After the stand-in: its local beacon deploys on chain ID 31337 only.
        vm.chainId(84_532);
    }
}

contract BaseSepoliaForkTest is BaseSepoliaWorld {
    function setUp() public override {
        super.setUp();
        if (!forked) return;
        (factory, module) = new DeployOnFork(rules).deploy(rules);
        vault = CrestVault(factory.create(principal, address(usdc), bytes32("base sepolia fork")));
        vm.startPrank(principal);
        vault.setModule(address(module), module.payee(), "");
        agentGrant = vault.grant(ROOT, buyer, _caps(HOLD, 3 * HOLD, type(uint128).max, 2, true, true), 0, "");
        allowList.set(vault, agentGrant, _merchant(), true, "");
        vm.stopPrank();
        usdc.mint(address(vault), 2 * HOLD);
    }

    function test_onBaseSepolia_insideTheCaps_fundsAndReleases() public {
        H.Terms memory t = _bterms(vault);
        uint256 sellerBefore = usdc.balanceOf(seller);
        bytes32 id = _fundAs(t, BUYER_PK);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held));
        assertEq(usdc.balanceOf(address(vault)), HOLD);
        _release(t, id);
        assertEq(usdc.balanceOf(seller) - sellerBefore, PRICE);
    }

    function test_onBaseSepolia_aboveThePerSpendCap_refused() public {
        H.Terms memory t = _bterms(vault);
        t.price = PRICE + 1;
        _expectFundRefused(
            t, _agreeAs(t, BUYER_PK), abi.encodeWithSelector(ICrestVault.OverPerSpend.selector, agentGrant)
        );
        assertEq(usdc.balanceOf(address(vault)), 2 * HOLD);
    }

    function test_onBaseSepolia_aRejectWithGrace_refundsTheVault_andTheOwnerWithdraws() public {
        H.Terms memory t = _bterms(vault);
        t.timing.rejectGraceSec = 1 hours;
        bytes32 id = _fundAs(t, BUYER_PK);
        _deliverTo(t, id);
        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        rules.triggerRefund(t);
        module.close(t);
        assertEq(usdc.balanceOf(address(vault)), 2 * HOLD - FEE);
        vm.prank(principal);
        vault.withdraw(principal, 2 * HOLD - FEE, "");
        assertEq(usdc.balanceOf(address(vault)), 0);
    }
}

/// The script as forge runs it: `run` deploys, a rerun deploys nothing, `verify` records the chain the RPC answers.
contract DeployOnBaseSepoliaTest is BaseSepoliaWorld {
    function test_onBaseSepolia_runDeploys_rerunIsANoop_andVerifyRecordsIt() public {
        string memory path = "deployments/rehearsal-84532.json";
        vm.setEnv("CREST_RECORD", path);
        Deploy script = new DeployOnFork(rules);
        (factory, module) = script.run();
        (CrestFactory factory2, HoldbackModule module2) = script.run();
        assertEq(address(factory2), address(factory));
        assertEq(address(module2), address(module));
        script.verify();
        string memory json = vm.readFile(path);
        assertEq(vm.parseJsonUint(json, ".chainId"), 84_532);
        assertEq(vm.parseJsonAddress(json, ".rules"), address(rules));
        assertEq(vm.parseJsonAddress(json, ".holdbackModule"), address(module));
        vm.removeFile(path);
    }
}

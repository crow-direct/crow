// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {HoldbackRules} from "../../src/HoldbackRules.sol";
import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {DrandQuicknetBeacon} from "../../src/DrandQuicknetBeacon.sol";
import {Base} from "../unit/Base.sol";

contract ReviewBeaconUseTest is Base {
    DrandQuicknetBeacon internal drand;

    uint64 internal constant FALLBACK_ROUND = 32_456_489;
    bytes internal constant FALLBACK_SIG =
        hex"80e0f0939fbf00616f0b7c6c72f49ac3830e71a9de74caf893d8e2ab87e09cf4c4c25e22ade438341af31e5b8e8ef19a";
    bytes32 internal constant FALLBACK_RAND = 0xef651f11574106af1fa2a82281a0f2035ade32ab6436a38aadefb87c44d45c42;
    uint256 internal constant FALLBACK_ROUND_TIME = 1_790_172_831;

    function setUp() public override {
        super.setUp();
        drand = new DrandQuicknetBeacon(250_000);
        rules = new HoldbackRules(escrow, address(collector3009), MARGIN, drand, address(usdc), DRAND_MARGIN);
    }

    function _fallbackDecision(H.Terms memory t, bytes32 id, uint8 outcome)
        internal
        view
        returns (H.Decision memory m)
    {
        m = _decision(H.ROLE_FALLBACK, outcome);
        m.beaconSourceHash = keccak256("drand-quicknet");
        m.beaconRound = FALLBACK_ROUND;
        m.beaconValue = sha256(FALLBACK_SIG);
        m.beaconSignature = FALLBACK_SIG;
        m.seed = hx.panelSeed(id, H.ROLE_FALLBACK, m.attempt, m.beaconValue);
        m = _signDecision(t, id, m, fallbackAdj, FB_PK);
    }

    function test_issue_drd1_theBuyerChoosesTheEarlyAcceptOrTheFallback_afterTheFallbackSeedIsPublic() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        uint256 sellerBefore = usdc.balanceOf(seller);
        uint256 buyerBefore = usdc.balanceOf(buyer);

        vm.warp(FALLBACK_ROUND_TIME);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered));
        assertEq(drand.roundAt(uint256(t.timing.judgeBy) - 1 + rules.BEACON_MARGIN()) + 1, FALLBACK_ROUND);

        H.Decision memory late = _primary(t, id, H.OUTCOME_REJECT);
        vm.expectRevert(IHoldbackRules.DeadlinePassed.selector);
        rules.decide(t, late, _noDelivery(), "");

        bytes32 value = drand.beaconValue(FALLBACK_ROUND, FALLBACK_SIG);
        assertEq(value, FALLBACK_RAND);
        bytes32 fallbackSeed = hx.panelSeed(id, H.ROLE_FALLBACK, 1, value);
        assertTrue(fallbackSeed != bytes32(0));

        rules.earlyAccept(t, _early(t, id, BUYER_PK), _posted(), "", _buyerKey());
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
        assertEq(usdc.balanceOf(seller) - sellerBefore, PRICE, "the seller is paid in full");
        assertEq(usdc.balanceOf(buyer) - buyerBefore, FEE, "the fee returns to the buyer");
        assertEq(usdc.balanceOf(fallbackAdj), 0, "the fallback adjudicator is paid nothing");

        vm.expectRevert(abi.encodeWithSelector(IHoldbackRules.WrongStage.selector, IHoldbackRules.Stage.Released));
        rules.triggerFallback(t);
    }

    function test_issue_drd2_whereBlockTimeTrailsRealTime_theFallbackSeedIsProvableWhileThePrimaryStillDecides()
        public
    {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        vm.warp(uint256(t.timing.judgeBy) - 1);

        bytes32 value = drand.beaconValue(FALLBACK_ROUND, FALLBACK_SIG);
        bytes32 fallbackSeed = hx.panelSeed(id, H.ROLE_FALLBACK, 1, value);
        assertEq(fallbackSeed, hx.panelSeed(id, H.ROLE_FALLBACK, 1, FALLBACK_RAND));

        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded));
    }

    /// forge-config: default.evm_version = "cancun"
    function test_issue_drd3_onAChainWithoutEip2537_theBeaconAndTheRulesDeploy_andTheFallbackNeverDecides() public {
        (bool ok, bytes memory out) = address(0x0f).staticcall(new bytes(768));
        assertTrue(ok && out.length == 0, "this EVM has PAIRING_CHECK; the test needs one without it");

        assertEq(address(rules.BEACON()), address(drand));
        assertEq(drand.PAIRING_GAS(), 250_000);

        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        uint256 buyerAfterFunding = usdc.balanceOf(buyer);
        vm.warp(t.timing.judgeBy);
        rules.triggerFallback(t);
        vm.warp(FALLBACK_ROUND_TIME);

        H.Decision memory m = _fallbackDecision(t, id, H.OUTCOME_ACCEPT);
        vm.expectRevert(DrandQuicknetBeacon.InvalidSignature.selector);
        rules.decide(t, m, _posted(), "");

        vm.warp(t.timing.fallbackBy);
        rules.triggerDefault(t);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded));
        assertEq(usdc.balanceOf(buyer) - buyerAfterFunding, PRICE + FEE, "the whole hold returns to the buyer");
    }

    function test_onPrague_theSameFallbackDecisionSettles() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        vm.warp(t.timing.judgeBy);
        rules.triggerFallback(t);
        vm.warp(FALLBACK_ROUND_TIME);
        rules.decide(t, _fallbackDecision(t, id, H.OUTCOME_ACCEPT), _posted(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
    }
}

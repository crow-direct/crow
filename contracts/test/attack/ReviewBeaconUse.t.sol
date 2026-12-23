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
    address internal constant G1ADD = address(0x0b);
    address internal constant PAIRING_CHECK = address(0x0f);
    address internal constant MAP_FP_TO_G1 = address(0x10);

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

    function test_drd1_buyerChoosesEarlyAcceptOrFallback_afterTheFallbackSeedIsPublic() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory posted, H.KeyProof memory k) = _deliver(t, id);
        uint256 sellerBefore = usdc.balanceOf(seller);
        uint256 buyerBefore = usdc.balanceOf(buyer);

        vm.warp(FALLBACK_ROUND_TIME);
        assertEq(uint256(t.timing.judgeBy) + 31, FALLBACK_ROUND_TIME, "the round is published 31 s after judgeBy");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "nobody triggered the fallback");
        assertEq(
            drand.roundAt(uint256(t.timing.judgeBy) - 1 + rules.BEACON_MARGIN()) + 1,
            FALLBACK_ROUND,
            "the fallback's round"
        );

        H.Decision memory late = _primary(t, id, H.OUTCOME_REJECT);
        vm.expectRevert(IHoldbackRules.DeadlinePassed.selector);
        rules.decide(t, late, _noDelivery(), "");

        bytes32 value = drand.beaconValue(FALLBACK_ROUND, FALLBACK_SIG);
        assertEq(value, FALLBACK_RAND, "the fallback's beacon value is public and provable");
        bytes32 fallbackSeed = hx.panelSeed(id, H.ROLE_FALLBACK, 1, value);
        assertTrue(fallbackSeed != bytes32(0), "and so is its panel seed");

        rules.earlyAccept(t, _early(t, id, BUYER_PK), posted, "", k);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released), "the buyer's early accept still lands");
        assertEq(usdc.balanceOf(seller) - sellerBefore, PRICE, "the seller is paid in full");
        assertEq(usdc.balanceOf(buyer) - buyerBefore, FEE, "the fee returns to the buyer");
        assertEq(usdc.balanceOf(fallbackAdj), 0, "the fallback adjudicator is paid nothing");

        vm.expectRevert(abi.encodeWithSelector(IHoldbackRules.WrongStage.selector, IHoldbackRules.Stage.Released));
        rules.triggerFallback(t);
    }

    function test_drd2_blockTimeBehindRealTime_fallbackSeedProvableWhileThePrimaryStillDecides() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        vm.warp(uint256(t.timing.judgeBy) - 1);

        bytes32 value = drand.beaconValue(FALLBACK_ROUND, FALLBACK_SIG);
        bytes32 fallbackSeed = hx.panelSeed(id, H.ROLE_FALLBACK, 1, value);
        assertEq(
            fallbackSeed,
            hx.panelSeed(id, H.ROLE_FALLBACK, 1, FALLBACK_RAND),
            "the fallback's seed verifies one second before judgeBy"
        );

        rules.decide(t, _primary(t, id, H.OUTCOME_REJECT), _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded), "the primary still decides in that block");
    }

    function test_drd3_chainWithoutEip2537_beaconAndRulesDeploy_fallbackCanNeverDecide() public {
        vm.mockCall(G1ADD, bytes(""), bytes(""));
        vm.mockCall(PAIRING_CHECK, bytes(""), bytes(""));
        vm.mockCall(MAP_FP_TO_G1, bytes(""), bytes(""));
        (bool ok, bytes memory out) = PAIRING_CHECK.staticcall(new bytes(768));
        assertTrue(ok && out.length == 0, "the pairing address answers as an address with no code does");

        drand = new DrandQuicknetBeacon(250_000);
        rules = new HoldbackRules(escrow, address(collector3009), MARGIN, drand, address(usdc), DRAND_MARGIN);
        assertEq(address(rules.BEACON()), address(drand), "the rules contract deploys on the real beacon");
        assertEq(drand.PAIRING_GAS(), 250_000, "the beacon deploys");

        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        uint256 buyerAfterFunding = usdc.balanceOf(buyer);
        vm.warp(t.timing.judgeBy);
        rules.triggerFallback(t);
        vm.warp(FALLBACK_ROUND_TIME);

        H.Decision memory m = _fallbackDecision(t, id, H.OUTCOME_ACCEPT);
        vm.expectRevert(DrandQuicknetBeacon.InvalidSignature.selector);
        rules.decide(t, m, _noDelivery(), "");

        vm.warp(t.timing.fallbackBy);
        rules.triggerDefault(t);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded), "the default refund is all that is left");
        assertEq(usdc.balanceOf(buyer) - buyerAfterFunding, PRICE + FEE, "the whole hold returns to the buyer");
    }

    function test_drd3_control_onPrague_theSameFallbackDecisionSettles() public {
        (bool ok, bytes memory out) = PAIRING_CHECK.staticcall(new bytes(768));
        assertTrue(ok && out.length == 32, "this EVM has the pairing precompile");
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        vm.warp(t.timing.judgeBy);
        rules.triggerFallback(t);
        vm.warp(FALLBACK_ROUND_TIME);
        rules.decide(t, _fallbackDecision(t, id, H.OUTCOME_ACCEPT), _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released), "the same fallback decision settles");
    }
}

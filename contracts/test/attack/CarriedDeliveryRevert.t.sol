// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {Base} from "../unit/Base.sol";

/// @title Only an accept or a cure may carry the seller's delivery (D85; known issues OS-1 and OS-2)
/// @notice An outside scan's finding, group G1. A primary's decision publishes its seed in calldata. When a reject or
///         an escalation also carried the delivery, the seller could post another delivery first: the decision reverted,
///         and the seller, who now knew the panel and that it was not paid, had a second try. The rules now refuse the
///         carried path for both, so the delivery is on chain, and fixed, before the seed is public. An accept may
///         carry it, because it pays the seller. A cure may, because it has no seed.
contract CarriedDeliveryRevertTest is Base {
    function _primaryCure(H.Terms memory t, bytes32 id) internal view returns (H.Decision memory m) {
        (H.Delivery memory d,) = _delivery();
        m = _decision(H.ROLE_PRIMARY, H.OUTCOME_CURE);
        m.deliveryHash = hx.delivery(id, d);
        m.seed = bytes32(0);
        m.expiresAt = t.timing.deliverBy;
        m = _signDecision(t, id, m, adjudicator, ADJ_PK);
    }

    function _refusedInHeld(H.Terms memory t, bytes32 id, H.Decision memory m, string memory what) internal {
        (H.Delivery memory d,) = _delivery();
        bytes memory sig = _deliverySig(id, d, SELLER_PK);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, m, d, sig);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), what);
        assertEq(rules.deliveryHashOf(id), bytes32(0), what);
    }

    function test_attack_aRejectOrAnEscalationThatCarriesTheDelivery_isRefused() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _refusedInHeld(t, id, _primary(t, id, H.OUTCOME_REJECT), "reject");
        _refusedInHeld(t, id, _primary(t, id, H.OUTCOME_ESCALATE), "escalate");
    }

    function test_attack_noOtherRoleLandsACarriedDelivery_whateverItDecides() public {
        (H.Terms memory t, bytes32 id) = _funded();
        uint8[4] memory outcomes = [H.OUTCOME_ACCEPT, H.OUTCOME_REJECT, H.OUTCOME_ESCALATE, H.OUTCOME_CURE];
        for (uint256 i; i < outcomes.length; i++) {
            H.Decision memory fb = _decision(H.ROLE_FALLBACK, outcomes[i]);
            _refusedInHeld(t, id, _signDecision(t, id, fb, fallbackAdj, FB_PK), "fallback");
            H.Decision memory ap = _decision(H.ROLE_APPEAL, outcomes[i]);
            _refusedInHeld(t, id, _signDecision(t, id, ap, appealAdj, AP_PK), "appeal");
        }
    }

    function test_attack_afterACure_aRejectStillCannotCarryTheNextDelivery() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        bytes32 returned = rules.deliveryHashOf(id);
        rules.decide(t, _primaryCure(t, id), _noDelivery(), "");
        (H.Delivery memory next,) = _delivery();
        next.ciphertextHash = keccak256("the cured work");
        bytes memory sig = _deliverySig(id, next, SELLER_PK);
        H.Decision memory m = _decision(H.ROLE_PRIMARY, H.OUTCOME_REJECT);
        m.deliveryHash = hx.delivery(id, next);
        m = _signDecision(t, id, m, adjudicator, ADJ_PK);
        vm.expectRevert(IHoldbackRules.InvalidMessage.selector);
        rules.decide(t, m, next, sig);
        assertEq(rules.deliveryHashOf(id), returned);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held));
    }

    function test_onceTheDeliveryIsPosted_theSellerCannotReplaceIt_andTheRejectLands() public {
        (H.Terms memory t, bytes32 id) = _funded();
        _deliver(t, id);
        bytes32 posted = rules.deliveryHashOf(id);
        H.Decision memory reject = _primary(t, id, H.OUTCOME_REJECT);

        (H.Delivery memory second,) = _delivery();
        second.ciphertextHash = keccak256("another ciphertext");
        bytes memory sig = _deliverySig(id, second, SELLER_PK);
        vm.expectRevert(abi.encodeWithSelector(IHoldbackRules.WrongStage.selector, IHoldbackRules.Stage.Delivered));
        rules.deliver(t, second, sig);

        rules.decide(t, reject, _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded));
        assertEq(rules.deliveryHashOf(id), posted);
    }

    function test_anAcceptAndACureMayStillCarryIt() public {
        (H.Terms memory t, bytes32 id) = _funded();
        (H.Delivery memory d,) = _delivery();
        bytes memory sig = _deliverySig(id, d, SELLER_PK);
        uint256 funded = vm.snapshotState();
        rules.decide(t, _primary(t, id, H.OUTCOME_ACCEPT), d, sig);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
        vm.revertToState(funded);
        rules.decide(t, _primaryCure(t, id), d, sig);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held));
        assertEq(rules.deliveryHashOf(id), hx.delivery(id, d));
        assertEq(rules.curesOf(id), 1);
    }
}

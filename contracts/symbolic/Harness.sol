// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AuthCaptureEscrow} from "commerce-payments/AuthCaptureEscrow.sol";

import {HoldbackRules} from "../src/HoldbackRules.sol";
import {IHoldbackBeacon} from "../src/IHoldbackBeacon.sol";
import {HoldbackTypes as H} from "../src/HoldbackTypes.sol";

contract EscrowRecorder {
    uint256 public authorizes;
    uint256 public authorized;
    address public collector;
    uint256 public captures;
    uint256 public captured;
    uint256 public fees;
    address public feeReceiver;
    uint256 public voids;
    uint256 public seen;
    bool public changed;
    AuthCaptureEscrow.PaymentInfo internal _first;
    uint120 internal _held;

    function setHeld(uint120 held) external {
        _held = held;
    }

    function first() external view returns (AuthCaptureEscrow.PaymentInfo memory) {
        return _first;
    }

    function authorize(
        AuthCaptureEscrow.PaymentInfo calldata pi,
        uint256 amount,
        address tokenCollector,
        bytes calldata
    ) external {
        _see(pi);
        unchecked {
            ++authorizes;
            authorized += amount;
        }
        collector = tokenCollector;
    }

    function capture(AuthCaptureEscrow.PaymentInfo calldata pi, uint256 amount, uint256 feeAmount, address receiver)
        external
    {
        _see(pi);
        if (captures != 0 && receiver != feeReceiver) changed = true;
        unchecked {
            ++captures;
            captured += amount;
            fees += feeAmount;
        }
        feeReceiver = receiver;
    }

    function void(AuthCaptureEscrow.PaymentInfo calldata pi) external {
        _see(pi);
        unchecked {
            ++voids;
        }
    }

    function paymentState(bytes32) external view returns (bool, uint120, uint120) {
        return (true, _held, 0);
    }

    function getHash(AuthCaptureEscrow.PaymentInfo calldata pi) external pure returns (bytes32) {
        return keccak256(abi.encode(pi));
    }

    function _see(AuthCaptureEscrow.PaymentInfo calldata pi) internal {
        if (seen == 0) {
            _first = pi;
        } else if (
            pi.operator != _first.operator || pi.payer != _first.payer || pi.receiver != _first.receiver
                || pi.token != _first.token || pi.maxAmount != _first.maxAmount
                || pi.preApprovalExpiry != _first.preApprovalExpiry || pi.authorizationExpiry != _first.authorizationExpiry
                || pi.refundExpiry != _first.refundExpiry || pi.minFeeBps != _first.minFeeBps
                || pi.maxFeeBps != _first.maxFeeBps || pi.feeReceiver != _first.feeReceiver || pi.salt != _first.salt
        ) {
            changed = true;
        }
        unchecked {
            ++seen;
        }
    }
}

contract BeaconAnswers is IHoldbackBeacon {
    function roundAt(uint256 t) external pure returns (uint64) {
        return uint64(t / 3);
    }

    function beaconValue(uint64 round, bytes calldata) external pure returns (bytes32) {
        return keccak256(abi.encode(round));
    }
}

contract RulesHarness is HoldbackRules {
    constructor(
        AuthCaptureEscrow escrow,
        address erc3009Collector,
        uint64 expiryMargin,
        IHoldbackBeacon beacon,
        address token,
        uint64 beaconMargin
    ) HoldbackRules(escrow, erc3009Collector, expiryMargin, beacon, token, beaconMargin) {}

    function setDeal(bytes32 id, Deal calldata d, bytes32 deliveryHash) external {
        _deals[id] = d;
        deliveryHashOf[id] = deliveryHash;
    }

    function setReturned(bytes32 id, bytes32 deliveryHash, bool returned) external {
        returnedOf[id][deliveryHash] = returned;
    }

    function setCures(bytes32 id, uint32 cures) external {
        curesOf[id] = cures;
    }

    function deliveryHashFor(bytes32 id, H.Delivery calldata dv) external pure returns (bytes32) {
        return H.deliveryHash(id, dv);
    }

    function idOf(H.Terms calldata t) external pure returns (bytes32) {
        return H.commitmentId(t);
    }

    function paymentInfoOf(H.Terms calldata t) external view returns (AuthCaptureEscrow.PaymentInfo memory) {
        return _paymentInfo(H.commitmentId(t), t);
    }
}

contract TypesHarness {
    function commitmentId(H.Terms calldata t) external pure returns (bytes32) {
        return H.commitmentId(t);
    }

    function agree(bytes32 id, address buyer, H.Agree calldata a) external pure returns (bytes32) {
        return H.agreeHash(id, buyer, a);
    }

    function earlyAccept(bytes32 id, address buyer, H.EarlyAccept calldata m) external pure returns (bytes32) {
        return H.earlyAcceptHash(id, buyer, m);
    }

    function cancel(bytes32 id, address seller, H.Cancel calldata m) external pure returns (bytes32) {
        return H.cancelHash(id, seller, m);
    }

    function delivery(bytes32 id, H.Delivery calldata d) external pure returns (bytes32) {
        return H.deliveryHash(id, d);
    }

    function acceptance(bytes32 id, H.Terms calldata t, H.Acceptance calldata a) external pure returns (bytes32) {
        return H.acceptanceHash(id, t, a);
    }

    function decision(bytes32 id, address adjudicator, H.Terms calldata t, H.Decision calldata m)
        external
        pure
        returns (bytes32)
    {
        return H.decisionHash(id, adjudicator, t, m);
    }
}

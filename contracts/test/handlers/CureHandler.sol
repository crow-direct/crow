// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {HoldbackRules} from "../../src/HoldbackRules.sol";
import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {CureBase} from "../unit/Cure.t.sol";

/// @title CureHandler
/// @notice crow#982, ADR-0062: drives random interleavings of deliveries, cures, redeliveries, escalations, decisions,
///         the buyer's accept of a returned delivery, the reclaim and the fallback, across `deliverBy`, from random
///         relayers. Ghost counters record what the rules must never do; `CureInvariants` asserts them.
contract CureHandler is CureBase {
    error Refused();

    uint256 public constant MAX_DEALS = 6;

    H.Terms[] internal _t;
    bytes32[] public ids;
    mapping(bytes32 => uint256) public nextDelivery; // the index of the seller's next fresh delivery
    mapping(bytes32 => bytes32[]) internal _returned; // every delivery returned on the deal, in order

    mapping(bytes32 => uint256) public cures; // returns that landed
    mapping(bytes32 => uint256) public landed; // deliveries that landed, the first included
    mapping(bytes32 => uint256) public closings;
    mapping(bytes32 => uint8) public closedBy; // StateOracle's reason codes: 1 decided, 2 early, 4 reclaimed
    mapping(bytes32 => uint8) public closedDecider; // StateOracle's decider codes: 1 primary
    uint8 internal _reason;
    uint8 internal _decider;
    uint256 public lateCure; // a cure landed at or after deliverBy
    uint256 public cureMovedMoney; // a cure changed the escrow's hold or a balance
    uint256 public returnedLanded; // a returned delivery landed again
    uint256 public reclaimMismatch; // a reclaim of a Held deal refused when due, or applied before deliverBy
    uint256 public timelyCureRefused; // a primary's well-formed cure in Delivered before deliverBy was refused
    uint256 public escalatedCureTried; // cures relayed in Escalated (coverage)
    uint256 public escalatedCureLanded; // a cure landed in Escalated, where the seeds are known
    uint256 public deadlineMoved; // a primary decision landed at or after judgeBy, or triggerFallback was refused when due
    string public lastViolation;

    constructor() {
        setUp();
        usdc.mint(buyer, 1_000_000_000_000);
    }

    function rulesAddress() external view returns (HoldbackRules) {
        return rules;
    }

    function capturableOf(uint256 i) external view returns (uint256 c) {
        (, c,) = escrow.paymentState(escrow.getHash(_pi(_t[i])));
    }

    function dealCount() external view returns (uint256) {
        return ids.length;
    }

    function termsOf(uint256 i) external view returns (H.Terms memory) {
        return _t[i];
    }

    function returnedCount(bytes32 id) external view returns (uint256) {
        return _returned[id].length;
    }

    function _pick(uint256 seed) internal view returns (uint256 i, H.Terms memory t, bytes32 id) {
        if (ids.length == 0) revert Refused();
        i = seed % ids.length;
        (t, id) = (_t[i], ids[i]);
    }

    function _flag(string memory why) internal {
        lastViolation = why;
    }

    function _close(bytes32 id, IHoldbackRules.Stage before) internal {
        IHoldbackRules.Stage s = _stage(id);
        bool open = before == IHoldbackRules.Stage.Held || before == IHoldbackRules.Stage.Delivered
            || before == IHoldbackRules.Stage.FallbackJudging || before == IHoldbackRules.Stage.Escalated;
        bool closed =
            s == IHoldbackRules.Stage.Released || s == IHoldbackRules.Stage.Refunded || s == IHoldbackRules.Stage.Settled;
        if (open && closed) {
            closings[id]++;
            (closedBy[id], closedDecider[id]) = (_reason, _decider);
        }
        (_reason, _decider) = (0, 0);
    }

    function holdOf(uint256 i) external view returns (uint120 capturable_, uint120 refundable) {
        (, capturable_, refundable) = escrow.paymentState(escrow.getHash(_pi(_t[i])));
    }

    function seedTagOf(bytes32 id) external pure returns (uint144) {
        return H.seedTag(keccak256(abi.encodePacked(SEED)), id);
    }

    function open(uint256 seed) external {
        if (ids.length >= MAX_DEALS) revert Refused();
        H.Terms memory t = _terms();
        uint64 now_ = uint64(block.timestamp);
        t.timing.deliverBy = now_ + 3 hours + uint64(seed % 2 days);
        t.timing.judgeBy = t.timing.deliverBy + 1 + uint64((seed >> 32) % 1 days);
        t.timing.fallbackBy = t.timing.judgeBy + 1 + uint64((seed >> 64) % 1 days);
        bytes32 id = _fund(t);
        _t.push(t);
        ids.push(id);
    }

    function deliver(uint256 dealSeed, uint256 callerSeed, uint256 which) external {
        (, H.Terms memory t, bytes32 id) = _pick(dealSeed);
        IHoldbackRules.Stage before = _stage(id);
        H.Delivery memory d;
        bool replay = which % 5 == 0 && _returned[id].length > 0;
        if (replay) {
            (d,) = _redelivery(_indexOf(id, _returned[id][which % _returned[id].length]));
        } else {
            (d,) = _redelivery(nextDelivery[id]);
        }
        bytes memory sig = _deliverySig(id, d, SELLER_PK);
        vm.prank(address(uint160(callerSeed | 1)));
        try rules.deliver(t, d, sig) {
            landed[id]++;
            if (replay) {
                returnedLanded++;
                _flag("a returned delivery landed again");
            } else {
                nextDelivery[id]++;
            }
        } catch {
            _close(id, before);
            revert Refused();
        }
    }

    /// The index `n` whose `_redelivery(n)` hashes to `dh`: the seller's deliveries are its fixture with
    /// `submittedAt` advanced by `n`.
    function _indexOf(bytes32 id, bytes32 dh) internal view returns (uint256 n) {
        for (; n < nextDelivery[id]; n++) {
            (H.Delivery memory d,) = _redelivery(n);
            if (hx.delivery(id, d) == dh) return n;
        }
    }

    function cure(uint256 dealSeed, uint256 callerSeed, uint256 shape) external {
        (, H.Terms memory t, bytes32 id) = _pick(dealSeed);
        IHoldbackRules.Deal memory w = rules.dealOf(id);
        bool appeal = w.stage == IHoldbackRules.Stage.Escalated;
        H.Decision memory m = _cure(t, appeal ? H.ROLE_APPEAL : H.ROLE_PRIMARY);
        if (shape % 7 == 0) m.expiresAt = type(uint64).max;
        m = appeal ? _signDecision(t, id, m, appealAdj, AP_PK) : _signDecision(t, id, m, adjudicator, ADJ_PK);
        if (appeal) escalatedCureTried++;
        bytes32 dh = rules.deliveryHashOf(id);
        uint256[4] memory b0 = _balances(t);
        bool timely = w.stage == IHoldbackRules.Stage.Delivered && block.timestamp < t.timing.deliverBy
            && m.expiresAt <= t.timing.deliverBy;
        vm.prank(address(uint160(callerSeed | 1)));
        try rules.decide(t, m, _noDelivery(), "") {
            cures[id]++;
            _returned[id].push(dh);
            if (block.timestamp >= t.timing.deliverBy) {
                lateCure++;
                _flag("a cure landed at or after deliverBy");
            }
            if (appeal) {
                escalatedCureLanded++;
                _flag("a cure landed in Escalated");
            }
            uint256[4] memory b1 = _balances(t);
            for (uint256 k; k < 4; k++) {
                if (b1[k] != b0[k]) {
                    cureMovedMoney++;
                    _flag("a cure moved money");
                }
            }
        } catch {
            if (timely) {
                timelyCureRefused++;
                _flag("a timely cure was refused");
            }
            revert Refused();
        }
    }

    function escalate(uint256 dealSeed) external {
        (, H.Terms memory t, bytes32 id) = _pick(dealSeed);
        H.Decision memory m = _decision(H.ROLE_PRIMARY, H.OUTCOME_ESCALATE);
        m = _signDecision(t, id, m, adjudicator, ADJ_PK);
        try rules.decide(t, m, _noDelivery(), "") {}
        catch {
            revert Refused();
        }
        vm.warp(rules.BEACON().roundAt(rules.dealOf(id).t1) + 1);
    }

    function judge(uint256 dealSeed, bool accept) external {
        (, H.Terms memory t, bytes32 id) = _pick(dealSeed);
        IHoldbackRules.Stage before = _stage(id);
        H.Decision memory m = _primary(t, id, accept ? H.OUTCOME_ACCEPT : H.OUTCOME_REJECT);
        (_reason, _decider) = (1, 1);
        try rules.decide(t, m, _noDelivery(), "") {
            if (block.timestamp >= t.timing.judgeBy) {
                deadlineMoved++;
                _flag("a primary decision landed at or after judgeBy");
            }
            _close(id, before);
        } catch {
            revert Refused();
        }
    }

    function acceptReturned(uint256 dealSeed) external {
        (, H.Terms memory t, bytes32 id) = _pick(dealSeed);
        if (_returned[id].length == 0) revert Refused();
        IHoldbackRules.Stage before = _stage(id);
        (H.Delivery memory d, H.KeyProof memory k) = _redelivery(_indexOf(id, rules.deliveryHashOf(id)));
        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        (_reason, _decider) = (2, 0);
        try rules.earlyAccept(t, e, d, "", k) {
            _close(id, before);
        } catch {
            revert Refused();
        }
    }

    function reclaim(uint256 dealSeed, uint256 callerSeed) external {
        (, H.Terms memory t, bytes32 id) = _pick(dealSeed);
        IHoldbackRules.Stage before = _stage(id);
        bool due = before == IHoldbackRules.Stage.Held && block.timestamp >= t.timing.deliverBy;
        vm.prank(address(uint160(callerSeed | 1)));
        (_reason, _decider) = (4, 0);
        try rules.reclaim(t) {
            if (!due) {
                reclaimMismatch++;
                _flag("a reclaim applied before it was due");
            }
            _close(id, before);
        } catch {
            if (due) {
                reclaimMismatch++;
                _flag("a due reclaim of a Held deal was refused");
            }
            revert Refused();
        }
    }

    function triggerFallback(uint256 dealSeed) external {
        (, H.Terms memory t, bytes32 id) = _pick(dealSeed);
        bool due = _stage(id) == IHoldbackRules.Stage.Delivered && block.timestamp >= t.timing.judgeBy;
        try rules.triggerFallback(t) {}
        catch {
            if (due) {
                deadlineMoved++;
                _flag("triggerFallback refused when due");
            }
            revert Refused();
        }
    }

    function warp(uint256 seed) external {
        vm.warp(block.timestamp + 1 + seed % 6 hours);
    }
}

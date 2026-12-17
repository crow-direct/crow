// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {HoldbackRules} from "../../src/HoldbackRules.sol";
import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {CureBase} from "../unit/Cure.t.sol";

contract CureHandler is CureBase {
    error Refused();

    uint256 public constant MAX_DEALS = 6;

    H.Terms[] internal _t;
    bytes32[] public ids;
    mapping(bytes32 => uint256) public nextDelivery;
    mapping(bytes32 => bytes32[]) internal _returned;

    mapping(bytes32 => uint256) public cures;
    mapping(bytes32 => uint256) public landed;
    mapping(bytes32 => uint256) public closings;
    mapping(bytes32 => uint8) public closedBy;
    mapping(bytes32 => uint8) public closedDecider;
    uint8 internal _reason;
    uint8 internal _decider;
    uint256 public lateCure;
    uint256 public cureMovedMoney;
    uint256 public returnedLanded;
    uint256 public reclaimMismatch;
    uint256 public timelyCureRefused;
    uint256 public escalatedCureTried;
    uint256 public escalatedCureLanded;
    uint256 public deadlineMoved;
    uint256 public staleSettled;
    uint256 public currentSettleRefused;
    uint256 public cancelMismatch;
    uint256 public cancelled;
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
        (H.Delivery memory dv,) = _redelivery(_indexOf(id, rules.deliveryHashOf(id)));
        (_reason, _decider) = (1, 1);
        try rules.decide(t, m, dv, "") {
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
        (H.Delivery memory d, H.SealedKey memory k) = _redelivery(_indexOf(id, rules.deliveryHashOf(id)));
        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        (_reason, _decider) = (2, 0);
        bool open = before == IHoldbackRules.Stage.Held && block.timestamp < t.timing.deliverBy;
        try rules.earlyAccept(t, e, d, "", k) {
            if (before == IHoldbackRules.Stage.Held && !open) {
                deadlineMoved++;
                _flag("an accept of a returned delivery landed from deliverBy");
            }
            _close(id, before);
        } catch {
            if (open && rules.returnedOf(id, rules.deliveryHashOf(id))) {
                deadlineMoved++;
                _flag("an accept of a returned delivery was refused before deliverBy");
            }
            revert Refused();
        }
    }

    function settle(uint256 dealSeed, uint256 which) external {
        (, H.Terms memory t, bytes32 id) = _pick(dealSeed);
        IHoldbackRules.Stage before = _stage(id);
        bytes32 posted = rules.deliveryHashOf(id);
        H.Mutual memory m;
        if (which % 4 == 0) {
            m.deliveryHash = bytes32(0);
        } else if (which % 4 == 1 && _returned[id].length > 0) {
            m.deliveryHash = _returned[id][(which >> 8) % _returned[id].length];
        } else {
            m.deliveryHash = posted;
        }
        m.hasDelivery = m.deliveryHash != bytes32(0);
        m.payouts = new H.Payout[](1);
        m.payouts[0] = H.Payout(which & 4 == 0 ? t.sellerPayoutAddress : t.buyerPaymentAddress, t.price);
        m.expiresAt = type(uint64).max;
        bytes32 h = hx.mutual(id, t.token, m);
        m.buyerSignature = _sign(BUYER_PK, h);
        m.sellerSignature = _sign(SELLER_PK, h);
        H.SealedKey memory none;
        bool current = m.deliveryHash == posted;
        (_reason, _decider) = (3, 0);
        try rules.mutualSettle(t, m, _noDelivery(), none) {
            if (!current) {
                staleSettled++;
                _flag("a settlement naming another delivery than the posted one landed");
            }
            _close(id, before);
        } catch {
            if (current && before == IHoldbackRules.Stage.Held && block.timestamp < _pi(t).authorizationExpiry) {
                currentSettleRefused++;
                _flag("a settlement naming the posted delivery was refused in Held");
            }
            revert Refused();
        }
    }

    /// ADR-0073: a cancel signed by the seller lands exactly in Held, before deliverBy, when no delivery ever landed;
    /// then the payment address has the whole hold back. One signed by the buyer never lands.
    function cancel(uint256 dealSeed, uint256 callerSeed, uint256 shape) external {
        // Most deals go on, so the campaign still reaches its other rows.
        if (shape % 4 != 0) revert Refused();
        (uint256 i, H.Terms memory t, bytes32 id) = _pick(dealSeed);
        IHoldbackRules.Stage before = _stage(id);
        bool bySeller = (shape >> 8) % 4 != 0;
        H.Cancel memory m = H.Cancel(bytes32(shape), bytes32(callerSeed), uint64(block.timestamp) + 1, "");
        m.signature = _sign(bySeller ? SELLER_PK : BUYER_PK, hx.cancel(id, t.seller, m));
        bool due = bySeller && before == IHoldbackRules.Stage.Held && block.timestamp < t.timing.deliverBy
            && landed[id] == 0;
        uint256 had = usdc.balanceOf(t.buyerPaymentAddress);
        vm.prank(address(uint160(callerSeed | 1)));
        (_reason, _decider) = (7, 0);
        try rules.cancel(t, m) {
            cancelled++;
            (, uint256 left,) = escrow.paymentState(escrow.getHash(_pi(_t[i])));
            if (!due || left != 0 || usdc.balanceOf(t.buyerPaymentAddress) - had != t.price + t.fee) {
                cancelMismatch++;
                _flag("a cancel landed outside its window, or did not return the whole hold");
            }
            _close(id, before);
        } catch {
            if (!due) revert Refused();
            // No revert here: it would undo the count.
            cancelMismatch++;
            _flag("a due cancel was refused");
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

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AuthCaptureEscrow} from "commerce-payments/AuthCaptureEscrow.sol";

import {HoldbackRules} from "../../src/HoldbackRules.sol";
import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {GraceBase} from "../unit/RejectGrace.t.sol";

contract GraceHandler is GraceBase {
    error Refused();

    uint256 public constant MAX_DEALS = 6;

    H.Terms[] internal _t;
    bytes32[] public ids;
    mapping(bytes32 => uint256) internal _delivered;
    mapping(bytes32 => uint256) public closings;
    mapping(bytes32 => uint8) public closedBy;
    mapping(bytes32 => uint8) public closedDecider;
    mapping(bytes32 => bool) public buyerReclaimed;
    mapping(bytes32 => uint256) public rejectedAt;
    uint256 public toSellerExpected;
    uint256 public feesExpected;
    uint256 public rejects;
    uint256 public acceptedAfter;
    uint256 public settledAfter;
    uint256 public refundedAfter;
    uint256 public wrong;
    string public lastViolation;

    uint256 public immutable SELLER_START;
    uint256 public immutable BUYER_START;

    constructor() {
        setUp();
        usdc.mint(buyer, 1_000_000_000_000);
        SELLER_START = usdc.balanceOf(seller);
        BUYER_START = usdc.balanceOf(buyer);
    }

    function rulesAddress() external view returns (HoldbackRules) {
        return rules;
    }

    function dealCount() external view returns (uint256) {
        return ids.length;
    }

    function termsOf(uint256 i) external view returns (H.Terms memory) {
        return _t[i];
    }

    function holdOf(uint256 i) external view returns (uint120 capturable_, uint120 refundable) {
        (, capturable_, refundable) = escrow.paymentState(escrow.getHash(_pi(_t[i])));
    }

    function seedTagOf(bytes32 id) external pure returns (uint144) {
        return H.seedTag(keccak256(abi.encodePacked(SEED)), id);
    }

    function totals() external view returns (uint256 toSeller, uint256 fees, uint256 store, uint256 buyerHas) {
        toSeller = usdc.balanceOf(seller) - SELLER_START;
        fees = usdc.balanceOf(adjudicator) + usdc.balanceOf(fallbackAdj) + usdc.balanceOf(appealAdj);
        store = usdc.balanceOf(escrow.getTokenStore(address(rules)));
        buyerHas = usdc.balanceOf(buyer);
    }

    function _flag(string memory why) internal {
        wrong++;
        lastViolation = why;
    }

    function _pick(uint256 seed) internal view returns (H.Terms memory t, bytes32 id) {
        if (ids.length == 0) revert Refused();
        uint256 i = seed % ids.length;
        (t, id) = (_t[i], ids[i]);
    }

    function _closed(bytes32 id, uint8 reason, uint8 decider) internal {
        closings[id]++;
        (closedBy[id], closedDecider[id]) = (reason, decider);
    }

    function _inGrace(H.Terms memory t, bytes32 id) internal view returns (bool) {
        return _stage(id) == IHoldbackRules.Stage.Rejected && block.timestamp < rejectedAt[id] + t.timing.rejectGraceSec;
    }

    function _fuzzed(uint256 callerSeed) internal pure returns (address) {
        return address(uint160(callerSeed | 1));
    }

    function open(uint256 seed) external {
        if (ids.length >= MAX_DEALS) revert Refused();
        H.Terms memory t = _terms();
        uint64 now_ = uint64(block.timestamp);
        t.timing.deliverBy = now_ + 3 hours + uint64(seed % 1 days);
        t.timing.judgeBy = t.timing.deliverBy + 1 + uint64((seed >> 32) % 1 days);
        t.timing.fallbackBy = t.timing.judgeBy + 1 + uint64((seed >> 64) % 1 days);
        t.timing.appealDecideSec = 1 + uint64((seed >> 96) % 1 days);
        t.timing.rejectGraceSec = (seed >> 128) % 4 == 0 ? 0 : 1 + uint64((seed >> 130) % 2 days);
        t.price = 1 + (seed >> 160) % PRICE;
        t.fee = (seed >> 200) % FEE;
        bytes32 id = _fund(t);
        _t.push(t);
        ids.push(id);
    }

    function deliver(uint256 dealSeed) external {
        (H.Terms memory t, bytes32 id) = _pick(dealSeed);
        (H.Delivery memory d,) = _redelivery(_delivered[id]);
        bytes memory sig = _deliverySig(id, d, SELLER_PK);
        try rules.deliver(t, d, sig) {
            _delivered[id]++;
        } catch {
            revert Refused();
        }
    }

    function cure(uint256 dealSeed) external {
        (H.Terms memory t, bytes32 id) = _pick(dealSeed);
        try rules.decide(t, _primaryCure(t, id), _noDelivery(), "") {}
        catch {
            revert Refused();
        }
    }

    function decide(uint256 dealSeed, uint256 outcomeSeed) external {
        (H.Terms memory t, bytes32 id) = _pick(dealSeed);
        IHoldbackRules.Deal memory w = rules.dealOf(id);
        uint8 outcome = outcomeSeed % 5 == 0
            ? H.OUTCOME_ACCEPT
            : outcomeSeed % 5 == 1 && w.stage != IHoldbackRules.Stage.Escalated ? H.OUTCOME_ESCALATE : H.OUTCOME_REJECT;
        uint8 role;
        H.Decision memory m;
        if (w.stage == IHoldbackRules.Stage.Delivered || w.stage == IHoldbackRules.Stage.Rejected) {
            role = H.ROLE_PRIMARY;
            m = _primary(t, id, outcome);
        } else if (w.stage == IHoldbackRules.Stage.FallbackJudging) {
            role = H.ROLE_FALLBACK;
            uint64 round = rules.BEACON().roundAt(t.timing.judgeBy - 1) + 1;
            m = _signDecision(t, id, _beaconDecision(id, role, outcome, round), fallbackAdj, FB_PK);
        } else if (w.stage == IHoldbackRules.Stage.Escalated) {
            role = H.ROLE_APPEAL;
            uint64 round = rules.BEACON().roundAt(w.t1) + 1;
            if (block.timestamp < round) vm.warp(round);
            m = _signDecision(t, id, _beaconDecision(id, role, outcome, round), appealAdj, AP_PK);
        } else {
            revert Refused();
        }
        (H.Delivery memory dv,) = _redelivery(_delivered[id] == 0 ? 0 : _delivered[id] - 1);
        try rules.decide(t, m, dv, "") {
            uint8 who = role == H.ROLE_PRIMARY ? 1 : role == H.ROLE_FALLBACK ? 2 : 3;
            if (w.stage == IHoldbackRules.Stage.Rejected) _flag("a decision landed in Rejected");
            if (outcome == H.OUTCOME_ESCALATE) return;
            feesExpected += t.fee;
            if (outcome == H.OUTCOME_ACCEPT) {
                toSellerExpected += t.price;
                _closed(id, 1, who);
            } else if (t.timing.rejectGraceSec == 0) {
                _closed(id, 1, who);
            } else {
                rejects++;
                rejectedAt[id] = block.timestamp;
                closedDecider[id] = who;
            }
        } catch {
            revert Refused();
        }
    }

    function accept(uint256 dealSeed, uint256 callerSeed) external {
        (H.Terms memory t, bytes32 id) = _pick(dealSeed);
        if (_delivered[id] == 0) revert Refused();
        bool rejected = _stage(id) == IHoldbackRules.Stage.Rejected;
        bool inGrace = _inGrace(t, id);
        (H.Delivery memory d, H.SealedKey memory k) = _redelivery(_delivered[id] - 1);
        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        bool otherSide = callerSeed % 5 == 0;
        if (otherSide) {
            e.afterReject = !e.afterReject;
            e.signature = _sign(BUYER_PK, hx.early(id, t.buyer, e));
        }
        vm.prank(_fuzzed(callerSeed));
        try rules.earlyAccept(t, e, d, "", k) {
            if (otherSide) _flag("an accept landed on the other side of a reject");
            toSellerExpected += t.price;
            if (rejected) {
                acceptedAfter++;
                if (!inGrace) _flag("an accept landed at or after the grace period's end");
                _closed(id, 6, closedDecider[id]);
            } else {
                _closed(id, 2, 0);
            }
        } catch {
            if (!(inGrace && !otherSide && !buyerReclaimed[id])) revert Refused();
            _flag("an accept in the grace period was refused");
        }
    }

    function settle(uint256 dealSeed, uint256 shareSeed) external {
        (H.Terms memory t, bytes32 id) = _pick(dealSeed);
        bool rejected = _stage(id) == IHoldbackRules.Stage.Rejected;
        bool inGrace = _inGrace(t, id);
        uint256 share = shareSeed % (t.price + 1);
        H.Mutual memory m = _settlement(t, id, share);
        bool otherSide = dealSeed % 5 == 0;
        if (otherSide) {
            m.afterReject = !m.afterReject;
            bytes32 h = hx.mutual(id, t.token, m);
            m.buyerSignature = _sign(BUYER_PK, h);
            m.sellerSignature = _sign(SELLER_PK, h);
        }
        try rules.mutualSettle(t, m, _noDelivery(), _noProof()) {
            if (otherSide) _flag("a settlement landed on the other side of a reject");
            toSellerExpected += share;
            if (rejected) {
                settledAfter++;
                if (!inGrace) _flag("a settlement landed at or after the grace period's end");
            }
            _closed(id, 3, rejected ? closedDecider[id] : 0);
        } catch {
            if (!(inGrace && !otherSide && !buyerReclaimed[id])) revert Refused();
            _flag("a settlement in the grace period was refused");
        }
    }

    function refund(uint256 dealSeed, uint256 callerSeed) external {
        (H.Terms memory t, bytes32 id) = _pick(dealSeed);
        bool rejected = _stage(id) == IHoldbackRules.Stage.Rejected;
        bool due = rejected && !_inGrace(t, id);
        vm.prank(_fuzzed(callerSeed));
        try rules.triggerRefund(t) {
            refundedAfter++;
            if (!due) _flag("a refund landed before it was due");
            _closed(id, 1, closedDecider[id]);
        } catch {
            if (!due) revert Refused();
            _flag("a due refund was refused");
        }
    }

    function timeout(uint256 dealSeed, uint256 which) external {
        (H.Terms memory t, bytes32 id) = _pick(dealSeed);
        if (which % 3 == 0) {
            try rules.triggerFallback(t) {}
            catch {
                revert Refused();
            }
        } else if (which % 3 == 1) {
            try rules.triggerDefault(t) {
                _closed(id, 5, 0);
            } catch {
                revert Refused();
            }
        } else {
            try rules.reclaim(t) {
                _closed(id, 4, 0);
            } catch {
                revert Refused();
            }
        }
    }

    function buyerReclaim(uint256 dealSeed) external {
        (H.Terms memory t, bytes32 id) = _pick(dealSeed);
        AuthCaptureEscrow.PaymentInfo memory pi = _pi(t);
        if (_stage(id) == IHoldbackRules.Stage.Rejected && _inGrace(t, id) && block.timestamp >= pi.authorizationExpiry)
        {
            _flag("the escrow expired inside the grace period");
        }
        uint48 expiry = pi.authorizationExpiry;
        if (block.timestamp < expiry) {
            if (dealSeed % 8 != 0 || _stage(id) != IHoldbackRules.Stage.Rejected) revert Refused();
            vm.warp(expiry);
        }
        vm.prank(buyer);
        try escrow.reclaim(pi) {
            buyerReclaimed[id] = true;
        } catch {
            revert Refused();
        }
    }

    function warp(uint256 seed) external {
        vm.warp(block.timestamp + 1 + seed % 6 hours);
    }
}

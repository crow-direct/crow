// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {HoldbackRules} from "../../src/HoldbackRules.sol";
import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {RulesHandler} from "../handlers/RulesHandler.sol";

/// @title StateOracle (T-341, refinement gate VG-2; phase-one rows since T-346; cure rows P18, P19 since crow#982)
/// @notice The legal states of one deal on the phase-one contracts, from the state model:
///         `docs/audit/state-model.md` (task T-340, refinement package R2), section 9.3 (the rows P01 to P29, with
///         their closing reason and decider) and section 9.4 (their time bounds and what the escrow holds).
///         The deployed machine's row L02, an unfunded offer's recorded expiry, left with `expireOffer` (scope cut
///         SC-6, T-356): an unfunded offer is P01 until it funds, whatever the clock says. Each row below carries the
///         table's row ID; change the two together.
///         `RulesInvariants.invariant_legalDealStates` checks every deal against it after every step of the
///         invariant campaign.
/// @dev The deployed machine's rows L11 to L30 and every vault column left with SC-7 (T-346): phase one has no
///      party appeal and no bond. Since refactor RF-4 (T-375) the word stores the closing reason and the decider
///      (section 9.2). The oracle matches the row on the handler's record of the action that closed the deal
///      (`RulesHandler.closedBy`, `closedDecider`), as it takes the buyer's own reclaim on the escrow, and requires
///      the stored reason and decider to equal that record. A deal is legal when, together:
///      1. its stored word, its stored delivery hash and its closing reason match exactly one row (the stage, the
///         attempt, the reason, the decider, whether t1 is zero, and whether the delivery hash is zero; and the seed
///         tag is zero exactly in P01), and the word's own reason and decider are the handler's record;
///      2. its times keep the row's bounds against its terms;
///      3. the escrow's capturable and refundable amounts are the row's (section 9.4, illegal class I16). A funded
///         row (P02 to P05) may show an empty escrow only after the buyer's own reclaim on the escrow (section 5.2).
library StateOracle {
    uint8 internal constant ZERO = 0;
    uint8 internal constant SET = 1;

    // The handler's closing reasons and deciders (`RulesHandler.R_*`, `D_*`).
    uint8 internal constant OPEN = 0;
    uint8 internal constant DECIDED = 1;
    uint8 internal constant ACCEPTED_EARLY = 2;
    uint8 internal constant SETTLED = 3;
    uint8 internal constant RECLAIMED = 4;
    uint8 internal constant DEFAULTED = 5;
    uint8 internal constant AFTER_REJECT = 6;
    uint8 internal constant CANCELLED = 7;
    uint8 internal constant NOBODY = 0;
    uint8 internal constant PRIMARY = 1;
    uint8 internal constant FALLBACK = 2;
    uint8 internal constant APPEAL = 3;

    struct Row {
        string id;
        IHoldbackRules.Stage stage;
        uint8 attempt; // 0 or 1; the delivery hash is set exactly when it is 1
        uint8 reason;
        uint8 decider;
        uint8 t1; // ZERO or SET
    }

    /// Everything the oracle reads about one deal.
    struct State {
        IHoldbackRules.Deal d;
        bytes32 deliveryHash;
        uint8 reason; // the handler's record: how the deal closed (OPEN while it is open)
        uint8 decider; // the handler's record: whose decision closed it
        uint120 capturable; // the escrow's paymentState
        uint120 refundable;
        bool buyerReclaimed; // the buyer reclaimed on the escrow directly (section 5.2)
        uint144 seedTag; // the tag a funded deal must store: the primary's seed commitment hashed with the ID (L-4)
    }

    /// What the oracle reads about deal i of handler `x`: the rules contract, the escrow, and the handler's record
    /// of how the deal closed and of the buyer's own reclaim.
    function read(RulesHandler x, uint256 i) internal view returns (State memory s) {
        (HoldbackRules r,,) = x.system();
        bytes32 id = x.dealId(i);
        s.d = x.word(id);
        s.deliveryHash = r.deliveryHashOf(id);
        s.reason = x.closedBy(id);
        s.decider = x.closedDecider(id);
        (, s.capturable, s.refundable) = x.holdOf(i);
        s.buyerReclaimed = x.cppReclaimed(id);
        s.seedTag = x.seedTag(id);
    }

    /// Checks deal i of handler `x` against the phase-one table.
    function checkDeal(RulesHandler x, uint256 i) internal view returns (string memory) {
        return check(read(x, i), x.termsOf(i), rows());
    }

    function _r(string memory id, IHoldbackRules.Stage s, uint8 attempt, uint8 reason, uint8 decider, uint8 t1)
        private
        pure
        returns (Row memory)
    {
        return Row(id, s, attempt, reason, decider, t1);
    }

    /// Section 9.3's table, row for row. L02 left with SC-6.
    function rows() internal pure returns (Row[] memory r) {
        IHoldbackRules.Stage rel = IHoldbackRules.Stage.Released;
        IHoldbackRules.Stage ref = IHoldbackRules.Stage.Refunded;
        IHoldbackRules.Stage set = IHoldbackRules.Stage.Settled;
        r = new Row[](29);
        r[0] = _r("P01", IHoldbackRules.Stage.None, 0, OPEN, NOBODY, ZERO);
        r[1] = _r("P02", IHoldbackRules.Stage.Held, 0, OPEN, NOBODY, ZERO);
        r[2] = _r("P03", IHoldbackRules.Stage.Delivered, 1, OPEN, NOBODY, ZERO);
        r[3] = _r("P04", IHoldbackRules.Stage.FallbackJudging, 1, OPEN, NOBODY, SET);
        r[4] = _r("P05", IHoldbackRules.Stage.Escalated, 1, OPEN, NOBODY, SET);
        r[5] = _r("P06", rel, 1, DECIDED, PRIMARY, SET);
        r[6] = _r("P07", ref, 1, DECIDED, PRIMARY, SET);
        r[7] = _r("P08", rel, 1, DECIDED, FALLBACK, SET);
        r[8] = _r("P09", ref, 1, DECIDED, FALLBACK, SET);
        r[9] = _r("P10", rel, 1, DECIDED, APPEAL, SET);
        r[10] = _r("P11", ref, 1, DECIDED, APPEAL, SET);
        r[11] = _r("P12", ref, 1, DEFAULTED, NOBODY, SET);
        r[12] = _r("P13", rel, 1, ACCEPTED_EARLY, NOBODY, ZERO);
        r[13] = _r("P14", ref, 0, RECLAIMED, NOBODY, ZERO);
        r[14] = _r("P15", set, 0, SETTLED, NOBODY, ZERO);
        r[15] = _r("P16", set, 1, SETTLED, NOBODY, ZERO);
        r[16] = _r("P17", set, 1, SETTLED, NOBODY, SET);
        r[17] = _r("P18", IHoldbackRules.Stage.Held, 1, OPEN, NOBODY, ZERO);
        r[18] = _r("P19", ref, 1, RECLAIMED, NOBODY, ZERO);
        r[28] = _r("P29", ref, 0, CANCELLED, NOBODY, ZERO);
        for (uint8 k; k < 3; k++) {
            r[19 + k] = _r(_three("P20", "P21", "P22", k), IHoldbackRules.Stage.Rejected, 1, OPEN, PRIMARY + k, SET);
            r[22 + k] = _r(_three("P23", "P24", "P25", k), rel, 1, AFTER_REJECT, PRIMARY + k, SET);
            r[25 + k] = _r(_three("P26", "P27", "P28", k), set, 1, SETTLED, PRIMARY + k, SET);
        }
    }

    function _three(string memory a, string memory b, string memory c, uint8 k) private pure returns (string memory) {
        return k == 0 ? a : k == 1 ? b : c;
    }

    function matches(Row memory r, State memory s) internal pure returns (bool) {
        IHoldbackRules.Deal memory d = s.d;
        return d.stage == r.stage && d.attempt == r.attempt && s.reason == r.reason && s.decider == r.decider
            && (d.t1 != 0) == (r.t1 == SET) && (s.deliveryHash != bytes32(0)) == (r.attempt == 1);
    }

    /// The index in `table` of the row the state matches, plus one, or 0 for none (rows are disjoint: at most one
    /// matches).
    function rowIndex(State memory s, Row[] memory table) internal pure returns (uint256) {
        for (uint256 i; i < table.length; i++) {
            if (matches(table[i], s)) return i + 1;
        }
        return 0;
    }

    /// The row's position in the phase-one table (1 for P01 to 17 for P17), or 0 for none.
    function rowNumber(State memory s) internal pure returns (uint256) {
        return rowIndex(s, rows());
    }

    /// The row ID at position n (1-based) of the phase-one table.
    function rowId(uint256 n) internal pure returns (string memory) {
        return rows()[n - 1].id;
    }

    /// The ID of the row the state matches, or "" for none.
    function rowOf(State memory s) internal pure returns (string memory) {
        uint256 n = rowNumber(s);
        return n == 0 ? "" : rowId(n);
    }

    /// Returns "" when the deal's state is legal in `table`, otherwise why it is not, with the word.
    function check(State memory s, H.Terms memory t, Row[] memory table) internal pure returns (string memory) {
        IHoldbackRules.Deal memory d = s.d;
        uint256 n = rowIndex(s, table);
        if (n == 0) return string.concat("no legal row (section 9): ", describe(s));
        string memory row = table[n - 1].id;
        if (uint8(d.reason) != s.reason || uint8(d.decider) != s.decider) {
            return string.concat(row, ": the stored closing reason or decider is not how the deal closed");
        }
        bool unfunded = d.stage == IHoldbackRules.Stage.None;
        if (d.seedTag != (unfunded ? 0 : s.seedTag)) {
            return string.concat(row, ": the seed tag is not the primary's seed commitment");
        }
        string memory times = _times(row, d, t);
        if (bytes(times).length != 0) return times;
        return _holds(row, s, t);
    }

    /// Section 9.3's bounds on t1.
    function _times(string memory row, IHoldbackRules.Deal memory d, H.Terms memory t)
        private
        pure
        returns (string memory)
    {
        uint256 t1 = d.t1;
        uint256 judgeBy = t.timing.judgeBy;
        uint256 fallbackBy = t.timing.fallbackBy;
        // The fallback's turn starts at judgeBy at the earliest.
        if (_is(row, "P04") && t1 < judgeBy) return string.concat(row, ": t1 before judgeBy");
        // An escalation, and the appeal adjudicator's decision on it (t1 stays the escalation's time): the primary
        // escalated before judgeBy, or the fallback before fallbackBy. The word does not say which, so the bound is the
        // later of the two. (Since SC-5 the terms keep judgeBy before fallbackBy, so this is t1 < fallbackBy; T-356
        // left the expression as it was.)
        bool graced = t.timing.rejectGraceSec > 0;
        bool escalated = _is(row, "P05") || _is(row, "P10") || (_is(row, "P11") && !graced);
        if (escalated && t1 >= judgeBy && t1 >= fallbackBy) {
            return string.concat(row, ": escalated at or after both judgeBy and fallbackBy");
        }
        if ((_is(row, "P11") && graced) || _is(row, "P22") || _is(row, "P25") || _is(row, "P28")) {
            uint256 last = (judgeBy > fallbackBy ? judgeBy : fallbackBy) + t.timing.appealDecideSec;
            if (t1 >= last) return string.concat(row, ": rejected at or after the last appeal deadline");
        }
        if (_rejectedRow(d) && !graced) return string.concat(row, ": a reject held the price with no grace period");
        bool first = _is(row, "P06") || _is(row, "P07");
        if ((first || _is(row, "P20") || _is(row, "P23") || _is(row, "P26")) && t1 >= judgeBy) {
            return string.concat(row, ": the primary decided at or after judgeBy");
        }
        bool second = _is(row, "P08") || _is(row, "P09") || _is(row, "P21") || _is(row, "P24") || _is(row, "P27");
        if (second && (t1 < judgeBy || t1 >= fallbackBy)) {
            return string.concat(row, ": the fallback decided outside [judgeBy, fallbackBy)");
        }
        return "";
    }

    function _rejectedRow(IHoldbackRules.Deal memory d) private pure returns (bool) {
        return d.stage == IHoldbackRules.Stage.Rejected || uint8(d.reason) == AFTER_REJECT
            || (uint8(d.reason) == SETTLED && uint8(d.decider) != NOBODY);
    }

    /// Section 9.4: what the escrow holds for each row.
    function _holds(string memory row, State memory s, H.Terms memory t) private pure returns (string memory) {
        uint256 hold = t.price + t.fee;
        IHoldbackRules.Stage st = s.d.stage;
        if (st == IHoldbackRules.Stage.None) {
            if (s.capturable != 0 || s.refundable != 0) return string.concat(row, ": an unfunded deal holds money");
            return "";
        }
        uint256 fee = _rejectedRow(s.d) ? t.fee : 0;
        if (st == IHoldbackRules.Stage.Rejected) {
            if (s.refundable != fee) return string.concat(row, ": a reject did not pay exactly the fee");
            if (s.capturable == t.price || (s.capturable == 0 && s.buyerReclaimed)) return "";
            return string.concat(row, ": the escrow does not hold the price");
        }
        if (s.reason == OPEN) {
            if (s.refundable != 0) return string.concat(row, ": a funded deal paid out");
            if (s.capturable == hold || (s.capturable == 0 && s.buyerReclaimed)) return "";
            return string.concat(row, ": the escrow does not hold price + fee");
        }
        if (s.capturable != 0) return string.concat(row, ": a closed deal still holds money");
        if (s.reason == SETTLED) {
            // P15 to P17: the seller's share, at most the price.
            if (s.refundable >= fee && s.refundable <= fee + t.price) return "";
            return string.concat(row, ": a settlement paid out more than the price");
        }
        uint256 paid;
        if (s.reason == DECIDED) {
            // P06, P08, P10: price + fee out of the escrow; P07, P09, P11: the fee only.
            paid = st == IHoldbackRules.Stage.Released ? hold : t.fee;
        } else if (s.reason == ACCEPTED_EARLY) {
            paid = t.price; // P13
        } else if (s.reason == AFTER_REJECT) {
            paid = hold;
        } else {
            paid = 0; // P12, P14, P19, P29: everything back to the buyer
        }
        if (s.refundable != paid) return string.concat(row, ": the escrow's refundable amount is not the row's");
        return "";
    }

    function _is(string memory a, string memory b) private pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }

    function describe(State memory s) internal pure returns (string memory) {
        IHoldbackRules.Deal memory d = s.d;
        return string.concat(
            string.concat("stage ", _u(uint8(d.stage)), ", attempt ", _u(d.attempt), ", reason ", _u(s.reason)),
            string.concat(", decider ", _u(s.decider), d.t1 == 0 ? ", t1 zero" : ", t1 set"),
            string.concat(", stored reason ", _u(uint8(d.reason)), ", stored decider ", _u(uint8(d.decider))),
            s.deliveryHash == 0 ? ", no delivery hash" : ", a delivery hash"
        );
    }

    function _u(uint256 v) private pure returns (string memory) {
        if (v == 0) return "0";
        bytes memory b;
        for (; v != 0; v /= 10) {
            b = abi.encodePacked(bytes1(uint8(48 + v % 10)), b);
        }
        return string(b);
    }
}

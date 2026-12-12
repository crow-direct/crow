// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {RulesHandler} from "../handlers/RulesHandler.sol";
import {Field, Obs} from "./Observation.sol";

/// @title The side-by-side harness's allow-list (T-341, refinement gate VG-1)
/// @notice The differences between the old contracts (`parent/`, the change's parent commit) and the source under
///         test that a change is allowed to make. A refactor's list stays empty (the plan's rule 3). Each change on
///         `contracts-audit-ready` replaces the list: the old side is its own parent, so the entries of earlier
///         changes no longer apply (T-356).
/// @dev How a change adds an entry: one `if` per difference, testing the exact difference (the action, the field,
///      and the values on both sides), never a whole field, with the change's ID and the reason beside it. An entry
///      returns `Verdict(change, diverged)`:
///      - `diverged = false`: the difference is confined to this step, or to fields the new side no longer has;
///        the comparison goes on. Use it for an event no longer emitted, or a refusal that leaves both sides in the
///        same shared state.
///      - `diverged = true`: the two sides now hold different shared state by design. The harness compares this
///        step's other fields, then stops comparing the seed and reports "diverged by <change> at step <n>".
///        `test_sideBySide_reachesEveryRow` fails when more than a quarter of its seeds diverge, so an entry cannot
///        quietly switch the gate off.
///
///      D85: a reject or an escalation that carries the delivery, landed or refused before, now `InvalidMessage`.
///      D142: a badly signed accept in Held from `deliverBy`, refused by `BadSignature`, now by `DeadlinePassed`.
library AllowList {
    struct Verdict {
        string change; // the change that allows the difference; "" when none does
        bool diverged; // the sides now differ in shared state by design: stop comparing this seed
    }

    /// The verdict for field `f` differing between `o` (old) and `n` (new) at step `step`. `served` and `funded` are
    /// the new side's token and the token of the step's `agreeAndFund` terms; `unrepresentable` says whether that
    /// call's terms were in order and carried a value core cannot represent (`RulesHandler.fundUnrepresentable`). No
    /// entry reads those three now; they stay for the next change that needs one.
    function allowed(
        Field f,
        uint256 step,
        Obs memory o,
        Obs memory n,
        address served,
        address funded,
        bool unrepresentable
    ) internal pure returns (Verdict memory v) {
        (step, served, funded, unrepresentable);
        if (f == Field.Calls && _refusesALateAcceptSooner(o, n)) return Verdict("D142", false);
        if (f == Field.Call || f == Field.Surface || f == Field.Clock || !_refusesACarriedDecision(o, n)) return v;
        (bool was,) = abi.decode(o.calls[0], (bool, bytes));
        if (was) return _landedARejectOrAnEscalation(o) ? Verdict("D85", true) : v;
        if (f == Field.Calls && keccak256(o.words) == keccak256(n.words)) return Verdict("D85", false);
    }

    function _refusesALateAcceptSooner(Obs memory o, Obs memory n) private pure returns (bool) {
        return n.action == RulesHandler.earlyAccept.selector && keccak256(o.words) == keccak256(n.words)
            && _refusedOnly(o, IHoldbackRules.BadSignature.selector)
            && _refusedOnly(n, IHoldbackRules.DeadlinePassed.selector);
    }

    function _refusedOnly(Obs memory o, bytes4 reason) private pure returns (bool) {
        if (o.calls.length != 1) return false;
        (bool landed, bytes memory why) = abi.decode(o.calls[0], (bool, bytes));
        return !landed && keccak256(why) == keccak256(abi.encodeWithSelector(reason));
    }

    function _landedARejectOrAnEscalation(Obs memory o) private pure returns (bool) {
        for (uint256 i; i < o.events.length; i++) {
            (, bytes32[] memory topics, bytes memory data) = abi.decode(o.events[i], (address, bytes32[], bytes));
            if (topics[0] != IHoldbackRules.Decided.selector) continue;
            (, uint8 outcome,,) = abi.decode(data, (uint8, uint8, bytes32, bytes32));
            return outcome == H.OUTCOME_REJECT || outcome == H.OUTCOME_ESCALATE;
        }
        return false;
    }

    function _refusesACarriedDecision(Obs memory o, Obs memory n) private pure returns (bool) {
        return n.action == RulesHandler.decide.selector && o.calls.length == 1
            && _refusedOnly(n, IHoldbackRules.InvalidMessage.selector);
    }
}

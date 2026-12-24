// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IHoldbackRules} from "holdback/IHoldbackRules.sol";
import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {CrestVault} from "../../src/CrestVault.sol";
import {Audit09Base} from "./Audit09Base.sol";

/// Design record, section 21: every cell of the table, at three depths, for every kind of signer.
///
/// | Message signed for the vault                      | The agent, or a grant above it | The top principal |
/// | A settlement that returns the whole price         | yes                            | yes               |
/// | A settlement that pays the seller anything        | no                             | yes               |
/// | An accept before any reject                       | yes                            | yes               |
/// | An accept after a reject                          | no                             | yes               |
///
/// Each attempt is a real call to the rules contract with every other signature good, so a refusal is the vault's
/// alone (`BadSignature`) and a yes moves the money the row says.
contract Audit09SignerMatrixTest is Audit09Base {
    /// The deal under test: the vault that pays it, the top principal's key, and the paying agent's key, which is
    /// the second signature where a row needs two.
    struct Deal {
        CrestVault v;
        H.Terms t;
        bytes32 id;
        uint256 topPk;
        uint256 agentPk;
    }

    function _tryMutual(Deal memory d, H.Mutual memory m, By memory by) internal returns (Outcome memory) {
        return _attempt(address(d.v), _mutualCall(d.t, d.id, m, by));
    }

    function _tryAccept(Deal memory d, bool afterReject, By memory by) internal returns (Outcome memory) {
        return _attempt(address(d.v), _acceptCall(d.t, d.id, afterReject, by));
    }

    /// Every cell for the deal in its present stage, for each signer in `who`.
    function _checkCells(Deal memory d, Who[] memory who) internal {
        bool rejected = _stage(d.id) == IHoldbackRules.Stage.Rejected;
        for (uint256 i; i < who.length; ++i) {
            _rowRefund(d, who[i], rejected);
            _rowPaySeller(d, who[i], _allToTheSeller(d.t), d.t.price);
            _rowPaySeller(d, who[i], _partly(d.t), 1);
            if (rejected) _rowAcceptAfterReject(d, who[i]);
            else _rowAcceptBeforeReject(d, who[i]);
        }
    }

    /// Row 1: the whole price back to the vault. Any key that signs for the deal may; the principal's view asks for
    /// the principal even here.
    function _rowRefund(Deal memory d, Who memory w, bool rejected) internal {
        H.Mutual memory m = _mutualNow(d.id, _fullRefund(d.t));
        Outcome memory o = _tryMutual(d, m, _plain(w.pk));
        _expect(o, w.signs, string.concat(w.name, ": refund, plain view"));
        if (o.landed) {
            assertEq(o.toSeller, 0, "a refund paid the seller");
            assertEq(o.toVault, rejected ? PRICE : HOLD, "a refund returned less than what was held");
        }
        o = _tryMutual(d, m, _principals(w.pk, w.pk));
        _expect(o, w.top, string.concat(w.name, ": refund, principal's view"));
    }

    /// Row 2: anything to the seller. The plain view refuses whoever signs; the principal's view takes only the top
    /// principal's approval, carried by any key that signs for the deal.
    function _rowPaySeller(Deal memory d, Who memory w, H.Payout[] memory payouts, uint256 toSeller) internal {
        H.Mutual memory m = _mutualNow(d.id, payouts);
        _expect(_tryMutual(d, m, _plain(w.pk)), false, string.concat(w.name, ": pay the seller, plain view"));

        Outcome memory o = _tryMutual(d, m, _principals(w.pk, w.pk));
        _expect(o, w.top, string.concat(w.name, ": pay the seller, its own approval and signature"));
        if (o.landed) assertEq(o.toSeller, toSeller, "the seller's share");

        _expect(
            _tryMutual(d, m, _principals(w.pk, d.agentPk)),
            w.top,
            string.concat(w.name, ": pay the seller, its approval beside the agent's signature")
        );
        _expect(
            _tryMutual(d, m, _principals(d.topPk, w.pk)),
            w.signs,
            string.concat(w.name, ": pay the seller, the principal's approval beside its signature")
        );
        _expect(
            _tryMutual(d, m, _principals(0, w.pk)), false, string.concat(w.name, ": pay the seller, no approval at all")
        );
    }

    /// Row 3: an accept before any reject. Any key that signs for the deal may.
    function _rowAcceptBeforeReject(Deal memory d, Who memory w) internal {
        Outcome memory o = _tryAccept(d, false, _plain(w.pk));
        _expect(o, w.signs, string.concat(w.name, ": accept before a reject, plain view"));
        if (o.landed) {
            assertEq(o.toSeller, PRICE, "an early accept pays the price");
            assertEq(o.toVault, FEE, "an early accept returns the fee");
        }
        o = _tryAccept(d, false, _principals(w.pk, w.pk));
        _expect(o, w.top, string.concat(w.name, ": accept before a reject, principal's view"));
    }

    /// Row 4: an accept after a reject. Only with the top principal's approval.
    function _rowAcceptAfterReject(Deal memory d, Who memory w) internal {
        _expect(_tryAccept(d, true, _plain(w.pk)), false, string.concat(w.name, ": accept after a reject, plain view"));

        Outcome memory o = _tryAccept(d, true, _principals(w.pk, w.pk));
        _expect(o, w.top, string.concat(w.name, ": accept after a reject, its own approval and signature"));
        if (o.landed) assertEq(o.toSeller, PRICE, "an accept after a reject pays the price");

        _expect(
            _tryAccept(d, true, _principals(w.pk, d.agentPk)),
            w.top,
            string.concat(w.name, ": accept after a reject, its approval beside the agent's signature")
        );
        _expect(
            _tryAccept(d, true, _principals(d.topPk, w.pk)),
            w.signs,
            string.concat(w.name, ": accept after a reject, the principal's approval beside its signature")
        );
        _expect(
            _tryAccept(d, true, _principals(0, w.pk)),
            false,
            string.concat(w.name, ": accept after a reject, no approval at all")
        );
    }

    /// A deal at `depth`, paid by that depth's agent.
    function _deal(uint256 depth, uint256 topPk) internal returns (Deal memory d) {
        (d.v, d.agentPk) = _level(depth);
        (d.t, d.id) = _open(d.v, d.agentPk);
        d.topPk = topPk;
    }

    /// The deal's three stages a buyer message applies in: held, delivered, rejected.
    function _throughTheStages(Deal memory d, Who[] memory who) internal {
        _checkCells(d, who);
        _deliverTo(d.t, d.id);
        _checkCells(d, who);
        _reject(d.t, d.id);
        _checkCells(d, who);
    }

    function test_everyCell_inATopVault() public {
        Who[] memory who = new Who[](7);
        who[0] = _who("the paying agent", AG0_PK, true, false);
        who[1] = _who("the controller above it", MID0_PK, true, false);
        who[2] = _who("the top principal", PRINCIPAL_PK, true, true);
        who[3] = _who("a child vault's principal, beside the deal's path", K1_PK, false, false);
        who[4] = _who("another agent of the vault", BUYER_PK, false, false);
        who[5] = _who("an agent of a child vault", AG1_PK, false, false);
        who[6] = _who("a key that never had authority", OTHER_PK, false, false);
        _throughTheStages(_deal(0, PRINCIPAL_PK), who);
    }

    function test_everyCell_inAChildVault() public {
        Who[] memory who = new Who[](8);
        who[0] = _who("the paying agent", AG1_PK, true, false);
        who[1] = _who("the controller above it", MID1_PK, true, false);
        who[2] = _who("the child vault's principal", K1_PK, true, false);
        who[3] = _who("the top principal", PRINCIPAL_PK, true, true);
        who[4] = _who("a controller in the parent, beside the path", MID0_PK, false, false);
        who[5] = _who("an agent of the parent", AG0_PK, false, false);
        who[6] = _who("the grandchild's principal, beside the path", K2_PK, false, false);
        who[7] = _who("a key that never had authority", OTHER_PK, false, false);
        _throughTheStages(_deal(1, PRINCIPAL_PK), who);
    }

    function test_everyCell_inAGrandchildVault() public {
        Who[] memory who = new Who[](8);
        who[0] = _who("the paying agent", AG2_PK, true, false);
        who[1] = _who("the controller above it", MID2_PK, true, false);
        who[2] = _who("the grandchild vault's principal", K2_PK, true, false);
        who[3] = _who("the child vault's principal", K1_PK, true, false);
        who[4] = _who("the top principal", PRINCIPAL_PK, true, true);
        who[5] = _who("a controller in the child, beside the path", MID1_PK, false, false);
        who[6] = _who("an agent of the top vault", AG0_PK, false, false);
        who[7] = _who("a key that never had authority", OTHER_PK, false, false);
        _throughTheStages(_deal(2, PRINCIPAL_PK), who);
    }

    /// After a handover the previous principal is a key with no authority, in every row and through both views, and
    /// the new principal holds both "no" cells.
    function _afterAHandover(uint256 depth) internal {
        Deal memory d = _deal(depth, NEWP_PK);
        _handOver();
        Who[] memory who = new Who[](3);
        who[0] = _who("the previous principal", PRINCIPAL_PK, false, false);
        who[1] = _who("the new principal", NEWP_PK, true, true);
        who[2] = _who("the paying agent", d.agentPk, true, false);
        _throughTheStages(d, who);
    }

    function test_everyCell_afterAHandover_inATopVault() public {
        _afterAHandover(0);
    }

    function test_everyCell_afterAHandover_inAChildVault() public {
        _afterAHandover(1);
    }

    function test_everyCell_afterAHandover_inAGrandchildVault() public {
        _afterAHandover(2);
    }

    /// The proposed principal holds nothing until it accepts.
    function test_aProposedPrincipal_holdsNoCell_untilItAccepts() public {
        Deal memory d = _deal(0, PRINCIPAL_PK);
        vm.prank(principal);
        vault.proposePrincipal(vm.addr(NEWP_PK), "");
        Who[] memory who = new Who[](2);
        who[0] = _who("the proposed principal", NEWP_PK, false, false);
        who[1] = _who("the principal still in place", PRINCIPAL_PK, true, true);
        _throughTheStages(d, who);
    }

    /// A stop on the paying agent takes its two "yes" cells too; a stop on the controller above takes both keys';
    /// the principal keeps every cell, the paused root included.
    function test_aStoppedSigner_losesItsYesCells_andThePrincipalKeepsAll() public {
        Deal memory d = _deal(0, PRINCIPAL_PK);
        vm.prank(principal);
        vault.setPaused(ag0, true, "");
        Who[] memory who = new Who[](3);
        who[0] = _who("the paused agent", AG0_PK, false, false);
        who[1] = _who("the controller above it", MID0_PK, true, false);
        who[2] = _who("the top principal", PRINCIPAL_PK, true, true);
        // The second signature in a two-signature row is the live controller's, since the agent's is silenced.
        d.agentPk = MID0_PK;
        _checkCells(d, who);

        vm.startPrank(principal);
        vault.close(mid0, "");
        vault.setPaused(ROOT, true, "");
        vm.stopPrank();
        who[1] = _who("the closed controller above it", MID0_PK, false, false);
        d.agentPk = PRINCIPAL_PK;
        _throughTheStages(d, who);
    }
}

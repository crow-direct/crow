// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {HoldbackRules} from "holdback/HoldbackRules.sol";
import {IHoldbackRules} from "holdback/IHoldbackRules.sol";
import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {CrestVault} from "../../src/CrestVault.sol";
import {HoldbackModule} from "../../src/modules/holdback/HoldbackModule.sol";
import {IHoldbackModule} from "../../src/modules/holdback/IHoldbackModule.sol";
import {Audit09Base} from "./Audit09Base.sol";

/// An owner that is a contract: it has no key and acts only by calls.
contract Audit09Wallet {
    address internal immutable OWNER = msg.sender;

    function execute(address target, bytes calldata data) external {
        require(msg.sender == OWNER, "not the owner");
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
    }
}

/// An address that answers `parent()` and `principal()` as it likes.
contract Audit09FakeVault {
    address public parent;
    address public principal;

    constructor(address parent_, address principal_) {
        (parent, principal) = (parent_, principal_);
    }

    function setParent(address parent_) external {
        parent = parent_;
    }
}

/// Design record, section 22: the owner's approvals by transaction.
contract Audit09ApprovalsTest is Audit09Base {
    event Approved(address indexed vault, bytes32 indexed id, address indexed principal, bytes32 digest);
    event ApprovalWithdrawn(address indexed vault, bytes32 indexed id, address indexed principal, bytes32 digest);

    Audit09Wallet internal wallet;
    /// The first rules contract and module, kept while a test swaps in a second pair.
    HoldbackRules internal rules1;
    HoldbackModule internal module1;

    /// The top vault goes to a contract owner.
    function _toTheWallet() internal {
        wallet = new Audit09Wallet();
        vm.prank(principal);
        vault.proposePrincipal(address(wallet), "");
        wallet.execute(address(vault), abi.encodeCall(vault.acceptPrincipal, ("")));
    }

    /// The top vault goes from `from` back to the wallet.
    function _backToTheWallet(address from) internal {
        vm.prank(from);
        vault.proposePrincipal(address(wallet), "");
        wallet.execute(address(vault), abi.encodeCall(vault.acceptPrincipal, ("")));
    }

    function _rejectedDeal(CrestVault v, uint256 agentPk) internal returns (H.Terms memory t, bytes32 id) {
        (t, id) = _open(v, agentPk);
        _deliverTo(t, id);
        _reject(t, id);
    }

    function _stored(address v, bytes32 id) internal view returns (bytes32 digest) {
        (digest,) = module.approvalOf(v, id);
    }

    function _storedBy(address v, bytes32 id) internal view returns (address by) {
        (, by) = module.approvalOf(v, id);
    }

    /// The top principal approves the accept after a reject by transaction. Every argument is built before the prank,
    /// which the next call of any kind would otherwise take.
    function _principalApprovesTheAccept(H.Terms memory t, bytes32 id) internal {
        H.EarlyAccept memory accept = _acceptOf(t, id, true).m;
        vm.prank(principal);
        module.approveAccept(id, t.buyer, accept);
    }

    /// The approved accept, carried by `pk`.
    function _carried(H.Terms memory t, bytes32 id, uint256 pk) internal returns (Outcome memory) {
        return _attempt(t.buyer, _acceptCall(t, id, true, _principals(0, pk)));
    }

    // Who writes and withdraws

    function _refusedForAll(address v, bytes32 id, H.EarlyAccept memory accept, H.Mutual memory m) internal {
        address[9] memory others = [
            vm.addr(AG0_PK),
            vm.addr(MID0_PK),
            vm.addr(K1_PK),
            vm.addr(AG1_PK),
            vm.addr(K2_PK),
            vm.addr(AG2_PK),
            vm.addr(NEWP_PK),
            seller,
            stranger
        ];
        for (uint256 i; i < others.length; ++i) {
            vm.startPrank(others[i]);
            vm.expectRevert(IHoldbackModule.OnlyThePrincipal.selector);
            module.approveAccept(id, v, accept);
            vm.expectRevert(IHoldbackModule.OnlyThePrincipal.selector);
            module.approveMutual(id, v, m);
            vm.expectRevert(IHoldbackModule.OnlyThePrincipal.selector);
            module.withdrawApproval(id, v);
            vm.stopPrank();
        }
    }

    function _principalWithdraws(address v, bytes32 id, bytes32 acceptDigest) internal {
        assertEq(_stored(v, id), acceptDigest);
        assertEq(_storedBy(v, id), principal);

        vm.expectEmit(true, true, true, true, address(module));
        emit ApprovalWithdrawn(v, id, principal, acceptDigest);
        vm.prank(principal);
        module.withdrawApproval(id, v);
        assertEq(_stored(v, id), bytes32(0));
        assertEq(_storedBy(v, id), address(0));

        vm.expectEmit(true, true, true, true, address(module));
        emit ApprovalWithdrawn(v, id, principal, bytes32(0));
        vm.prank(principal);
        module.withdrawApproval(id, v);
    }

    function _onlyTheTopPrincipalAt(uint256 depth) internal {
        (CrestVault v, uint256 agentPk) = _level(depth);
        (H.Terms memory t, bytes32 id) = _rejectedDeal(v, agentPk);
        Early memory e = _acceptOf(t, id, true);
        H.Mutual memory m = _mutualNow(id, _allToTheSeller(t));
        _refusedForAll(address(v), id, e.m, m);
        if (depth > 0) assertTrue(v.principal() != principal, "the child has its own principal");

        bytes32 mutualDigest = _mutualDigest(t, id, m);
        vm.expectEmit(true, true, true, true, address(module));
        emit Approved(address(v), id, principal, mutualDigest);
        vm.prank(principal);
        module.approveMutual(id, address(v), m);
        assertEq(_stored(address(v), id), mutualDigest);

        bytes32 acceptDigest = _earlyDigest(t, id, e.m);
        vm.expectEmit(true, true, true, true, address(module));
        emit Approved(address(v), id, principal, acceptDigest);
        vm.prank(principal);
        module.approveAccept(id, address(v), e.m);
        // One approval for a deal: the new one replaced the old.
        _principalWithdraws(address(v), id, acceptDigest);
    }

    /// Only the principal at the top of the tree writes or withdraws an approval, for a top vault, a child and a
    /// grandchild; a child vault's own principal does not.
    function test_approval_onlyTheTopPrincipalWritesAndWithdraws_atEveryDepth() public {
        _onlyTheTopPrincipalAt(0);
        _onlyTheTopPrincipalAt(1);
        _onlyTheTopPrincipalAt(2);
    }

    function _paysAt(uint256 depth) internal {
        (CrestVault v, uint256 agentPk) = _level(depth);
        (H.Terms memory t, bytes32 id) = _rejectedDeal(v, agentPk);
        _expect(_carried(t, id, agentPk), false, "no approval yet");
        _principalApprovesTheAccept(t, id);
        Outcome memory o = _carried(t, id, agentPk);
        assertTrue(o.landed, "the approved accept");
        assertEq(o.toSeller, PRICE);

        H.Mutual memory m = _mutualNow(id, _partly(t));
        _expect(
            _attempt(address(v), _mutualCall(t, id, m, _principals(0, agentPk))),
            false,
            "the accept's approval, a split"
        );
        vm.prank(principal);
        module.approveMutual(id, address(v), m);
        o = _attempt(address(v), _mutualCall(t, id, m, _principals(0, agentPk)));
        assertTrue(o.landed, "the approved split");
        assertEq(o.toSeller, 1);
        _expect(_carried(t, id, agentPk), false, "the replaced accept");
    }

    /// A stored approval is what pays: with it the agent's signature carries the accept and the settlement at every
    /// depth, and without it the same message is refused.
    function test_approval_paysWithTheAgentsSignatureBeside_atEveryDepth() public {
        _paysAt(0);
        _paysAt(1);
        _paysAt(2);
    }

    // What `_principalOf` is asked about

    function _revertsWithNoReason(bytes memory call_) internal {
        vm.prank(principal);
        (bool ok, bytes memory ret) = address(module).call(call_);
        assertFalse(ok);
        assertEq(ret.length, 0, "no reason given");
    }

    /// The module calls `parent()` on whatever address it is given. An address with no code, or a contract with no
    /// such function, makes every approval function and both principal views revert with no reason, not with
    /// `OnlyThePrincipal` as the interface says. Nothing is stored.
    function test_finding_VB2_approval_anAddressThatIsNotAVault_revertsWithNoReason() public {
        (H.Terms memory t, bytes32 id) = _rejectedDeal(vault, AG0_PK);
        Early memory e = _acceptOf(t, id, true);
        H.Mutual memory m = _mutualNow(id, _allToTheSeller(t));
        address[3] memory notVaults = [stranger, address(usdc), address(rules)];
        for (uint256 i; i < notVaults.length; ++i) {
            _revertsWithNoReason(abi.encodeCall(module.approveAccept, (id, notVaults[i], e.m)));
            _revertsWithNoReason(abi.encodeCall(module.approveMutual, (id, notVaults[i], m)));
            _revertsWithNoReason(abi.encodeCall(module.withdrawApproval, (id, notVaults[i])));
            _revertsWithNoReason(abi.encodeCall(module.principalAcceptMessage, (id, notVaults[i], e.m)));
            _revertsWithNoReason(abi.encodeCall(module.principalMutualMessage, (id, notVaults[i], m)));
            assertEq(_stored(notVaults[i], id), bytes32(0));
        }
    }

    /// The vault's answer when the message names `fake` as the buyer and the agent signs beside it.
    function _saysThroughAFake(bytes32 id, address fake, H.Mutual memory m, bytes32 digest)
        internal
        view
        returns (bool)
    {
        m.buyerSignature = "";
        bytes memory message = abi.encodeCall(module.principalMutualMessage, (id, fake, m));
        assertEq(module.buyerMessage(message).digest, digest, "the module answers for the fake");
        return _says(vault, digest, abi.encode(address(module), message, _ecdsa(AG0_PK, digest)));
    }

    /// A contract that answers `parent()` and `principal()` as it likes gets approvals stored under its own address
    /// only. Naming the real vault as its parent hands the say to the real principal, not to its maker.
    function test_approval_aVaultThatLiesAboutItsParent_writesOnlyUnderItsOwnAddress() public {
        (H.Terms memory t, bytes32 id) = _rejectedDeal(vault, AG0_PK);
        address attacker = vm.addr(AG0_PK);
        H.Mutual memory m = _mutualNow(id, _allToTheSeller(t));
        bytes32 digest = _mutualDigest(t, id, m);
        address top = address(new Audit09FakeVault(address(0), attacker));
        address below = address(new Audit09FakeVault(top, address(0)));
        address under = address(new Audit09FakeVault(address(vault), attacker));

        vm.startPrank(attacker);
        module.approveMutual(id, top, m);
        module.approveMutual(id, below, m);
        vm.expectRevert(IHoldbackModule.OnlyThePrincipal.selector);
        module.approveMutual(id, under, m);
        vm.stopPrank();

        assertEq(_stored(top, id), digest);
        assertEq(_stored(below, id), digest);
        assertEq(_stored(address(vault), id), bytes32(0), "nothing under the real vault");

        // The same message, carried by the agent: through the real vault's name, and through each fake's.
        _expect(
            _attempt(address(vault), _mutualCall(t, id, m, _principals(0, AG0_PK))),
            false,
            "the real vault has no approval"
        );
        assertFalse(_saysThroughAFake(id, top, m, digest), "the vault is not the fake");
        assertFalse(_saysThroughAFake(id, below, m, digest), "nor the fake below it");

        // The real principal may write under a contract that names the real vault as its parent; it gains nothing.
        vm.prank(principal);
        module.approveMutual(id, under, m);
        assertEq(_stored(address(vault), id), bytes32(0));
        _expect(_attempt(address(vault), _mutualCall(t, id, m, _principals(0, AG0_PK))), false, "still no approval");
    }

    /// A contract that names itself as its parent only burns its caller's gas.
    function test_approval_aParentLoop_onlyBurnsItsCallersGas() public {
        (H.Terms memory t, bytes32 id) = _rejectedDeal(vault, AG0_PK);
        H.Mutual memory m = _mutualNow(id, _allToTheSeller(t));
        Audit09FakeVault loop = new Audit09FakeVault(address(0), principal);
        loop.setParent(address(loop));
        vm.prank(principal);
        (bool ok,) = address(module).call{gas: 2_000_000}(abi.encodeCall(module.approveMutual, (id, address(loop), m)));
        assertFalse(ok);
        assertEq(_stored(address(loop), id), bytes32(0));
    }

    // One approval, one digest, one deal, one vault

    /// An approval under one vault of a tree says nothing for another vault of the same tree, though the top
    /// principal wrote both and a settlement's digest names no buyer.
    function test_approval_underAnotherVaultOfTheSameTree_refused() public {
        (H.Terms memory t, bytes32 id) = _rejectedDeal(c1, AG1_PK);
        H.Mutual memory m = _mutualNow(id, _allToTheSeller(t));
        vm.startPrank(principal);
        module.approveMutual(id, address(vault), m);
        module.approveMutual(id, address(c2), m);
        vm.stopPrank();
        assertEq(_stored(address(vault), id), _mutualDigest(t, id, m));
        _expect(
            _attempt(address(c1), _mutualCall(t, id, m, _principals(0, AG1_PK))), false, "stored under the wrong vaults"
        );
        vm.prank(principal);
        module.approveMutual(id, address(c1), m);
        _expect(
            _attempt(address(c1), _mutualCall(t, id, m, _principals(0, AG1_PK))),
            true,
            "stored under the vault that paid"
        );
    }

    function _answersOnlyItsOwn(H.EarlyAccept memory other) internal {
        (H.Terms memory t, bytes32 id) = _rejectedDeal(vault, AG0_PK);
        Early memory e = _acceptOf(t, id, true);
        vm.prank(principal);
        module.approveAccept(id, address(vault), e.m);
        assertTrue(_says(vault, _earlyDigest(t, id, e.m), _acceptEnvelope(t, id, e.m, _principals(0, AG0_PK))));
        vm.assume(
            other.attempt != e.m.attempt || other.deliveryHash != e.m.deliveryHash || !other.afterReject
                || other.nonce != e.m.nonce || other.expiresAt != e.m.expiresAt
        );
        bytes memory envelope = _acceptEnvelope(t, id, other, _principals(0, AG0_PK));
        assertFalse(_says(vault, _earlyDigest(t, id, other), envelope), "another accept");
        assertFalse(_says(vault, _earlyDigest(t, id, e.m), envelope), "the approved digest through another message");
    }

    /// An approved accept answers for exactly its own fields. Any other accept of the same deal gets a no.
    function testFuzz_approval_answersOnlyItsOwnDigest(
        uint8 attempt,
        bytes32 deliveryHash,
        bool afterReject,
        bytes32 nonce,
        uint64 expiresAt
    ) public {
        _answersOnlyItsOwn(H.EarlyAccept(attempt, deliveryHash, afterReject, nonce, expiresAt, ""));
    }

    /// An accept's approval does not answer for a settlement of the same deal, nor for the same accept on another
    /// deal of the same vault.
    function test_approval_answersNoOtherMessageAndNoOtherDeal() public {
        (H.Terms memory t1, bytes32 id1) = _rejectedDeal(vault, AG0_PK);
        (H.Terms memory t2, bytes32 id2) = _rejectedDeal(vault, AG0_PK);
        _principalApprovesTheAccept(t1, id1);
        H.Mutual memory m = _mutualNow(id1, _allToTheSeller(t1));
        _expect(_attempt(address(vault), _mutualCall(t1, id1, m, _principals(0, AG0_PK))), false, "a settlement");
        _expect(_carried(t2, id2, AG0_PK), false, "another deal");
        _expect(_carried(t1, id1, AG0_PK), true, "the approved accept");
    }

    // A handover and a hand-back

    /// As documented: an approval counts only while the principal that gave it is the principal, and counts again if
    /// the vault comes back to it. The principal in between can clear it; the one that gave it cannot while it is out.
    function test_approval_acrossAHandover_andAHandBack() public {
        _toTheWallet();
        (H.Terms memory t, bytes32 id) = _rejectedDeal(vault, AG0_PK);
        bytes32 digest = _earlyDigest(t, id, _acceptOf(t, id, true).m);
        wallet.execute(
            address(module), abi.encodeCall(module.approveAccept, (id, address(vault), _acceptOf(t, id, true).m))
        );
        _expect(_carried(t, id, AG0_PK), true, "approved");

        address next = vm.addr(NEWP_PK);
        wallet.execute(address(vault), abi.encodeCall(vault.proposePrincipal, (next, "")));
        _expect(_carried(t, id, AG0_PK), true, "a proposal changes nothing");
        vm.prank(next);
        vault.acceptPrincipal("");
        _expect(_carried(t, id, AG0_PK), false, "the vault has another principal");
        assertEq(_stored(address(vault), id), digest, "the record is still there");
        assertEq(_storedBy(address(vault), id), address(wallet));
        vm.expectRevert(IHoldbackModule.OnlyThePrincipal.selector);
        wallet.execute(address(module), abi.encodeCall(module.withdrawApproval, (id, address(vault))));

        uint256 between = vm.snapshotState();
        // The vault comes back: the old approval counts again, with no new transaction on the module.
        _backToTheWallet(next);
        Outcome memory o = _carried(t, id, AG0_PK);
        assertTrue(o.landed, "it counts again");
        assertEq(o.toSeller, PRICE);
        vm.revertToState(between);

        // The principal in between clears it, and it stays cleared after the hand-back.
        vm.expectEmit(true, true, true, true, address(module));
        emit ApprovalWithdrawn(address(vault), id, next, digest);
        vm.prank(next);
        module.withdrawApproval(id, address(vault));
        _backToTheWallet(next);
        _expect(_carried(t, id, AG0_PK), false, "cleared in between");
    }

    /// The same for a child vault's deal: the approval follows the top vault's principal.
    function test_approval_forAChildVaultsDeal_followsTheTopVaultsHandover() public {
        (H.Terms memory t, bytes32 id) = _rejectedDeal(c2, AG2_PK);
        H.Mutual memory m = _mutualNow(id, _partly(t));
        vm.prank(principal);
        module.approveMutual(id, address(c2), m);
        bytes memory split = _mutualCall(t, id, m, _principals(0, AG2_PK));
        _expect(_attempt(address(c2), split), true, "approved");
        _handOver();
        _expect(_attempt(address(c2), split), false, "the top vault has another principal");
        vm.prank(principal);
        vm.expectRevert(IHoldbackModule.OnlyThePrincipal.selector);
        module.approveMutual(id, address(c2), m);
        vm.prank(vm.addr(NEWP_PK));
        module.approveMutual(id, address(c2), m);
        _expect(_attempt(address(c2), split), true, "the new principal's own approval");
    }

    // The signature beside a stored approval

    /// What a stored approval still needs, and who asks for it. The module's view answers with the approval alone.
    /// The vault then asks for a 65-byte ECDSA signature of the same digest by any key that signs for the grant that
    /// paid: the agent while its path is live, or a live controller above it. It need not be the agent's.
    function test_finding_VB3_approval_besideAStoppedAgent_whatIsNeeded_andByWhichContract() public {
        _toTheWallet();
        (H.Terms memory t, bytes32 id) = _rejectedDeal(vault, AG0_PK);
        Early memory e = _acceptOf(t, id, true);
        wallet.execute(address(module), abi.encodeCall(module.approveAccept, (id, address(vault), e.m)));
        wallet.execute(address(vault), abi.encodeCall(vault.setPaused, (ag0, true, "")));

        // The module: yes for the approved message, whoever carries it.
        assertEq(module.principalAcceptMessage(id, address(vault), e.m).digest, _earlyDigest(t, id, e.m));
        // The vault: no beside the stopped agent's signature, a stranger's, or the seller's.
        assertFalse(vault.signsFor(vm.addr(AG0_PK), ag0));
        _expect(_carried(t, id, AG0_PK), false, "the paused agent");
        _expect(_carried(t, id, OTHER_PK), false, "a stranger");
        _expect(_carried(t, id, SELLER_PK), false, "the seller");

        // A live controller above the stopped agent carries the owner's approval.
        assertTrue(vault.signsFor(vm.addr(MID0_PK), ag0));
        Outcome memory o = _carried(t, id, MID0_PK);
        assertTrue(o.landed, "the controller above carries it");
        assertEq(o.toSeller, PRICE);

        // The agent, resumed, carries it again.
        uint256 paused = vm.snapshotState();
        wallet.execute(address(vault), abi.encodeCall(vault.setPaused, (ag0, false, "")));
        _expect(_carried(t, id, AG0_PK), true, "the resumed agent");
        vm.revertToState(paused);

        // K-29: with every key on the path closed, a contract owner has no one to sign beside it, and the price returns.
        wallet.execute(address(vault), abi.encodeCall(vault.close, (mid0, "")));
        _expect(_carried(t, id, MID0_PK), false, "the closed controller");
        _expect(_carried(t, id, AG0_PK), false, "the agent below it");
        uint256 before = usdc.balanceOf(address(vault));
        vm.warp(block.timestamp + GRACE);
        rules.triggerRefund(t);
        assertEq(usdc.balanceOf(address(vault)) - before, PRICE);
    }

    /// As documented: a withdrawal clears the stored approval and nothing else. A message the principal signed with
    /// its key stays good until its own end time.
    function test_approval_aWithdrawalDoesNotReachAMessageThePrincipalSigned() public {
        (H.Terms memory t, bytes32 id) = _rejectedDeal(vault, AG0_PK);
        bytes memory signed = _acceptCall(t, id, true, _principals(PRINCIPAL_PK, AG0_PK));
        _principalApprovesTheAccept(t, id);
        _expect(_carried(t, id, AG0_PK), true, "the stored approval");
        vm.prank(principal);
        module.withdrawApproval(id, address(vault));
        _expect(_carried(t, id, AG0_PK), false, "withdrawn");
        _expect(_attempt(address(vault), signed), true, "the signed message is out of its reach");
    }

    // After the deal ended

    function _longTerms() internal returns (H.Terms memory t) {
        t = _bterms(vault);
        uint64 now_ = uint64(block.timestamp);
        t.timing.offerExpiresAt = now_ + 10 days;
        t.timing.fundBy = now_ + 11 days;
        t.timing.deliverBy = now_ + 12 days;
        t.timing.judgeBy = now_ + 13 days;
        t.timing.fallbackBy = now_ + 14 days;
        t.timing.rejectGraceSec = GRACE;
    }

    /// The approved accept of `t`, asked of the vault for `digest` through whatever `module` and `rules` are.
    function _saysForTheStored(H.Terms memory t, bytes32 id, bytes32 digest) internal view returns (bool) {
        Early memory e = _acceptOf(t, id, true);
        return _says(vault, digest, _acceptEnvelope(t, id, e.m, _principals(0, AG0_PK)));
    }

    /// An approval is never cleared by the deal's end. It stays stored after the refund and after `close`, and pays
    /// nothing: the same terms cannot fund again on the same rules contract, and when a second rules deployment
    /// funds the same commitment ID through its own module, the old approval answers for neither module.
    function test_finding_VB4_approval_outlivesItsDeal_andAnswersNothingWhenTheIdIsUsedAgain() public {
        (rules1, module1) = (rules, module);
        H.Terms memory t = _longTerms();
        bytes32 id = _fundAs(t, AG0_PK);
        _deliverTo(t, id);
        _reject(t, id);
        bytes32 digest1 = _earlyDigest(t, id, _acceptOf(t, id, true).m);
        _principalApprovesTheAccept(t, id);

        vm.warp(block.timestamp + GRACE);
        rules.triggerRefund(t);
        assertTrue(_saysForTheStored(t, id, digest1), "ended, not closed: still a yes");
        assertFalse(_carried(t, id, AG0_PK).landed, "Holdback takes nothing on an ended deal");
        module.close(t);
        assertEq(_stored(address(vault), id), digest1, "the record outlives the deal");
        assertFalse(_saysForTheStored(t, id, digest1), "closed: a no");

        // The same terms on the same rules contract: refused, so the ID is never used again there.
        _expectFundRefused(
            t,
            _agreeAs(t, AG0_PK),
            abi.encodeWithSelector(IHoldbackRules.WrongStage.selector, IHoldbackRules.Stage.Refunded)
        );

        // A second rules deployment and its module. The commitment ID has no domain, so it is the same.
        rules = new HoldbackRules(escrow, address(collector3009), MARGIN, sim, address(usdc), 0);
        module = new HoldbackModule(rules, true);
        address payee = module.payee();
        vm.prank(principal);
        vault.setModule(address(module), payee, "");
        assertEq(_fundAs(t, AG0_PK), id, "the same ID, open again in the vault");
        _deliverTo(t, id);
        _reject(t, id);
        _theOldApprovalAnswersNothing(t, id, digest1);
    }

    function _theOldApprovalAnswersNothing(H.Terms memory t, bytes32 id, bytes32 digest1) internal {
        bytes32 digest2 = _earlyDigest(t, id, _acceptOf(t, id, true).m);
        assertTrue(digest2 != digest1, "another domain, another digest");
        (bytes32 old,) = module1.approvalOf(address(vault), id);
        assertEq(old, digest1, "still stored in the old module");

        // The new deal, asked through the new module: it holds no approval.
        _expect(_carried(t, id, AG0_PK), false, "the new module has none");
        // Asked through the old module, which holds the old approval: it rebuilds the old digest and did not pay.
        HoldbackModule module2 = module;
        module = module1;
        assertFalse(_saysForTheStored(t, id, digest2), "the new digest through the old module");
        assertFalse(_saysForTheStored(t, id, digest1), "the old digest: the old module no longer has the deal");
        module = module2;

        // The principal approves the new deal on the new module, and it pays once.
        _principalApprovesTheAccept(t, id);
        Outcome memory o = _carried(t, id, AG0_PK);
        assertTrue(o.landed);
        assertEq(o.toSeller, PRICE);
    }

    /// The module checks nothing about the deal when it stores an approval: not that it is funded, not that the vault
    /// paid it. One written before the funding answers once the deal is open; one for a deal the vault never pays
    /// answers nothing.
    function test_finding_VB4_approval_writtenBeforeTheFunding_answersOnceTheDealIsOpen() public {
        H.Terms memory t = _bterms(vault);
        t.timing.rejectGraceSec = GRACE;
        bytes32 id = hx.id(t);
        H.Mutual memory m;
        m.payouts = _allToTheSeller(t);
        m.nonce = keccak256("n1 mutual");
        m.expiresAt = type(uint64).max;
        vm.startPrank(principal);
        module.approveMutual(id, address(vault), m);
        module.approveMutual(keccak256("no such deal"), address(vault), m);
        vm.stopPrank();
        assertTrue(
            _stored(address(vault), keccak256("no such deal")) != bytes32(0), "stored for a deal that does not exist"
        );
        assertFalse(
            _says(vault, _mutualDigest(t, id, m), _mutualEnvelope(t, id, m, _principals(0, AG0_PK))),
            "not funded: the vault has no deal"
        );
        assertEq(_fundAs(t, AG0_PK), id);
        Outcome memory o = _attempt(address(vault), _mutualCall(t, id, m, _principals(0, AG0_PK)));
        assertTrue(o.landed, "approved before the funding");
        assertEq(o.toSeller, PRICE);
    }
}

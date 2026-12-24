// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {AuthCaptureEscrow} from "commerce-payments/AuthCaptureEscrow.sol";
import {IHoldbackRules} from "holdback/IHoldbackRules.sol";
import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestVault} from "../../src/ICrestVault.sol";
import {HoldbackModule} from "../../src/modules/holdback/HoldbackModule.sol";
import {IHoldbackModule} from "../../src/modules/holdback/IHoldbackModule.sol";
import {VaultBuyerBase} from "../VaultBuyerBase.sol";

/// A payer that is not a vault. The module calls its `charge` as it would a vault's; it uses the call to attack a real
/// vault, then answers yes to everything so its own deal funds from its own balance.
contract EvilPayer {
    address public victim;
    address public agent;
    address public rulesContract;
    bytes public direct;
    bool public chargeLanded;
    bool public directLanded;
    bool public called;

    function arm(address victim_, address agent_, address rules_, bytes calldata direct_) external {
        (victim, agent, rulesContract, direct) = (victim_, agent_, rules_, direct_);
    }

    function charge(address, uint256, bytes32, bytes32, uint256, bytes32) external {
        called = true;
        try ICrestVault(victim).charge(agent, 1, bytes32(0), keccak256("x"), type(uint256).max, bytes32(0)) {
            chargeLanded = true;
        } catch {}
        (bool ok,) = rulesContract.call(direct);
        directLanded = ok;
    }

    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return 0x1626ba7e;
    }
}

/// A seller that is a contract. Its ERC-1271 answer tries to write (here, to count), which a static call refuses.
contract WritingSeller {
    uint256 public asked;

    function isValidSignature(bytes32, bytes calldata) external returns (bytes4) {
        asked += 1;
        return 0x1626ba7e;
    }
}

/// A seller that is a contract and only reads.
contract ReadingSeller {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return 0x1626ba7e;
    }
}

/// One transaction: an honest funding through the module, then a second call of the attacker's.
contract SameTx {
    function run(address first, bytes calldata a, address second, bytes calldata b) external returns (bool landed) {
        (bool ok, bytes memory ret) = first.call(a);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        (landed,) = second.call(b);
    }
}

/// VA-7. A token whose transfer calls back, and the pieces of a payment record no vault ever paid: any contract can be
/// an operator of the shared escrow, and an operator names its own token collector.
contract ReclaimHookToken {
    mapping(address => uint256) public balanceOf;
    address public hook;

    function arm(address hook_) external {
        hook = hook_;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        if (hook != address(0)) FakeRecordOperator(hook).onTransfer();
        return true;
    }
}

contract FakeCollector {
    function collectorType() external pure returns (uint8) {
        return 0; // TokenCollector.CollectorType.Payment
    }

    function collectTokens(
        AuthCaptureEscrow.PaymentInfo calldata pi,
        address tokenStore,
        uint256 amount,
        bytes calldata
    ) external {
        ReclaimHookToken(pi.token).mint(tokenStore, amount);
    }
}

contract FakeRecordOperator {
    AuthCaptureEscrow public immutable ESCROW;
    address public fundTarget;
    bytes public fundCall;
    bool public fundingLanded;
    bytes4 public fundingError;
    address public realToken;
    address public vault;
    uint256 public donation;
    bool public called;

    constructor(AuthCaptureEscrow escrow_) {
        ESCROW = escrow_;
    }

    function authorize(AuthCaptureEscrow.PaymentInfo calldata pi, address collector) external {
        ESCROW.authorize(pi, pi.maxAmount, collector, "");
    }

    function arm(address target, bytes calldata call_, address realToken_, address vault_, uint256 donation_)
        external
    {
        (fundTarget, fundCall, realToken, vault, donation) = (target, call_, realToken_, vault_, donation_);
    }

    /// Runs inside the vault's `reclaim`, between its two balance reads.
    function onTransfer() external {
        called = true;
        (bool ok, bytes memory ret) = fundTarget.call(fundCall);
        fundingLanded = ok;
        fundingError = bytes4(ret);
        if (donation != 0) {
            (bool sent,) = realToken.call(abi.encodeWithSignature("transfer(address,uint256)", vault, donation));
            require(sent);
        }
    }
}

/// The analysis of 2026-12-22 (docs/audit/known-issues.md): the Holdback module, the vault as the buyer, and what the vault signs after funding.
contract AuditHoldbackSeamTest is VaultBuyerBase {
    /// A second key the agent holds, which no list names.
    uint256 internal constant AGENT_SELLER_PK = 0xA6E27;
    address internal agentSeller;
    /// A listed merchant's payout address that is no one's signing key.
    address internal payout;

    struct Bal {
        uint256 vault_;
        uint256 payout_;
        uint256 adj;
        uint256 fb;
        uint256 ap;
        uint256 store;
        uint256 others;
    }

    function setUp() public override {
        super.setUp();
        agentSeller = vm.addr(AGENT_SELLER_PK);
        payout = makeAddr("merchant payout");
        vm.startPrank(principal);
        allowList.set(vault, agentGrant, module.counterpartyOf(payout, adjudicator, fallbackAdj, appealAdj), true, "");
        vault.setCaps(agentGrant, _caps(HOLD, 100 * HOLD, type(uint128).max, 50, true, true), "");
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ helpers

    /// Terms the vault buys and pays, whose money goes to the listed `payout`, offered by `sellerKey`.
    function _t(address sellerKey) internal returns (H.Terms memory t) {
        t = _bterms(vault);
        t.seller = sellerKey;
        t.sellerPayoutAddress = payout;
    }

    function _fund(H.Terms memory t, uint256 buyerPk, uint256 sellerPk) internal returns (bytes32) {
        return module.agreeAndFund(
            t,
            _sellerSig(t, sellerPk),
            _acceptance(t, ADJ_PK),
            _agreeAs(t, buyerPk),
            H.Funding({signature: new bytes(65)})
        );
    }

    function _one(address to, uint256 amount) internal pure returns (H.Payout[] memory p) {
        p = new H.Payout[](1);
        p[0] = H.Payout(to, amount);
    }

    /// A settlement that names the posted delivery when there is one.
    function _mutual(H.Terms memory t, bytes32 id, H.Payout[] memory p, uint256 buyerPk, uint256 sellerPk)
        internal
        view
        returns (H.Mutual memory m)
    {
        bytes32 dh = rules.deliveryHashOf(id);
        m.hasDelivery = dh != bytes32(0);
        m.deliveryHash = dh;
        m.payouts = p;
        m.nonce = keccak256("mutual");
        m.expiresAt = type(uint64).max;
        bytes32 digest = _mutualDigest(t, id, m);
        m.buyerSignature = _wrap(abi.encodeCall(module.mutualMessage, (id, t.buyer, m)), digest, buyerPk);
        m.sellerSignature = _sign(sellerPk, hx.mutual(id, t.token, m));
    }

    /// The same settlement with the principal's own signature inside, which a payout to any address but the vault needs.
    function _mutualByPrincipal(H.Terms memory t, bytes32 id, H.Payout[] memory p, uint256 signerPk, uint256 sellerPk)
        internal
        view
        returns (H.Mutual memory m)
    {
        m = _mutual(t, id, p, signerPk, sellerPk);
        bytes memory sellerSignature = m.sellerSignature;
        _signMutual(t, id, m, PRINCIPAL_PK, signerPk);
        m.sellerSignature = sellerSignature;
    }

    function _post(H.Terms memory t, bytes32 id, uint256 sellerPk) internal {
        (H.Delivery memory d,) = _deliveryTo(t.buyer);
        rules.deliver(t, d, _deliverySig(id, d, sellerPk));
    }

    function _early(H.Terms memory t, bytes32 id, uint256 buyerPk, uint256 sellerPk)
        internal
        view
        returns (Early memory e)
    {
        (e.d, e.k) = _deliveryTo(t.buyer);
        e.dsig = _deliverySig(id, e.d, sellerPk);
        e.m = H.EarlyAccept({
            attempt: 1,
            deliveryHash: hx.delivery(id, e.d),
            afterReject: false,
            nonce: keccak256("early"),
            expiresAt: type(uint64).max,
            signature: ""
        });
        e.m.signature =
            _wrap(abi.encodeCall(module.earlyAcceptMessage, (id, t.buyer, e.m)), _earlyDigest(t, id, e.m), buyerPk);
    }

    function _expiryOf(H.Terms memory t) internal view returns (uint256) {
        return uint256(t.timing.fallbackBy) + t.timing.appealDecideSec + rules.EXPIRY_MARGIN();
    }

    function _bal() internal view returns (Bal memory b) {
        b.vault_ = usdc.balanceOf(address(vault));
        b.payout_ = usdc.balanceOf(payout);
        b.adj = usdc.balanceOf(adjudicator);
        b.fb = usdc.balanceOf(fallbackAdj);
        b.ap = usdc.balanceOf(appealAdj);
        b.store = usdc.balanceOf(escrow.getTokenStore(address(rules)));
        b.others = usdc.balanceOf(buyer) + usdc.balanceOf(seller) + usdc.balanceOf(agentSeller)
            + usdc.balanceOf(principal) + usdc.balanceOf(stranger) + usdc.balanceOf(relayer)
            + usdc.balanceOf(address(module)) + usdc.balanceOf(address(rules)) + usdc.balanceOf(address(collector3009))
            + usdc.balanceOf(address(escrow)) + usdc.balanceOf(address(this));
    }

    /// After a deal ended: where its hold went, measured from before its funding; that no other address gained; that
    /// nothing of it is left in the escrow; and that its commitment ends exactly once and the vault then signs nothing.
    function _expectEnded(
        string memory what,
        Bal memory b0,
        H.Terms memory t,
        bytes32 id,
        uint256 toPayout,
        uint256 toAdj,
        uint256 toFb,
        uint256 toAp
    ) internal {
        Bal memory b1 = _bal();
        assertEq(b1.payout_ - b0.payout_, toPayout, string.concat(what, ": payout"));
        assertEq(b1.adj - b0.adj, toAdj, string.concat(what, ": primary"));
        assertEq(b1.fb - b0.fb, toFb, string.concat(what, ": fallback"));
        assertEq(b1.ap - b0.ap, toAp, string.concat(what, ": appeal"));
        assertEq(b0.vault_ - b1.vault_, toPayout + toAdj + toFb + toAp, string.concat(what, ": the vault's loss"));
        assertEq(b1.store, b0.store, string.concat(what, ": nothing left in the escrow"));
        assertEq(b1.others, b0.others, string.concat(what, ": no other address gained or lost"));

        uint32 open = vault.getGrant(agentGrant).open;
        module.close(t);
        assertEq(vault.getGrant(agentGrant).open, open - 1, string.concat(what, ": one slot freed"));
        vm.expectRevert(ICrestVault.NotOpen.selector);
        module.close(t);
        H.Mutual memory m = _mutual(t, id, _one(address(vault), t.price), PRINCIPAL_PK, SELLER_PK);
        assertEq(
            vault.isValidSignature(_mutualDigest(t, id, m), m.buyerSignature),
            NO_1271,
            string.concat(what, ": the vault signs nothing for an ended commitment")
        );
    }

    function _decideAs(H.Terms memory t, bytes32 id, H.Decision memory m, address who, uint256 pk) internal {
        H.Delivery memory d;
        if (m.outcome == H.OUTCOME_ACCEPT) (d,) = _deliveryTo(t.buyer); // an accept names the posted delivery
        rules.decide(t, _signDecision(t, id, m, who, pk), d, "");
    }

    /// Funds, delivers, and has the primary escalate. Returns the escalation's time.
    function _escalatedByPrimary(H.Terms memory t, bytes32 id) internal returns (uint64 at) {
        _post(t, id, SELLER_PK);
        _decideAs(t, id, _decision(H.ROLE_PRIMARY, H.OUTCOME_ESCALATE), adjudicator, ADJ_PK);
        at = uint64(vm.getBlockTimestamp());
    }

    function _toFallback(H.Terms memory t, bytes32 id) internal {
        _post(t, id, SELLER_PK);
        vm.warp(t.timing.judgeBy);
        rules.triggerFallback(t);
    }

    // ================================================================== 1. Every way a funded hold ends

    /// Every decision path of the pinned rules contract: the price reaches only the terms' payout address, the fee only
    /// the adjudicator that decided, the rest only the vault; the signing seller key, the agent's key, the principal's
    /// key and every bystander get nothing; and the commitment then ends once.
    function test_everyDecisionEnding_paysOnlyThePayoutTheDeciderOrTheVault_andEndsOnce() public {
        Bal memory b0 = _bal();
        H.Terms memory t = _t(seller);
        bytes32 id = _fund(t, BUYER_PK, SELLER_PK);
        _post(t, id, SELLER_PK);
        _decideAs(t, id, _decision(H.ROLE_PRIMARY, H.OUTCOME_ACCEPT), adjudicator, ADJ_PK);
        _expectEnded("primary accept", b0, t, id, PRICE, FEE, 0, 0);

        b0 = _bal();
        t = _t(seller);
        id = _fund(t, BUYER_PK, SELLER_PK);
        _post(t, id, SELLER_PK);
        _decideAs(t, id, _decision(H.ROLE_PRIMARY, H.OUTCOME_REJECT), adjudicator, ADJ_PK);
        _expectEnded("primary reject", b0, t, id, 0, FEE, 0, 0);

        b0 = _bal();
        t = _t(seller);
        id = _fund(t, BUYER_PK, SELLER_PK);
        uint64 at = _escalatedByPrimary(t, id);
        vm.warp(at + 1);
        _decideAs(t, id, _beaconDecision(id, H.ROLE_APPEAL, H.OUTCOME_ACCEPT, at + 1), appealAdj, AP_PK);
        _expectEnded("escalated, appeal accept", b0, t, id, PRICE, 0, 0, FEE);

        b0 = _bal();
        t = _t(seller);
        id = _fund(t, BUYER_PK, SELLER_PK);
        at = _escalatedByPrimary(t, id);
        vm.warp(at + 1);
        _decideAs(t, id, _beaconDecision(id, H.ROLE_APPEAL, H.OUTCOME_REJECT, at + 1), appealAdj, AP_PK);
        _expectEnded("escalated, appeal reject", b0, t, id, 0, 0, 0, FEE);

        b0 = _bal();
        t = _t(seller);
        id = _fund(t, BUYER_PK, SELLER_PK);
        _toFallback(t, id);
        _decideAs(t, id, _beaconDecision(id, H.ROLE_FALLBACK, H.OUTCOME_ACCEPT, t.timing.judgeBy), fallbackAdj, FB_PK);
        _expectEnded("fallback accept", b0, t, id, PRICE, 0, FEE, 0);

        b0 = _bal();
        t = _t(seller);
        id = _fund(t, BUYER_PK, SELLER_PK);
        _toFallback(t, id);
        _decideAs(t, id, _beaconDecision(id, H.ROLE_FALLBACK, H.OUTCOME_REJECT, t.timing.judgeBy), fallbackAdj, FB_PK);
        _expectEnded("fallback reject", b0, t, id, 0, 0, FEE, 0);

        b0 = _bal();
        t = _t(seller);
        id = _fund(t, BUYER_PK, SELLER_PK);
        _toFallback(t, id);
        _decideAs(t, id, _beaconDecision(id, H.ROLE_FALLBACK, H.OUTCOME_ESCALATE, t.timing.judgeBy), fallbackAdj, FB_PK);
        at = uint64(vm.getBlockTimestamp());
        vm.warp(at + 1);
        _decideAs(t, id, _beaconDecision(id, H.ROLE_APPEAL, H.OUTCOME_ACCEPT, at + 1), appealAdj, AP_PK);
        _expectEnded("fallback escalates, appeal accept", b0, t, id, PRICE, 0, 0, FEE);
    }

    /// Every timeout path, and the escrow's own reclaim: the whole hold comes back to the vault, whoever calls.
    function test_everyTimeoutEnding_returnsTheWholeHoldToTheVault_whoeverCalls() public {
        Bal memory b0 = _bal();
        H.Terms memory t = _t(seller);
        bytes32 id = _fund(t, BUYER_PK, SELLER_PK);
        vm.warp(t.timing.deliverBy);
        vm.prank(stranger);
        rules.reclaim(t);
        _expectEnded("reclaim at the delivery deadline", b0, t, id, 0, 0, 0, 0);

        b0 = _bal();
        t = _t(seller);
        id = _fund(t, BUYER_PK, SELLER_PK);
        _toFallback(t, id);
        vm.warp(t.timing.fallbackBy);
        vm.prank(stranger);
        rules.triggerDefault(t);
        _expectEnded("the fallback's default", b0, t, id, 0, 0, 0, 0);

        b0 = _bal();
        t = _t(seller);
        id = _fund(t, BUYER_PK, SELLER_PK);
        uint64 at = _escalatedByPrimary(t, id);
        vm.warp(uint256(at) + t.timing.appealDecideSec);
        vm.prank(stranger);
        rules.triggerDefault(t);
        _expectEnded("the appeal adjudicator's default", b0, t, id, 0, 0, 0, 0);

        // The escrow's reclaim after its expiry, from Held and from Delivered, by a stranger through the vault.
        b0 = _bal();
        t = _t(seller);
        id = _fund(t, BUYER_PK, SELLER_PK);
        H.Terms memory t2 = _t(seller);
        bytes32 id2 = _fund(t2, BUYER_PK, SELLER_PK);
        _post(t2, id2, SELLER_PK);
        vm.warp(_expiryOf(t));
        vm.startPrank(stranger);
        vault.reclaim(address(module), _pi(t));
        vault.reclaim(address(module), _pi(t2));
        vm.stopPrank();
        Bal memory b1 = _bal();
        assertEq(b1.vault_, b0.vault_, "both holds are back in the vault");
        assertEq(b1.store, b0.store);
        assertEq(b1.others, b0.others);
        // Holdback's timeouts still close both deals, with nothing left to move.
        rules.reclaim(t);
        rules.triggerFallback(t2);
        rules.triggerDefault(t2);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Refunded));
        assertEq(uint8(_stage(id2)), uint8(IHoldbackRules.Stage.Refunded));
        assertEq(_bal().vault_, b0.vault_, "and move nothing more");
        module.close(t);
        module.close(t2);
        assertEq(vault.getGrant(agentGrant).open, 0);
    }

    /// Every ending a buyer signature makes: an early accept (from Held and from Delivered) and a settlement in each of
    /// the four open stages. The price splits only between the payout address and the vault; the fee always comes back.
    function test_everyBuyerSignedEnding_splitsThePriceBetweenThePayoutAndTheVault_andReturnsTheFee() public {
        Bal memory b0 = _bal();
        H.Terms memory t = _t(seller);
        bytes32 id = _fund(t, BUYER_PK, SELLER_PK);
        _acceptEarly(t, _early(t, id, BUYER_PK, SELLER_PK));
        _expectEnded("early accept from Held", b0, t, id, PRICE, 0, 0, 0);

        b0 = _bal();
        t = _t(seller);
        id = _fund(t, BUYER_PK, SELLER_PK);
        _post(t, id, SELLER_PK);
        vm.warp(t.timing.judgeBy + 1); // after the primary's deadline, while no one has triggered the fallback
        _acceptEarly(t, _early(t, id, BUYER_PK, SELLER_PK));
        _expectEnded("early accept from Delivered, after judgeBy", b0, t, id, PRICE, 0, 0, 0);

        b0 = _bal();
        t = _t(seller);
        id = _fund(t, BUYER_PK, SELLER_PK);
        _settle(t, _mutualByPrincipal(t, id, _one(payout, PRICE), BUYER_PK, SELLER_PK));
        _expectEnded("settlement in Held, all to the payout", b0, t, id, PRICE, 0, 0, 0);

        b0 = _bal();
        t = _t(seller);
        id = _fund(t, BUYER_PK, SELLER_PK);
        _post(t, id, SELLER_PK);
        H.Payout[] memory split = new H.Payout[](2);
        split[0] = H.Payout(payout, 1_000_000);
        split[1] = H.Payout(address(vault), PRICE - 1_000_000);
        _settle(t, _mutualByPrincipal(t, id, split, BUYER_PK, SELLER_PK));
        _expectEnded("settlement in Delivered, a split", b0, t, id, 1_000_000, 0, 0, 0);

        b0 = _bal();
        t = _t(seller);
        id = _fund(t, BUYER_PK, SELLER_PK);
        _toFallback(t, id);
        _settle(t, _mutualByPrincipal(t, id, _one(payout, PRICE), BUYER_PK, SELLER_PK));
        _expectEnded("settlement in FallbackJudging", b0, t, id, PRICE, 0, 0, 0);

        b0 = _bal();
        t = _t(seller);
        id = _fund(t, BUYER_PK, SELLER_PK);
        _escalatedByPrimary(t, id);
        _settle(t, _mutualByPrincipal(t, id, _one(payout, PRICE), BUYER_PK, SELLER_PK));
        _expectEnded("settlement in Escalated", b0, t, id, PRICE, 0, 0, 0);
    }

    // ================================================================== 2. What the agent's key signs after funding

    /// VA-5, on the 0.9 module. The counterparty key binds the payout address and the three adjudicators, not the
    /// seller's signing key, so an agent can still name a second key of its own as the seller. Its settlement to the
    /// listed payout address is refused all the same: only the principal's signature sends money anywhere but the vault.
    function test_VA5_theAgentAsItsOwnSeller_cannotSettleThePriceToTheListedPayout_withoutThePrincipal() public {
        Bal memory b0 = _bal();
        H.Terms memory t = _t(agentSeller);
        bytes32 id = _fund(t, BUYER_PK, AGENT_SELLER_PK);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held));
        assertEq(rules.deliveryHashOf(id), bytes32(0), "nothing delivered");

        _expectSettleRefused(
            t, _mutual(t, id, _one(payout, PRICE), BUYER_PK, AGENT_SELLER_PK), IHoldbackRules.BadSignature.selector
        );
        _settle(t, _mutualByPrincipal(t, id, _one(payout, PRICE), BUYER_PK, AGENT_SELLER_PK));

        Bal memory b1 = _bal();
        assertEq(b1.payout_ - b0.payout_, PRICE, "the whole price went to the listed payout address");
        assertEq(b0.vault_ - b1.vault_, PRICE, "the fee came back");
        assertEq(b1.others, b0.others, "the agent's keys got nothing");
        assertEq(b1.adj, b0.adj);
    }

    /// The principal's signature, with the seller's, settles over an adjudication under way, up to the last second
    /// before the default that would refund the vault in full. The agent's own is refused there too.
    function test_thePrincipalAndTheSeller_settleOverAnEscalation_evenAtTheLastSecondBeforeTheDefault() public {
        Bal memory b0 = _bal();
        H.Terms memory t = _t(seller);
        bytes32 id = _fund(t, BUYER_PK, SELLER_PK);
        uint64 at = _escalatedByPrimary(t, id);
        vm.warp(uint256(at) + t.timing.appealDecideSec - 1);
        vm.expectRevert(IHoldbackRules.TooEarly.selector);
        rules.triggerDefault(t);
        _expectSettleRefused(
            t, _mutual(t, id, _one(payout, PRICE), BUYER_PK, SELLER_PK), IHoldbackRules.BadSignature.selector
        );
        _settle(t, _mutualByPrincipal(t, id, _one(payout, PRICE), BUYER_PK, SELLER_PK));
        assertEq(_bal().payout_ - b0.payout_, PRICE);
        vm.warp(uint256(at) + t.timing.appealDecideSec);
        vm.expectRevert(abi.encodeWithSelector(IHoldbackRules.WrongStage.selector, IHoldbackRules.Stage.Settled));
        rules.triggerDefault(t);
    }

    /// What the agent's signature for the vault cannot do on a funded deal.
    function test_afterFunding_whatTheAgentsSignatureCannotDo() public {
        H.Terms memory t = _t(agentSeller);
        bytes32 id = _fund(t, BUYER_PK, AGENT_SELLER_PK);

        // Pay any address but the terms' payout address or the vault, even with the principal's signature inside: the
        // agent's key, its seller key, the principal.
        address[4] memory others = [buyer, agentSeller, principal, adjudicator];
        for (uint256 i; i < others.length; i++) {
            _expectSettleRefused(
                t,
                _mutualByPrincipal(t, id, _one(others[i], PRICE), BUYER_PK, AGENT_SELLER_PK),
                IHoldbackRules.InvalidMessage.selector
            );
        }
        // Touch the fee, or pay more or less than the price.
        _expectSettleRefused(
            t,
            _mutualByPrincipal(t, id, _one(payout, PRICE + FEE), BUYER_PK, AGENT_SELLER_PK),
            IHoldbackRules.InvalidMessage.selector
        );
        _expectSettleRefused(
            t,
            _mutualByPrincipal(t, id, _one(payout, PRICE - 1), BUYER_PK, AGENT_SELLER_PK),
            IHoldbackRules.InvalidMessage.selector
        );
        // Settle without the terms' seller: the agent's own key in the seller's place.
        H.Mutual memory m = _mutualByPrincipal(t, id, _one(payout, PRICE), BUYER_PK, BUYER_PK);
        _expectSettleRefused(t, m, IHoldbackRules.BadSignature.selector);
        // Accept early without a delivery the terms' seller signed.
        Early memory e = _early(t, id, BUYER_PK, BUYER_PK);
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.earlyAccept(t, e.m, e.d, e.dsig, e.k);

        // Sign as any other party. The vault has no message view for a delivery, a decision or an acceptance, so no
        // wrapper makes it answer for one of those digests.
        (H.Delivery memory d,) = _deliveryTo(t.buyer);
        bytes32 deliveryDigest = rules.typedDataHash(hx.delivery(id, d));
        H.Acceptance memory acc = _acceptance(t, ADJ_PK);
        bytes32 acceptanceDigest = rules.typedDataHash(hx.acceptance(id, t, acc));
        H.Decision memory dec = _decision(H.ROLE_PRIMARY, H.OUTCOME_REJECT);
        bytes32 decisionDigest = rules.typedDataHash(hx.decision(id, address(vault), t, dec));
        H.Agree memory ag = _agreeAs(t, BUYER_PK);
        // A settlement that pays anyone but the vault is no message of the agent's: the module refuses to read it, and
        // the vault reverts. One that pays the vault back is read, and answers only its own digest.
        vm.expectRevert(IHoldbackModule.OnlyThePrincipal.selector);
        module.mutualMessage(id, address(vault), m);
        for (uint256 i; i < 2; i++) {
            bytes memory paysOut = _wrap(
                abi.encodeCall(module.mutualMessage, (id, address(vault), m)),
                deliveryDigest,
                i == 0 ? BUYER_PK : PRINCIPAL_PK
            );
            vm.expectRevert(IHoldbackModule.NotABuyerMessage.selector);
            vault.isValidSignature(deliveryDigest, paysOut);
        }
        m = _mutual(t, id, _one(address(vault), PRICE), BUYER_PK, AGENT_SELLER_PK);
        bytes[4] memory views = [
            abi.encodeCall(module.termsMessage, (t)),
            abi.encodeCall(module.agreeMessage, (t, ag)),
            abi.encodeCall(module.earlyAcceptMessage, (id, address(vault), e.m)),
            abi.encodeCall(module.mutualMessage, (id, address(vault), m))
        ];
        bytes32[3] memory digests = [deliveryDigest, acceptanceDigest, decisionDigest];
        for (uint256 i; i < views.length; i++) {
            for (uint256 j; j < digests.length; j++) {
                assertEq(vault.isValidSignature(digests[j], _wrap(views[i], digests[j], BUYER_PK)), NO_1271);
                assertEq(vault.isValidSignature(digests[j], _wrap(views[i], digests[j], PRINCIPAL_PK)), NO_1271);
            }
        }
    }

    /// Only a pause, a close or an expiry on the path silences the agent on funded deals. Taking away every way to pay
    /// (a per-payment limit of 0, no open slot, the merchant off the list) does not: the agent still releases a hold.
    function test_observe_aLimitOfZero_noOpenSlot_andAnUnlisting_doNotSilenceTheAgentOnAFundedDeal() public {
        H.Terms memory t = _t(seller);
        bytes32 id = _fund(t, BUYER_PK, SELLER_PK);
        vm.startPrank(principal);
        vault.setCaps(agentGrant, _caps(0, 0, 0, 0, true, false), "nothing more");
        allowList.set(vault, agentGrant, module.counterpartyOf(payout, adjudicator, fallbackAdj, appealAdj), false, "");
        vm.stopPrank();
        H.Terms memory next = _t(seller);
        bytes memory s = _sellerSig(next, SELLER_PK);
        H.Acceptance memory acc = _acceptance(next, ADJ_PK);
        H.Agree memory ag = _agreeAs(next, BUYER_PK);
        vm.expectRevert();
        module.agreeAndFund(next, s, acc, ag, H.Funding({signature: new bytes(65)}));

        uint256 before = usdc.balanceOf(payout);
        _acceptEarly(t, _early(t, id, BUYER_PK, SELLER_PK));
        assertEq(usdc.balanceOf(payout) - before, PRICE, "the agent released the funded hold all the same");
    }

    /// A key that never had authority over the paying grant: one granted after the funding beside the paying grant,
    /// one granted below it, and the paying grant's own key after it was moved to a new grant under the same parent.
    function test_aKeyGrantedBesideOrBelowThePayingGrantAfterFunding_andAMovedKey_cannotSign() public {
        H.Terms memory t = _t(seller);
        bytes32 id = _fund(t, BUYER_PK, SELLER_PK);
        vm.prank(principal);
        vault.grant(ROOT, sub2, _wide(), 0, "beside");
        vm.prank(buyer);
        vault.grant(agentGrant, sub, _wide(), 0, "below");

        _expectEarlyRefused(t, _early(t, id, SUB2_PK, SELLER_PK));
        _expectEarlyRefused(t, _early(t, id, SUB_PK, SELLER_PK));
        _expectSettleRefused(
            t, _mutual(t, id, _one(payout, PRICE), SUB_PK, SELLER_PK), IHoldbackRules.BadSignature.selector
        );

        vm.prank(principal);
        uint256 moved = vault.grant(ROOT, buyer, _wide(), "moved", "");
        assertTrue(vault.pathLive(moved));
        assertFalse(vault.signsFor(buyer, agentGrant), "the moved key no longer signs for its old grant's deals");
        _expectEarlyRefused(t, _early(t, id, BUYER_PK, SELLER_PK));
        assertTrue(vault.signsFor(principal, agentGrant));
        _acceptEarly(t, _early(t, id, PRINCIPAL_PK, SELLER_PK));
    }

    /// The principal replaces the module with a new instance for the same rules contract. Deals the old instance paid
    /// have no buyer's voice through either: the vault answers only through the instance that paid, while it is
    /// enabled. The old instance still ends its commitments, and the new one still reaches the escrow's reclaim.
    function test_observe_aReplacedModuleInstance_leavesItsFundedDealsWithoutABuyersVoice() public {
        H.Terms memory t = _t(seller);
        bytes32 id = _fund(t, BUYER_PK, SELLER_PK);
        HoldbackModule old = module;
        HoldbackModule fresh = new HoldbackModule(rules, true);
        address payee = fresh.payee();
        vm.startPrank(principal);
        vault.setModule(address(old), address(0), "replaced");
        vault.setModule(address(fresh), payee, "the new instance");
        vm.stopPrank();

        H.Mutual memory viaOld = _mutual(t, id, _one(address(vault), PRICE), PRINCIPAL_PK, SELLER_PK);
        module = fresh;
        H.Mutual memory viaFresh = _mutual(t, id, _one(address(vault), PRICE), PRINCIPAL_PK, SELLER_PK);
        module = old;
        _expectSettleRefused(t, viaOld, IHoldbackRules.BadSignature.selector);
        _expectSettleRefused(t, viaFresh, IHoldbackRules.BadSignature.selector);

        vm.warp(_expiryOf(t));
        vm.expectRevert(ICrestVault.NotOpen.selector);
        fresh.close(t);
        uint256 before = usdc.balanceOf(address(vault));
        AuthCaptureEscrow.PaymentInfo memory pi = _pi(t);
        vm.expectRevert(ICrestVault.ModuleNotEnabled.selector);
        vault.reclaim(address(old), pi);
        vault.reclaim(address(fresh), pi);
        assertEq(usdc.balanceOf(address(vault)) - before, HOLD);
        old.close(t);
        assertEq(vault.getGrant(agentGrant).open, 0, "a disabled instance still ends what it opened");
    }

    /// The vault is never the seller's side. With a module that also takes the agent's key as the buyer, terms that
    /// name the vault as the seller of a deal it pays cannot fund: the vault answers the terms digest only as the buyer.
    function test_theVaultCannotBeMadeTheSeller_ofADealItPays() public {
        _useLegacyModule();
        H.Terms memory t = _vterms(address(vault), buyer);
        t.seller = address(vault);
        H.Agree memory ag = _agree(t, BUYER_PK);
        H.Acceptance memory acc = _acceptance(t, ADJ_PK);
        bytes32 termsDigest = rules.typedDataHash(hx.id(t));
        uint256[2] memory pks = [BUYER_PK, PRINCIPAL_PK];
        for (uint256 i; i < pks.length; i++) {
            bytes memory offer = _wrap(abi.encodeCall(module.termsMessage, (t)), termsDigest, pks[i]);
            assertEq(vault.isValidSignature(termsDigest, offer), NO_1271);
            vm.expectRevert(IHoldbackRules.BadSignature.selector);
            module.agreeAndFund(t, offer, acc, ag, H.Funding({signature: new bytes(65)}));
        }
        assertEq(vault.getGrant(agentGrant).spent, 0);

        // A deal the vault paid with the agent's key as the buyer: the settlement digest names no buyer, so the vault
        // answers a refund when a message says the vault is the buyer. Holdback asks only the deal's buyer and seller, and
        // the vault is neither here nor can be made either.
        H.Terms memory u = _vterms(address(vault), buyer);
        bytes32 id = _fundVia(u, BUYER_PK);
        H.Mutual memory m;
        m.payouts = _one(address(vault), PRICE);
        m.nonce = keccak256("mutual");
        m.expiresAt = type(uint64).max;
        bytes32 digest = _mutualDigest(u, id, m);
        bytes memory blob = _wrap(abi.encodeCall(module.mutualMessage, (id, address(vault), m)), digest, BUYER_PK);
        assertEq(vault.isValidSignature(digest, blob), MAGIC_1271, "the vault answers, though no one asks it");
        m.buyerSignature = blob; // offered as the buyer's half: Holdback asks the agent's key, not the vault
        m.sellerSignature = _sign(SELLER_PK, hx.mutual(id, u.token, m));
        _expectSettleRefused(u, m, IHoldbackRules.BadSignature.selector);
        m.buyerSignature = _sign(BUYER_PK, hx.mutual(id, u.token, m));
        m.sellerSignature = blob; // offered as the seller's half
        _expectSettleRefused(u, m, IHoldbackRules.BadSignature.selector);
    }

    // ================================================================== 3. agreeAndFund

    /// The counterparty key binds each of the four addresses money can reach, and nothing else: not the seller's
    /// signing key, and not how the hold splits between the price and the adjudication fee.
    function test_theCounterpartyKey_bindsThePayoutAndEachAdjudicator_notTheSellerKeyNorTheFeeSplit() public {
        address other = makeAddr("unlisted");
        for (uint256 i; i < 4; i++) {
            H.Terms memory t = _t(seller);
            if (i == 0) t.sellerPayoutAddress = other;
            if (i == 1) t.adjudicator = vm.addr(OTHER_PK);
            if (i == 2) t.fallbackAdjudicator = other;
            if (i == 3) t.appealAdjudicator = other;
            bytes memory s = _sellerSig(t, SELLER_PK);
            H.Acceptance memory acc = _acceptance(t, i == 1 ? OTHER_PK : ADJ_PK);
            H.Agree memory ag = _agreeAs(t, BUYER_PK);
            vm.expectRevert(abi.encodeWithSelector(ICrestVault.CounterpartyNotAllowed.selector, agentGrant));
            module.agreeAndFund(t, s, acc, ag, H.Funding({signature: new bytes(65)}));
        }
        H.Terms memory u = _t(vm.addr(OTHER_PK));
        (u.price, u.fee) = (1, HOLD - 1);
        _fund(u, BUYER_PK, OTHER_PK);
        assertEq(vault.getGrant(agentGrant).spent, HOLD, "an unlisted seller key and any fee split fund");
    }

    /// VA-6. The list approves a payout address with its adjudicators; the grant's limits bound the hold, not the fee
    /// inside it. Terms that put nearly the whole per-payment limit in the fee send it to the listed adjudicator on any
    /// decision, accept or reject, and nothing to the merchant.
    function test_finding_VA6_theFeeIsUnbounded_aListedAdjudicatorReceivesNearlyTheWholePerPaymentLimit() public {
        Bal memory b0 = _bal();
        H.Terms memory t = _t(agentSeller);
        (t.price, t.fee) = (1, HOLD - 1);
        bytes32 id = _fund(t, BUYER_PK, AGENT_SELLER_PK);
        _post(t, id, AGENT_SELLER_PK);
        _decideAs(t, id, _decision(H.ROLE_PRIMARY, H.OUTCOME_REJECT), adjudicator, ADJ_PK);
        Bal memory b1 = _bal();
        assertEq(b1.adj - b0.adj, HOLD - 1, "the adjudicator took the hold as its fee");
        assertEq(b1.payout_, b0.payout_, "the merchant got nothing");
        assertEq(b0.vault_ - b1.vault_, HOLD - 1);
    }

    /// Terms whose address or deadline words carry bits above their type: the module and the rules contract read the
    /// same calldata, so they cannot be made to disagree. Either the call reverts, or it funds exactly the clean deal.
    function test_dirtyTermsWords_neverMakeTheModuleAndTheRulesDisagree() public {
        uint8[19] memory words = [3, 4, 5, 6, 9, 11, 12, 13, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28];
        uint256 reverted;
        for (uint256 i; i < words.length; i++) {
            H.Terms memory t = _t(seller);
            bytes memory cd = abi.encodeCall(
                module.agreeAndFund,
                (t, _sellerSig(t, SELLER_PK), _acceptance(t, ADJ_PK), _agreeAs(t, BUYER_PK), H.Funding(new bytes(65)))
            );
            uint256 at = 4 + 32 * uint256(words[i]);
            assertEq(uint8(cd[at]), 0, "a clean high byte");
            cd[at] = 0x01;
            uint256 spent = vault.getGrant(agentGrant).spent;
            uint256 bal = usdc.balanceOf(address(vault));
            (bool ok,) = address(module).call(cd);
            if (!ok) {
                reverted++;
                assertEq(vault.getGrant(agentGrant).spent, spent, "a refused call counts nothing");
                assertEq(usdc.balanceOf(address(vault)), bal);
            } else {
                bytes32 id = hx.id(t);
                assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "the clean deal, nothing else");
                assertEq(vault.getOpen(id).amount, HOLD);
                assertEq(bal - usdc.balanceOf(address(vault)), HOLD);
            }
        }
        emit log_named_uint("dirty words that reverted, of 19", reverted);
    }

    /// A payment address that is not a vault: the module calls its `charge` and goes on. The payer uses that call to
    /// charge a real vault as if it were a module, and to fund a real vault's deal straight at the rules contract with
    /// the agent's valid agreement. Neither lands; the payer's own deal funds from its own balance.
    function test_aPayerThatIsNotAVault_reentersDuringCharge_andReachesNoVault() public {
        EvilPayer evil = new EvilPayer();
        usdc.mint(address(evil), HOLD);

        H.Terms memory victimDeal = _t(seller);
        bytes memory direct = abi.encodeCall(
            rules.agreeAndFund,
            (
                victimDeal,
                _sellerSig(victimDeal, SELLER_PK),
                _acceptance(victimDeal, ADJ_PK),
                _agreeAs(victimDeal, BUYER_PK),
                H.Funding({signature: new bytes(65)})
            )
        );
        evil.arm(address(vault), buyer, address(rules), direct);

        H.Terms memory t = _vterms(address(evil), address(evil));
        H.Agree memory ag = H.Agree({nonce: keccak256("agree"), expiresAt: t.timing.offerExpiresAt, signature: ""});
        ag.signature = abi.encode(address(module), bytes(""), _ecdsa(OTHER_PK, _agreeDigest(t, ag)));
        Bal memory b0 = _bal();
        bytes32 id = module.agreeAndFund(
            t, _sellerSig(t, SELLER_PK), _acceptance(t, ADJ_PK), ag, H.Funding({signature: new bytes(65)})
        );

        assertTrue(evil.called());
        assertFalse(evil.chargeLanded(), "a payer is not a module");
        assertFalse(evil.directLanded(), "the vault's yes on the agreement funds nothing without a charge");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held));
        assertEq(usdc.balanceOf(address(evil)), 0, "the payer paid its own deal");
        assertEq(_bal().vault_, b0.vault_, "the vault paid nothing");
        assertEq(vault.getGrant(agentGrant).spent, 0);
        assertEq(uint8(_stage(hx.id(victimDeal))), uint8(IHoldbackRules.Stage.None));
    }

    /// One transaction: an honest funding through the module, then a funding of a second vault deal straight at the
    /// rules contract, with the agent's valid agreement and seller and adjudicator signatures. The first charge's
    /// approval does not cover it.
    function test_aDirectFundingInTheSameTransactionAsACharge_movesNothing() public {
        SameTx batch = new SameTx();
        H.Terms memory t1 = _t(seller);
        H.Terms memory t2 = _t(seller);
        bytes memory a = abi.encodeCall(
            module.agreeAndFund,
            (t1, _sellerSig(t1, SELLER_PK), _acceptance(t1, ADJ_PK), _agreeAs(t1, BUYER_PK), H.Funding(new bytes(65)))
        );
        bytes memory b = abi.encodeCall(
            rules.agreeAndFund,
            (t2, _sellerSig(t2, SELLER_PK), _acceptance(t2, ADJ_PK), _agreeAs(t2, BUYER_PK), H.Funding(new bytes(65)))
        );
        // The same deal again, straight at the rules contract, in the same transaction.
        bytes memory again = abi.encodeCall(
            rules.agreeAndFund,
            (t1, _sellerSig(t1, SELLER_PK), _acceptance(t1, ADJ_PK), _agreeAs(t1, BUYER_PK), H.Funding(new bytes(65)))
        );
        uint256 snap = vm.snapshotState();
        assertFalse(batch.run(address(module), a, address(rules), b), "a second deal");
        assertEq(vault.getGrant(agentGrant).spent, HOLD, "one deal counted");
        assertEq(uint8(_stage(hx.id(t2))), uint8(IHoldbackRules.Stage.None));
        vm.revertToState(snap);
        assertFalse(batch.run(address(module), a, address(rules), again), "the same deal twice");
        assertEq(usdc.balanceOf(escrow.getTokenStore(address(rules))), HOLD, "one hold");
    }

    /// A seller that is a contract is asked through a static call during funding: one that writes is a no, and one
    /// that only reads funds like any seller. Neither can act on the vault between its charge and the token's pull.
    function test_aContractSeller_isAskedReadOnlyDuringFunding() public {
        WritingSeller w = new WritingSeller();
        H.Terms memory t = _t(address(w));
        H.Acceptance memory acc = _acceptance(t, ADJ_PK);
        H.Agree memory ag = _agreeAs(t, BUYER_PK);
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        module.agreeAndFund(t, "", acc, ag, H.Funding({signature: new bytes(65)}));
        assertEq(w.asked(), 0);
        assertEq(vault.getGrant(agentGrant).spent, 0);

        ReadingSeller r = new ReadingSeller();
        t = _t(address(r));
        bytes32 id = module.agreeAndFund(
            t, "", _acceptance(t, ADJ_PK), _agreeAs(t, BUYER_PK), H.Funding({signature: new bytes(65)})
        );
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held));
        assertEq(vault.getGrant(agentGrant).spent, HOLD);
    }

    /// A deal whose payment address is another vault, or whose buyer is: the agent holds grants in both vaults.
    function test_aDealThatNamesTwoVaults_isRefusedByBothModules() public {
        CrestVault other = CrestVault(factory.create(stranger, address(usdc), bytes32("other")));
        address payee = module.payee();
        vm.startPrank(stranger);
        other.setModule(address(module), payee, "");
        other.setModule(address(legacy), payee, "");
        other.grant(ROOT, buyer, _wide(), 0, "");
        vm.stopPrank();
        usdc.mint(address(other), 10 * HOLD);
        vm.prank(principal);
        vault.setModule(address(legacy), payee, "");

        // The buyer is this vault, the payer the other one.
        H.Terms memory t = _vterms(address(other), address(vault));
        bytes memory s = _sellerSig(t, SELLER_PK);
        H.Acceptance memory acc = _acceptance(t, ADJ_PK);
        H.Agree memory ag = _agreeAs(t, BUYER_PK);
        vm.expectRevert(IHoldbackModule.BuyerNotTheVault.selector);
        module.agreeAndFund(t, s, acc, ag, H.Funding({signature: new bytes(65)}));
        vm.expectRevert(ICrestVault.NoGrant.selector);
        legacy.agreeAndFund(t, s, acc, ag, H.Funding({signature: new bytes(65)}));
        assertEq(other.getGrant(other.grantOf(buyer)).spent, 0);
        assertEq(vault.getGrant(agentGrant).spent, 0);
    }

    // ================================================================== 4. close, endCommitment and the expiry

    /// One second before the escrow's expiry a buyer signature still captures and `close` is refused; at the expiry
    /// `close` lands and no capture can.
    function test_atTheEscrowsExpiry_closeAndTheLastCaptureSplitAtTheSameSecond() public {
        H.Terms memory t1 = _t(seller);
        bytes32 id1 = _fund(t1, BUYER_PK, SELLER_PK);
        H.Terms memory t2 = _t(seller);
        bytes32 id2 = _fund(t2, BUYER_PK, SELLER_PK);
        assertEq(_expiryOf(t1), _expiryOf(t2));

        vm.warp(_expiryOf(t1) - 1);
        vm.expectRevert(IHoldbackModule.NotEnded.selector);
        module.close(t1);
        vm.expectRevert(IHoldbackModule.NotEnded.selector);
        module.close(t2);
        uint256 before = usdc.balanceOf(payout);
        _settle(t1, _mutualByPrincipal(t1, id1, _one(payout, PRICE), BUYER_PK, SELLER_PK));
        assertEq(usdc.balanceOf(payout) - before, PRICE, "a capture in the last second");

        vm.warp(_expiryOf(t2));
        H.Mutual memory m = _mutualByPrincipal(t2, id2, _one(payout, PRICE), BUYER_PK, SELLER_PK);
        H.SealedKey memory none;
        H.Delivery memory nod = _noDelivery();
        vm.expectRevert(
            abi.encodeWithSelector(
                AuthCaptureEscrow.AfterAuthorizationExpiry.selector, uint48(_expiryOf(t2)), uint48(_expiryOf(t2))
            )
        );
        rules.mutualSettle(t2, m, nod, none);
        module.close(t2);
        module.close(t1);
        assertEq(vault.getGrant(agentGrant).open, 0);
        // The commitment ended, so the vault signs nothing more; the hold comes back by the escrow's reclaim.
        assertEq(vault.isValidSignature(_mutualDigest(t2, id2, m), m.buyerSignature), NO_1271);
        uint256 bal = usdc.balanceOf(address(vault));
        vault.reclaim(address(module), _pi(t2));
        assertEq(usdc.balanceOf(address(vault)) - bal, HOLD);
    }

    /// A commitment ends only for the vault that paid it, only through the module that opened it, and only once.
    function test_endingAnotherVaultsCommitment_orTwice_refused() public {
        CrestVault other = CrestVault(factory.create(principal, address(usdc), bytes32("second")));
        address payee = module.payee();
        vm.startPrank(principal);
        other.setModule(address(module), payee, "");
        uint256 g = other.grant(ROOT, buyer, _wide(), 0, "");
        vm.stopPrank();
        usdc.mint(address(other), 10 * HOLD);

        H.Terms memory mine = _t(seller);
        bytes32 id = _fund(mine, BUYER_PK, SELLER_PK);
        H.Terms memory theirs = _vterms(address(other), address(other));
        bytes32 id2 = module.agreeAndFund(
            theirs,
            _sellerSig(theirs, SELLER_PK),
            _acceptance(theirs, ADJ_PK),
            _agreeAs(theirs, BUYER_PK),
            H.Funding({signature: new bytes(65)})
        );
        // End the other vault's deal only: this vault's commitment stays open.
        vm.warp(theirs.timing.deliverBy);
        rules.reclaim(theirs);
        module.close(theirs);
        assertEq(other.getGrant(g).open, 0);
        assertEq(vault.getGrant(agentGrant).open, 1);
        assertEq(vault.getOpen(id).module, address(module));
        vm.expectRevert(ICrestVault.NotOpen.selector);
        module.close(theirs);
        // A stranger, the agent and the principal cannot end a commitment at the vault directly.
        address[3] memory callers = [stranger, buyer, principal];
        for (uint256 i; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(ICrestVault.NotOpen.selector);
            vault.endCommitment(id);
        }
        // The ended deal's terms with this vault as the payer are another deal, which this vault never opened.
        theirs.buyerPaymentAddress = address(vault);
        theirs.buyer = address(vault);
        vm.expectRevert(IHoldbackModule.NotEnded.selector);
        module.close(theirs);
        vm.warp(_expiryOf(theirs));
        vm.expectRevert(ICrestVault.NotOpen.selector);
        module.close(theirs);
        assertEq(vault.getOpen(id).module, address(module), "this vault's own deal is still open");
        id2;
    }

    /// VA-4. Neither the module nor the vault bounds a deal's deadlines, and a grant's own expiry does not bound how
    /// long its holds stay out. An agent that is its own seller funds a hold whose delivery deadline is a century away.
    /// After the principal stops the agent, nothing returns the money before that deadline: Holdback's refund and the
    /// escrow's reclaim are both too early, a settlement needs the seller's key (the agent's), and the open slot stays
    /// taken.
    function test_finding_VA4_anAgentLocksAHoldForACentury_andAfterAStopThePrincipalHasNoWayToBringItBack() public {
        uint64 century = 100 * 365 days;
        H.Terms memory t = _t(agentSeller);
        t.timing.deliverBy = uint64(vm.getBlockTimestamp()) + century;
        t.timing.judgeBy = t.timing.deliverBy + 1;
        t.timing.fallbackBy = t.timing.deliverBy + 2;
        uint256 before = usdc.balanceOf(address(vault));
        bytes32 id = _fund(t, BUYER_PK, AGENT_SELLER_PK);
        assertEq(before - usdc.balanceOf(address(vault)), HOLD);

        vm.prank(principal);
        vault.close(agentGrant, "the agent is stopped for good");

        vm.warp(vm.getBlockTimestamp() + 50 * 365 days);
        vm.expectRevert(IHoldbackRules.TooEarly.selector);
        rules.reclaim(t);
        AuthCaptureEscrow.PaymentInfo memory pi = _pi(t);
        vm.expectRevert(
            abi.encodeWithSelector(
                AuthCaptureEscrow.BeforeAuthorizationExpiry.selector,
                uint48(vm.getBlockTimestamp()),
                pi.authorizationExpiry
            )
        );
        vault.reclaim(address(module), pi);
        vm.expectRevert(IHoldbackModule.NotEnded.selector);
        module.close(t);
        // The principal signs for the vault, but a settlement needs the seller too, and the seller is the agent.
        H.Mutual memory m = _mutual(t, id, _one(address(vault), PRICE), PRINCIPAL_PK, PRINCIPAL_PK);
        _expectSettleRefused(t, m, IHoldbackRules.BadSignature.selector);
        // Nor can the listed merchant's own key cancel with the principal: it is not this deal's seller.
        m = _mutual(t, id, _one(address(vault), PRICE), PRINCIPAL_PK, SELLER_PK);
        _expectSettleRefused(t, m, IHoldbackRules.BadSignature.selector);
        assertEq(usdc.balanceOf(address(vault)), before - HOLD, "half a century on, the hold is still out");
        assertEq(vault.getGrant(agentGrant).open, 1, "and its slot still taken");
        assertEq(vault.getGrant(ROOT).open, 1);

        // Only the agent's seller key can let it go earlier.
        _settle(t, _mutual(t, id, _one(address(vault), PRICE), PRINCIPAL_PK, AGENT_SELLER_PK));
        assertEq(usdc.balanceOf(address(vault)), before);
    }
    /// VA-5, after a stop. The stop reaches the agent's signature as the buyer, not its signature as the seller it
    /// named. The principal and the listed merchant cannot cancel (the merchant's key is not the deal's seller); the
    /// stopped agent's seller key delivers in the last second, which shuts the refund at the delivery deadline and
    /// forces a decision whose fee the vault pays.

    function test_finding_VA5_afterAStop_theAgentAsTheSellerItNamed_vetoesACancel_blocksTheDeadlineRefund_andCostsTheFee(
    ) public {
        Bal memory b0 = _bal();
        H.Terms memory t = _t(agentSeller);
        bytes32 id = _fund(t, BUYER_PK, AGENT_SELLER_PK);
        vm.prank(principal);
        vault.close(agentGrant, "stopped for good");

        _expectSettleRefused(
            t, _mutual(t, id, _one(payout, PRICE), BUYER_PK, AGENT_SELLER_PK), IHoldbackRules.BadSignature.selector
        );
        _expectSettleRefused(
            t,
            _mutual(t, id, _one(address(vault), PRICE), PRINCIPAL_PK, SELLER_PK),
            IHoldbackRules.BadSignature.selector
        );

        vm.warp(t.timing.deliverBy - 1);
        _post(t, id, AGENT_SELLER_PK);
        vm.warp(t.timing.deliverBy);
        vm.expectRevert(abi.encodeWithSelector(IHoldbackRules.WrongStage.selector, IHoldbackRules.Stage.Delivered));
        rules.reclaim(t);
        _decideAs(t, id, _decision(H.ROLE_PRIMARY, H.OUTCOME_REJECT), adjudicator, ADJ_PK);
        Bal memory b1 = _bal();
        assertEq(b0.vault_ - b1.vault_, FEE, "the refund came back short of the fee");
        assertEq(b1.adj - b0.adj, FEE);
        assertEq(b1.others, b0.others);
    }

    /// Deals with no price or no fee end cleanly on each path and free their slot; a deal of nothing never funds.
    function test_zeroPriceAndZeroFeeDeals_endCleanly_andADealOfNothingNeverFunds() public {
        Bal memory b0 = _bal();
        H.Terms memory t = _t(seller);
        (t.price, t.fee) = (0, FEE);
        bytes32 id = _fund(t, BUYER_PK, SELLER_PK);
        _acceptEarly(t, _early(t, id, BUYER_PK, SELLER_PK));
        _expectEnded("fee only, early accept", b0, t, id, 0, 0, 0, 0);

        b0 = _bal();
        t = _t(seller);
        (t.price, t.fee) = (0, FEE);
        id = _fund(t, BUYER_PK, SELLER_PK);
        _post(t, id, SELLER_PK);
        _decideAs(t, id, _decision(H.ROLE_PRIMARY, H.OUTCOME_ACCEPT), adjudicator, ADJ_PK);
        _expectEnded("fee only, accept", b0, t, id, 0, FEE, 0, 0);

        b0 = _bal();
        t = _t(seller);
        (t.price, t.fee) = (PRICE, 0);
        id = _fund(t, BUYER_PK, SELLER_PK);
        _post(t, id, SELLER_PK);
        _decideAs(t, id, _decision(H.ROLE_PRIMARY, H.OUTCOME_REJECT), adjudicator, ADJ_PK);
        _expectEnded("price only, reject", b0, t, id, 0, 0, 0, 0);

        b0 = _bal();
        t = _t(seller);
        (t.price, t.fee) = (PRICE, 0);
        id = _fund(t, BUYER_PK, SELLER_PK);
        H.Payout[] memory none = new H.Payout[](0);
        none;
        _settle(t, _mutual(t, id, _one(address(vault), PRICE), BUYER_PK, SELLER_PK));
        _expectEnded("price only, settled back", b0, t, id, 0, 0, 0, 0);

        t = _t(seller);
        (t.price, t.fee) = (0, 0);
        bytes memory s = _sellerSig(t, SELLER_PK);
        H.Acceptance memory acc = _acceptance(t, ADJ_PK);
        H.Agree memory ag = _agreeAs(t, BUYER_PK);
        uint256 spent = vault.getGrant(agentGrant).spent;
        vm.expectRevert(AuthCaptureEscrow.ZeroAmount.selector);
        module.agreeAndFund(t, s, acc, ag, H.Funding({signature: new bytes(65)}));
        assertEq(vault.getGrant(agentGrant).spent, spent);
        assertEq(vault.getGrant(agentGrant).open, 0);
    }
    /// VA-7. `reclaim` takes any payment record that names the vault as its payer; it does not ask that the vault paid
    /// it, that its operator is the module's venue, or that its token is the vault's. A stranger registers a record of
    /// its own in the shared escrow (its own operator, its own collector, its own token), waits out the expiry it
    /// chose, and has the vault "reclaim" it. The vault then calls out to the stranger's token mid-call and emits
    /// `Reclaimed` for a hold it never paid, with whatever amount the stranger sends it meanwhile. Nothing leaves the
    /// vault, and a funding attempted from inside the call is refused by the escrow's reentrancy lock.

    function test_finding_VA7_aStrangersOwnPaymentRecord_makesTheVaultCallItsToken_andEmitReclaimed_forAHoldItNeverPaid(
    ) public {
        ReclaimHookToken junk = new ReclaimHookToken();
        FakeCollector fakeCollector = new FakeCollector();
        FakeRecordOperator op = new FakeRecordOperator(escrow);
        uint48 soon = uint48(vm.getBlockTimestamp() + 1);
        AuthCaptureEscrow.PaymentInfo memory pi = AuthCaptureEscrow.PaymentInfo({
            operator: address(op),
            payer: address(vault),
            receiver: stranger,
            token: address(junk),
            maxAmount: 1,
            preApprovalExpiry: soon,
            authorizationExpiry: soon,
            refundExpiry: soon,
            minFeeBps: 0,
            maxFeeBps: 0,
            feeReceiver: address(0),
            salt: 0
        });
        op.authorize(pi, address(fakeCollector));
        assertEq(vault.getGrant(ROOT).spent, 0, "the vault paid nothing for this record");

        H.Terms memory real = _t(seller);
        bytes memory fundCall = abi.encodeCall(
            module.agreeAndFund,
            (
                real,
                _sellerSig(real, SELLER_PK),
                _acceptance(real, ADJ_PK),
                _agreeAs(real, BUYER_PK),
                H.Funding({signature: new bytes(65)})
            )
        );
        usdc.mint(address(op), 7_000_000);
        op.arm(address(module), fundCall, address(usdc), address(vault), 7_000_000);
        junk.arm(address(op));

        vm.warp(soon);
        uint256 before = usdc.balanceOf(address(vault));
        vm.expectEmit(true, true, true, true, address(vault));
        emit ICrestVault.Reclaimed(address(module), address(escrow), 7_000_000);
        vm.prank(stranger);
        vault.reclaim(address(module), pi);

        assertTrue(op.called(), "the stranger's token ran inside the vault's reclaim");
        assertFalse(op.fundingLanded(), "a funding from inside it is refused");
        assertEq(op.fundingError(), bytes4(keccak256("Reentrancy()")), "by the escrow's lock");
        assertEq(junk.balanceOf(address(vault)), 1, "the vault now holds the stranger's token");
        assertEq(usdc.balanceOf(address(vault)) - before, 7_000_000, "the vault only gained");
        assertEq(vault.getGrant(agentGrant).spent, 0);
    }
}

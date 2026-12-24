// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {AuthCaptureEscrow} from "commerce-payments/AuthCaptureEscrow.sol";
import {ECDSA} from "solady/utils/ECDSA.sol";
import {HoldbackRules} from "holdback/HoldbackRules.sol";
import {IHoldbackRules} from "holdback/IHoldbackRules.sol";
import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestBuyerModule, ICrestVault} from "../../src/ICrestVault.sol";
import {HoldbackModule} from "../../src/modules/holdback/HoldbackModule.sol";
import {IHoldbackModule} from "../../src/modules/holdback/IHoldbackModule.sol";
import {Audit09Base} from "./Audit09Base.sol";

/// A stand-in for the module's previous build: the funding and message views of
/// `lib/holdback/vault/src/modules/holdback/HoldbackModule.sol` (176 lines, the build before sections 21 and 22),
/// copied without change to their logic and bound here to the 0.9 rules contract. The real 0.8 module is bound to
/// the 0.8 rules contract, which this copy of the repository does not hold, so this is the nearest thing that runs.
contract Audit09PreviousBuild is ICrestBuyerModule {
    error NotABuyerMessage();
    error BadBuyerSignature();
    error BuyerNotTheVault();

    HoldbackRules public immutable RULES;
    AuthCaptureEscrow internal immutable ESCROW;
    address internal immutable COLLECTOR;
    address internal immutable TOKEN;
    uint64 internal immutable EXPIRY_MARGIN;

    constructor(HoldbackRules rules) {
        RULES = rules;
        ESCROW = rules.ESCROW();
        COLLECTOR = rules.ERC3009_COLLECTOR();
        TOKEN = rules.TOKEN();
        EXPIRY_MARGIN = rules.EXPIRY_MARGIN();
    }

    function agreeAndFund(
        H.Terms calldata t,
        bytes calldata sellerSignature,
        H.Acceptance calldata acc,
        H.Agree calldata ag,
        H.Funding calldata f
    ) external returns (bytes32 id) {
        bytes32 commitment = H.commitmentId(t);
        if (t.buyer != t.buyerPaymentAddress) revert BuyerNotTheVault();
        ICrestVault(t.buyerPaymentAddress).charge(
            _agentOf(t, commitment, ag),
            t.price + t.fee,
            counterpartyOf(t.sellerPayoutAddress, t.adjudicator, t.fallbackAdjudicator, t.appealAdjudicator),
            commitment,
            t.timing.fundBy,
            _nonce(t, commitment)
        );
        id = RULES.agreeAndFund(t, sellerSignature, acc, ag, f);
    }

    function counterpartyOf(address payout, address adjudicator, address fallbackAdjudicator, address appealAdjudicator)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(payout, adjudicator, fallbackAdjudicator, appealAdjudicator));
    }

    function payee() external view returns (address) {
        return COLLECTOR;
    }

    function buyerMessage(bytes calldata message) external view returns (BuyerMessage memory) {
        bytes4 view_ = bytes4(message);
        if (
            view_ != this.agreeMessage.selector && view_ != this.earlyAcceptMessage.selector
                && view_ != this.mutualMessage.selector
        ) revert NotABuyerMessage();
        (bool ok, bytes memory ret) = address(this).staticcall(message);
        if (!ok) revert NotABuyerMessage();
        return abi.decode(ret, (BuyerMessage));
    }

    function agreeMessage(H.Terms calldata t, H.Agree calldata ag) external view returns (BuyerMessage memory) {
        bytes32 id = H.commitmentId(t);
        if (t.seller == t.buyer) revert NotABuyerMessage();
        return BuyerMessage({
            digest: RULES.typedDataHash(H.agreeHash(id, t.buyer, ag)),
            commitment: id,
            buyer: t.buyer,
            beforeFunding: true,
            payer: t.buyerPaymentAddress,
            amount: t.price + t.fee,
            counterparty: counterpartyOf(t.sellerPayoutAddress, t.adjudicator, t.fallbackAdjudicator, t.appealAdjudicator)
        });
    }

    /// The previous build: no question about `afterReject`.
    function earlyAcceptMessage(bytes32 id, address buyer, H.EarlyAccept calldata m)
        external
        view
        returns (BuyerMessage memory b)
    {
        (b.digest, b.commitment, b.buyer) = (RULES.typedDataHash(H.earlyAcceptHash(id, buyer, m)), id, buyer);
    }

    /// The previous build: no question about the payouts.
    function mutualMessage(bytes32 id, address buyer, H.Mutual calldata m)
        external
        view
        returns (BuyerMessage memory b)
    {
        (b.digest, b.commitment, b.buyer) = (RULES.typedDataHash(H.mutualHash(id, H.tokenIdHash(TOKEN), m)), id, buyer);
    }

    function _agentOf(H.Terms calldata t, bytes32 id, H.Agree calldata ag) internal view returns (address key) {
        if (ag.signature.length <= 65) revert BadBuyerSignature();
        (,, bytes memory ecdsa) = abi.decode(ag.signature, (address, bytes, bytes));
        if (ecdsa.length == 65) key = ECDSA.tryRecover(RULES.typedDataHash(H.agreeHash(id, t.buyer, ag)), ecdsa);
        if (key == address(0)) revert BadBuyerSignature();
    }

    /// The previous build: the 0.8 expiry, with no grace period in it.
    function _expiry(H.Terms calldata t) internal view returns (uint256) {
        return uint256(t.timing.fallbackBy) + t.timing.appealDecideSec + EXPIRY_MARGIN;
    }

    function _nonce(H.Terms calldata t, bytes32 id) internal view returns (bytes32) {
        uint48 expiry = uint48(_expiry(t));
        return ESCROW.getHash(
            AuthCaptureEscrow.PaymentInfo({
                operator: address(RULES),
                payer: address(0),
                receiver: t.sellerPayoutAddress,
                token: TOKEN,
                maxAmount: uint120(t.price + t.fee),
                preApprovalExpiry: uint48(t.timing.fundBy),
                authorizationExpiry: expiry,
                refundExpiry: expiry,
                minFeeBps: 0,
                maxFeeBps: 10_000,
                feeReceiver: address(0),
                salt: uint256(id)
            })
        );
    }
}

/// Every other door to a "no" cell of section 21's table: the other view for the same digest, the unsigned fields of
/// the vault's signature, odd payouts, a second module, and the views a buyer signs before funding.
contract Audit09DoorsTest is Audit09Base {
    Audit09PreviousBuild internal previous;

    function _rejectedDeal() internal returns (H.Terms memory t, bytes32 id) {
        (t, id) = _open(vault, AG0_PK);
        _deliverTo(t, id);
        _reject(t, id);
    }

    function _enable(address other) internal {
        address payee = module.payee();
        vm.prank(principal);
        vault.setModule(other, payee, "");
    }

    // The other view for the same digest

    /// A digest has two views. Whoever picks the view, the answer for a "no" cell needs the principal's approval:
    /// the plain view refuses the digest whoever signed, and the principal's view refuses it without the principal.
    function test_door_theOtherViewOfTheSameDigest_neverOpensANoCell() public {
        (H.Terms memory t, bytes32 id) = _rejectedDeal();
        uint256[3] memory signers = [AG0_PK, MID0_PK, PRINCIPAL_PK];

        Early memory e = _acceptOf(t, id, true);
        bytes32 digest = _earlyDigest(t, id, e.m);
        vm.expectRevert(IHoldbackModule.OnlyThePrincipal.selector);
        module.earlyAcceptMessage(id, address(vault), e.m);
        for (uint256 i; i < signers.length; ++i) {
            assertFalse(_says(vault, digest, _acceptEnvelope(t, id, e.m, _plain(signers[i]))), "plain accept view");
            assertEq(
                _says(vault, digest, _acceptEnvelope(t, id, e.m, _principals(signers[i], signers[i]))),
                signers[i] == PRINCIPAL_PK,
                "principal's accept view"
            );
        }

        H.Mutual memory m = _mutualNow(id, _allToTheSeller(t));
        digest = _mutualDigest(t, id, m);
        vm.expectRevert(IHoldbackModule.OnlyThePrincipal.selector);
        module.mutualMessage(id, address(vault), m);
        for (uint256 i; i < signers.length; ++i) {
            assertFalse(_says(vault, digest, _mutualEnvelope(t, id, m, _plain(signers[i]))), "plain mutual view");
            assertEq(
                _says(vault, digest, _mutualEnvelope(t, id, m, _principals(signers[i], signers[i]))),
                signers[i] == PRINCIPAL_PK,
                "principal's mutual view"
            );
        }
    }

    /// The principal signed a payment to the seller once. A relayer that rewraps its signature in the plain view gets
    /// a no; the agent that rewraps its own "yes" message in the principal's view gets a no.
    function test_door_aRelayerSwapsTheView_ofAFinishedSignature() public {
        (H.Terms memory t, bytes32 id) = _open(vault, AG0_PK);
        H.Mutual memory pay = _mutualNow(id, _allToTheSeller(t));
        bytes32 digest = _mutualDigest(t, id, pay);
        assertTrue(_says(vault, digest, _mutualEnvelope(t, id, pay, _principals(PRINCIPAL_PK, PRINCIPAL_PK))));
        assertFalse(_says(vault, digest, _mutualEnvelope(t, id, pay, _plain(PRINCIPAL_PK))), "rewrapped as plain");

        H.Mutual memory refund = _mutualNow(id, _fullRefund(t));
        digest = _mutualDigest(t, id, refund);
        assertTrue(_says(vault, digest, _mutualEnvelope(t, id, refund, _plain(AG0_PK))));
        assertFalse(_says(vault, digest, _mutualEnvelope(t, id, refund, _principals(AG0_PK, AG0_PK))), "rewrapped");
    }

    // The unsigned module field

    /// The four kinds of message for the rejected deal `id`, each asked of the vault through whatever `module` is.
    function _saysAnyOfFour(H.Terms memory t, bytes32 id, uint256 approverPk, uint256 signerPk)
        internal
        view
        returns (bool)
    {
        Early memory e = _acceptOf(t, id, true);
        H.Mutual memory pay = _mutualNow(id, _allToTheSeller(t));
        H.Mutual memory refund = _mutualNow(id, _fullRefund(t));
        return _says(vault, _earlyDigest(t, id, e.m), _acceptEnvelope(t, id, e.m, _principals(approverPk, signerPk)))
            || _says(vault, _mutualDigest(t, id, pay), _mutualEnvelope(t, id, pay, _principals(approverPk, signerPk)))
            || _says(vault, _mutualDigest(t, id, refund), _mutualEnvelope(t, id, refund, _plain(signerPk)))
            || _says(vault, _mutualDigest(t, id, refund), _mutualEnvelope(t, id, refund, _principals(approverPk, signerPk)));
    }

    /// Two more instances are enabled beside the one that paid: a second 0.9 module and one that also takes an agent's
    /// key as the buyer. Named in the signature, neither answers for the deal, even for the principal's own
    /// signature, and an approval stored in either says nothing.
    function test_door_anotherEnabledModuleNamedInTheSignature_answersForNothing() public {
        HoldbackModule second = new HoldbackModule(rules, true);
        _enable(address(second));
        _enable(address(legacy));
        (H.Terms memory t, bytes32 id) = _rejectedDeal();
        HoldbackModule paid = module;
        HoldbackModule[2] memory others = [second, legacy];

        for (uint256 i; i < others.length; ++i) {
            Early memory e = _acceptOf(t, id, true);
            vm.prank(principal);
            others[i].approveAccept(id, address(vault), e.m);
            module = others[i];
            assertFalse(_saysAnyOfFour(t, id, PRINCIPAL_PK, PRINCIPAL_PK), "the principal's own signatures");
            assertFalse(_saysAnyOfFour(t, id, 0, AG0_PK), "its stored approval, beside the agent's signature");
            module = paid;
        }
        Early memory accept = _acceptOf(t, id, true);
        bytes32 digest = _earlyDigest(t, id, accept.m);
        assertFalse(
            _says(vault, digest, _acceptEnvelope(t, id, accept.m, _principals(0, AG0_PK))),
            "no approval where it counts"
        );
        assertTrue(
            _says(vault, digest, _acceptEnvelope(t, id, accept.m, _principals(PRINCIPAL_PK, AG0_PK))),
            "the module that paid"
        );
    }

    /// The reverse: a deal the other instance paid is not this module's to answer for, nor to close.
    function test_door_aDealAnotherInstancePaid_isNotThisModulesToSign() public {
        HoldbackModule second = new HoldbackModule(rules, true);
        _enable(address(second));
        HoldbackModule first = module;
        module = second;
        (H.Terms memory t, bytes32 id) = _open(vault, AG0_PK);
        assertEq(vault.getOpen(id).module, address(second));
        module = first;
        H.Mutual memory pay = _mutualNow(id, _allToTheSeller(t));
        _expect(
            _attempt(address(vault), _mutualCall(t, id, pay, _principals(PRINCIPAL_PK, PRINCIPAL_PK))),
            false,
            "first names itself"
        );
        module = second;
        _send(_mutualCall(t, id, pay, _principals(PRINCIPAL_PK, PRINCIPAL_PK)));
        vm.expectRevert(ICrestVault.NotOpen.selector);
        first.close(t);
        second.close(t);
        assertEq(vault.getOpen(id).module, address(0));
    }

    /// K-1, restated for 0.9: with an instance that takes the agent's key as the buyer enabled beside this one, the
    /// agent buys through it with its own key and holds both "no" cells itself. The vault is never asked.
    function test_known_K1_anInstanceThatTakesTheAgentsKey_givesTheAgentBothNoCells() public {
        _enable(address(legacy));
        for (uint256 i; i < 2; ++i) {
            uint256 paid = _K1_theStoppedAgentPays(i == 0);
            assertEq(paid, PRICE, "the stopped agent paid the seller after a reject");
        }
    }

    function _K1_theStoppedAgentPays(bool byAccept) internal returns (uint256 paid) {
        address agent = vm.addr(AG0_PK);
        H.Terms memory t = _vterms(address(vault), agent);
        t.timing.rejectGraceSec = GRACE;
        bytes32 id = legacy.agreeAndFund(
            t,
            _sellerSig(t, SELLER_PK),
            _acceptance(t, ADJ_PK),
            _agree(t, AG0_PK),
            H.Funding({signature: new bytes(65)})
        );
        _deliverTo(t, id);
        _reject(t, id);
        vm.prank(principal);
        vault.setPaused(ag0, true, "");
        uint256 before = usdc.balanceOf(seller);
        if (byAccept) {
            Early memory e = _acceptOf(t, id, true);
            e.m.signature = _sign(AG0_PK, hx.early(id, agent, e.m));
            rules.earlyAccept(t, e.m, e.d, e.dsig, e.k);
        } else {
            H.Mutual memory m = _mutualNow(id, _allToTheSeller(t));
            m.buyerSignature = _sign(AG0_PK, hx.mutual(id, t.token, m));
            m.sellerSignature = _sign(SELLER_PK, hx.mutual(id, t.token, m));
            _settle(t, m);
        }
        paid = usdc.balanceOf(seller) - before;
        vm.prank(principal);
        vault.setPaused(ag0, false, "");
    }

    // A module with the previous build's views

    function _enablePrevious() internal {
        previous = new Audit09PreviousBuild(rules);
        _enable(address(previous));
    }

    function _agreeThroughPrevious(H.Terms memory t, uint256 pk) internal view returns (H.Agree memory a) {
        a = H.Agree({nonce: keccak256("agree"), expiresAt: t.timing.offerExpiresAt, signature: ""});
        a.signature =
            abi.encode(address(previous), abi.encodeCall(previous.agreeMessage, (t, a)), _ecdsa(pk, _agreeDigest(t, a)));
    }

    /// A deal this module paid stays under the rule: the previous build, named in the signature, answers for nothing.
    function test_twoModules_aDealThisModulePaid_isNotThePreviousBuildsToSign() public {
        _enablePrevious();
        (H.Terms memory t, bytes32 id) = _open(vault, AG0_PK);
        H.Mutual memory m = _mutualNow(id, _allToTheSeller(t));
        bytes32 digest = _mutualDigest(t, id, m);
        bytes memory message = abi.encodeCall(previous.mutualMessage, (id, address(vault), m));
        assertEq(previous.buyerMessage(message).digest, digest, "the previous build rebuilds the same digest");
        assertFalse(_says(vault, digest, abi.encode(address(previous), message, _ecdsa(AG0_PK, digest))), "the agent");
        assertFalse(
            _says(vault, digest, abi.encode(address(previous), message, _ecdsa(PRINCIPAL_PK, digest))), "the principal"
        );
        m.buyerSignature = abi.encode(address(previous), message, _ecdsa(AG0_PK, digest));
        m.sellerSignature = _sign(SELLER_PK, hx.mutual(id, t.token, m));
        _expectSettleRefused(t, m, IHoldbackRules.BadSignature.selector);
    }

    /// The principal-only rule is this module's, not the vault's: it binds the deals paid through this module. The
    /// agent pays through the previous build instead, and its own signature settles the whole price to the seller.
    function test_finding_VB1_twoModules_theAgentPaysThroughThePreviousBuild_andSettlesToTheSeller() public {
        _enablePrevious();
        H.Terms memory t = _bterms(vault);
        bytes32 id = previous.agreeAndFund(
            t,
            _sellerSig(t, SELLER_PK),
            _acceptance(t, ADJ_PK),
            _agreeThroughPrevious(t, AG0_PK),
            H.Funding({signature: new bytes(65)})
        );
        assertEq(vault.getOpen(id).module, address(previous));
        H.Mutual memory m = _mutualNow(id, _allToTheSeller(t));
        bytes32 digest = _mutualDigest(t, id, m);
        m.buyerSignature = abi.encode(
            address(previous), abi.encodeCall(previous.mutualMessage, (id, address(vault), m)), _ecdsa(AG0_PK, digest)
        );
        m.sellerSignature = _sign(SELLER_PK, hx.mutual(id, t.token, m));
        uint256 before = usdc.balanceOf(seller);
        _settle(t, m);
        assertEq(usdc.balanceOf(seller) - before, PRICE, "the agent alone paid the seller by a settlement");
    }

    /// With a grace period the previous build cannot fund at all: its expiry is not the rules contract's, so the
    /// token refuses the pull. So it never reaches an accept after a reject.
    function test_twoModules_thePreviousBuild_cannotFundADealWithAGracePeriod() public {
        _enablePrevious();
        H.Terms memory t = _bterms(vault);
        t.timing.rejectGraceSec = GRACE;
        H.Agree memory a = _agreeThroughPrevious(t, AG0_PK);
        bytes memory s = _sellerSig(t, SELLER_PK);
        H.Acceptance memory acc = _acceptance(t, ADJ_PK);
        uint256 before = usdc.balanceOf(address(vault));
        vm.expectRevert();
        previous.agreeAndFund(t, s, acc, a, H.Funding({signature: new bytes(65)}));
        assertEq(usdc.balanceOf(address(vault)), before);
        assertEq(vault.getOpen(hx.id(t)).module, address(0));
    }

    // The unsigned buyer field

    /// A settlement's digest names no buyer, so the module rebuilds it for any `buyer` it is given, and its payout
    /// check follows that argument. The vault answers only when the argument is the vault itself.
    function test_door_theBuyerArgument_isNotTheVault_inASettlement() public {
        (H.Terms memory t, bytes32 id) = _open(vault, AG0_PK);
        H.Mutual memory pay = _mutualNow(id, _allToTheSeller(t));
        bytes32 digest = _mutualDigest(t, id, pay);

        // Naming the seller's payout address as the buyer makes "every payout goes to the buyer" true for the module.
        assertEq(module.mutualMessage(id, t.sellerPayoutAddress, pay).digest, digest, "the module alone is satisfied");
        bytes memory message = abi.encodeCall(module.mutualMessage, (id, t.sellerPayoutAddress, pay));
        assertFalse(
            _says(vault, digest, abi.encode(address(module), message, _ecdsa(AG0_PK, digest))), "not that buyer"
        );
        assertFalse(
            _says(vault, digest, abi.encode(address(module), message, _ecdsa(PRINCIPAL_PK, digest))),
            "nor for the principal"
        );

        // A top vault the agent owns: the agent is the principal at the top of that tree.
        CrestVault own = CrestVault(factory.create(vm.addr(AG0_PK), address(usdc), bytes32("the agent's own")));
        pay.buyerSignature = _ecdsa(AG0_PK, digest);
        assertEq(module.principalMutualMessage(id, address(own), pay).digest, digest, "the module alone is satisfied");
        message = abi.encode(
            address(module),
            abi.encodeCall(module.principalMutualMessage, (id, address(own), pay)),
            _ecdsa(AG0_PK, digest)
        );
        assertFalse(_says(vault, digest, message), "the agent's own vault named as the buyer");
        assertFalse(_says(own, digest, message), "and that vault paid nothing");

        // Another vault of the same tree: the same top principal, a real approval, the wrong vault.
        pay.buyerSignature = _ecdsa(PRINCIPAL_PK, digest);
        message = abi.encode(
            address(module),
            abi.encodeCall(module.principalMutualMessage, (id, address(c1), pay)),
            _ecdsa(AG0_PK, digest)
        );
        assertFalse(_says(vault, digest, message), "a child vault named as the buyer");
        assertFalse(_says(c1, digest, message), "and the child paid nothing");
    }

    /// An accept names its buyer in the digest, so another buyer is another digest.
    function test_door_theBuyerArgument_isNotTheVault_inAnAccept() public {
        (H.Terms memory t, bytes32 id) = _rejectedDeal();
        CrestVault own = CrestVault(factory.create(vm.addr(AG0_PK), address(usdc), bytes32("the agent's own")));
        Early memory e = _acceptOf(t, id, true);
        bytes32 digest = _earlyDigest(t, id, e.m);
        e.m.signature = _ecdsa(AG0_PK, rules.typedDataHash(hx.early(id, address(own), e.m)));
        assertTrue(module.principalAcceptMessage(id, address(own), e.m).digest != digest, "the agent tops its own tree");
        bytes memory envelope = abi.encode(
            address(module),
            abi.encodeCall(module.principalAcceptMessage, (id, address(own), e.m)),
            _ecdsa(AG0_PK, digest)
        );
        assertFalse(_says(vault, digest, envelope), "an accept for another buyer");
        e.m.signature = envelope;
        _expectEarlyRefused(t, e);
    }

    // Payouts

    function _payouts(address a, uint256 x, address b, uint256 y) internal pure returns (H.Payout[] memory p) {
        p = new H.Payout[](2);
        p[0] = H.Payout(a, x);
        p[1] = H.Payout(b, y);
    }

    function _agentSettles(H.Terms memory t, bytes32 id, H.Payout[] memory p) internal returns (Outcome memory) {
        return _attempt(address(vault), _mutualCall(t, id, _mutualNow(id, p), _plain(AG0_PK)));
    }

    /// The agent's settlements with no payouts, with payouts that mix addresses, and with the vault named twice.
    function test_door_zeroMixedAndRepeatedPayouts() public {
        (H.Terms memory t, bytes32 id) = _open(vault, AG0_PK);

        // No payouts: the module has nothing to refuse and the vault says yes; the rules contract refuses the sum.
        H.Mutual memory m = _mutualNow(id, new H.Payout[](0));
        assertTrue(_says(vault, _mutualDigest(t, id, m), _mutualEnvelope(t, id, m, _plain(AG0_PK))));
        _expectError(
            _agentSettles(t, id, new H.Payout[](0)),
            IHoldbackRules.InvalidMessage.selector,
            "an empty settlement of a priced deal"
        );

        // The vault twice: lands, and all of it comes back.
        Outcome memory o = _agentSettles(t, id, _payouts(address(vault), PRICE - 7, address(vault), 7));
        assertTrue(o.landed, "two payouts to the vault");
        assertEq(o.toSeller, 0);
        assertEq(o.toVault, HOLD);

        // The seller anywhere in the list, for any amount.
        _expect(_agentSettles(t, id, _payouts(seller, 1, address(vault), PRICE - 1)), false, "the seller first");
        _expect(_agentSettles(t, id, _payouts(address(vault), PRICE - 1, seller, 1)), false, "the seller last");
        _expect(_agentSettles(t, id, _payouts(address(vault), PRICE, seller, PRICE)), false, "the seller on top");

        // A third address: the module refuses the agent, the rules contract refuses the principal.
        H.Payout[] memory third = _payouts(address(vault), PRICE - 1, vm.addr(AG0_PK), 1);
        _expect(_agentSettles(t, id, third), false, "the agent's own key");
        _expectError(
            _attempt(address(vault), _mutualCall(t, id, _mutualNow(id, third), _principals(PRINCIPAL_PK, PRINCIPAL_PK))),
            IHoldbackRules.InvalidMessage.selector,
            "Holdback pays the two addresses only"
        );
    }

    /// A deal with a price of 0: the agent's empty settlement lands, pays the seller nothing and returns the fee.
    function test_finding_VB6_anEmptySettlementOfAZeroPriceDeal_paysTheSellerNothing() public {
        H.Terms memory t = _bterms(vault);
        t.price = 0;
        t.timing.rejectGraceSec = GRACE;
        bytes32 id = _fundAs(t, AG0_PK);
        Outcome memory o = _agentSettles(t, id, new H.Payout[](0));
        assertTrue(o.landed);
        assertEq(o.toSeller, 0);
        assertEq(o.toVault, FEE);
    }

    /// Terms whose seller is paid at the vault's own address. Holdback counts every payout there as the seller's
    /// share and captures it, and it lands in the vault all the same.
    function test_door_theSellersPayoutAddressIsTheVault_theMoneyStillReturns() public {
        H.Terms memory t = _bterms(vault);
        t.sellerPayoutAddress = address(vault);
        t.timing.rejectGraceSec = GRACE;
        bytes32 id = _fundAs(t, AG0_PK);
        uint256 sellerKeyBefore = usdc.balanceOf(seller);
        Outcome memory o = _agentSettles(t, id, _fullRefund(t));
        assertTrue(o.landed);
        assertEq(o.toVault, HOLD, "price by capture, fee by void");
        assertEq(usdc.balanceOf(seller), sellerKeyBefore);
    }

    // The views a buyer signs before funding, asked after it

    /// Once the deal is paid, the grant that paid decides the terms and agreement views, not the dry run, and a yes
    /// there opens nothing a second time.
    function test_door_theTermsAndAgreementViews_afterFunding() public {
        (H.Terms memory t, bytes32 id) = _open(vault, AG0_PK);
        bytes32 termsDigest = rules.typedDataHash(id);
        H.Agree memory a = _agreeAs(t, AG0_PK);

        // A sibling with a live, wide grant passes the dry run of an unpaid deal; it is out of this one.
        vm.prank(principal);
        vault.setCaps(agentGrant, _wide(), "");
        assertTrue(_says(vault, termsDigest, _termsSig(t, AG0_PK)), "the paying agent");
        assertTrue(_says(vault, termsDigest, _termsSig(t, MID0_PK)), "the controller above");
        assertTrue(_says(vault, termsDigest, _termsSig(t, PRINCIPAL_PK)), "the principal");
        assertFalse(_says(vault, termsDigest, _termsSig(t, BUYER_PK)), "a sibling agent");
        assertFalse(_says(vault, termsDigest, _termsSig(t, OTHER_PK)), "a stranger");
        assertTrue(_says(vault, _agreeDigest(t, a), a.signature));
        assertFalse(_says(vault, _agreeDigest(t, a), _agreeAs(t, BUYER_PK).signature), "a sibling's agreement");

        _expectFundRefused(t, a, abi.encodeWithSelector(ICrestVault.CommitmentOpen.selector));
        bytes memory s = _sellerSig(t, SELLER_PK);
        H.Acceptance memory acc = _acceptance(t, ADJ_PK);
        vm.expectRevert(abi.encodeWithSelector(IHoldbackRules.WrongStage.selector, IHoldbackRules.Stage.Held));
        rules.agreeAndFund(t, s, acc, a, H.Funding({signature: new bytes(65)}));
    }

    /// Neither view rebuilds a payment's digest, so neither stands in for one; and the terms digest, which is also
    /// the seller's offer, is never the vault's to sign as its own seller.
    function test_door_theTermsAndAgreementViews_standInForNoPayment() public {
        (H.Terms memory t, bytes32 id) = _open(vault, AG0_PK);
        H.Agree memory a = _agreeAs(t, AG0_PK);
        H.Mutual memory pay = _mutualNow(id, _allToTheSeller(t));
        bytes32 payDigest = _mutualDigest(t, id, pay);
        bytes memory viaTerms = _wrap(abi.encodeCall(module.termsMessage, (t)), payDigest, PRINCIPAL_PK);
        assertFalse(_says(vault, payDigest, viaTerms));
        assertFalse(
            _says(vault, payDigest, _wrap(abi.encodeCall(module.agreeMessage, (t, a)), payDigest, PRINCIPAL_PK))
        );
        pay.buyerSignature = viaTerms;
        pay.sellerSignature = _sign(SELLER_PK, hx.mutual(id, t.token, pay));
        _expectSettleRefused(t, pay, IHoldbackRules.BadSignature.selector);

        H.Terms memory self = _bterms(vault);
        self.seller = address(vault);
        vm.expectRevert(IHoldbackModule.NotABuyerMessage.selector);
        module.termsMessage(self);
        vm.expectRevert(IHoldbackModule.NotABuyerMessage.selector);
        module.agreeMessage(self, a);
    }
}

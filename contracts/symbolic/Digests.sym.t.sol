// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {AuthCaptureEscrow} from "commerce-payments/AuthCaptureEscrow.sol";

import {HoldbackTypes as H} from "../src/HoldbackTypes.sol";
import {BeaconAnswers, EscrowRecorder, RulesHarness, TypesHarness} from "./Harness.sol";

contract DigestsSymbolicTest is Test {
    address internal constant TOKEN = address(0x70CE);

    TypesHarness internal types;
    RulesHarness internal rulesA;
    RulesHarness internal rulesB;

    function setUp() public {
        types = new TypesHarness();
        AuthCaptureEscrow escrow = AuthCaptureEscrow(address(new EscrowRecorder()));
        BeaconAnswers beacon = new BeaconAnswers();
        rulesA = new RulesHarness(escrow, address(0xC011EC7), 86_400, beacon, address(0x70CE), 29);
        rulesB = new RulesHarness(escrow, address(0xC011EC7), 86_400, beacon, address(0x70CE), 29);
    }

    function check_agree_bindsDealAndBuyer(
        bytes32 id1,
        address buyer1,
        H.Agree calldata a1,
        bytes32 id2,
        address buyer2,
        H.Agree calldata a2
    ) public view {
        if (types.agree(id1, buyer1, a1) == types.agree(id2, buyer2, a2)) {
            assert(id1 == id2 && buyer1 == buyer2);
            assert(a1.nonce == a2.nonce && a1.expiresAt == a2.expiresAt);
        }
    }

    function check_earlyAccept_bindsDealBuyerAndDelivery(
        bytes32 id1,
        address buyer1,
        H.EarlyAccept calldata m1,
        bytes32 id2,
        address buyer2,
        H.EarlyAccept calldata m2
    ) public view {
        if (types.earlyAccept(id1, buyer1, m1) == types.earlyAccept(id2, buyer2, m2)) {
            assert(id1 == id2 && buyer1 == buyer2);
            assert(m1.attempt == m2.attempt && m1.deliveryHash == m2.deliveryHash);
            assert(m1.afterReject == m2.afterReject);
            assert(m1.nonce == m2.nonce && m1.expiresAt == m2.expiresAt);
        }
    }

    function check_cancel_bindsDealAndSeller(
        bytes32 id1,
        address seller1,
        H.Cancel calldata m1,
        bytes32 id2,
        address seller2,
        H.Cancel calldata m2
    ) public view {
        if (types.cancel(id1, seller1, m1) == types.cancel(id2, seller2, m2)) {
            assert(id1 == id2 && seller1 == seller2);
            assert(m1.reasonCode == m2.reasonCode && m1.nonce == m2.nonce && m1.expiresAt == m2.expiresAt);
        }
    }

    function check_typesDiffer_cancelAgainstTheSellersOtherMessages(
        H.Terms memory t,
        bytes32 id,
        address seller,
        H.Cancel calldata m,
        H.Delivery calldata d
    ) public view {
        t.token = TOKEN;
        bytes32 cancel = types.cancel(id, seller, m);
        assert(cancel != types.commitmentId(t));
        assert(cancel != types.delivery(id, d));
    }

    function check_delivery_bindsDealAndEveryField(
        bytes32 id1,
        H.Delivery calldata d1,
        bytes32 id2,
        H.Delivery calldata d2
    ) public view {
        if (types.delivery(id1, d1) == types.delivery(id2, d2)) {
            assert(id1 == id2 && d1.attempt == d2.attempt);
            assert(d1.ciphertextHash == d2.ciphertextHash && d1.plaintextSha256Hash == d2.plaintextSha256Hash);
            assert(d1.plaintextMimeHash == d2.plaintextMimeHash && d1.encryptedKeysHash == d2.encryptedKeysHash);
            assert(d1.buyerSealedKeyHash == d2.buyerSealedKeyHash && d1.proofsHash == d2.proofsHash);
            assert(d1.submittedAt == d2.submittedAt);
        }
    }

    function check_commitmentId_bindsPartiesMoneyAndDeadlines(H.Terms memory t1, H.Terms memory t2) public view {
        t1.token = TOKEN;
        t2.token = TOKEN;
        if (types.commitmentId(t1) == types.commitmentId(t2)) {
            assert(t1.buyer == t2.buyer && t1.seller == t2.seller);
            assert(t1.buyerPaymentAddress == t2.buyerPaymentAddress);
            assert(t1.sellerPayoutAddress == t2.sellerPayoutAddress);
            assert(t1.price == t2.price && t1.fee == t2.fee);
            assert(t1.adjudicator == t2.adjudicator && t1.fallbackAdjudicator == t2.fallbackAdjudicator);
            assert(t1.appealAdjudicator == t2.appealAdjudicator);
            assert(t1.policyHash == t2.policyHash && t1.registryHash == t2.registryHash);
            assert(t1.timing.offerExpiresAt == t2.timing.offerExpiresAt && t1.timing.fundBy == t2.timing.fundBy);
            assert(t1.timing.deliverBy == t2.timing.deliverBy && t1.timing.judgeBy == t2.timing.judgeBy);
            assert(t1.timing.fallbackBy == t2.timing.fallbackBy);
            assert(t1.timing.appealDecideSec == t2.timing.appealDecideSec);
            assert(t1.timing.rejectGraceSec == t2.timing.rejectGraceSec && t1.releaseHash == t2.releaseHash);
            assert(t1.nonce == t2.nonce && t1.createdAt == t2.createdAt);
        }
    }

    function check_typesDiffer_offerAgainstTheRest(
        H.Terms memory t,
        bytes32 id,
        address buyer,
        H.Agree calldata a,
        H.EarlyAccept calldata m,
        H.Delivery calldata d
    ) public view {
        t.token = TOKEN;
        bytes32 offer = types.commitmentId(t);
        assert(offer != types.agree(id, buyer, a));
        assert(offer != types.earlyAccept(id, buyer, m));
        assert(offer != types.delivery(id, d));
    }

    function check_typesDiffer_agreeEarlyAcceptDelivery(
        bytes32 id1,
        address buyer1,
        H.Agree calldata a,
        bytes32 id2,
        address buyer2,
        H.EarlyAccept calldata m,
        bytes32 id3,
        H.Delivery calldata d
    ) public view {
        bytes32 agree = types.agree(id1, buyer1, a);
        bytes32 early = types.earlyAccept(id2, buyer2, m);
        bytes32 delivery = types.delivery(id3, d);
        assert(agree != early && agree != delivery && early != delivery);
    }

    function check_typesDiffer_acceptanceAgainstTheRest(
        bytes32 id,
        H.Terms memory t,
        H.Acceptance calldata acc,
        address buyer,
        H.Agree calldata a,
        H.Delivery calldata d
    ) public view {
        t.token = TOKEN;
        bytes32 acceptance = types.acceptance(id, t, acc);
        assert(acceptance != types.commitmentId(t));
        assert(acceptance != types.agree(id, buyer, a));
        assert(acceptance != types.delivery(id, d));
    }

    function check_digest_bindsTheDeployment(bytes32 structHash1, bytes32 structHash2) public view {
        assert(rulesA.typedDataHash(structHash1) != rulesB.typedDataHash(structHash2));
    }

    function check_digest_bindsTheStructHash(bytes32 structHash1, bytes32 structHash2) public view {
        if (rulesA.typedDataHash(structHash1) == rulesA.typedDataHash(structHash2)) assert(structHash1 == structHash2);
    }

    function check_digest_bindsTheChain(bytes32 structHash, uint64 chain1, uint64 chain2) public {
        vm.assume(chain1 != chain2 && chain1 != block.chainid && chain2 != block.chainid);
        vm.chainId(chain1);
        bytes32 first = rulesA.typedDataHash(structHash);
        vm.chainId(chain2);
        assert(first != rulesA.typedDataHash(structHash));
    }
}

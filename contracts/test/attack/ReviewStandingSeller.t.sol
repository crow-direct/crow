// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {HoldbackRules} from "../../src/HoldbackRules.sol";
import {IHoldbackRules} from "../../src/IHoldbackRules.sol";
import {HoldbackStandingSeller} from "../../src/HoldbackStandingSeller.sol";
import {IHoldbackStandingSeller as IS} from "../../src/IHoldbackStandingSeller.sol";
import {HoldbackTypes as H} from "../../src/HoldbackTypes.sol";
import {LocalMulticall3} from "../../script/LocalMulticall3.sol";
import {TestUSDC} from "../../script/TestUSDC.sol";
import {StandingSellerBase} from "../unit/StandingSellerBase.sol";

contract ReviewKeyCode {
    function run(address to, bytes calldata data) external {
        (bool ok,) = to.call(data);
        require(ok, "inner call failed");
    }
}

contract ReviewRevertsWithMagic {
    fallback() external {
        assembly {
            mstore(0, shl(224, 0x1626ba7e))
            revert(0, 0x20)
        }
    }
}

contract ReviewReturnsNothing {
    fallback() external {}
}

contract ReviewReturnsFourBytes {
    fallback() external {
        assembly {
            mstore(0, shl(224, 0x1626ba7e))
            return(0, 4)
        }
    }
}

contract ReviewReturnsDirtyMagic {
    fallback() external {
        assembly {
            mstore(0, or(shl(224, 0x1626ba7e), 1))
            return(0, 0x20)
        }
    }
}

contract ReviewStandingSellerTest is StandingSellerBase {
    function _cure(H.Terms memory t, bytes32 id) internal view returns (H.Decision memory m) {
        m = _decision(H.ROLE_PRIMARY, H.OUTCOME_CURE);
        m.seed = bytes32(0);
        m.judgmentRecordHash = keccak256("defect");
        m.expiresAt = t.timing.deliverBy;
        m = _signDecision(t, id, m, adjudicator, ADJ_PK);
    }

    function _contains(bytes memory hay, bytes memory needle) internal pure returns (bool) {
        if (needle.length == 0 || needle.length > hay.length) return false;
        for (uint256 i; i + needle.length <= hay.length; i++) {
            bool same = true;
            for (uint256 j; j < needle.length; j++) {
                if (hay[i + j] != needle[j]) {
                    same = false;
                    break;
                }
            }
            if (same) return true;
        }
        return false;
    }

    function test_issue_std1_aCureOfAStandingDelivery_leavesTheTakeToTheKeyOrTheReclaim() public {
        IS.StandingOffer memory o = _offer();
        bytes memory sig = _offerSig(o, KEY_PK);
        IS.Fill memory f = _fill(1);
        (H.Terms memory t, bytes32 id) = _take(o, sig, f);
        H.Delivery memory d = _standingDelivery(o);
        bytes memory blob = _blob(STANDING_DELIVERY, o, sig, f);
        uint256 buyerBefore = usdc.balanceOf(buyer);

        rules.deliver(t, d, blob);
        rules.decide(t, _cure(t, id), _noDelivery(), "");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "returned for cure");
        assertEq(
            ss.isValidSignature(rules.typedDataHash(hx.delivery(id, d)), blob),
            YES,
            "the seller contract still says yes"
        );

        vm.expectRevert(IHoldbackRules.DeliveryReturned.selector);
        rules.deliver(t, d, blob);

        H.Decision memory acc = _decision(H.ROLE_PRIMARY, H.OUTCOME_ACCEPT);
        acc.deliveryHash = hx.delivery(id, d);
        acc = _signDecision(t, id, acc, adjudicator, ADJ_PK);
        vm.expectRevert(IHoldbackRules.DeliveryReturned.selector);
        rules.decide(t, acc, d, blob);

        H.Cancel memory c = H.Cancel({
            reasonCode: keccak256("cannot cure"),
            nonce: keccak256("cancel"),
            expiresAt: uint64(block.timestamp) + 10 minutes,
            signature: ""
        });
        c.signature = _sign(KEY_PK, hx.cancel(id, t.seller, c));
        vm.expectRevert(IHoldbackRules.DeliveryPosted.selector);
        rules.cancel(t, c);

        H.EarlyAccept memory e = _early(t, id, BUYER_PK);
        vm.expectRevert(IHoldbackRules.BadKeyProof.selector);
        rules.earlyAccept(t, e, d, "", _buyerKey());

        vm.expectRevert(IHoldbackRules.TooEarly.selector);
        rules.reclaim(t);
        vm.warp(t.timing.deliverBy);
        rules.reclaim(t);
        assertEq(usdc.balanceOf(buyer), buyerBefore + PRICE + FEE, "the buyer has the whole hold back");
        assertEq(usdc.balanceOf(payout), 0, "the seller is not paid");
        assertEq(usdc.balanceOf(adjudicator), 0, "the primary earned nothing");
    }

    function test_issue_std2_inABundleWithTheAccept_theBuyerFailsTheFundingLeg_theKeyIsPublic_andNobodyIsPaid()
        public
    {
        LocalMulticall3 mc = new LocalMulticall3();
        IS.StandingOffer memory o = _offer();
        bytes memory sig = _offerSig(o, KEY_PK);
        IS.Fill memory f = _fill(1);
        H.Terms memory t = ss.termsOf(o, f);
        bytes32 id = hx.id(t);
        H.Delivery memory d = _standingDelivery(o);

        H.Decision memory acc = _decision(H.ROLE_PRIMARY, H.OUTCOME_ACCEPT);
        acc.deliveryHash = hx.delivery(id, d);
        acc = _signDecision(t, id, acc, adjudicator, ADJ_PK);

        LocalMulticall3.Call3[] memory calls = new LocalMulticall3.Call3[](3);
        calls[0] = LocalMulticall3.Call3({
            target: address(rules),
            allowFailure: false,
            callData: abi.encodeCall(
                HoldbackRules.agreeAndFund,
                (t, _blob(TAKE, o, sig, f), _acceptance(t, ADJ_PK), _agree(t, BUYER_PK), _erc3009(t, BUYER_PK))
            )
        });
        calls[1] = LocalMulticall3.Call3({
            target: address(rules),
            allowFailure: false,
            callData: abi.encodeCall(HoldbackRules.deliver, (t, d, _blob(STANDING_DELIVERY, o, sig, f)))
        });
        calls[2] = LocalMulticall3.Call3({
            target: address(rules),
            allowFailure: false,
            callData: abi.encodeCall(HoldbackRules.decide, (t, acc, d, ""))
        });
        bytes memory bundle = abi.encodeCall(LocalMulticall3.aggregate3, (calls));
        assertTrue(_contains(bundle, bytes(KEY_CT)), "the bundle's calldata shows the buyer's key");

        uint256 snap = vm.snapshotState();
        vm.prank(relayer);
        (bool ok,) = address(mc).call(bundle);
        assertTrue(ok, "take, standing delivery and accept land together");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released));
        assertEq(usdc.balanceOf(payout), PRICE);
        vm.revertToState(snap);

        uint256 all = usdc.balanceOf(buyer);
        address pocket = makeAddr("the buyer's other address");
        vm.prank(buyer);
        usdc.transfer(pocket, all);
        vm.prank(relayer);
        (ok,) = address(mc).call(bundle);
        assertFalse(ok, "the bundle reverts on its funding leg");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.None), "no deal");
        assertEq(usdc.balanceOf(payout), 0, "the seller is not paid");
        assertEq(usdc.balanceOf(adjudicator), 0, "the primary is not paid");
        assertEq(usdc.balanceOf(pocket), all, "the buyer kept its money, and read the key in the failed call");
    }

    function test_issue_std3_tokensAtTheSellerContract_leaveWithOneKeySignature_evenAfterRetire() public {
        TestUSDC tusdc = new TestUSDC();
        tusdc.mint(address(ss), 1_000_000);
        HoldbackStandingSeller ss2 = HoldbackStandingSeller(_deployVia(makeAddr("payer"), KEY_PK, bytes32(uint256(1))));
        tusdc.mint(address(ss2), 1_000_000);
        vm.prank(key);
        ss.retire("");

        address to = makeAddr("wherever the key says");
        bytes32 nonce = keccak256("out");
        bytes32 structHash = keccak256(
            abi.encode(
                tusdc.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(),
                address(ss),
                to,
                uint256(1_000_000),
                uint256(0),
                type(uint256).max,
                nonce
            )
        );
        bytes memory keySig =
            _signRaw(KEY_PK, keccak256(abi.encodePacked("\x19\x01", tusdc.DOMAIN_SEPARATOR(), structHash)));

        vm.prank(makeAddr("anyone"));
        tusdc.transferWithAuthorization(address(ss), to, 1_000_000, 0, type(uint256).max, nonce, keySig);
        assertEq(tusdc.balanceOf(address(ss)), 0, "the retired seller contract's balance left");
        assertEq(tusdc.balanceOf(to), 1_000_000);

        vm.expectRevert(bytes("TestUSDC: invalid signature"));
        tusdc.transferWithAuthorization(address(ss2), to, 1_000_000, 0, type(uint256).max, nonce, keySig);
    }

    function test_issue_std4_codeAtTheKeysAddress_retiresTheSellerContractWithNoSignature() public {
        IS.StandingOffer memory o = _offer();
        bytes memory sig = _offerSig(o, KEY_PK);
        vm.etch(key, address(new ReviewKeyCode()).code);
        vm.prank(makeAddr("whoever the key's code obeys"));
        ReviewKeyCode(key).run(address(ss), abi.encodeCall(HoldbackStandingSeller.retire, ("")));
        assertTrue(ss.retired(), "retired, with no signature of the key");

        IS.Fill memory f = _fill(1);
        H.Terms memory t = ss.termsOf(o, f);
        _expectTakeRefused(t, _blob(TAKE, o, sig, f), abi.encodeWithSelector(IHoldbackRules.BadSignature.selector));
    }

    function test_theRuntimeBytecode_hasNoCallAndNoCreate_andAtMostTwoStorageWrites() public {
        bytes memory code = address(ss).code;
        uint256 end = code.length;
        uint256 metaLen = (uint256(uint8(code[end - 2])) << 8) | uint8(code[end - 1]);
        if (metaLen + 2 <= end && metaLen > 0) end -= metaLen + 2;
        uint256 calls;
        uint256 creates;
        uint256 sstores;
        uint256 staticcalls;
        for (uint256 i; i < end; i++) {
            uint8 op = uint8(code[i]);
            if (op == 0xf1) calls++;
            if (op == 0xf0 || op == 0xf5) creates++;
            if (op == 0x55) sstores++;
            if (op == 0xfa) staticcalls++;
            if (op >= 0x60 && op <= 0x7f) i += op - 0x5f;
        }
        emit log_named_uint("runtime bytes", code.length);
        emit log_named_uint("CALL", calls);
        emit log_named_uint("CREATE/CREATE2", creates);
        emit log_named_uint("SSTORE", sstores);
        emit log_named_uint("STATICCALL", staticcalls);
        assertEq(calls, 0, "no CALL");
        assertEq(creates, 0, "no CREATE");
        assertLe(sstores, 2, "at most the two flags");
    }

    function test_neitherBlobApprovesAnyOtherMessageOfTheRulesContract() public {
        IS.StandingOffer memory o = _offer();
        bytes memory sig = _offerSig(o, KEY_PK);
        IS.Fill memory f = _fill(1);
        (H.Terms memory t, bytes32 id) = _take(o, sig, f);
        bytes memory take = _blob(TAKE, o, sig, f);
        bytes memory standing = _blob(STANDING_DELIVERY, o, sig, f);

        bytes32[] memory other = new bytes32[](9);
        H.Cancel memory c =
            H.Cancel({reasonCode: bytes32(0), nonce: bytes32(0), expiresAt: type(uint64).max, signature: ""});
        other[0] = hx.cancel(id, address(ss), c);
        H.Mutual memory m;
        m.payouts = new H.Payout[](1);
        m.payouts[0] = H.Payout({to: t.buyerPaymentAddress, amount: t.price});
        m.expiresAt = type(uint64).max;
        other[1] = hx.mutual(id, t.token, m);
        H.Agree memory a = H.Agree({nonce: bytes32(0), expiresAt: type(uint64).max, signature: ""});
        other[2] = hx.agree(id, address(ss), a);
        H.EarlyAccept memory e;
        e.attempt = 1;
        e.deliveryHash = hx.delivery(id, _standingDelivery(o));
        other[3] = hx.early(id, address(ss), e);
        other[4] = hx.acceptance(id, t, _acceptance(t, ADJ_PK));
        other[5] = hx.decision(id, address(ss), t, _decision(H.ROLE_PRIMARY, H.OUTCOME_ACCEPT));
        H.Delivery memory d = _standingDelivery(o);
        d.buyerSealedKeyHash = keccak256("a committed key");
        other[6] = hx.delivery(id, d);
        d = _standingDelivery(o);
        d.proofsHash = keccak256("a proof");
        other[7] = hx.delivery(id, d);
        d = _standingDelivery(o);
        d.submittedAt += 1;
        other[8] = hx.delivery(id, d);
        for (uint256 i; i < other.length; i++) {
            bytes32 digest = rules.typedDataHash(other[i]);
            assertEq(ss.isValidSignature(digest, take), NO, "take blob");
            assertEq(ss.isValidSignature(digest, standing), NO, "standing blob");
        }
        assertEq(ss.isValidSignature(rules.typedDataHash(id), standing), NO);
        assertEq(ss.isValidSignature(rules.typedDataHash(hx.delivery(id, _standingDelivery(o))), take), NO);
        assertEq(ss.isValidSignature(rules.typedDataHash(hx.delivery(id, _standingDelivery(o))), standing), YES);
    }

    function test_dirtyHighBitsInABlob_neverDecode() public {
        IS.StandingOffer memory o = _offer();
        bytes memory sig = _offerSig(o, KEY_PK);
        IS.Fill memory f = _fill(1);
        H.Terms memory t = ss.termsOf(o, f);
        bytes32 digest = rules.typedDataHash(hx.id(t));
        bytes memory blob = _blob(TAKE, o, sig, f);
        assertEq(ss.isValidSignature(digest, blob), YES);

        uint256[4] memory at = [uint256(30), 3 * 32 + 11, 4 * 32 + 11, 7 * 32 + 23];
        for (uint256 i; i < at.length; i++) {
            bytes memory dirty = bytes.concat(blob);
            dirty[at[i]] = bytes1(uint8(dirty[at[i]]) | 0x01);
            (bool ok, bytes memory ret) =
                address(ss).staticcall(abi.encodeCall(HoldbackStandingSeller.isValidSignature, (digest, dirty)));
            assertFalse(ok, "dirty bits do not decode");
            assertEq(ret.length, 0);
        }
    }

    function test_theSignatureChecker_readsAYesOnlyFromACleanSuccessfulWord() public {
        address[4] memory signers = [
            address(new ReviewRevertsWithMagic()),
            address(new ReviewReturnsNothing()),
            address(new ReviewReturnsFourBytes()),
            address(new ReviewReturnsDirtyMagic())
        ];
        for (uint256 i; i < signers.length; i++) {
            H.Terms memory t = _terms();
            t.seller = signers[i];
            H.Acceptance memory acc = _acceptance(t, ADJ_PK);
            H.Agree memory ag = _agree(t, BUYER_PK);
            H.Funding memory fu = _erc3009(t, BUYER_PK);
            vm.expectRevert(IHoldbackRules.BadSignature.selector);
            rules.agreeAndFund(t, hex"00112233445566778899", acc, ag, fu);
        }
    }

    function test_issue_std5_declaredLengthsRevertCheaply_andTrailingBytesAreNotRead() public {
        IS.StandingOffer memory o = _offer();
        bytes memory sig = _offerSig(o, KEY_PK);
        IS.Fill memory f = _fill(1);
        bytes32 digest = rules.typedDataHash(hx.id(ss.termsOf(o, f)));
        bytes memory blob = _blob(TAKE, o, sig, f);

        uint256 offerAt;
        uint256 sigAt;
        uint256 deliveryRel;
        assembly {
            offerAt := mload(add(blob, 0x40))
            sigAt := mload(add(blob, 0x60))
        }
        assembly {
            deliveryRel := mload(add(add(blob, 0x20), add(offerAt, mul(31, 32))))
        }
        uint256[2] memory lengthWordAt = [offerAt + deliveryRel, sigAt];
        for (uint256 i; i < 2; i++) {
            bytes memory huge = bytes.concat(blob);
            uint256 at = lengthWordAt[i];
            assembly {
                mstore(add(add(huge, 0x20), at), shl(40, 1))
            }
            bytes memory call_ = abi.encodeCall(HoldbackStandingSeller.isValidSignature, (digest, huge));
            uint256 g = gasleft();
            (bool ok,) = address(ss).staticcall{gas: 5_000_000}(call_);
            g -= gasleft();
            assertFalse(ok, i == 0 ? "a huge delivery length reverts" : "a huge signature length reverts");
            assertLt(g, 100_000, "and costs no memory");
        }

        bytes memory padded = bytes.concat(blob, new bytes(40_000));
        assertEq(ss.isValidSignature(digest, padded), YES, "trailing bytes are not read");
    }
}

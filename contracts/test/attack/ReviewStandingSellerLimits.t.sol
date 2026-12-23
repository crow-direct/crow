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

contract ReviewStandingSellerLimitsTest is StandingSellerBase {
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

    function test_issue_tokensAtTheSellerContract_leaveWithOneKeySignature_evenAfterRetire() public {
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
        bytes memory othersSig =
            _signRaw(OTHER_PK, keccak256(abi.encodePacked("\x19\x01", tusdc.DOMAIN_SEPARATOR(), structHash)));

        vm.expectRevert(bytes("TestUSDC: invalid signature"));
        tusdc.transferWithAuthorization(address(ss), to, 1_000_000, 0, type(uint256).max, nonce, othersSig);

        vm.prank(makeAddr("anyone"));
        tusdc.transferWithAuthorization(address(ss), to, 1_000_000, 0, type(uint256).max, nonce, keySig);
        assertEq(tusdc.balanceOf(address(ss)), 0, "the retired seller contract's balance left");
        assertEq(tusdc.balanceOf(to), 1_000_000, "to the address the key's signature names");

        vm.expectRevert(bytes("TestUSDC: invalid signature"));
        tusdc.transferWithAuthorization(address(ss2), to, 1_000_000, 0, type(uint256).max, nonce, keySig);
        assertEq(
            tusdc.balanceOf(address(ss2)),
            1_000_000,
            "the token's digest names the holder: the other contract keeps its"
        );
    }

    function test_issue_codeAtTheKeysAddress_revokesAndRetiresWithNoSignature() public {
        IS.StandingOffer memory o = _offer();
        bytes memory sig = _offerSig(o, KEY_PK);
        bytes32 th = ss.templateHash(o);
        IS.Fill memory f = _fill(1);
        H.Terms memory t = ss.termsOf(o, f);
        bytes32 digest = rules.typedDataHash(hx.id(t));
        assertEq(ss.isValidSignature(digest, _blob(TAKE, o, sig, f)), YES, "the template takes before");

        vm.etch(key, address(new ReviewKeyCode()).code);
        address stranger = makeAddr("whoever the key's code obeys");
        vm.expectRevert(IS.BadSignature.selector);
        vm.prank(stranger);
        ss.revoke(th, "");
        vm.expectRevert(IS.BadSignature.selector);
        vm.prank(stranger);
        ss.retire("");

        uint256 snap = vm.snapshotState();
        vm.prank(stranger);
        ReviewKeyCode(key).run(address(ss), abi.encodeCall(HoldbackStandingSeller.revoke, (th, "")));
        assertTrue(ss.revoked(th), "revoked, with no signature of the key");
        assertFalse(ss.retired(), "the revoke alone does not retire");
        assertEq(ss.isValidSignature(digest, _blob(TAKE, o, sig, f)), NO, "the revoked template takes no deal");
        vm.revertToState(snap);

        vm.prank(stranger);
        ReviewKeyCode(key).run(address(ss), abi.encodeCall(HoldbackStandingSeller.retire, ("")));
        assertTrue(ss.retired(), "retired, with no signature of the key");
        _expectTakeRefused(t, _blob(TAKE, o, sig, f), abi.encodeWithSelector(IHoldbackRules.BadSignature.selector));

        bytes32 any = keccak256("anything the key signs");
        assertEq(ss.isValidSignature(any, _signRaw(KEY_PK, any)), YES, "the key path still answers by ECDSA alone");
    }

    function test_issue_chainIdChange_fundedTakeGetsNoStandingDelivery_untilTheKeySignsTheTemplateAgain() public {
        IS.StandingOffer memory o = _offer();
        bytes memory ks = _offerSig(o, KEY_PK);
        IS.Fill memory f = _fill(1);
        (H.Terms memory t, bytes32 id) = _take(o, ks, f);
        bytes memory sd = _blob(STANDING_DELIVERY, o, ks, f);
        bytes32 before = rules.typedDataHash(id);
        bytes32 digestOld = rules.typedDataHash(hx.delivery(id, _standingDelivery(o)));
        assertEq(ss.isValidSignature(digestOld, sd), YES, "the standing delivery is approved before the change");

        vm.chainId(11155111);
        assertTrue(rules.typedDataHash(id) != before, "the rules contract rebuilt its separator");
        bytes32 digestNew = rules.typedDataHash(hx.delivery(id, _standingDelivery(o)));
        assertEq(ss.isValidSignature(digestOld, sd), NO, "the old digest is no longer approved");
        assertEq(ss.isValidSignature(digestNew, sd), NO, "nor the new one, under the old template signature");
        vm.expectRevert(IHoldbackRules.BadSignature.selector);
        rules.deliver(t, _standingDelivery(o), sd);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Held), "the funded take waits for the key");

        bytes memory ks2 = _offerSig(o, KEY_PK);
        assertTrue(keccak256(ks2) != keccak256(ks), "the key's signature under the new chain ID is another one");
        bytes memory sd2 = _blob(STANDING_DELIVERY, o, ks2, f);
        assertEq(ss.isValidSignature(digestNew, sd2), YES, "the template signed again approves the new digest");
        assertEq(ss.isValidSignature(digestOld, sd2), NO, "and not the old one");
        rules.deliver(t, _standingDelivery(o), sd2);
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Delivered), "delivered once the key signed again");
    }

    function test_issue_bundleWithTheAccept_buyerEmptiesItsBalance_keyInTheCalldata_nothingPaid() public {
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
            callData: abi.encodeCall(HoldbackRules.decide, (t, acc, _noDelivery(), ""))
        });
        bytes memory bundle = abi.encodeCall(LocalMulticall3.aggregate3, (calls));
        assertTrue(_contains(bundle, bytes(KEY_CT)), "the bundle's calldata shows the buyer's key");

        uint256 snap = vm.snapshotState();
        vm.prank(relayer);
        (bool ok,) = address(mc).call(bundle);
        assertTrue(ok, "take, standing delivery and accept land together");
        assertEq(uint8(_stage(id)), uint8(IHoldbackRules.Stage.Released), "the bundle as built releases the deal");
        assertEq(usdc.balanceOf(payout), PRICE, "and pays the seller");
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
}

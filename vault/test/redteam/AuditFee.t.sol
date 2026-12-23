// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";

import {CrestFactory} from "../../src/CrestFactory.sol";
import {CrestFeeSweeper} from "../../src/CrestFeeSweeper.sol";
import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestVault} from "../../src/ICrestVault.sol";
import {CrestBase} from "../CrestBase.sol";
import {FailingSweeper, FakeFeeVault, StepModule, TxProbe} from "./AuditMocks.sol";
import {BlockingToken} from "./AuditTokens.sol";

/// Audit preparation, part 1: the fee.
///
/// A world per rate: a factory with that rate, a top vault, a child vault under the agent's grant and a grandchild
/// vault under the sub-agent's grant in the child, every grant without limits or lists, and a venue module that
/// charges and pulls as separate steps.
///
/// A forge test is one transaction, so the tests marked "one transaction" check orders of calls inside one. Run the
/// same file with `--isolate` and every call a test makes is a transaction of its own: the tests marked "across
/// transactions" run only then, and the fuzzed orders run both ways.
abstract contract AuditFeeBase is CrestBase {
    bytes32 internal constant CP = keccak256("a merchant");
    uint128 internal constant MAX = type(uint128).max;

    struct World {
        CrestFactory factory;
        address sweeper;
        address token;
        StepModule venue;
        CrestVault top;
        CrestVault child;
        CrestVault grandchild;
        uint256 agent;
        uint256 subInChild;
        uint256 sub2InGrandchild;
    }

    address internal destination;
    TxProbe internal txProbe;
    uint256 internal nonces;

    function setUp() public virtual override {
        super.setUp();
        destination = makeAddr("fee destination");
        txProbe = new TxProbe();
    }

    function _world(uint256 bps) internal returns (World memory) {
        return _worldWith(bps, address(new CrestFeeSweeper(destination)), address(usdc));
    }

    function _worldWith(uint256 bps, address sweeper, address token) internal returns (World memory w) {
        (w.sweeper, w.token) = (sweeper, token);
        w.factory = new CrestFactory(bps, sweeper);
        w.top = CrestVault(w.factory.create(principal, token, bytes32(0)));
        w.venue = new StepModule(token);
        vm.startPrank(principal);
        w.top.setModule(address(w.venue), address(w.venue), "");
        w.agent = w.top.grant(ROOT, buyer, _wide(), 0, "");
        vm.stopPrank();
        vm.startPrank(buyer);
        w.child = CrestVault(w.top.createChild(w.agent, 0, ""));
        w.subInChild = w.child.grant(ROOT, sub, _wide(), 0, "");
        vm.stopPrank();
        vm.startPrank(sub);
        w.grandchild = CrestVault(w.child.createChild(w.subInChild, 0, ""));
        w.sub2InGrandchild = w.grandchild.grant(ROOT, sub2, _wide(), 0, "");
        vm.stopPrank();
    }

    function _nonce() internal returns (bytes32) {
        return keccak256(abi.encode("audit nonce", nonces++));
    }

    /// Whether this test's calls share one transaction (false under `--isolate`).
    function _oneTransaction() internal returns (bool) {
        txProbe.mark();
        return txProbe.marked();
    }

    function _setLimits(CrestVault v, uint256 id, uint256 perSpend, uint256 perPeriod, uint256 lifetime) internal {
        ICrestVault.Caps memory c = v.getGrant(id).caps;
        (c.perSpend, c.perPeriod, c.lifetime) = (uint128(perSpend), uint128(perPeriod), uint128(lifetime));
        vm.prank(principal);
        v.setCaps(id, c, "");
    }

    function _err(bytes4 sel, uint256 id) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(sel, id);
    }
}

contract AuditFeeTest is AuditFeeBase {
    // 1. The fee is floor(amount x rate / 10,000), and it counts with the payment

    /// HOLDS. Any amount, any rate from 0 to 10,000, paid from a top vault or a child vault: the fee owed is the floor,
    /// the venue receives exactly the amount, the payment and its fee count at every level of the paying vault, and
    /// collecting pays exactly the fee to the sweeper. An amount too large to carry its fee is refused by name.
    function testFuzz_holds_theFeeIsTheFloor_countsWithThePayment_andIsCollectedExactly(
        uint128 amount,
        uint16 rate,
        bool fromChild
    ) public {
        uint256 bps = bound(rate, 0, 10_000);
        World memory w = _world(bps);
        CrestVault payer = fromChild ? w.child : w.top;
        (address key, uint256 leaf) = fromChild ? (sub, w.subInChild) : (buyer, w.agent);
        uint256 fee = uint256(amount) * bps / 10_000;
        uint256 total = uint256(amount) + fee;
        usdc.mint(address(payer), total);

        if (total > MAX) {
            vm.expectRevert(_err(ICrestVault.OverPerSpend.selector, leaf));
            w.venue.pay(payer, key, amount, CP, _nonce());
            return;
        }
        if (fee != 0) {
            vm.expectEmit(address(payer));
            emit ICrestVault.FeeOwed(leaf, fee);
        }
        w.venue.pay(payer, key, amount, CP, _nonce());
        assertEq(payer.feeOwed(), fee, "the fee is the floor");
        assertLe(fee * 10_000, uint256(amount) * bps, "never above the rate");
        assertGt((fee + 1) * 10_000, uint256(amount) * bps, "and the largest whole fee that is not");
        assertEq(usdc.balanceOf(address(w.venue)), amount, "the venue has exactly the payment");
        assertEq(usdc.balanceOf(address(payer)), fee, "the vault kept the fee");
        assertEq(payer.getGrant(leaf).spent, total, "counted at the leaf");
        assertEq(payer.getGrant(leaf).inPeriod, total);
        assertEq(payer.getGrant(ROOT).spent, total, "and at the root");
        assertEq(payer.getGrant(ROOT).inPeriod, total);
        assertEq(payer.getOpen(keccak256(abi.encode("audit nonce", nonces - 1))).amount, amount);

        vm.prank(stranger);
        assertEq(payer.collectFee(), fee, "collecting pays what was owed");
        assertEq(usdc.balanceOf(w.sweeper), fee);
        assertEq(usdc.balanceOf(address(payer)), 0);
        assertEq(usdc.balanceOf(stranger), 0);
        assertEq(payer.feeOwed(), 0);
    }

    /// HOLDS, at the boundaries: a fee that rounds to 0; a rate of 0, 1 and 10,000; amounts at the largest `uint128`.
    function test_holds_theFeeAtItsBoundaries() public {
        // A rate of 1 basis point: below 10,000 base units the fee rounds to 0 and no `FeeOwed` is emitted.
        World memory w = _world(1);
        usdc.mint(address(w.top), 100_000);
        vm.recordLogs();
        w.venue.pay(w.top, buyer, 9_999, CP, _nonce());
        assertEq(w.top.feeOwed(), 0, "9,999 at 1 basis point owes 0");
        assertEq(_count(ICrestVault.FeeOwed.selector), 0, "and says nothing");
        w.venue.pay(w.top, buyer, 10_000, CP, _nonce());
        assertEq(w.top.feeOwed(), 1, "10,000 owes 1");
        w.venue.pay(w.top, buyer, 19_999, CP, _nonce());
        assertEq(w.top.feeOwed(), 2, "19,999 owes 1 more");

        // A rate of 1: the largest amount that still fits with its fee, and one more.
        uint256 a = uint256(MAX) * 10_000 / 10_001;
        while (a + 1 + (a + 1) / 10_000 <= MAX) ++a;
        _landsThenOneMoreIsRefused(1, a);
        // A rate of 10,000: the fee equals the payment, so half the largest value is the most.
        _landsThenOneMoreIsRefused(10_000, MAX / 2);

        // A rate of 0: the largest amount pays and owes nothing; one more is not an amount.
        w = _world(0);
        usdc.mint(address(w.top), MAX);
        w.venue.pay(w.top, buyer, MAX, CP, _nonce());
        assertEq(w.top.feeOwed(), 0);
        assertEq(w.top.collectFee(), 0);
        assertEq(usdc.balanceOf(address(w.top)), 0);
        vm.expectRevert(ICrestVault.AmountTooLarge.selector);
        w.venue.pay(w.top, buyer, uint256(MAX) + 1, CP, _nonce());
    }

    function _landsThenOneMoreIsRefused(uint256 bps, uint256 a) internal {
        World memory w = _world(bps);
        uint256 fee = a * bps / 10_000;
        assertLe(a + fee, MAX);
        usdc.mint(address(w.top), 2 * uint256(MAX));
        uint256 snap = vm.snapshotState();
        w.venue.pay(w.top, buyer, a, CP, _nonce());
        assertEq(w.top.feeOwed(), fee);
        assertEq(w.top.getGrant(ROOT).spent, a + fee);
        vm.revertToState(snap);
        vm.expectRevert(_err(ICrestVault.OverPerSpend.selector, w.agent));
        w.venue.pay(w.top, buyer, a + 1, CP, _nonce());
    }

    function _count(bytes32 topic0) internal returns (uint256 n) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == topic0) ++n;
        }
    }

    // 2. The fee counts against every limit on the path

    function _threeVaults(uint256 total) internal returns (World memory w) {
        w = _world(100);
        usdc.mint(address(w.top), 10 * total);
        vm.prank(buyer);
        w.top.fundChild(address(w.child), 5 * total, "");
        vm.prank(sub);
        w.child.fundChild(address(w.grandchild), 2 * total, "");
    }

    /// HOLDS. A payment from a grandchild vault: at each of the six grants on its path, in three vaults, a per-payment
    /// limit one unit under the payment and its fee refuses it by name, and a limit of exactly both lets it land.
    function test_holds_theFeeCountsAgainstThePerPaymentLimit_atEveryLevel_inThreeVaults() public {
        (uint256 a, uint256 fee) = (1_000_000, 10_000);
        World memory w = _threeVaults(a + fee);
        CrestVault[6] memory vaults = [w.grandchild, w.grandchild, w.child, w.child, w.top, w.top];
        uint256[6] memory ids = [w.sub2InGrandchild, ROOT, w.subInChild, ROOT, w.agent, ROOT];
        for (uint256 i; i < 6; ++i) {
            _setLimits(vaults[i], ids[i], a + fee - 1, MAX, MAX);
            vm.expectRevert(_err(ICrestVault.OverPerSpend.selector, ids[i]));
            w.venue.pay(w.grandchild, sub2, a, CP, _nonce());
            _setLimits(vaults[i], ids[i], a + fee, MAX, MAX);
            uint256 snap = vm.snapshotState();
            w.venue.pay(w.grandchild, sub2, a, CP, _nonce());
            assertEq(w.grandchild.feeOwed(), fee, "charged once, in the vault that pays");
            assertEq(w.child.feeOwed() + w.top.feeOwed(), 0);
            vm.revertToState(snap);
            _setLimits(vaults[i], ids[i], MAX, MAX, MAX);
        }
    }

    /// HOLDS. In the vault that pays, here a grandchild, the fee counts against the period and lifetime limits of
    /// both grants on the path: one unit under is refused by name, exactly both lands, and nothing more fits.
    function test_holds_theFeeCountsAgainstThePeriodAndLifetimeLimits_inThePayingVault() public {
        (uint256 a, uint256 fee) = (1_000_000, 10_000);
        World memory w = _threeVaults(a + fee);
        uint256[2] memory ids = [w.sub2InGrandchild, ROOT];
        for (uint256 i; i < 2; ++i) {
            _setLimits(w.grandchild, ids[i], MAX, a + fee - 1, MAX);
            vm.expectRevert(_err(ICrestVault.OverPerPeriod.selector, ids[i]));
            w.venue.pay(w.grandchild, sub2, a, CP, _nonce());
            _setLimits(w.grandchild, ids[i], MAX, MAX, a + fee - 1);
            vm.expectRevert(_err(ICrestVault.OverLifetime.selector, ids[i]));
            w.venue.pay(w.grandchild, sub2, a, CP, _nonce());

            _setLimits(w.grandchild, ids[i], MAX, a + fee, MAX);
            uint256 snap = vm.snapshotState();
            w.venue.pay(w.grandchild, sub2, a, CP, _nonce());
            vm.expectRevert(_err(ICrestVault.OverPerPeriod.selector, ids[i]));
            w.venue.pay(w.grandchild, sub2, 1, CP, _nonce());
            vm.revertToState(snap);

            _setLimits(w.grandchild, ids[i], MAX, MAX, a + fee);
            snap = vm.snapshotState();
            w.venue.pay(w.grandchild, sub2, a, CP, _nonce());
            vm.expectRevert(_err(ICrestVault.OverLifetime.selector, ids[i]));
            w.venue.pay(w.grandchild, sub2, 1, CP, _nonce());
            vm.revertToState(snap);
            _setLimits(w.grandchild, ids[i], MAX, MAX, MAX);
        }
    }

    /// As the code behaves (known limit K-19, with a fee). In the vaults above the one that pays, a payment and its
    /// fee are checked against the per-payment limit only: the period and lifetime counters there count the fill the
    /// money came from, and a child's payment adds nothing to them. The fee is still bounded by the fill: the child
    /// keeps what it owes, and cannot pay a unit it does not have above that.
    function test_observe_K19_aboveThePayingVault_thePaymentAndItsFeeCountOnlyPerPayment_boundedByTheFill() public {
        (uint256 a, uint256 fee) = (1_000_000, 10_000);
        World memory w = _threeVaults(a + fee);
        // No room left in any period or lifetime limit above the grandchild.
        _setLimits(
            w.child, w.subInChild, MAX, w.child.getGrant(w.subInChild).inPeriod, w.child.getGrant(w.subInChild).spent
        );
        _setLimits(w.top, w.agent, MAX, w.top.getGrant(w.agent).inPeriod, w.top.getGrant(w.agent).spent);
        (uint128 inChild, uint128 inTop) = (w.child.getGrant(w.subInChild).spent, w.top.getGrant(w.agent).spent);

        w.venue.pay(w.grandchild, sub2, a, CP, _nonce());
        w.venue.pay(w.grandchild, sub2, a, CP, _nonce());
        assertEq(w.child.getGrant(w.subInChild).spent, inChild, "the parent grant counted the fill, not the payment");
        assertEq(w.top.getGrant(w.agent).spent, inTop);
        assertEq(w.grandchild.feeOwed(), 2 * fee);
        assertEq(usdc.balanceOf(address(w.grandchild)), 2 * fee, "all that is left of the fill is the fee owed");
        vm.expectRevert(ICrestVault.BalanceBelowFee.selector);
        w.venue.pay(w.grandchild, sub2, 1, CP, _nonce());
    }

    // 3. The vault keeps what it owes

    /// HOLDS. After a payment that owes a fee, a withdrawal, a fill of a child vault, a return to the parent and a
    /// take-back each land exactly when they leave the fee owed in the vault, at rates of 1, 100 and 10,000.
    function testFuzz_holds_noMoveLeavesLessThanTheFeeOwed(
        uint8 kind,
        uint8 rate,
        uint64 paid,
        uint64 extra,
        uint64 move
    ) public {
        uint256 bps = [uint256(1), 100, 10_000][rate % 3];
        World memory w = _world(bps);
        kind %= 4;
        bool fromChild = kind >= 2;
        CrestVault payer = fromChild ? w.child : w.top;
        uint256 fee = uint256(paid) * bps / 10_000;
        usdc.mint(address(payer), uint256(paid) + fee + extra);
        w.venue.pay(payer, fromChild ? sub : buyer, paid, CP, _nonce());
        assertEq(payer.feeOwed(), fee);
        assertEq(usdc.balanceOf(address(payer)), fee + extra);

        bool ok;
        if (kind == 0) {
            vm.prank(principal);
            (ok,) = address(w.top).call(abi.encodeCall(ICrestVault.withdraw, (stranger, move, "")));
        } else if (kind == 1) {
            vm.prank(buyer);
            (ok,) = address(w.top).call(abi.encodeCall(ICrestVault.fundChild, (address(w.child), move, "")));
        } else if (kind == 2) {
            vm.prank(buyer);
            (ok,) = address(w.child).call(abi.encodeCall(ICrestVault.returnToParent, (move, "")));
        } else {
            vm.prank(principal);
            (ok,) = address(w.top).call(abi.encodeCall(ICrestVault.takeBackFromChild, (address(w.child), move, "")));
        }
        assertEq(ok, move <= extra, "a move lands exactly when it leaves the fee owed");
        assertEq(usdc.balanceOf(address(payer)), fee + extra - (ok ? move : 0));
        assertGe(usdc.balanceOf(address(payer)), payer.feeOwed());
        assertEq(payer.collectFee(), fee, "and the fee is still collected whole");
    }

    /// HOLDS, one transaction. Between a charge and its pull the top vault refuses every move of its money and a
    /// second payment; money coming in and collecting the fee are not refused; after the pull everything lands.
    function test_holds_oneTransaction_betweenAChargeAndItsPull_nothingLeavesButTheFee() public {
        if (!_oneTransaction()) {
            vm.skip(true);
            return;
        }
        World memory w = _world(100);
        usdc.mint(address(w.top), 1_000_000);
        vm.prank(buyer);
        w.top.fundChild(address(w.child), 300_000, "");

        bytes32 n = _nonce();
        w.venue.charge(w.top, buyer, 100_000, CP, n);
        assertEq(w.top.feeOwed(), 1_000);

        vm.prank(principal);
        vm.expectRevert(ICrestVault.ApprovalPending.selector);
        w.top.withdraw(principal, 1, "");
        vm.prank(buyer);
        vm.expectRevert(ICrestVault.ApprovalPending.selector);
        w.top.fundChild(address(w.child), 1, "");
        vm.expectRevert(ICrestVault.ApprovalPending.selector);
        w.venue.charge(w.top, buyer, 1, CP, _nonce());

        // Money in, and the fee out, while the approval is pending.
        vm.prank(principal);
        w.top.takeBackFromChild(address(w.child), 10_000, "");
        vm.prank(buyer);
        w.child.returnToParent(1, "");
        assertEq(w.top.collectFee(), 1_000);
        assertEq(usdc.balanceOf(address(w.top)), 700_000 + 10_001 - 1_000);

        w.venue.pull(w.top, 100_000, n);
        assertEq(usdc.balanceOf(address(w.top)), 609_001);
        assertEq(w.top.feeOwed(), 0);

        vm.prank(principal);
        w.top.withdraw(principal, 1, "");
        vm.prank(buyer);
        w.top.fundChild(address(w.child), 1, "");
        w.venue.pay(w.top, buyer, 100_000, CP, _nonce());
        assertGe(usdc.balanceOf(address(w.top)), w.top.feeOwed());
    }

    /// HOLDS, one transaction. A child vault with an unpulled payment sends nothing up or down, by its principal or
    /// by a take-back from above, while its parent, which has no approval pending, moves its own money freely.
    function test_holds_oneTransaction_aChildWithAnUnpulledPayment_movesNothing_andItsParentIsFree() public {
        if (!_oneTransaction()) {
            vm.skip(true);
            return;
        }
        World memory w = _world(100);
        usdc.mint(address(w.top), 1_000_000);
        vm.prank(buyer);
        w.top.fundChild(address(w.child), 300_000, "");

        bytes32 n = _nonce();
        w.venue.charge(w.child, sub, 100_000, CP, n);
        vm.prank(buyer);
        vm.expectRevert(ICrestVault.ApprovalPending.selector);
        w.child.returnToParent(1, "");
        vm.prank(principal);
        vm.expectRevert(ICrestVault.ApprovalPending.selector);
        w.top.takeBackFromChild(address(w.child), 1, "");
        vm.prank(sub);
        vm.expectRevert(ICrestVault.ApprovalPending.selector);
        w.child.fundChild(address(w.grandchild), 1, "");

        vm.prank(principal);
        w.top.withdraw(principal, 1, "");
        vm.prank(buyer);
        w.top.fundChild(address(w.child), 5, "");
        w.venue.pay(w.top, buyer, 10_000, CP, _nonce());

        w.venue.pull(w.child, 100_000, n);
        vm.prank(buyer);
        w.child.returnToParent(200_005 - 1_000, "");
        assertEq(usdc.balanceOf(address(w.child)), w.child.feeOwed(), "the child keeps exactly what it owes");
        vm.prank(principal);
        vm.expectRevert(ICrestVault.BalanceBelowFee.selector);
        w.top.takeBackFromChild(address(w.child), 1, "");
    }

    /// HOLDS, across transactions (runs under `--isolate`). A charge that is never pulled blocks nothing in a later
    /// transaction; its approval is gone; and the vault still keeps the fee it owes for it (known limit K-21).
    function test_holds_acrossTransactions_anUnpulledChargeBlocksNothingLater_andItsFeeStaysOwed() public {
        if (_oneTransaction()) {
            vm.skip(true);
            return;
        }
        World memory w = _world(100);
        usdc.mint(address(w.top), 1_000_000);
        bytes32 n = _nonce();
        w.venue.charge(w.top, buyer, 100_000, CP, n);
        assertEq(w.top.feeOwed(), 1_000);

        vm.expectRevert();
        w.venue.pull(w.top, 100_000, n);
        w.venue.pay(w.top, buyer, 100_000, CP, _nonce());
        assertEq(w.top.feeOwed(), 2_000);
        vm.prank(principal);
        vm.expectRevert(ICrestVault.BalanceBelowFee.selector);
        w.top.withdraw(principal, 900_000 - 2_000 + 1, "");
        vm.prank(principal);
        w.top.withdraw(principal, 900_000 - 2_000, "");
        assertEq(w.top.collectFee(), 2_000);
        assertEq(usdc.balanceOf(address(w.top)), 0);
    }

    /// HOLDS, for every order the code allows. Twenty-four calls drawn at random against a top vault and its child:
    /// a charge left unpulled, a pull, a whole payment, a withdrawal, a fill, a return, a take-back, a collection.
    /// After every call each vault holds at least the fee it owes, and in one transaction also the payment it has
    /// approved and not yet seen pulled. At the end every fee owed is collected, and the total equals the sum of the
    /// floors of the charges that landed. Without `--isolate` the calls share one transaction; with it, each is its
    /// own.
    function testFuzz_holds_everyOrderOfCalls_keepsTheFeeOwed(uint256 seed, uint8 rate) public {
        uint256 bps = [uint256(1), 100, 2_500, 10_000][rate % 4];
        World memory w = _world(bps);
        bool oneTx = _oneTransaction();
        usdc.mint(address(w.top), 1_000_000);
        usdc.mint(address(w.child), 1_000_000);
        CrestVault[2] memory vaults = [w.top, w.child];
        address[2] memory keys = [buyer, sub];
        bytes32[2] memory lastNonce;
        uint256[2] memory lastAmount;
        uint256 owedInAll;
        uint256 collected;

        for (uint256 i; i < 24; ++i) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            uint256 op = seed % 10;
            uint256 k = (seed >> 8) & 1;
            uint256 x = (seed >> 16) % 500_000;
            if (op <= 1) {
                bytes32 n = _nonce();
                try w.venue.charge(vaults[k], keys[k], x, CP, n) {
                    (lastNonce[k], lastAmount[k]) = (n, x);
                    owedInAll += x * bps / 10_000;
                } catch {}
            } else if (op <= 3) {
                if (lastNonce[k] != 0) try w.venue.pull(vaults[k], lastAmount[k], lastNonce[k]) {} catch {}
            } else if (op == 4) {
                try w.venue.pay(vaults[k], keys[k], x, CP, _nonce()) {
                    owedInAll += x * bps / 10_000;
                } catch {}
            } else if (op == 5) {
                vm.prank(principal);
                try w.top.withdraw(stranger, x, "") {} catch {}
            } else if (op == 6) {
                vm.prank(buyer);
                try w.top.fundChild(address(w.child), x, "") {} catch {}
            } else if (op == 7) {
                vm.prank(buyer);
                try w.child.returnToParent(x, "") {} catch {}
            } else if (op == 8) {
                vm.prank(principal);
                try w.top.takeBackFromChild(address(w.child), x, "") {} catch {}
            } else {
                collected += vaults[k].collectFee();
            }
            for (uint256 v; v < 2; ++v) {
                // A payment approved and not yet pulled, which the vault's balance check covered when it owed a fee.
                bool pending = oneTx && lastNonce[v] != 0 && vaults[v].feeOwed() != 0
                    && !usdc.authorizationState(address(vaults[v]), lastNonce[v]);
                uint256 unpulled = pending ? lastAmount[v] : 0;
                assertGe(usdc.balanceOf(address(vaults[v])), vaults[v].feeOwed() + unpulled, "short of the fee owed");
            }
        }
        for (uint256 v; v < 2; ++v) {
            if (lastNonce[v] != 0) try w.venue.pull(vaults[v], lastAmount[v], lastNonce[v]) {} catch {}
            assertGe(usdc.balanceOf(address(vaults[v])), vaults[v].feeOwed(), "short of the fee owed after the pull");
            collected += vaults[v].collectFee();
            assertEq(vaults[v].feeOwed(), 0);
        }
        assertEq(collected, owedInAll, "every fee owed was collected, and nothing else");
        assertEq(usdc.balanceOf(w.sweeper), collected, "all of it at the sweeper");
    }

    // 4. Collecting, and the sweeper

    /// HOLDS. `collectFee` pays exactly what is owed, to the fixed sweeper, whoever calls it; with nothing owed it
    /// does nothing. A child vault pays the same sweeper, and the sweeper forwards to its destination.
    function test_holds_collectFee_paysExactlyTheFeeOwed_onlyToTheSweeper() public {
        World memory w = _world(250);
        usdc.mint(address(w.top), 1_000_000);
        usdc.mint(address(w.child), 1_000_000);
        w.venue.pay(w.top, buyer, 40_000, CP, _nonce());
        w.venue.pay(w.top, buyer, 39, CP, _nonce());
        w.venue.pay(w.child, sub, 4_000, CP, _nonce());
        assertEq(w.top.feeOwed(), 1_000);
        assertEq(w.child.feeOwed(), 100);
        assertEq(w.top.FEE_SWEEPER(), w.sweeper);
        assertEq(w.child.FEE_SWEEPER(), w.sweeper);
        assertEq(w.grandchild.FEE_SWEEPER(), w.sweeper);

        uint256 before = usdc.balanceOf(address(w.top));
        vm.expectEmit(address(w.top));
        emit ICrestVault.FeeCollected(w.sweeper, 1_000, stranger);
        vm.prank(stranger);
        assertEq(w.top.collectFee(), 1_000);
        assertEq(before - usdc.balanceOf(address(w.top)), 1_000);
        assertEq(usdc.balanceOf(w.sweeper), 1_000);
        assertEq(usdc.balanceOf(stranger), 0);

        vm.recordLogs();
        assertEq(w.top.collectFee(), 0, "nothing owed: nothing paid");
        assertEq(vm.getRecordedLogs().length, 0, "and nothing said");
        assertEq(usdc.balanceOf(w.sweeper), 1_000);

        vm.prank(sub2);
        assertEq(CrestFeeSweeper(w.sweeper).sweep(w.child), 1_100, "the child's fee and what was waiting");
        assertEq(usdc.balanceOf(destination), 1_100);
        assertEq(usdc.balanceOf(w.sweeper), 0);
        assertEq(usdc.balanceOf(sub2), 0);
    }

    /// HOLDS. The sweeper is a contract that fails at every call, and the token refuses it. No payment, fill,
    /// take-back, withdrawal or stop is blocked; the vault never calls the sweeper; the fee waits in the vault, out of
    /// the principal's reach, and is paid once the token allows it.
    function test_holds_aSweeperThatFails_blocksNoPaymentWithdrawalOrStop_andIsNeverCalled() public {
        BlockingToken token = new BlockingToken();
        FailingSweeper bad = new FailingSweeper();
        World memory w = _worldWith(100, address(bad), address(token));
        token.setBlocked(address(bad), true);
        token.mint(address(w.top), 1_000_000);
        vm.expectCall(address(bad), bytes(""), uint64(0));

        w.venue.pay(w.top, buyer, 100_000, CP, _nonce());
        vm.expectRevert();
        w.top.collectFee();
        assertEq(w.top.feeOwed(), 1_000, "a failed collection leaves the fee owed");

        w.venue.pay(w.top, buyer, 100_000, CP, _nonce());
        vm.prank(buyer);
        w.top.fundChild(address(w.child), 200_000, "");
        w.venue.pay(w.child, sub, 50_000, CP, _nonce());
        vm.prank(principal);
        w.top.takeBackFromChild(address(w.child), 100_000, "");
        vm.prank(buyer);
        w.child.returnToParent(49_500, "");
        assertEq(token.balanceOf(address(w.child)), w.child.feeOwed());

        uint256 above = token.balanceOf(address(w.top)) - w.top.feeOwed();
        vm.startPrank(principal);
        vm.expectRevert(ICrestVault.BalanceBelowFee.selector);
        w.top.withdraw(principal, above + 1, "");
        w.top.withdraw(principal, above, "");
        w.top.setPaused(w.agent, true, "");
        w.top.setPaused(w.agent, false, "");
        w.top.setCaps(w.agent, _caps(1, 1, 1, 0, false, false), "");
        w.top.close(w.agent, "");
        w.top.setModule(address(w.venue), address(0), "");
        vm.stopPrank();
        assertEq(token.balanceOf(address(w.top)), 2_000, "the fee owed is all that is left");
        assertEq(token.balanceOf(principal), above);

        token.setBlocked(address(bad), false);
        assertEq(w.top.collectFee(), 2_000);
        assertEq(token.balanceOf(address(bad)), 2_000);
    }

    /// HOLDS. Whatever contract the sweeper is pointed at, and whatever that contract does when asked for its fee,
    /// the sweeper's tokens go to its destination and nowhere else. A vault of another factory pays its own sweeper.
    function test_holds_theSweeper_forwardsOnlyToItsDestination() public {
        World memory w = _world(100);
        CrestFeeSweeper s = CrestFeeSweeper(w.sweeper);
        usdc.mint(address(w.top), 1_000_000);
        w.venue.pay(w.top, buyer, 100_000, CP, _nonce());
        usdc.mint(address(s), 7);

        FakeFeeVault fake = new FakeFeeVault(address(usdc));
        fake.aim(address(s), address(w.top));
        vm.prank(stranger);
        s.sweep(ICrestVault(address(fake)));
        assertEq(usdc.balanceOf(destination), 1_007, "the real vault's fee and the stray tokens");
        assertEq(usdc.balanceOf(address(s)) + usdc.balanceOf(stranger) + usdc.balanceOf(address(fake)), 0);
        assertEq(w.top.feeOwed(), 0);

        address otherDestination = makeAddr("another destination");
        World memory other = _worldWith(100, address(new CrestFeeSweeper(otherDestination)), address(usdc));
        usdc.mint(address(other.top), 1_000_000);
        other.venue.pay(other.top, buyer, 100_000, CP, _nonce());
        assertEq(s.sweep(other.top), 0, "this sweeper forwards nothing of another factory's fee");
        assertEq(usdc.balanceOf(other.sweeper), 1_000, "which went to that factory's own sweeper");
        assertEq(usdc.balanceOf(destination), 1_007);
    }

    // 5. A rate of 0

    /// HOLDS. At a rate of 0 nothing is ever owed, nothing is said, and no approval is ever pending.
    function test_holds_atARateOfZero_nothingIsOwed_andNothingWaits() public {
        World memory w = _world(0);
        usdc.mint(address(w.top), 1_000_000);
        vm.recordLogs();
        w.venue.charge(w.top, buyer, 100_000, CP, _nonce());
        w.venue.charge(w.top, buyer, 100_000, CP, _nonce());
        vm.prank(principal);
        w.top.withdraw(principal, 1_000_000, "");
        assertEq(w.top.feeOwed(), 0);
        assertEq(w.top.collectFee(), 0);
        assertEq(_count(ICrestVault.FeeOwed.selector), 0);
    }

    // 6. As the code behaves: recorded limits, restated with a test

    /// As the code behaves (Info). `checkPath` is described as reverting "as `charge` would for `amount`, its fee
    /// included". It adds no fee: a caller that passes the payment's own amount is told yes where the payment is
    /// refused, and must add the fee itself, as the vault's buyer answer does.
    function test_observe_VA12_checkPathAddsNoFee_theCallerMustIncludeIt() public {
        World memory w = _world(100);
        usdc.mint(address(w.top), 1_000_000);
        _setLimits(w.top, w.agent, 100_000, MAX, MAX);
        w.top.checkPath(w.agent, 100_000, CP);
        vm.expectRevert(_err(ICrestVault.OverPerSpend.selector, w.agent));
        w.venue.pay(w.top, buyer, 100_000, CP, _nonce());
        vm.expectRevert(_err(ICrestVault.OverPerSpend.selector, w.agent));
        w.top.checkPath(w.agent, 100_000 + 1_000, CP);
    }

    /// As the code behaves (known limit K-12). A payment too small for the rate owes 0, so the same total paid in
    /// small pieces owes nothing.
    function test_observe_K12_paymentsTooSmallForTheRate_oweNothing() public {
        World memory w = _world(100);
        usdc.mint(address(w.top), 1_000_000);
        for (uint256 i; i < 100; ++i) {
            w.venue.pay(w.top, buyer, 99, CP, _nonce());
        }
        assertEq(w.top.feeOwed(), 0, "9,900 in pieces of 99 owes nothing");
        w.venue.pay(w.top, buyer, 9_900, CP, _nonce());
        assertEq(w.top.feeOwed(), 99, "9,900 at once owes 99");
    }

    /// As the code behaves (known limit K-21). A module that charges again with a nonce the token has spent has the
    /// vault owe a second fee and count a second payment, for money that cannot leave; nothing stays pending.
    function test_observe_K21_aChargeWithASpentNonce_owesAFeeForAPaymentThatCannotLeave() public {
        World memory w = _world(100);
        usdc.mint(address(w.top), 1_000_000);
        bytes32 n = _nonce();
        w.venue.pay(w.top, buyer, 100_000, CP, n);
        w.venue.chargeAs(w.top, buyer, 100_000, CP, keccak256("a second commitment"), n);
        assertEq(w.top.feeOwed(), 2_000);
        assertEq(usdc.balanceOf(address(w.top)), 900_000);
        assertEq(w.top.getGrant(w.agent).spent, 202_000);
        assertEq(w.top.getGrant(w.agent).open, 2);
        vm.expectRevert();
        w.venue.pull(w.top, 100_000, n);
        vm.prank(principal);
        w.top.withdraw(principal, 898_000, "");
        assertEq(usdc.balanceOf(address(w.top)), w.top.feeOwed());
    }
}

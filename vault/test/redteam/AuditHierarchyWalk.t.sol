// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestVault} from "../../src/ICrestVault.sol";
import {AuditHierarchyBase} from "./AuditHierarchyHeld.t.sol";

/// A random walk over a chain of three vaults (top, child, grandchild) with a grant below each root,
/// written from the interface's text and independent of the repository's handler. After every step it compares each
/// grant's counters with its own record of what passed through, and after every payment or fill that landed it checks
/// that every limit on the path, and every state, per-payment limit and delegation flag in the vaults above, allowed it.
contract AuditHierarchyWalkTest is AuditHierarchyBase {
    struct Charge {
        uint256 at;
        uint256 amount;
    }

    struct OpenC {
        CrestVault v;
        uint256 leaf;
        bytes32 c;
    }

    CrestVault[3] internal vs;
    uint256[3] internal low; // the grant below each vault's root
    address[3] internal rootKey;
    address[3] internal lowKey;
    mapping(bytes32 => Charge[]) internal charges;
    mapping(bytes32 => uint256) internal ghostSpent;
    mapping(bytes32 => uint256) internal ghostOpen;
    /// How many charges a grant had when its period's length last changed: the vault may forget all but the last
    /// window before that (K-2), never anything after it.
    mapping(bytes32 => uint256) internal chargesAtChange;
    OpenC[] internal opens;
    uint256 internal total;
    uint256 internal landedPayments;
    uint256 internal landedFills;

    function setUp() public override {
        super.setUp();
        total = token.balanceOf(address(vault));
        vs[0] = vault;
        rootKey[0] = principal;
        lowKey[0] = agent;
        low[0] = _grant(vault, principal, ROOT, agent, _wide());
        vs[1] = _child(vault, agent, low[0], 0);
        rootKey[1] = agent;
        lowKey[1] = sub;
        low[1] = _grant(vs[1], agent, ROOT, sub, _wide());
        vs[2] = _child(vs[1], sub, low[1], 0);
        rootKey[2] = sub;
        lowKey[2] = sub2;
        low[2] = _grant(vs[2], sub, ROOT, sub2, _wide());
    }

    function _gk(CrestVault v, uint256 id) internal pure returns (bytes32) {
        return keccak256(abi.encode(address(v), id));
    }

    function _live(ICrestVault.Grant memory x) internal view returns (bool) {
        return !x.closed && !x.paused && (x.caps.expiresAt == 0 || _now() < x.caps.expiresAt);
    }

    /// The model's spend of grant `id` in its current window: every charge since the window began, counting from the
    /// last charge before the latest change of its period's length.
    function _window(CrestVault v, uint256 id) internal view returns (uint256 sum) {
        Charge[] storage cs = charges[_gk(v, id)];
        uint256 from = chargesAtChange[_gk(v, id)];
        if (from > 0) from -= 1;
        uint256 period = v.getGrant(id).caps.period;
        uint256 start = _now() / period * period;
        for (uint256 i = from; i < cs.length; i++) {
            if (cs[i].at >= start) sum += cs[i].amount;
        }
    }

    /// Records a landed charge on the path of `leaf` in vault `k`, then checks every limit and state that had to allow it.
    function _landed(uint256 k, uint256 leaf, uint256 amount, bool payment) internal {
        CrestVault v = vs[k];
        for (uint256 g = leaf; g != 0; g = v.getGrant(g).parent) {
            bytes32 key = _gk(v, g);
            charges[key].push(Charge(_now(), amount));
            ghostSpent[key] += amount;
            if (payment) ghostOpen[key] += 1;
            ICrestVault.Grant memory x = v.getGrant(g);
            assertTrue(_live(x), "a charge passed a stopped grant");
            assertLe(_window(v, g), x.caps.perPeriod, "a charge passed a period limit");
            assertLe(ghostSpent[key], x.caps.lifetime, "a charge passed a lifetime limit");
            if (payment) {
                assertLe(amount, x.caps.perSpend, "a payment passed a per-payment limit");
                assertLe(ghostOpen[key], x.caps.maxOpen, "a payment passed an open limit");
            } else {
                assertTrue(x.caps.mayDelegate, "a fill passed a delegation switch");
            }
        }
        // Every vault above: state always; the per-payment limit for a payment, the delegation switch for a fill.
        for (uint256 j = k; j > 0; j--) {
            CrestVault up = vs[j - 1];
            for (uint256 g = low[j - 1]; g != 0; g = up.getGrant(g).parent) {
                ICrestVault.Grant memory x = up.getGrant(g);
                assertTrue(_live(x), "a charge below passed a stop above");
                if (payment) assertLe(amount, x.caps.perSpend, "a payment below passed a per-payment limit above");
                else assertTrue(x.caps.mayDelegate, "a fill below passed a delegation switch above");
            }
        }
    }

    function _check() internal view {
        uint256 held = token.balanceOf(address(module));
        for (uint256 k; k < 3; k++) {
            held += token.balanceOf(address(vs[k]));
            for (uint256 n; n < 2; n++) {
                uint256 id = n == 0 ? ROOT : low[k];
                ICrestVault.Grant memory x = vs[k].getGrant(id);
                bytes32 key = _gk(vs[k], id);
                assertEq(x.spent, ghostSpent[key], "a grant's total is not what passed through it");
                assertEq(x.open, ghostOpen[key], "a grant's open count is not what is open through it");
                uint256 start = _now() / x.caps.period * x.caps.period;
                uint256 counted = x.windowEnd > start ? x.inPeriod : 0;
                assertGe(counted, _window(vs[k], id), "a grant's window counts less than passed through it");
                if (chargesAtChange[key] == 0) {
                    assertEq(counted, _window(vs[k], id), "with no period change, a window counts exactly");
                }
            }
        }
        assertEq(held, total, "money left the three vaults and the payee");
    }

    function _randomCaps(uint256 r) internal view returns (ICrestVault.Caps memory c) {
        uint32[5] memory periods = [uint32(1 hours), 1 days, 7 days, 5400, 1];
        c.perSpend = uint128(r % 2 == 0 ? MAX128 : 20 + (r >> 8) % 70);
        c.perPeriod = uint128((r >> 16) % 5 < 2 ? MAX128 : 50 + (r >> 24) % 400);
        c.lifetime = uint128((r >> 40) % 2 == 0 ? MAX128 : 500 + (r >> 48) % 4500);
        c.maxOpen = uint32((r >> 64) % 2 == 0 ? type(uint32).max : 2 + (r >> 72) % 8);
        c.period = periods[(r >> 80) % 5];
        c.expiresAt = (r >> 88) % 12 == 0 ? uint40(_now() + 1 days + (r >> 96) % 2 days) : 0;
        c.mayDelegate = (r >> 120) % 8 != 0;
    }

    /// Shows the walk is not empty: three fixed seeds land payments and fills at every level.
    function test_held_theRandomWalk_landsPaymentsAndFillsAtEveryLevel() public {
        for (uint256 s; s < 3; s++) {
            vm.startPrank(principal); // a fresh start for each seed: every grant wide and unpaused again
            for (uint256 k; k < 3; k++) {
                for (uint256 n; n < 2; n++) {
                    uint256 id = n == 0 ? ROOT : low[k];
                    bytes32 key = _gk(vs[k], id);
                    if (vs[k].getGrant(id).caps.period != 1 days) chargesAtChange[key] = charges[key].length;
                    vs[k].setCaps(id, _wide(), "");
                    vs[k].setPaused(id, false, "");
                }
            }
            vm.stopPrank();
            testFuzz_held_aRandomWalkOverThreeVaults_countsExactly_andPassesNoLimit(s);
        }
        emit log_named_uint("payments landed", landedPayments);
        emit log_named_uint("fills landed", landedFills);
        for (uint256 k; k < 3; k++) {
            emit log_named_uint("spent through the root of vault", vs[k].getGrant(ROOT).spent);
            emit log_named_uint("spent through the grant below it", vs[k].getGrant(low[k]).spent);
            assertGt(vs[k].getGrant(low[k]).spent, 0, "nothing passed a level");
        }
        assertGt(landedPayments, 20);
        assertGt(landedFills, 5);
    }

    /// forge-config: default.fuzz.runs = 48
    /// forge-config: deep.fuzz.runs = 2000
    function testFuzz_held_aRandomWalkOverThreeVaults_countsExactly_andPassesNoLimit(uint256 seed) public {
        if (_fill(vs[0], agent, vs[1], 3000)) _landed(0, low[0], 3000, false);
        if (_fill(vs[1], sub, vs[2], 1500)) _landed(1, low[1], 1500, false);
        _check();
        for (uint256 step; step < 70; step++) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            uint256 action = r % 20;
            uint256 k = (r >> 5) % 3;
            bool lowGrant = (r >> 7) % 2 == 0;
            uint256 amount = 1 + (r >> 130) % 70;
            if (action < 6) {
                address key = lowGrant ? lowKey[k] : rootKey[k];
                (bool ok, bytes32 c) = _pay(vs[k], key, amount);
                if (ok) {
                    uint256 leaf = lowGrant ? low[k] : ROOT;
                    opens.push(OpenC(vs[k], leaf, c));
                    landedPayments++;
                    _landed(k, leaf, amount, true);
                }
            } else if (action < 10) {
                // A fill of the vault below, by the key that created it or by the top principal.
                if (k == 2) k = 1;
                if (_fill(vs[k], lowGrant ? lowKey[k] : principal, vs[k + 1], amount * 3)) {
                    landedFills++;
                    _landed(k, low[k], amount * 3, false);
                }
            } else if (action == 10) {
                if (k == 0) k = 1;
                vm.prank(lowGrant ? rootKey[k] : principal);
                try vs[k].returnToParent(amount, "") {} catch {}
            } else if (action == 11) {
                if (k == 2) k = 1;
                vm.prank(lowKey[k]);
                try vs[k].takeBackFromChild(address(vs[k + 1]), amount, "") {} catch {}
            } else if (action < 14) {
                if (opens.length == 0) continue;
                uint256 i = (r >> 8) % opens.length;
                OpenC memory o = opens[i];
                module.end(o.v, o.c);
                for (uint256 g = o.leaf; g != 0; g = o.v.getGrant(g).parent) {
                    ghostOpen[_gk(o.v, g)] -= 1;
                }
                opens[i] = opens[opens.length - 1];
                opens.pop();
                vm.expectRevert(ICrestVault.NotOpen.selector);
                module.end(o.v, o.c);
            } else if (action == 14) {
                uint256 id = lowGrant ? low[k] : ROOT;
                ICrestVault.Caps memory c = _randomCaps(r >> 9);
                bytes32 key = _gk(vs[k], id);
                if (c.period != vs[k].getGrant(id).caps.period) chargesAtChange[key] = charges[key].length;
                vm.prank(principal);
                vs[k].setCaps(id, c, "");
            } else if (action == 15) {
                vm.prank(principal);
                vs[k].setPaused(lowGrant ? low[k] : ROOT, (r >> 9) % 4 == 0, "");
            } else {
                vm.warp(_now() + ((r >> 10) % 3 == 0 ? (r >> 20) % 2 days : (r >> 20) % 2 hours));
            }
            _check();
        }
    }
}

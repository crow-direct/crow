// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {AuthCaptureEscrow} from "commerce-payments/AuthCaptureEscrow.sol";

import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestVault} from "../../src/ICrestVault.sol";
import {SVM, SymPeer, SymToken, VmLite} from "./SymbolicWorld.sol";

/// Symbolic properties of one vault, for Halmos (`docs/audit/formal.md` has the command and the results). `forge test`
/// compiles this file and runs nothing in it: every property is a `check_` function.
///
/// Each property starts from any storage the vault, its token and its peers could hold, reachable or not, makes one
/// call with any arguments from any caller, and asserts what must then be true. A property that holds this way holds
/// after every sequence of calls. The bounds: the clock is one fixed time and every grant on a counted path has a period
/// of one day, while the counters, the window's end, the limits and the amounts are any values; a path is at most three
/// grants long in the vault under test, except in the per-grant step, which has no bound on the path; the grants on a
/// charged path name no merchant list; and a note is 32 bytes.
/// The contract under test: the vault's own source with two functions added. `chargeOne` makes callable the step that
/// `charge` and `fundChild` run once for each grant on a path. `fixPeriod` writes one period into a grant, so the
/// window's division is by a known number: the solver does not finish a division by an unknown one in useful time.
contract VaultHarness is CrestVault {
    constructor(uint256 feeBps, address feeSweeper) CrestVault(feeBps, feeSweeper) {}

    function chargeOne(uint256 id, uint128 amount, bytes32 counterparty, bool payment) external {
        _chargeOne(id, amount, counterparty, payment);
    }

    function fixPeriod(uint256 id, uint32 period) external {
        _grants[id].caps.period = period;
    }
}

abstract contract VaultSymbolic {
    SVM internal constant svm = SVM(0xF3993A62377BCd56AE39D773740A5390411E8BC9);
    VmLite internal constant vm = VmLite(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    bytes4 internal constant MAGIC = 0x1626ba7e;
    bytes4 internal constant NO = 0xffffffff;
    bytes32 internal constant RECEIVE_TYPEHASH = 0xd099cc98ef71107a616c4f0f941f04c322d8e254fe26b3c6668db87aae413de8;
    bytes32 internal constant PENDING_SET_SLOT = keccak256("crest.vault.pending.set");
    bytes32 internal constant PENDING_NONCE_SLOT = keccak256("crest.vault.pending.nonce");
    bytes32 internal constant APPROVAL_TAG = keccak256("crest.vault.approval");
    address internal constant SWEEPER = address(0x5EE9E4);
    uint256 internal constant ROOT = 1;
    /// The clock of every property. The solver does not finish the window's arithmetic for an unknown time: Solidity's
    /// overflow check on `time / period * period` divides by the unknown quotient.
    uint256 internal constant TIME = 1_800_000_000;
    /// The period `fixPeriod` writes into every grant on a counted path.
    uint32 internal constant PERIOD = 1 days;

    VaultHarness internal vault;
    SymToken internal token;
    SymPeer internal peer;

    struct Path {
        uint256[3] id;
        ICrestVault.Grant[3] before;
    }

    function _feeBps() internal pure virtual returns (uint256);

    function setUp() public {
        token = new SymToken();
        peer = new SymPeer();
        vault = new VaultHarness(_feeBps(), _feeBps() == 0 ? address(0) : SWEEPER);
    }

    // Limits, counters and the approval

    /// The step that `charge` and `fundChild` run for each grant on a path, alone, from any state and for any grant: when
    /// it lands, the grant was live, the amount is inside each of its limits, and each counter rose by exactly the
    /// amount, once. No bound on the path's length applies to it.
    function check_chargeOne_isInsideTheGrantsLimits_andCountsOnce(uint256 id, uint128 amount, bool payment) public {
        _anyState();
        vault.fixPeriod(id, PERIOD);
        ICrestVault.Grant memory before = vault.getGrant(id);
        if (payment) vm.assume(before.caps.list == address(0));

        vault.chargeOne(id, amount, bytes32(0), payment);

        ICrestVault.Grant memory g = vault.getGrant(id);
        ICrestVault.Caps memory c = before.caps;
        assert(!g.closed && !g.paused && (c.expiresAt == 0 || block.timestamp < c.expiresAt));
        assert(g.spent == uint256(before.spent) + amount && g.spent <= c.lifetime);
        uint256 start = block.timestamp / PERIOD * PERIOD;
        uint256 inPeriod = before.windowEnd > start ? before.inPeriod : 0;
        assert(g.inPeriod == inPeriod + amount && g.inPeriod <= c.perPeriod);
        assert(g.windowEnd == start + PERIOD);
        if (payment) {
            assert(amount <= c.perSpend);
            assert(g.open == uint256(before.open) + 1 && g.open <= c.maxOpen);
        } else {
            assert(g.open == before.open);
        }
    }

    /// A charge that lands is inside every limit of every grant on its path, is counted exactly once at each, opens
    /// exactly its commitment, moves no token, owes exactly its fee, and leaves the balance covering the payment and
    /// every fee owed. In a child vault it has also asked the parent vault about its parent grant, the amount with its
    /// fee, and the counterparty.
    function check_charge_isInsideEveryLimitOnItsPath_andCountedOnce(
        address module,
        address controller,
        uint256 amount,
        bytes32 counterparty,
        bytes32 commitment,
        uint256 validBefore,
        bytes32 nonce
    ) public {
        _anyState();
        Path memory p = _pathOf(vault.grantOf(controller), true, 3);
        uint256 owed = vault.feeOwed();
        uint256 balance = token.balanceOf(address(vault));
        address payee = vault.payeeOf(module);

        vm.prank(module);
        vault.charge(controller, amount, counterparty, commitment, validBefore, nonce);

        uint256 fee = amount * _feeBps() / 10_000;
        assert(payee != address(0) && p.id[0] != 0);
        for (uint256 i; i < 3; ++i) {
            if (p.id[i] != 0) _assertCounted(p.id[i], p.before[i], amount + fee, true);
        }
        ICrestVault.Open memory o = vault.getOpen(commitment);
        assert(o.grant == p.id[0] && o.amount == amount && o.module == module);
        assert(token.balanceOf(address(vault)) == balance);
        assert(vault.feeOwed() == owed + fee);
        assert(_feeBps() == 0 || vault.feeOwed() == 0 || balance >= amount + vault.feeOwed());
        if (vault.parent() != address(0)) {
            assert(peer.askedGrant() == vault.parentGrant());
            assert(peer.askedAmount() == amount + fee && peer.askedCounterparty() == counterparty);
        }
    }

    /// After a charge the token gets a yes for the one ERC-3009 digest that names this vault, the module's pinned
    /// payee, exactly the charged amount, the module's deadline and its nonce, and a no for every other hash. With a
    /// fee, "every other hash" leaves out a preimage of the two fixed pending slots under the approval tag.
    function check_charge_approvesExactlyOneDigest_forExactlyTheAmount(
        address module,
        address controller,
        uint256 amount,
        bytes32 counterparty,
        bytes32 commitment,
        uint256 validBefore,
        bytes32 nonce,
        bytes32 other
    ) public {
        _anyState();
        _pathOf(vault.grantOf(controller), true, 3);
        address payee = vault.payeeOf(module);

        vm.prank(module);
        vault.charge(controller, amount, counterparty, commitment, validBefore, nonce);

        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                token.DOMAIN_SEPARATOR(),
                keccak256(abi.encode(RECEIVE_TYPEHASH, address(vault), payee, amount, uint256(0), validBefore, nonce))
            )
        );
        vm.prank(address(token));
        assert(vault.isValidSignature(digest, "") == MAGIC);

        vm.assume(other != digest);
        bytes32 slot = keccak256(abi.encode(APPROVAL_TAG, other));
        vm.assume(slot != PENDING_SET_SLOT && slot != PENDING_NONCE_SLOT);
        vm.prank(address(token));
        assert(vault.isValidSignature(other, "") == NO);
    }

    /// With no charge in the transaction, the token gets a no for every hash, whatever the vault's storage holds.
    function check_withoutACharge_theTokenGetsANoForEveryHash(bytes32 hash) public {
        _anyState();
        vm.prank(address(token));
        assert(vault.isValidSignature(hash, "") == NO);
    }

    /// `checkPath` returns only when every grant on the path is open, unpaused and unexpired and the amount is inside
    /// each one's per-payment limit: what a child vault's charge asks of its parent.
    function check_checkPath_returnsOnlyInsideEveryGrantOnThePath(uint256 id, uint256 amount, bytes32 counterparty)
        public
    {
        _anyState();
        Path memory p = _pathOf(id, true, 3);
        vault.checkPath(id, amount, counterparty);
        for (uint256 i; i < 3; ++i) {
            if (p.id[i] == 0) continue;
            ICrestVault.Grant memory g = p.before[i];
            assert(!g.closed && !g.paused && (g.caps.expiresAt == 0 || block.timestamp < g.caps.expiresAt));
            assert(amount <= g.caps.perSpend);
        }
    }

    // The four transfers

    /// A withdrawal lands only for a top vault's principal, moves exactly the amount to the address it names, and
    /// leaves the fee owed in the vault.
    function check_withdraw_onlyThePrincipal_exactly_andNeverTheFee(address caller, address to, uint256 amount)
        public
    {
        _anyState();
        vm.assume(to != address(vault));
        (uint256 owed, uint256 balance, uint256 theirs) = _balances(to);

        vm.prank(caller);
        vault.withdraw(to, amount, svm.createBytes(32, "note"));

        assert(vault.parent() == address(0) && caller == vault.principal());
        _assertMoved(to, amount, owed, balance, theirs);
    }

    /// A fill lands only for a child this vault recorded, moves exactly the amount to that child, counts it against
    /// the period and lifetime limits of every grant on the creating grant's path, and leaves the fee owed.
    function check_fundChild_onlyToARecordedChild_countedOnThePath(address caller, address child, uint256 amount)
        public
    {
        _anyState();
        vm.assume(child != address(vault));
        uint256 id = vault.grantOfChild(child);
        Path memory p = _pathOf(id, false, 3);
        bool authority = vault.authorityOver(caller, id);
        (uint256 owed, uint256 balance, uint256 theirs) = _balances(child);

        vm.prank(caller);
        vault.fundChild(child, amount, svm.createBytes(32, "note"));

        assert(id != 0 && authority);
        for (uint256 i; i < 3; ++i) {
            if (p.id[i] != 0) _assertCounted(p.id[i], p.before[i], amount, false);
        }
        _assertMoved(child, amount, owed, balance, theirs);
    }

    /// A return lands only in a child vault, only to its parent, for exactly the amount, on the word of the parent,
    /// the child's own principal or authority above it, and leaves the fee owed.
    function check_returnToParent_onlyToTheParent_exactly(address caller, uint256 amount) public {
        _anyState();
        vm.assume(vault.parent() == address(peer));
        bool authority = vault.authorityOver(caller, ROOT);
        (uint256 owed, uint256 balance, uint256 theirs) = _balances(address(peer));

        vm.prank(caller);
        vault.returnToParent(amount, svm.createBytes(32, "note"));

        assert(caller == address(peer) || authority);
        _assertMoved(address(peer), amount, owed, balance, theirs);
    }

    /// Collecting the fee pays exactly the fee owed, to the sweeper fixed in the code, and zeroes it.
    function check_collectFee_paysExactlyTheFeeOwed_toTheFixedSweeper(address caller) public {
        _anyState();
        address sweeper = vault.FEE_SWEEPER();
        vm.assume(sweeper != address(vault));
        (uint256 owed, uint256 balance, uint256 theirs) = _balances(sweeper);

        vm.prank(caller);
        uint256 paid = vault.collectFee();

        assert(paid == owed && vault.feeOwed() == 0);
        assert(token.balanceOf(address(vault)) == balance - owed && token.balanceOf(sweeper) == theirs + owed);
    }

    // Every other function moves no token out

    function check_initialize_movesNothingOut(address caller, address a, address b, address c, uint256 d) public {
        uint256 balance = _anyState();
        vm.prank(caller);
        vault.initialize(a, b, c, d);
        assert(token.balanceOf(address(vault)) >= balance || vault.token() != address(token));
    }

    function check_proposePrincipal_movesNothingOut(address caller, address proposed) public {
        uint256 balance = _anyState();
        vm.prank(caller);
        vault.proposePrincipal(proposed, svm.createBytes(32, "note"));
        assert(token.balanceOf(address(vault)) >= balance);
    }

    function check_acceptPrincipal_movesNothingOut(address caller) public {
        uint256 balance = _anyState();
        vm.prank(caller);
        vault.acceptPrincipal(svm.createBytes(32, "note"));
        assert(token.balanceOf(address(vault)) >= balance);
    }

    function check_setModule_movesNothingOut(address caller, address module, address payee) public {
        uint256 balance = _anyState();
        vm.prank(caller);
        vault.setModule(module, payee, svm.createBytes(32, "note"));
        assert(token.balanceOf(address(vault)) >= balance);
    }

    function check_grant_movesNothingOut(address caller, uint256 parentId, address controller, bytes32 salt) public {
        uint256 balance = _anyState();
        ICrestVault.Caps memory caps = _anyCaps();
        vm.prank(caller);
        vault.grant(parentId, controller, caps, salt, svm.createBytes(32, "note"));
        assert(token.balanceOf(address(vault)) >= balance);
    }

    function check_grantBySig_movesNothingOut(address caller, uint256 parentId, address controller, bytes32 salt)
        public
    {
        uint256 balance = _anyState();
        ICrestVault.SignedGrant memory signed = ICrestVault.SignedGrant({
            parent: parentId,
            controller: controller,
            caps: _anyCaps(),
            salt: salt,
            deadline: uint40(svm.createUint(40, "deadline")),
            note: svm.createBytes(32, "note")
        });
        vm.prank(caller);
        vault.grantBySig(signed, svm.createBytes(65, "signature"));
        assert(token.balanceOf(address(vault)) >= balance);
    }

    function check_cancelSignedGrant_movesNothingOut(address caller, uint256 parentId, address controller, bytes32 salt)
        public
    {
        uint256 balance = _anyState();
        vm.prank(caller);
        vault.cancelSignedGrant(parentId, controller, salt, svm.createBytes(32, "note"));
        assert(token.balanceOf(address(vault)) >= balance);
    }

    /// New limits land only on the word of authority strictly above the grant.
    function check_setCaps_onlyFromAbove_movesNothingOut(address caller, uint256 id) public {
        uint256 balance = _anyState();
        bool above = vault.isAbove(caller, id);
        ICrestVault.Caps memory caps = _anyCaps();
        vm.prank(caller);
        vault.setCaps(id, caps, svm.createBytes(32, "note"));
        assert(above);
        assert(token.balanceOf(address(vault)) >= balance);
    }

    /// A pause lands for the grant's own controller or authority above it; a resume only for authority above it.
    function check_setPaused_resumeOnlyFromAbove_movesNothingOut(address caller, uint256 id, bool paused) public {
        uint256 balance = _anyState();
        bool above = vault.isAbove(caller, id);
        address controller = vault.getGrant(id).controller;
        vm.prank(caller);
        vault.setPaused(id, paused, svm.createBytes(32, "note"));
        assert(above || (paused && caller == controller));
        assert(token.balanceOf(address(vault)) >= balance);
    }

    /// A close lands only for the grant's own controller or authority above it, and the grant is closed after it.
    function check_close_onlyByItsControllerOrAbove_movesNothingOut(address caller, uint256 id) public {
        uint256 balance = _anyState();
        bool above = vault.isAbove(caller, id);
        address controller = vault.getGrant(id).controller;
        vm.prank(caller);
        vault.close(id, svm.createBytes(32, "note"));
        assert(above || caller == controller);
        assert(vault.getGrant(id).closed);
        assert(token.balanceOf(address(vault)) >= balance);
    }

    function check_createChild_movesNothingOut(address caller, uint256 grantId, bytes32 salt) public {
        uint256 balance = _anyState();
        vm.prank(caller);
        vault.createChild(grantId, salt, svm.createBytes(32, "note"));
        assert(token.balanceOf(address(vault)) >= balance);
    }

    function check_takeBackFromChild_movesNothingOut(address caller, uint256 amount) public {
        uint256 balance = _anyState();
        vm.prank(caller);
        vault.takeBackFromChild(address(peer), amount, svm.createBytes(32, "note"));
        assert(token.balanceOf(address(vault)) >= balance);
    }

    /// Ending a commitment lands only for the module that opened it, frees one slot at each grant on the path, and
    /// leaves what was spent counted.
    function check_endCommitment_onlyByItsModule_freesOneSlot_keepsTheSpend(address caller, bytes32 commitment)
        public
    {
        uint256 balance = _anyState();
        ICrestVault.Open memory o = vault.getOpen(commitment);
        Path memory p = _pathOf(o.grant, false, 3);
        vm.prank(caller);
        vault.endCommitment(commitment);
        assert(o.module == caller && caller != address(0));
        assert(vault.getOpen(commitment).module == address(0));
        for (uint256 i; i < 3; ++i) {
            if (p.id[i] == 0) continue;
            ICrestVault.Grant memory g = vault.getGrant(p.id[i]);
            assert(g.open + 1 == p.before[i].open && g.spent == p.before[i].spent);
            assert(g.inPeriod == p.before[i].inPeriod);
        }
        assert(token.balanceOf(address(vault)) >= balance);
    }

    // The hold

    /// The vault's one call into a venue: `reclaim` lands only for a payment that names this vault as its payer, passes
    /// that payment record unchanged to the escrow its enabled module names, changes nothing the vault counts, and
    /// takes no token out of the vault.
    function check_reclaim_onlyForThisVaultsPayment_takesNothingOut(address caller) public {
        uint256 balance = _anyState();
        vm.assume(peer.escrowAddress() == address(peer));
        AuthCaptureEscrow.PaymentInfo memory info = AuthCaptureEscrow.PaymentInfo({
            operator: svm.createAddress("operator"),
            payer: svm.createAddress("payer"),
            receiver: svm.createAddress("receiver"),
            token: svm.createAddress("paymentToken"),
            maxAmount: uint120(svm.createUint(120, "maxAmount")),
            preApprovalExpiry: uint48(svm.createUint(48, "preApprovalExpiry")),
            authorizationExpiry: uint48(svm.createUint(48, "authorizationExpiry")),
            refundExpiry: uint48(svm.createUint(48, "refundExpiry")),
            minFeeBps: uint16(svm.createUint(16, "minFeeBps")),
            maxFeeBps: uint16(svm.createUint(16, "maxFeeBps")),
            feeReceiver: svm.createAddress("feeReceiver"),
            salt: svm.createUint256("salt")
        });
        uint256 reclaims = peer.reclaims();
        uint256 owed = vault.feeOwed();

        vm.prank(caller);
        vault.reclaim(address(peer), info);

        assert(info.payer == address(vault));
        assert(peer.reclaims() == reclaims + 1 && peer.lastReclaimCaller() == address(vault));
        assert(peer.lastReclaim() == keccak256(abi.encode(info)));
        assert(vault.feeOwed() == owed);
        assert(token.balanceOf(address(vault)) >= balance);
    }

    // Helpers

    /// Any storage for the vault, its token and its peers; a vault that is a top vault or the peer's child, made by the
    /// peer as its factory; at the one clock time `TIME`.
    function _anyState() internal returns (uint256 balance) {
        svm.enableSymbolicStorage(address(vault));
        svm.enableSymbolicStorage(address(token));
        svm.enableSymbolicStorage(address(peer));
        vm.assume(vault.token() == address(token));
        vm.assume(vault.factory() == address(peer));
        vm.assume(vault.parent() == address(0) || vault.parent() == address(peer));
        vm.warp(TIME);
        return token.balanceOf(address(vault));
    }

    /// The grant `id` and up to two grants above it, as they are before the call. Assumes the path ends within three
    /// grants and visits no grant twice, as every path a vault can build does: a grant's parent exists before it. Writes
    /// `PERIOD` into each grant first.
    function _pathOf(uint256 id, bool unlisted, uint256 depth) internal returns (Path memory p) {
        for (uint256 i; i < depth; ++i) {
            p.id[i] = id;
            if (id == 0) break;
            vault.fixPeriod(id, PERIOD);
            p.before[i] = vault.getGrant(id);
            if (unlisted) vm.assume(p.before[i].caps.list == address(0));
            id = p.before[i].parent;
            if (i == depth - 1) vm.assume(id == 0);
        }
        vm.assume(p.id[1] == 0 || p.id[1] != p.id[0]);
        vm.assume(p.id[2] == 0 || (p.id[2] != p.id[0] && p.id[2] != p.id[1]));
    }

    /// Grant `id` was live, inside its limits for `total`, and counted it exactly once. A payment also checks the
    /// per-payment limit and takes one open slot; a fill checks the delegation switch.
    function _assertCounted(uint256 id, ICrestVault.Grant memory before, uint256 total, bool payment) internal view {
        ICrestVault.Grant memory g = vault.getGrant(id);
        ICrestVault.Caps memory c = before.caps;
        assert(!g.closed && !g.paused && (c.expiresAt == 0 || block.timestamp < c.expiresAt));
        assert(g.spent == uint256(before.spent) + total && g.spent <= c.lifetime);
        uint256 start = block.timestamp / PERIOD * PERIOD;
        uint256 inPeriod = before.windowEnd > start ? before.inPeriod : 0;
        assert(g.inPeriod == inPeriod + total && g.inPeriod <= c.perPeriod);
        assert(g.windowEnd == start + PERIOD);
        if (payment) {
            assert(total <= c.perSpend);
            assert(g.open == uint256(before.open) + 1 && g.open <= c.maxOpen);
        } else {
            assert(c.mayDelegate && g.open == before.open);
        }
    }

    function _balances(address to) internal view returns (uint256 owed, uint256 balance, uint256 theirs) {
        return (vault.feeOwed(), token.balanceOf(address(vault)), token.balanceOf(to));
    }

    /// Exactly `amount` went from the vault to `to`, nothing was added to or taken from the fee owed, and with a fee
    /// the vault still holds it.
    function _assertMoved(address to, uint256 amount, uint256 owed, uint256 balance, uint256 theirs) internal view {
        assert(token.balanceOf(address(vault)) == balance - amount && token.balanceOf(to) == theirs + amount);
        assert(vault.feeOwed() == owed);
        assert(_feeBps() == 0 || owed == 0 || token.balanceOf(address(vault)) >= owed);
    }

    function _anyCaps() internal pure returns (ICrestVault.Caps memory) {
        return ICrestVault.Caps({
            perSpend: uint128(svm.createUint(128, "perSpend")),
            perPeriod: uint128(svm.createUint(128, "perPeriod")),
            lifetime: uint128(svm.createUint(128, "lifetime")),
            maxOpen: uint32(svm.createUint(32, "maxOpen")),
            period: PERIOD,
            expiresAt: uint40(svm.createUint(40, "expiresAt")),
            mayDelegate: svm.createBool("mayDelegate"),
            list: svm.createAddress("list")
        });
    }
}

/// The deployed rate: no fee.
contract VaultSymbolicNoFee is VaultSymbolic {
    function _feeBps() internal pure override returns (uint256) {
        return 0;
    }
}

/// A fee of 1%.
contract VaultSymbolicFee is VaultSymbolic {
    function _feeBps() internal pure override returns (uint256) {
        return 100;
    }
}

/// The largest rate the constructor takes: the fee equals the payment.
contract VaultSymbolicLargestFee is VaultSymbolic {
    function _feeBps() internal pure override returns (uint256) {
        return 10_000;
    }
}

/// Canaries: each asserts something false of an arbitrary state, so Halmos must report a counterexample for each. A
/// canary that passes would mean the properties above start from less than any state.
contract VaultSymbolicCanary is VaultSymbolic {
    function _feeBps() internal pure override returns (uint256) {
        return 100;
    }

    function check_canary_someStateOwesAFee_mustFail() public {
        _anyState();
        assert(vault.feeOwed() == 0);
    }

    function check_canary_someGrantIsClosed_mustFail(uint256 id) public {
        _anyState();
        assert(!vault.getGrant(id).closed);
    }

    function check_canary_someChargeLands_mustFail(address module, address controller, uint256 amount) public {
        _anyState();
        _pathOf(vault.grantOf(controller), true, 3);
        vm.prank(module);
        vault.charge(controller, amount, bytes32(0), bytes32(0), type(uint256).max, bytes32(0));
        assert(false);
    }

    function check_canary_someWithdrawalLands_mustFail(address caller, address to, uint256 amount) public {
        _anyState();
        vm.prank(caller);
        vault.withdraw(to, amount, "");
        assert(false);
    }
}

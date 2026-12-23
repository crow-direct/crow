// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {CrestVault} from "../../src/CrestVault.sol";
import {ICrestList, ICrestVault} from "../../src/ICrestVault.sol";
import {CrestBase} from "../CrestBase.sol";

bytes4 constant LIST_YES = ICrestList.allows.selector;

interface IReceive {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external;
}

/// Says yes only when it sees less than `THRESHOLD` gas at its first check, and hands back the rest. With `THRESHOLD`
/// set to what it sees when it is given exactly 30,000 gas, it says no with its whole allowance and yes with one gas
/// less: the list whose answer is most sensitive to the gas it is given.
contract ThresholdList {
    uint256 public immutable THRESHOLD;

    constructor(uint256 threshold) {
        THRESHOLD = threshold;
    }

    function allows(address, uint256, bytes32) external view returns (bytes4) {
        return gasleft() < THRESHOLD ? LIST_YES : bytes4(0);
    }
}

/// A test venue that takes ERC-3009 payments directly and does as little as it can after the charge: it is its own
/// pinned payee, charges the vault and pulls the payment.
contract CheapVenue {
    address public immutable TOKEN;

    constructor(address token) {
        TOKEN = token;
    }

    function pay(ICrestVault vault, address controller, uint256 amount, bytes32 counterparty, bytes32 nonce) external {
        uint256 validBefore = block.timestamp + 1 hours;
        vault.charge(controller, amount, counterparty, nonce, validBefore, nonce);
        IReceive(TOKEN).receiveWithAuthorization(address(vault), address(this), amount, 0, validBefore, nonce, "");
    }
}

interface ITokenLike {
    function transfer(address to, uint256 amount) external returns (bool);
    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
}

/// As `ThresholdList`, with the threshold taken from the counterparty it is asked about, so one account can be
/// asked with many thresholds without anything touching it first.
contract MeterList {
    function allows(address, uint256, bytes32 counterparty) external view returns (bytes4) {
        return gasleft() < uint256(counterparty) ? LIST_YES : bytes4(0);
    }
}

/// What an agent's own contract does before it sends a payment with a chosen amount of gas: it makes what follows the
/// last list call as cheap as it can, without touching the list. It sends one base unit to the paying vault and to the
/// payee, so both balances are already written in this transaction, and reads the nonce's state and the vault's token.
contract GasTuner {
    function run(
        address token,
        CheapVenue venue,
        CrestVault payer,
        address controller,
        uint256 amount,
        bytes32 counterparty,
        bytes32 nonce,
        uint256 g
    ) external {
        ITokenLike(token).transfer(address(payer), 1);
        ITokenLike(token).transfer(address(venue), 1);
        ITokenLike(token).authorizationState(address(payer), nonce);
        payer.token();
        bytes memory data = abi.encodeCall(CheapVenue.pay, (payer, controller, amount, counterparty, nonce));
        assembly ("memory-safe") {
            if iszero(call(g, venue, 0, add(data, 32), mload(data), 0, 0)) {
                returndatacopy(0, 0, returndatasize())
                revert(0, returndatasize())
            }
        }
    }
}

/// The gas a merchant list is given (`_listAllows`, `LIST_GAS`, `ListGasTooLow`), for a list that is a contract and
/// for one that is an account with delegated code (EIP-7702). Finding VA-11 of docs/audit/known-issues.md.
///
/// Documented (`ICrestList.allows`, design section 15): the vault gives the list 30,000 gas, and "a payment sent with
/// too little gas to give the list its whole cap is refused", so "the caller's gas never changes a list's answer".
///
/// Every probe here runs in a call frame that reverts, so each one meets the list as a fresh transaction does: the
/// list's address is cold (EIP-2929). The lists are deployed in `setUp`, a transaction of its own.
abstract contract ListGasDelegatedBase is CrestBase {
    uint256 internal constant LIST_PK = 0x115717;
    uint256 internal constant METER_PK = 0x3E7E5;
    uint256 internal constant CAP = 30_000;

    error Probed(bool ok, bytes4 sel);

    /// What the threshold list sees at its check when it is given exactly `CAP` gas.
    uint256 internal seenWithTheCap;
    /// A plain contract, and the code a key's address delegates to: the same code, the same threshold.
    ThresholdList internal plain;
    ThresholdList internal delegate;
    address internal listKey;
    MeterList internal meter;
    address internal meterKey;
    CheapVenue internal venue;
    CrestVault internal child;
    GasTuner internal tuner;
    bytes32 internal constant REFUSED = keccak256("a merchant the root list refuses");

    function setUp() public virtual override {
        super.setUp();
        bytes memory ask = abi.encodeCall(ICrestList.allows, (address(vault), ROOT, bytes32(0)));
        uint256 lo = 28_000;
        uint256 hi = CAP;
        while (lo + 1 < hi) {
            uint256 mid = (lo + hi) / 2;
            if (_staticYes(address(new ThresholdList(mid)), ask, CAP)) hi = mid;
            else lo = mid;
        }
        seenWithTheCap = lo;
        plain = new ThresholdList(lo);
        delegate = new ThresholdList(lo);
        assertFalse(_staticYes(address(plain), ask, CAP), "no with the whole cap");
        assertTrue(_staticYes(address(plain), ask, CAP - 1), "yes with one gas less");

        listKey = vm.addr(LIST_PK);
        vm.signAndAttachDelegation(address(delegate), LIST_PK);
        (bool ok,) = listKey.call(ask);
        assertTrue(ok, "the delegated address answers");
        meter = new MeterList();
        meterKey = vm.addr(METER_PK);
        vm.signAndAttachDelegation(address(new MeterList()), METER_PK);
        (ok,) = meterKey.call(ask);
        assertTrue(ok, "the second delegated address answers");

        // The agent's grant names no list, so the root's list is the only one, and the last one asked.
        _setList(vault, agentGrant, address(0));
        venue = new CheapVenue(address(usdc));
        vm.prank(principal);
        vault.setModule(address(venue), address(venue), "");
        usdc.mint(address(venue), 1);
        vm.startPrank(buyer);
        child = CrestVault(vault.createChild(agentGrant, 0, ""));
        vault.fundChild(address(child), 2 * HOLD, "");
        child.grant(ROOT, sub, _wide(), 0, "");
        vm.stopPrank();
        tuner = new GasTuner();
        usdc.mint(address(tuner), 1_000_000);
    }

    function _setList(CrestVault v, uint256 id, address list) internal {
        ICrestVault.Caps memory c = v.getGrant(id).caps;
        c.list = list;
        vm.prank(principal);
        v.setCaps(id, c, "");
    }

    function _staticYes(address list, bytes memory data, uint256 g) internal view returns (bool yes) {
        bytes32 word = bytes32(LIST_YES);
        assembly ("memory-safe") {
            let ok := staticcall(g, list, add(data, 32), mload(data), 0, 0)
            if and(ok, eq(returndatasize(), 32)) {
                returndatacopy(0, 0, 32)
                yes := eq(mload(0), word)
            }
        }
    }

    /// Runs `data` on `target` with ample gas, then reverts with the outcome, so nothing it touched stays warm.
    function probe(address target, bytes calldata data) external {
        (bool ok, bytes memory r) = target.call(data);
        revert Probed(ok, r.length > 3 ? bytes4(r) : bytes4(0));
    }

    function _probe(address target, bytes memory data) internal returns (bool ok, bytes4 sel) {
        try this.probe(target, data) {
            revert("a probe returned");
        } catch (bytes memory r) {
            assertEq(bytes4(r), Probed.selector, "a probe ran out of gas itself");
            assembly ("memory-safe") {
                ok := mload(add(r, 36))
                sel := mload(add(r, 68))
            }
        }
    }

    /// A view of the agent's path in the top vault for `counterparty`, sent with exactly `g` gas.
    function viewWithGas(uint256 g, bytes32 counterparty) external view {
        bytes memory data = abi.encodeCall(ICrestVault.checkPath, (agentGrant, HOLD, counterparty));
        address v = address(vault);
        assembly ("memory-safe") {
            if iszero(staticcall(g, v, add(data, 32), mload(data), 0, 0)) {
                returndatacopy(0, 0, returndatasize())
                revert(0, returndatasize())
            }
        }
    }

    function _view(uint256 g) internal returns (bool ok, bytes4 sel) {
        return _probe(address(this), abi.encodeCall(this.viewWithGas, (g, REFUSED)));
    }

    /// The same view for the counterparty 0, which `MeterList` always refuses.
    function _viewZero(uint256 g) internal returns (bool ok, bytes4 sel) {
        return _probe(address(this), abi.encodeCall(this.viewWithGas, (g, bytes32(0))));
    }

    /// The sub-agent's payment from the child vault to `REFUSED`, through the cheap venue, sent with exactly `g` gas
    /// after the agent's own contract has made the rest of the transaction as cheap as it can.
    function _payCall(uint256 g) internal view returns (bytes memory) {
        return abi.encodeCall(GasTuner.run, (address(usdc), venue, child, sub, HOLD, REFUSED, bytes32("n1"), g));
    }

    function _pay(uint256 g) internal returns (bool ok, bytes4 sel) {
        return _probe(address(tuner), _payCall(g));
    }

    /// Calls `target` with exactly `g` gas and passes a failure on.
    function callWithGas(address target, bytes calldata data, uint256 g) external {
        bytes memory d = data;
        assembly ("memory-safe") {
            if iszero(call(g, target, 0, add(d, 32), mload(d), 0, 0)) {
                returndatacopy(0, 0, returndatasize())
                revert(0, returndatasize())
            }
        }
    }

    /// The sub-agent's deal funded from the child vault through the Holdback module, sent with exactly `g` gas.
    bytes internal fundCall;

    function _fundWithGas(uint256 g) internal returns (bool ok, bytes4 sel) {
        return _probe(address(this), abi.encodeCall(this.callWithGas, (address(module), fundCall, g)));
    }

    /// The least gas from which the call is refused with `CounterpartyNotAllowed` at every value up to ample gas.
    function _leastRefusedByTheList(function(uint256) internal returns (bool, bytes4) f) internal returns (uint256 g) {
        g = 2_000_000;
        (bool ok, bytes4 sel) = f(g);
        assertFalse(ok, "landed with ample gas");
        assertEq(sel, ICrestVault.CounterpartyNotAllowed.selector, "refused by the list with ample gas");
        for (uint256 stride = 32_768; stride != 0; stride /= 8) {
            while (g > stride) {
                (ok, sel) = f(g - stride);
                if (ok || sel != ICrestVault.CounterpartyNotAllowed.selector) break;
                g -= stride;
            }
        }
    }

    /// Tries every gas value from `top - below` up to `top`, each cold, and counts each outcome.
    function _scan(function(uint256) internal returns (bool, bytes4) f, uint256 top, uint256 below)
        internal
        returns (uint256 landed, uint256 firstLanding, uint256 lastLanding, uint256 tooLow)
    {
        for (uint256 g = top - below; g < top; ++g) {
            (bool ok, bytes4 sel) = f(g);
            if (ok) {
                if (landed++ == 0) firstLanding = g;
                lastLanding = g;
            } else if (sel == ICrestVault.ListGasTooLow.selector) {
                ++tooLow;
            }
        }
    }
}

contract ListGasDelegatedTest is ListGasDelegatedBase {
    /// The premise, measured: a first call to a contract pays for one cold address (EIP-2929); a first call to an
    /// account with delegated code pays for two, its own and its code's (EIP-7702).
    function test_aColdContractCostsOneColdAddress_aDelegatedAccountTwo() public view {
        bytes memory ask = abi.encodeCall(ICrestList.allows, (address(vault), ROOT, bytes32(0)));
        (address p, address k) = (address(plain), listKey);
        uint256 g0 = gasleft();
        _staticYes(p, ask, CAP);
        uint256 cold = g0 - gasleft();
        g0 = gasleft();
        _staticYes(p, ask, CAP);
        assertApproxEqAbs(cold - (g0 - gasleft()), 2500, 20, "a contract: one cold address");

        g0 = gasleft();
        _staticYes(k, ask, CAP);
        cold = g0 - gasleft();
        g0 = gasleft();
        _staticYes(k, ask, CAP);
        assertApproxEqAbs(cold - (g0 - gasleft()), 5000, 20, "a delegated account: two cold addresses");
        assertEq(k.code.length, 23, "the key's address holds a delegation designator");
    }

    /// A list that is a contract. The root's list says no with its whole allowance and yes with one gas less. A view of
    /// the path is sent with every gas value in the 6,000 below the least that the list refuses from, each one cold:
    /// none passes, and every one is refused by name.
    function test_attack_aContractList_noGasValueChangesItsAnswer_inAView() public {
        _setList(vault, ROOT, address(plain));
        uint256 top = _leastRefusedByTheList(_view);
        (uint256 passed,,, uint256 tooLow) = _scan(_view, top, 6000);
        assertEq(passed, 0, "a starved list said yes");
        assertEq(tooLow, 6000, "every value below is refused with ListGasTooLow");
    }

    /// A list that is a contract: the sub-agent's payment from a child vault, through the cheapest venue and after its
    /// own contract has warmed the rest of the transaction, never lands on the parent's list.
    function test_attack_aContractList_noGasValueLandsAChildVaultsPayment() public {
        _setList(vault, ROOT, address(plain));
        uint256 top = _leastRefusedByTheList(_pay);
        (uint256 landed,,, uint256 tooLow) = _scan(_pay, top, 1700);
        assertEq(landed, 0, "a payment landed on a starved list");
        assertEq(tooLow, 1700, "every value below is refused with ListGasTooLow");
    }

    /// VA-11. The same list code at an account with delegated code. With room for only one cold address in the guard,
    /// a caller who sent a chosen amount of gas had the list run short of its 30,000, and a list that refuses with its
    /// whole allowance said yes: 1,515 gas values passed this view before the fix.
    function test_attack_VA11_aDelegatedList_noGasValueChangesItsAnswer_inAView() public {
        _setList(vault, ROOT, listKey);
        uint256 top = _leastRefusedByTheList(_view);
        (uint256 passed,,, uint256 tooLow) = _scan(_view, top, 6000);
        assertEq(passed, 0, "a starved list said yes");
        assertEq(tooLow, 6000, "every value below is refused with ListGasTooLow");
    }

    /// VA-11. At the least gas the guard lets through, a delegated list starts with what the same code has when it is
    /// given exactly 30,000. Before the fix it started 1,468 gas short.
    function test_attack_VA11_aDelegatedList_isGivenItsWholeAllowance() public {
        _setList(vault, ROOT, meterKey);
        uint256 lo = 28_000;
        uint256 hi = CAP;
        while (lo + 1 < hi) {
            uint256 mid = (lo + hi) / 2;
            bytes memory ask = abi.encodeCall(ICrestList.allows, (address(vault), ROOT, bytes32(mid)));
            if (_staticYes(address(meter), ask, CAP)) hi = mid;
            else lo = mid;
        }
        uint256 withTheCap = lo;

        uint256 g = _leastRefusedByTheList(_viewZero);
        (, bytes4 below) = _viewZero(g - 1);
        assertEq(below, ICrestVault.ListGasTooLow.selector, "one gas less is refused by name");

        lo = 20_000;
        hi = CAP;
        while (lo + 1 < hi) {
            uint256 mid = (lo + hi) / 2;
            (bool yes,) = _probe(address(this), abi.encodeCall(this.viewWithGas, (g, bytes32(mid))));
            if (yes) hi = mid;
            else lo = mid;
        }
        assertEq(lo, withTheCap, "the delegated list ran short of its allowance");
    }

    /// VA-11, with money. The top vault's root names the delegated list, which refuses `REFUSED`. The sub-agent pays
    /// `REFUSED` from its child vault through the cheapest venue, with every gas value in the 1,700 below the least the
    /// list refuses from: none lands. Before the fix 1,587 of them did.
    function test_attack_VA11_aDelegatedList_noGasValueLandsAPaymentToARefusedMerchant() public {
        _setList(vault, ROOT, listKey);
        uint256 top = _leastRefusedByTheList(_pay);
        (uint256 landed,,, uint256 tooLow) = _scan(_pay, top, 1700);
        assertEq(landed, 0, "a payment landed for a merchant the list refuses");
        assertEq(tooLow, 1700, "every value below is refused with ListGasTooLow");
        assertEq(usdc.balanceOf(address(child)), 2 * HOLD, "the child vault paid nothing");
    }

    /// The same delegated list, and a Holdback deal funded from the child vault: no gas value funds it. This held
    /// before the fix too, since what follows the last list call needs far more gas than a starved list leaves.
    function test_attack_aDelegatedList_throughTheHoldbackModule_noGasValueFundsADeal() public {
        _setList(vault, ROOT, listKey);
        H.Terms memory t = _vterms(address(child), sub);
        fundCall = abi.encodeCall(
            module.agreeAndFund,
            (
                t,
                _sellerSig(t, SELLER_PK),
                _acceptance(t, ADJ_PK),
                _agree(t, SUB_PK),
                H.Funding({signature: new bytes(65)})
            )
        );
        uint256 top = _leastRefusedByTheList(_fundWithGas);
        (uint256 landed,,,) = _scan(_fundWithGas, top, 1650);
        assertEq(landed, 0, "a Holdback deal was funded on a starved list");
    }

    /// A delegated list that says yes still pays.
    function test_aDelegatedListThatSaysYes_pays() public {
        _setList(vault, ROOT, listKey);
        vm.etch(address(delegate), address(new ThresholdList(type(uint256).max)).code);
        tuner.run(address(usdc), venue, child, sub, HOLD, REFUSED, bytes32("n1"), 1_000_000);
        assertEq(child.getOpen(bytes32("n1")).amount, HOLD);
    }
}

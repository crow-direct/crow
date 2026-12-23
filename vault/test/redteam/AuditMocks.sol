// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {ICrestList, ICrestVault} from "../../src/ICrestVault.sol";

bytes4 constant LIST_YES = ICrestList.allows.selector;

interface IPull {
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
contract GasThresholdList {
    uint256 public immutable THRESHOLD;

    constructor(uint256 threshold) {
        THRESHOLD = threshold;
    }

    function allows(address, uint256, bytes32) external view returns (bytes4) {
        return gasleft() < THRESHOLD ? LIST_YES : bytes4(0);
    }
}

/// One fixed answer of any length, returned raw.
contract RawAnswerList {
    bytes internal _answer;
    bool internal _revert;

    function set(bytes calldata answer, bool reverts) external {
        (_answer, _revert) = (answer, reverts);
    }

    fallback() external {
        bytes memory a = _answer;
        bool r = _revert;
        assembly {
            if r { revert(add(a, 32), mload(a)) }
            return(add(a, 32), mload(a))
        }
    }
}

/// Answers the yes word followed by 4,064 zero bytes.
contract LongYesList {
    fallback() external {
        bytes4 y = LIST_YES;
        assembly {
            mstore(0, y)
            return(0, 4096)
        }
    }
}

/// Says yes after trying to write: under a static call the write fails and the whole call reverts.
contract WritingList {
    uint256 public asked;

    function allows(address, uint256, bytes32) external returns (bytes4) {
        asked++;
        return LIST_YES;
    }
}

/// Loops until its gas is gone.
contract LoopList {
    function allows(address, uint256, bytes32) external pure returns (bytes4) {
        uint256 x;
        while (true) {
            unchecked {
                ++x;
            }
        }
        return LIST_YES;
    }
}

/// Says yes to everyone, or to one counterparty only.
contract FixedList {
    bytes32 public immutable ONLY;
    bool public immutable ANY;

    constructor(bool any, bytes32 only) {
        (ANY, ONLY) = (any, only);
    }

    function allows(address, uint256, bytes32 counterparty) external view returns (bytes4) {
        return ANY || counterparty == ONLY ? LIST_YES : bytes4(0);
    }
}

/// A venue module that is its own pinned payee and takes each step on request: charge, pull, or both. It records
/// nothing, so a test chooses every order of calls.
contract StepModule {
    address public immutable TOKEN;

    event Paid(bytes32 indexed counterparty, uint256 amount);

    constructor(address token) {
        TOKEN = token;
    }

    function charge(ICrestVault vault, address controller, uint256 amount, bytes32 counterparty, bytes32 nonce)
        public
        returns (uint256 validBefore)
    {
        validBefore = block.timestamp + 1 hours;
        vault.charge(controller, amount, counterparty, nonce, validBefore, nonce);
    }

    /// Charges with a commitment ID of its own, so one nonce can be charged twice.
    function chargeAs(
        ICrestVault vault,
        address controller,
        uint256 amount,
        bytes32 counterparty,
        bytes32 commitment,
        bytes32 nonce
    ) external returns (uint256 validBefore) {
        validBefore = block.timestamp + 1 hours;
        vault.charge(controller, amount, counterparty, commitment, validBefore, nonce);
    }

    function pull(ICrestVault vault, uint256 amount, bytes32 nonce) public {
        IPull(TOKEN).receiveWithAuthorization(
            address(vault), address(this), amount, 0, block.timestamp + 1 hours, nonce, ""
        );
    }

    function pay(ICrestVault vault, address controller, uint256 amount, bytes32 counterparty, bytes32 nonce) external {
        charge(vault, controller, amount, counterparty, nonce);
        pull(vault, amount, nonce);
        emit Paid(counterparty, amount);
    }

    function end(ICrestVault vault, bytes32 commitment) external {
        vault.endCommitment(commitment);
    }
}

/// Says whether two calls share a transaction: `mark` writes a transient flag and `marked` reads it. Under
/// `forge test --isolate` each call a test makes is a transaction of its own, and the flag is gone.
contract TxProbe {
    function mark() external {
        assembly {
            tstore(0, 1)
        }
    }

    function marked() external view returns (bool m) {
        assembly {
            m := tload(0)
        }
    }
}

/// A sweeper that fails at everything.
contract FailingSweeper {
    fallback() external payable {
        revert("the sweeper fails");
    }
}

/// Claims to be a vault: names a token, pays nothing when asked for its fee, and can call back into the sweeper.
contract FakeFeeVault {
    address public token;
    address public reenter;
    address public sweeper;

    constructor(address token_) {
        token = token_;
    }

    function aim(address sweeper_, address reenter_) external {
        (sweeper, reenter) = (sweeper_, reenter_);
    }

    function collectFee() external returns (uint256) {
        if (reenter != address(0)) {
            (bool ok,) = sweeper.call(abi.encodeWithSignature("sweep(address)", reenter));
            ok;
        }
        return 0;
    }
}

// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {AuthCaptureEscrow} from "commerce-payments/AuthCaptureEscrow.sol";

/// Halmos's cheatcodes (github.com/a16z/halmos-cheatcodes), declared here so the suite adds no dependency.
interface SVM {
    function createUint(uint256 bitSize, string memory name) external pure returns (uint256);
    function createUint256(string memory name) external pure returns (uint256);
    function createBytes(uint256 byteSize, string memory name) external pure returns (bytes memory);
    function createBytes32(string memory name) external pure returns (bytes32);
    function createAddress(string memory name) external pure returns (address);
    function createBool(string memory name) external pure returns (bool);
    function enableSymbolicStorage(address account) external;
}

/// The three Foundry cheatcodes the symbolic suite uses.
interface VmLite {
    function assume(bool condition) external pure;
    function prank(address sender) external;
    function warp(uint256 timestamp) external;
}

interface IERC1271Lite {
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4);
}

/// A plain ERC-20 with ERC-3009's `receiveWithAuthorization`, as the vault assumes its token to be: no fee on
/// transfer, no hooks, an honest `balanceOf`, and a contract payer asked through ERC-1271.
contract SymToken {
    bytes32 public constant DOMAIN_SEPARATOR = keccak256("symbolic token domain");
    bytes32 internal constant RECEIVE_TYPEHASH = 0xd099cc98ef71107a616c4f0f941f04c322d8e254fe26b3c6668db87aae413de8;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(bytes32 => bool)) public authorizationState;

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external {
        require(msg.sender == to && block.timestamp > validAfter && block.timestamp < validBefore);
        require(!authorizationState[from][nonce]);
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                DOMAIN_SEPARATOR,
                keccak256(abi.encode(RECEIVE_TYPEHASH, from, to, value, validAfter, validBefore, nonce))
            )
        );
        require(IERC1271Lite(from).isValidSignature(digest, signature) == 0x1626ba7e);
        authorizationState[from][nonce] = true;
        balanceOf[from] -= value;
        balanceOf[to] += value;
    }
}

/// A parent vault, a module and an escrow that answer whatever their storage holds, which Halmos makes symbolic.
contract SymPeer {
    bool public above;
    bool public delegable;
    address public payee;
    address public child;
    address public escrowAddress;
    bytes32 public lastReclaim;
    address public lastReclaimCaller;
    uint256 public reclaims;
    uint256 public askedGrant;
    uint256 public askedAmount;
    bytes32 public askedCounterparty;

    function isAbove(address, uint256) external view returns (bool) {
        return above;
    }

    /// A parent vault's dry run: it passes for the one question its storage holds, so a charge that landed asked it.
    function checkPath(uint256 id, uint256 amount, bytes32 counterparty) external view {
        require(id == askedGrant && amount == askedAmount && counterparty == askedCounterparty);
    }

    function checkDelegable(uint256) external view {
        require(delegable);
    }

    function payeeOf(address) external view returns (address) {
        return payee;
    }

    function childAddressOf(address, address, uint256, bytes32) external view returns (address) {
        return child;
    }

    function createChild(address, uint256, bytes32) external view returns (address) {
        return child;
    }

    function returnToParent(uint256, bytes calldata) external {}

    function escrow() external view returns (address) {
        return escrowAddress;
    }

    function reclaim(AuthCaptureEscrow.PaymentInfo calldata paymentInfo) external {
        lastReclaim = keccak256(abi.encode(paymentInfo));
        lastReclaimCaller = msg.sender;
        reclaims += 1;
    }
}

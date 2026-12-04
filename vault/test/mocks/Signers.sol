// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {ECDSA} from "solady/utils/ECDSA.sol";

// Contract signers for the vault's ERC-1271 paths (T-711). Each is a test stand-in, not a wallet: it answers
// `isValidSignature` the way the account kind it names does.

bytes4 constant MAGIC = 0x1626ba7e;

/// A threshold multisig in Safe's way: owners sign the hash wrapped in the account's own EIP-712 domain
/// (`SafeMessage(bytes message)`, with `message = abi.encode(hash)`), and the signature is the owners' 65-byte
/// signatures concatenated in ascending order of owner address.
contract MultisigOwner {
    bytes32 internal constant DOMAIN_TYPEHASH = keccak256("EIP712Domain(uint256 chainId,address verifyingContract)");
    bytes32 internal constant SAFE_MSG_TYPEHASH = keccak256("SafeMessage(bytes message)");

    mapping(address => bool) public isOwner;
    uint256 public threshold;

    constructor(address[] memory owners, uint256 threshold_) {
        for (uint256 i; i < owners.length; i++) {
            isOwner[owners[i]] = true;
        }
        threshold = threshold_;
    }

    function messageHash(bytes32 hash) public view returns (bytes32) {
        bytes32 domain = keccak256(abi.encode(DOMAIN_TYPEHASH, block.chainid, address(this)));
        bytes32 structHash = keccak256(abi.encode(SAFE_MSG_TYPEHASH, keccak256(abi.encode(hash))));
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    function setOwner(address owner, bool on) external {
        isOwner[owner] = on;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        if (signature.length < threshold * 65) return 0xffffffff;
        bytes32 h = messageHash(hash);
        address last;
        for (uint256 i; i < threshold; i++) {
            address o = ECDSA.tryRecover(h, signature[i * 65:(i + 1) * 65]);
            if (o <= last || !isOwner[o]) return 0xffffffff;
            last = o;
        }
        return MAGIC;
    }
}

/// A smart account with one owner key, as an ERC-4337 account answers ERC-1271. `replaySafe` true: the owner signs the
/// hash wrapped in the account's own domain, as accounts that rehash for replay safety do. False: the owner signs the
/// raw hash, as a naive account does, so two such accounts with one owner accept each other's signatures.
contract SmartAccount {
    bytes32 internal constant DOMAIN_TYPEHASH = keccak256("EIP712Domain(uint256 chainId,address verifyingContract)");
    bytes32 internal constant MSG_TYPEHASH = keccak256("AccountMessage(bytes32 hash)");

    address public owner;
    bool public immutable replaySafe;

    constructor(address owner_, bool replaySafe_) {
        owner = owner_;
        replaySafe = replaySafe_;
    }

    function messageHash(bytes32 hash) public view returns (bytes32) {
        if (!replaySafe) return hash;
        bytes32 domain = keccak256(abi.encode(DOMAIN_TYPEHASH, block.chainid, address(this)));
        return keccak256(abi.encodePacked("\x19\x01", domain, keccak256(abi.encode(MSG_TYPEHASH, hash))));
    }

    function setOwner(address owner_) external {
        owner = owner_;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        return ECDSA.tryRecoverCalldata(messageHash(hash), signature) == owner ? MAGIC : bytes4(0xffffffff);
    }
}

/// Says yes to every question.
contract YesSigner {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return MAGIC;
    }
}

/// Reverts on every question.
contract RevertSigner {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        revert("no");
    }
}

/// Burns all the gas it is given.
contract GasBurner {
    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        uint256 x;
        while (gasleft() > 0) {
            x = uint256(keccak256(abi.encode(x)));
        }
        return MAGIC;
    }
}

/// Answers with the magic value followed by a large return payload.
contract ReturnBomb {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        assembly {
            mstore(0, 0x1626ba7e00000000000000000000000000000000000000000000000000000000)
            return(0, 100000)
        }
    }
}

/// Answers with a value that is close to the magic value but not it.
contract WrongMagic {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return 0x1626ba7f;
    }
}

/// Answers whatever `target` answers to the same question, so a vault whose agent it is asks itself in a loop; with
/// `write` set it also tries to write state first, which a static call refuses.
contract Reentrant {
    address public target;
    bool public write;
    uint256 public writes;

    function set(address target_, bool write_) external {
        (target, write) = (target_, write_);
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external returns (bytes4) {
        if (write) writes += 1;
        (bool ok, bytes memory ret) =
            target.call(abi.encodeWithSelector(this.isValidSignature.selector, hash, signature));
        if (ok && ret.length == 32) return bytes4(ret);
        return 0xffffffff;
    }
}

/// Signs only while `on`, standing for an account whose owners can revoke or restore a signature.
contract Switchable {
    bool public on = true;

    function set(bool on_) external {
        on = on_;
    }

    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        return on ? MAGIC : bytes4(0xffffffff);
    }
}

/// Answers with the magic value in a return of exactly `size` bytes.
contract ReturnSized {
    uint256 public immutable size;

    constructor(uint256 size_) {
        size = size_;
    }

    fallback() external {
        uint256 n = size;
        assembly {
            mstore(0, 0x1626ba7e00000000000000000000000000000000000000000000000000000000)
            return(0, n)
        }
    }
}

/// Returns its calldata, as the identity precompile does.
contract Echo {
    fallback() external {
        assembly {
            calldatacopy(0, 0, calldatasize())
            return(0, calldatasize())
        }
    }
}

/// A guardian whose veto check costs `work` hashes.
contract TunableGuardian {
    uint256 public work;
    mapping(bytes32 => bool) public vetoed;

    function set(uint256 work_) external {
        work = work_;
    }

    function veto(bytes32 h, bool on) external {
        vetoed[h] = on;
    }

    function blocked(bytes32 hash) external view returns (bool) {
        uint256 x = uint256(hash);
        uint256 n = work;
        for (uint256 i; i < n; i++) {
            x = uint256(keccak256(abi.encode(x)));
        }
        return vetoed[hash] && x != type(uint256).max;
    }
}

/// An account with a defect: it skips its guardian's veto when the guardian's call fails, so starving it can turn a
/// no into a yes.
contract FailOpenWhenStarved {
    address public owner;
    TunableGuardian public guardian;

    constructor(address owner_, TunableGuardian guardian_) {
        (owner, guardian) = (owner_, guardian_);
    }

    function isValidSignature(bytes32 hash, bytes calldata sig) external view returns (bytes4) {
        try guardian.blocked(hash) returns (bool veto) {
            if (veto) return 0xffffffff;
        } catch {}
        return ECDSA.tryRecoverCalldata(hash, sig) == owner ? MAGIC : bytes4(0xffffffff);
    }
}

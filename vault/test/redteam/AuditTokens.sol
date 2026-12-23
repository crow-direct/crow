// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {MockERC3009Token} from "commerce-payments-test/mocks/MockERC3009Token.sol";

/// A test token whose issuer can block an address from receiving, as a freeze does.
contract BlockingToken is MockERC3009Token {
    mapping(address => bool) public blocked;

    constructor() MockERC3009Token("Blocking USD", "bUSD", 6) {}

    function setBlocked(address who, bool b) external {
        blocked[who] = b;
    }

    function _beforeTokenTransfer(address, address to, uint256) internal view override {
        require(!blocked[to], "blocked");
    }
}
